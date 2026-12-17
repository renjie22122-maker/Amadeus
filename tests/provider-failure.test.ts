import test from 'node:test';
import assert from 'node:assert/strict';
import { request, sse } from '../server/providers/protocol.js';
import { providerFor } from '../server/providers/registry.js';
import {
  normalizeProviderFailure,
  providerFailureDiagnostic,
} from '../server/providers/failure.js';
import { transientModelFailure } from '../server/core/model-recovery.js';
import { profileSchema } from '../server/services/settings.js';
const profile = profileSchema.parse({
  id: 'test',
  name: 'test',
  transport: 'openai-chat',
  baseUrl: 'https://example.test',
  model: 'test',
  apiKey: 'sk-private',
});
const broken = () =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('secret URL https://example.test/?key=sk-private'), {
      code: 'ECONNRESET',
    }),
  });
test('connection failure has a safe typed cause, no implicit request replay', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    throw broken();
  });
  await assert.rejects(
    () => request(profile, profile.baseUrl, {}, new AbortController().signal),
    (e: any) => {
      assert.equal(e.code, 'MODEL_NETWORK');
      assert.equal(transientModelFailure(e), true);
      const d = providerFailureDiagnostic(e);
      assert.equal(d.transportCode, 'ECONNRESET');
      assert.equal(d.phase, 'connect');
      assert(!JSON.stringify(d).includes('private'));
      assert(!e.message.includes('private'));
      return true;
    },
  );
  assert.equal(calls, 1);
});
test('broken response body is classified separately and does not replay fetch', async () => {
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"partial":true}\n\n'));
      },
      pull(c) {
        c.error(
          new TypeError('terminated', {
            cause: Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }),
          }),
        );
      },
    }),
  );
  const events = sse(response);
  assert.deepEqual((await events.next()).value, { partial: true });
  await assert.rejects(
    () => events.next(),
    (e: any) => e.code === 'MODEL_NETWORK' && providerFailureDiagnostic(e).phase === 'stream',
  );
});
test('TLS/configuration errors, programming bugs and caller cancellation are not retried', () => {
  const tls = normalizeProviderFailure(
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('private'), { code: 'CERT_HAS_EXPIRED' }),
    }),
    'connect',
  );
  assert.equal((tls as any).code, 'MODEL_TLS');
  assert.equal(transientModelFailure(tls), false);
  const bug = new TypeError('Cannot read properties of undefined');
  assert.equal(normalizeProviderFailure(bug, 'connect'), bug);
  assert.equal(transientModelFailure(bug), false);
  const abort = Object.assign(new Error('stop'), { name: 'AbortError', cause: broken() });
  assert.equal(normalizeProviderFailure(abort, 'stream'), abort);
  assert.equal(transientModelFailure(abort), false);
  const cyclic: any = new Error('cycle');
  cyclic.cause = cyclic;
  assert.equal(transientModelFailure(cyclic), false);
});

test('generation diagnostics preserve safe limits and distinguish empty responses', () => {
  const details = providerFailureDiagnostic({
    code: 'MODEL_INCOMPLETE',
    finishReason: 'length',
    outputLimit: 4096,
    outputTokens: 4096,
    pendingToolCalls: 1,
    message: 'private prompt',
    answer: 'secret',
  });
  assert.equal(details.finishReason, 'length');
  assert.equal((details as any).outputLimit, 4096);
  assert(!JSON.stringify(details).includes('secret'));
  assert.equal(providerFailureDiagnostic({ code: 'EMPTY_RESPONSE' }).code, 'EMPTY_RESPONSE');
  assert(
    !JSON.stringify(
      providerFailureDiagnostic({
        code: 'MODEL_INCOMPLETE',
        outputLimit: 'secret',
        finishReason: 'secret',
      }),
    ).includes('secret'),
  );
});

test('pre-connect transient failure and HTTP busy share a bounded attempt budget', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
    if (calls === 2) return new Response('', { status: 503 });
    return new Response('{}');
  });
  assert.equal(
    (await request(profile, profile.baseUrl, {}, new AbortController().signal, {}, true)).status,
    200,
  );
  assert.equal(calls, 3);
});

test('runtime-managed requests make exactly one attempt on all four transports', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls % 2) throw broken();
    return new Response('', { status: 503 });
  });
  for (const transport of ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const) {
    const p = { ...profile, transport };
    const complete = () =>
      providerFor(p).complete({
        profile: p,
        messages: [{ role: 'user', content: 'test' }],
        tools: [],
        signal: new AbortController().signal,
        retryTransientConnect: true,
        managedRetries: true,
        onText() {},
      });
    await assert.rejects(complete, { code: 'MODEL_NETWORK' });
    await assert.rejects(complete, { code: 'MODEL_HTTP_503' });
  }
  assert.equal(calls, 8);
});

test('HTTP retry diagnostics preserve long server delays without retrying early', async (t) => {
  const now = Date.UTC(2026, 11, 1);
  t.mock.method(Date, 'now', () => now);
  for (const [status, header, expected] of [
    [429, '41', 41_000],
    [503, new Date(now + 91_000).toUTCString(), 91_000],
  ] as const) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response('private', { status, headers: { 'Retry-After': header } }),
    );
    await assert.rejects(
      request(profile, profile.baseUrl, {}, new AbortController().signal),
      (error: any) => {
        assert.equal(error.code, 'MODEL_HTTP_' + status);
        assert.equal(error.retryAfterMs, expected);
        const diagnostic = providerFailureDiagnostic(error);
        assert.equal(diagnostic.retryAfterMs, expected);
        assert.equal(diagnostic.retryable, true);
        assert.ok(!JSON.stringify(diagnostic).includes('private'));
        return true;
      },
    );
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }
  for (const status of [408, 429, 500, 502, 503, 504, 400, 401, 403, 404, 501]) {
    const failure = providerFailureDiagnostic({
      code: 'MODEL_HTTP_' + status,
      retryAfterMs: 'secret',
    });
    assert.equal(failure.retryable, [408, 429, 500, 502, 503, 504].includes(status));
    assert.equal(failure.retryAfterMs, undefined);
  }
});

test('persistent pre-connect failure stops at three attempts; cancellation stops backoff', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  });
  await assert.rejects(
    request(profile, profile.baseUrl, {}, new AbortController().signal, {}, true),
    (e: any) => e.code === 'MODEL_NETWORK',
  );
  assert.equal(calls, 3);
  calls = 0;
  const abort = new AbortController();
  const pending = request(profile, profile.baseUrl, {}, abort.signal, {}, true);
  setTimeout(() => abort.abort(), 20);
  await assert.rejects(pending);
  assert.equal(calls, 1);
});

test('request does not retry permanent DNS, certificate or authentication failures', async (t) => {
  for (const code of ['ENOTFOUND', 'CERT_HAS_EXPIRED']) {
    let calls = 0;
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      throw Object.assign(new Error('private'), { code });
    });
    await assert.rejects(
      request(profile, profile.baseUrl, {}, new AbortController().signal, {}, true),
    );
    assert.equal(calls, 1);
    mock.mock.restore();
  }
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('{}', { status: 401 });
  });
  await assert.rejects(
    request(profile, profile.baseUrl, {}, new AbortController().signal, {}, true),
    (e: any) => e.code === 'MODEL_HTTP_401',
  );
  assert.equal(calls, 1);
});

test('tool-free reviewer opt-in can recover a pre-response reset; ordinary callers do not replay', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) throw broken();
    return new Response('{}');
  });
  assert.equal(
    (await request(profile, profile.baseUrl, {}, new AbortController().signal, {}, true)).status,
    200,
  );
  assert.equal(calls, 2);
});

test('loopback prefill can outlast the idle interval, then normal stream protection resumes', async (t) => {
  let send!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      send = c;
    },
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(stream));
  const url = 'http://127.0.0.1:18084/v1/chat/completions';
  const response = await request(
    { ...profile, baseUrl: url, timeoutMs: 2000 },
    url,
    {},
    new AbortController().signal,
  );
  const events = sse(response, 40);
  const timer = setTimeout(
    () => send.enqueue(new TextEncoder().encode('data: {"ready":true}\n\n')),
    110,
  );
  try {
    assert.deepEqual((await events.next()).value, { ready: true });
    await assert.rejects(
      events.next(),
      (e: any) => e.code === 'MODEL_STREAM_IDLE' && e.streamDiagnostic?.eventCount === 1,
    );
  } finally {
    clearTimeout(timer);
  }
});

test('loopback prefill has a fixed budget even with heartbeats, remote streams keep the original idle interval', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    let timer: ReturnType<typeof setInterval>;
    return new Response(
      new ReadableStream({
        start(c) {
          timer = setInterval(() => c.enqueue(new TextEncoder().encode(': ping\n\n')), 5);
        },
        cancel() {
          clearInterval(timer);
        },
      }),
    );
  });
  for (const url of ['http://[::1]:8080/v1', 'https://localhost.example.test/v1']) {
    const local = url.startsWith('http:');
    const response = await request(
      { ...profile, baseUrl: url, timeoutMs: local ? 100 : 5000 },
      url,
      {},
      new AbortController().signal,
    );
    const events = sse(response, local ? 5000 : 45);
    await assert.rejects(events.next(), (e: any) => {
      assert.equal(e.code, local ? 'MODEL_TIMEOUT' : 'MODEL_STREAM_IDLE');
      assert.equal(e.streamDiagnostic?.eventCount, 0);
      assert.ok(e.streamDiagnostic.idleMs < 3000);
      return true;
    });
  }
});

test('SSE keepalive bytes cannot indefinitely renew the data-event idle deadline', async () => {
  let timer: ReturnType<typeof setInterval>;
  let cancelled = false;
  const stream = new ReadableStream({
    start(c) {
      timer = setInterval(() => c.enqueue(new TextEncoder().encode(': keepalive\n\n')), 5);
    },
    cancel() {
      cancelled = true;
      clearInterval(timer);
    },
  });
  try {
    await assert.rejects(
      async () => {
        for await (const e of sse(new Response(stream), 40)) void e;
      },
      (e: any) => {
        assert.equal(e.code, 'MODEL_STREAM_IDLE');
        const diagnostic = providerFailureDiagnostic(e);
        assert.equal(diagnostic.phase, 'stream');
        assert.equal(diagnostic.stream?.eventCount, 0);
        assert.ok(Number(diagnostic.stream?.bytesReceived) > 0);
        assert.ok(!JSON.stringify(diagnostic).includes('keepalive'));
        return true;
      },
    );
    assert.equal(cancelled, true);
  } finally {
    clearInterval(timer!);
  }
});

test('SSE reports total timeout separately and keeps completed event counts', async () => {
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"partial":true}\n\n'));
        setTimeout(() => c.error(new DOMException('timeout', 'TimeoutError')), 10);
      },
    }),
  );
  await assert.rejects(
    async () => {
      for await (const e of sse(response, 1000)) void e;
    },
    (e: any) => {
      assert.equal(e.code, 'MODEL_TIMEOUT');
      assert.equal(providerFailureDiagnostic(e).stream?.eventCount, 1);
      return true;
    },
  );
});

test('SSE rejects an oversized unfinished event, cancels the reader and keeps only counters', async () => {
  let cancelled = false;
  const first = new TextEncoder().encode('data: {"text":"private"}\n\n');
  const response = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(first);
        c.enqueue(new Uint8Array(32_000_000));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  const events = sse(response);
  assert.deepEqual((await events.next()).value, { text: 'private' });
  await assert.rejects(events.next(), (error: any) => {
    const diagnostic = providerFailureDiagnostic(error);
    assert.equal(diagnostic.code, 'RESPONSE_SIZE');
    assert.equal(diagnostic.phase, 'stream');
    assert.equal(diagnostic.retryable, false);
    assert.equal(diagnostic.stream?.bytesReceived, first.length + 32_000_000);
    assert.equal(diagnostic.stream?.eventCount, 1);
    assert.ok(!JSON.stringify(diagnostic).includes('private'));
    return true;
  });
  assert.equal(cancelled, true);
  assert.equal(response.body?.locked, false);
});

test('SSE preserves multi-line records and classifies a missing final delimiter', async () => {
  const events = sse(
    new Response('event: message\r\ndata: {"a":1,\r\ndata: "b":2}\r\n\r\ndata: {"partial":true}\n'),
  );
  assert.deepEqual((await events.next()).value, { a: 1, b: 2 });
  await assert.rejects(events.next(), (error: any) => {
    const diagnostic = providerFailureDiagnostic(error);
    assert.equal(diagnostic.code, 'TRUNCATED_STREAM');
    assert.equal(diagnostic.phase, 'stream');
    assert.equal(diagnostic.retryable, true);
    assert.equal(diagnostic.stream?.eventCount, 1);
    return true;
  });
});
