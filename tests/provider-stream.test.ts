import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { request, sse, streamLimits } from '../server/providers/protocol.js';
import { providerFor } from '../server/providers/registry.js';
import { providerFailureDiagnostic } from '../server/providers/failure.js';
import { profileSchema } from '../server/services/settings.js';

const profile = profileSchema.parse({
  id: 'test',
  name: 'test',
  transport: 'openai-chat',
  baseUrl: 'https://example.test',
  model: 'fixture',
});
const data = (event: unknown) => Buffer.from('data: ' + JSON.stringify(event) + '\n\n');
const done = Buffer.from('data: [DONE]\n\n');

test('all transports accept incremental output over 32 MB of wire data', async (t) => {
  const fixtures = {
    'openai-chat': [
      [],
      { choices: [{ delta: { content: 'x' } }] },
      [{ choices: [{ finish_reason: 'stop' }] }],
    ],
    'openai-responses': [
      [],
      { type: 'response.output_text.delta', delta: 'x' },
      [{ type: 'response.completed', response: { status: 'completed', output: [] } }],
    ],
    anthropic: [
      [{ type: 'content_block_start', index: 0, content_block: { type: 'text' } }],
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }],
    ],
    gemini: [
      [],
      { candidates: [{ content: { parts: [{ text: 'x' }] } }] },
      [{ candidates: [{ finishReason: 'STOP' }] }],
    ],
  } as const;
  for (const transport of Object.keys(fixtures) as (keyof typeof fixtures)[]) {
    const [start, delta, end] = fixtures[transport];
    const part = data({ ...delta, metadata: 'm'.repeat(32 * 1024) });
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const event of start) controller.enqueue(data(event));
              for (let i = 0; i < 1024; i++) controller.enqueue(part);
              for (const event of end) controller.enqueue(data(event));
              controller.enqueue(done);
              controller.close();
            },
          }),
        ),
    );
    const p = { ...profile, transport };
    let streamed = '';
    const result = await providerFor(p).complete({
      profile: p,
      messages: [],
      tools: [],
      signal: new AbortController().signal,
      onText: (delta) => (streamed += delta),
    });
    assert.equal(streamed, 'x'.repeat(1024));
    assert.equal(result.message.content, streamed);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }
});

test('wire budget grows with actual tokens but stays bounded even for valid small events', async () => {
  const limits = streamLimits();
  const large = streamLimits(131_072);
  assert.ok(large.wireBytes > limits.wireBytes);
  assert.ok(large.eventBytes > limits.eventBytes);
  assert.ok(large.generationMs > limits.generationMs);
  assert.deepEqual(streamLimits(Infinity), limits);
  assert.ok(streamLimits(1_000_000).wireBytes <= 256 * 1024 * 1024);
  assert.ok(streamLimits(1_000_000).generationMs <= 6 * 60 * 60_000);
  const part = data({ metadata: 'private'.repeat(8192) });
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(part);
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  await assert.rejects(
    async () => {
      for await (const event of sse(response)) void event;
    },
    (error: any) => {
      const failure = providerFailureDiagnostic(error);
      assert.equal(failure.code, 'RESPONSE_SIZE');
      assert.equal(failure.stream?.eventCount, Math.floor(limits.wireBytes / part.length));
      assert.ok(!JSON.stringify(failure).includes('private'));
      return true;
    },
  );
  assert.equal(cancelled, true);
  assert.equal(response.body?.locked, false);
});

test('partial events use private, encrypted scratch space and release handles on every exit', async (t) => {
  const files: FileHandle[] = [];
  const open = fs.open;
  let written = 0;
  const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    assert.equal(args[1], 'wx+');
    assert.equal(args[2], 0o600);
    const file = await open(...args);
    files.push(file);
    const write = file.writeFile.bind(file);
    t.mock.method(file, 'writeFile', async (bytes: Buffer) => {
      assert.ok(!bytes.includes('private'));
      written += bytes.length;
      await write(bytes);
    });
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const value = 'private🌍'.repeat(125_000);
  const first = Buffer.from('event: delta\r\ndata: {"text":"' + value);
  for (const mode of ['success', 'syntax', 'truncated', 'oversized', 'abort'] as const) {
    const caller = new AbortController();
    let reads = 0;
    const response = new Response(
      new ReadableStream(
        {
          pull(c) {
            if (!reads++) return c.enqueue(first);
            if (mode === 'abort') return caller.abort();
            if (mode === 'oversized') c.enqueue(Buffer.alloc(streamLimits().eventBytes));
            if (mode === 'success') c.enqueue(Buffer.from('",\r\ndata: "end":true}\r\n\r\n'));
            if (mode === 'syntax') c.enqueue(Buffer.from('\n\n'));
            c.close();
          },
        },
        { highWaterMark: 0 },
      ),
    );
    const fetch = t.mock.method(globalThis, 'fetch', async () => response);
    const events = sse(await request(profile, profile.baseUrl, {}, caller.signal));
    const previous = files.length;
    if (mode === 'success') {
      assert.deepEqual((await events.next()).value, { text: value, end: true });
      assert.equal(files.at(-1)?.fd, -1);
      assert.equal((await events.next()).done, true);
    } else {
      const code = {
        syntax: 'INVALID_STREAM',
        truncated: 'TRUNCATED_STREAM',
        oversized: 'RESPONSE_SIZE',
        abort: 'CANCELLED',
      }[mode];
      await assert.rejects(events.next(), (error: any) => {
        assert.equal(providerFailureDiagnostic(error).code, code);
        assert.ok(!error.message.includes('private'));
        return true;
      });
    }
    assert.equal(files.length, previous + 1);
    assert.equal(files.at(-1)?.fd, -1);
    assert.equal(response.body?.locked, false);
    fetch.mock.restore();
  }
  assert.ok(written > first.length);
});

test('a live stream outlasts the connection timer and honours caller cancellation', async (t) => {
  const caller = new AbortController();
  let fetchSignal!: AbortSignal;
  let send!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      send = c;
      c.enqueue(data({ index: 0 }));
    },
  });
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    fetchSignal = init.signal!;
    return new Response(stream);
  });
  const response = await request({ ...profile, timeoutMs: 80 }, profile.baseUrl, {}, caller.signal);
  const events = sse(response, 1000);
  assert.deepEqual((await events.next()).value, { index: 0 });
  await delay(130);
  assert.equal(fetchSignal.aborted, false);
  send.enqueue(data({ index: 1 }));
  assert.deepEqual((await events.next()).value, { index: 1 });
  const pending = events.next();
  caller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fetchSignal.aborted, true);
  assert.equal(response.body?.locked, false);
});

test('ongoing progress passes 300s but cannot extend the hard generation deadline', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const p = { ...profile, timeoutMs: 300_000, maxOutputTokens: 512 };
  const max = streamLimits(p.maxOutputTokens).generationMs;
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(data({ ready: true }));
          },
        }),
      ),
  );
  const events = sse(await request(p, p.baseUrl, {}, new AbortController().signal));
  for (; now < max; now += 50_000) assert.deepEqual((await events.next()).value, { ready: true });
  assert.ok(now > p.timeoutMs);
  await assert.rejects(events.next(), { code: 'MODEL_TIMEOUT' });
});

test('JSON pings never reset idle time after the first event', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const events = sse(
    new Response(
      new ReadableStream(
        {
          start(c) {
            c.enqueue(data({ ready: true }));
          },
          pull(c) {
            now += 10;
            c.enqueue(data({ type: 'ping' }));
          },
        },
        { highWaterMark: 0 },
      ),
    ),
    50,
  );
  assert.deepEqual((await events.next()).value, { ready: true });
  await assert.rejects(
    events.next(),
    (error: any) => error.code === 'MODEL_STREAM_IDLE' && error.streamDiagnostic.eventCount === 1,
  );
});

test('provider setup frames reach adapters without buying extra time before generation', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const setup = [
    { choices: [{ delta: { role: 'assistant', content: '' } }] },
    { choices: [] },
    { prompt_progress: { processed: 1 } },
    { type: 'response.created' },
    { type: 'response.in_progress' },
    { type: 'response.output_text.delta', delta: '' },
    { type: 'message_start' },
    { type: 'content_block_start' },
    { candidates: [{ content: { parts: [{ text: '' }] } }] },
  ];
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.concat(setup.map(data))));
  const url = 'http://127.0.0.1/v1';
  const response = await request(
    { ...profile, timeoutMs: 1000 },
    url,
    {},
    new AbortController().signal,
  );
  const events = sse(response);
  for (const item of setup) {
    now += 100;
    assert.deepEqual((await events.next()).value, item);
  }
  now = 1001;
  await assert.rejects(
    events.next(),
    (error: any) =>
      error.code === 'MODEL_TIMEOUT' && error.streamDiagnostic.firstEventMs === undefined,
  );
});

test('scratch unlink failure closes the empty file and hides private paths', async (t) => {
  const open = fs.open,
    unlink = fs.unlink;
  let handle: FileHandle | undefined,
    attempts = 0;
  const opened = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    handle = await open(...args);
    return handle;
  });
  const removed = t.mock.method(fs, 'unlink', async (path: Parameters<typeof unlink>[0]) => {
    if (!attempts++) throw new Error('private-path');
    assert.equal(handle?.fd, -1);
    assert.equal((await fs.stat(path)).size, 0);
    await unlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    opened.mock.restore();
    removed.mock.restore();
    syncBuiltinESMExports();
  });
  const events = sse(new Response(Buffer.alloc(1024 * 1024, 65)));
  await assert.rejects(
    events.next(),
    (error: any) =>
      error.code === 'MODEL_STREAM_STORAGE' && !error.message.includes('private-path'),
  );
  assert.equal(attempts, 2);
  assert.equal(handle?.fd, -1);
});

test('a tight loop of tiny events has a finite count independent of the byte limit', async () => {
  const body = 'data: {}\n\n'.repeat(streamLimits().events + 1);
  assert.ok(body.length < streamLimits().eventBytes);
  await assert.rejects(sse(new Response(body)).next(), { code: 'RESPONSE_SIZE' });
});
