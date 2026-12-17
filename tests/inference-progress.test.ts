import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/storage/store.js';
import { completeModel } from '../server/core/model-session.js';
import { inferenceProgress } from '../server/core/inference-progress.js';
import { ChatProvider } from '../server/providers/openai-chat.js';
import type { ModelRequest } from '../server/providers/protocol.js';
import { llamaProgress, monitorLoad } from '../server/providers/llama-progress.js';
import type { Profile, Run } from '../shared/types.js';
import type { InferenceFrame, InferenceProgress } from '../shared/inference-progress.js';
import { InferenceFeed } from '../src/inference-feed.js';
import { InferenceStatus } from '../src/components/InferenceNotice.js';

const identity = { runId: 'r', conversationId: 'c', messageId: 'm' };
const prompt_progress = { total: 603000, cache: 600000, processed: 601000, time_ms: 2500 };
const timings = { prompt_ms: 7500, prompt_n: 3000, predicted_ms: 1000, predicted_n: 31 };
const stream =
  [
    { prompt_progress },
    { choices: [{ delta: { content: 'private answer' }, finish_reason: 'stop' }], timings },
    {
      usage: {
        prompt_tokens: 603000,
        completion_tokens: 31,
        prompt_tokens_details: { cached_tokens: 600000 },
      },
    },
  ]
    .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
    .join('') + 'data: [DONE]\n\n';
function request(baseUrl: string, onProgress: ModelRequest['onProgress']): ModelRequest {
  return {
    profile: {
      transport: 'openai-chat',
      reasoning: 'auto',
      reasoningFormat: 'none',
      efforts: ['auto'],
      baseUrl,
      apiKey: 'private-key',
      model: 'fixture',
      timeoutMs: 30000,
      maxOutputTokens: 512,
      prices: { input: null, output: null, cached: null },
    } as Profile,
    signal: new AbortController().signal,
    messages: [{ role: 'user', content: 'private prompt' }],
    tools: [],
    onText: () => {},
    onProgress,
  };
}

test('identified loopback llama emits timed phases and records only numeric timings', async (t) => {
  let probes = 0,
    calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/health')) {
      probes++;
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers, undefined);
      return new Response('{}', { headers: { server: 'llama.cpp' } });
    }
    assert.equal(init.method, 'POST');
    calls++;
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.return_progress, true);
    assert.equal(payload.timings_per_token, true);
    return new Response(stream);
  });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = {
    id: 'r',
    conversationId: 'c',
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 0,
    estimatedUsd: 0,
  } as Run;
  const frames: InferenceProgress[] = [];
  const input = request('http://127.0.0.1:19241/v1', (e) => frames.push(e));
  const result = await completeModel(store, () => new ChatProvider(), run, input);
  assert.equal(result.message.content, 'private answer');
  assert.equal(result.usage.cached, 600000);
  assert.deepEqual(
    frames.map((f) => f.phase),
    ['waiting', 'prefill', 'generating', 'done'],
  );
  assert.equal(frames[1].promptTokens, 1000);
  const row = store.db.prepare('SELECT data FROM ledger').get()!;
  const { timing } = JSON.parse(String(row.data));
  assert.equal(timing.promptMs, 7500);
  assert.equal(timing.promptTokens, 3000);
  assert.equal(timing.predictedMs, 1000);
  assert.equal(timing.predictedTokens, 31);
  assert(!JSON.stringify([frames, row]).includes('private'));
  await new ChatProvider().complete(input);
  assert.equal(probes, 1);
  assert.equal(calls, 2);
});

test('cloud, look-alike hosts, and unknown local servers keep the standard chat payload', async (t) => {
  let probes = 0,
    calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/health')) {
      probes++;
      assert.equal(url, 'http://[::1]:19241/health');
      return new Response('{}', { headers: { server: 'something-else' } });
    }
    calls++;
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.return_progress, undefined);
    assert.equal(payload.timings_per_token, undefined);
    return new Response(stream);
  });
  const seen: InferenceProgress[] = [];
  for (const url of [
    'https://api.example.net/v1',
    'https://localhost.example.net/v1',
    'http://[::1]:19241/v1',
  ]) {
    await new ChatProvider().complete(request(url, (x) => seen.push(x)));
  }
  assert.equal(probes, 1);
  assert.equal(calls, 3);
  assert.deepEqual(seen, []);
});

test('loading requires a matching model on this router and stops on cancellation', async (t) => {
  const req = request('http://127.0.0.1:19242/v1', () => {});
  const seen: InferenceProgress[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, req.profile.baseUrl + '/models');
    assert.equal(init.redirect, 'error');
    return Response.json(
      { data: [{ id: 'fixture', status: { value: 'loading' } }] },
      { headers: { server: 'llama.cpp' } },
    );
  });
  const stop = monitorLoad('http://127.0.0.1:19242', { ...req, onProgress: (x) => seen.push(x) });
  await new Promise((resolve) => setTimeout(resolve, 900));
  stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, [{ phase: 'loading' }]);
});

test('malformed frames are ignored, progress ETA uses only uncached tokens', () => {
  for (const change of [{ total: 0 }, { processed: 700000 }, { cache: 602000 }, { time_ms: NaN }]) {
    assert.equal(llamaProgress({ prompt_progress: { ...prompt_progress, ...change } }), undefined);
  }
  const data = { ...identity, ...llamaProgress({ prompt_progress })! };
  const markup = (frame: InferenceFrame) =>
    renderToStaticMarkup(createElement(InferenceStatus, { data: frame, zh: true }));
  const html = markup(data);
  assert.match(html, /33%/);
  assert.match(html, /400.0 tokens\/s/);
  assert.match(html, /0:05/);
  assert.match(html, /600,000/);
  assert.doesNotMatch(markup({ ...identity, phase: 'waiting' }), /预计|加载|tokens|progress/);
  assert.doesNotMatch(
    markup({ ...identity, phase: 'generating', charactersPerSecond: 12 }),
    /tokens/,
  );
});

test('transient feed handles superseded attempts and clears upon reconnect', () => {
  const feed = new InferenceFeed();
  const send = (frame: InferenceFrame) =>
    feed.receive({ data: JSON.stringify(frame) } as MessageEvent);
  send({ ...identity, phase: 'thinking' });
  send({ ...identity, messageId: 'replacement', phase: 'waiting' });
  send({ ...identity, phase: 'done' });
  assert.equal(feed.get('r')?.messageId, 'replacement');
  feed.clear();
  assert.equal(feed.get('r'), undefined);
});

test('SSE reconnect sees just the active snapshot, then completion without a durable progress event', async (t) => {
  const { createApp } = await import('../server/http/app.js');
  const directory = mkdtempSync(join(tmpdir(), 'amadeus-inference-'));
  const { app, runtime, store } = await createApp({ directory });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const boot = await fetch(url + '/api/bootstrap');
  const cookie = boot.headers.get('set-cookie')!.split(';')[0];
  await boot.text();
  runtime.bus.emit('inference', { ...identity, phase: 'waiting' });
  runtime.bus.emit('inference', { ...identity, phase: 'loading' });
  const res = await fetch(url + '/api/events', {
    headers: { cookie },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let received = '';
  async function readPhase(phase: string) {
    while (!received.includes('"phase":"' + phase + '"')) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      received += decoder.decode(value);
    }
  }
  await readPhase('loading');
  assert.equal(received.includes('"phase":"waiting"'), false);
  assert.ok(received.indexOf('event: ready') < received.indexOf('event: inference'));
  runtime.bus.emit('inference', { ...identity, phase: 'done' });
  await readPhase('done');
  assert.deepEqual(store.eventsForRun('r', ['inference']), []);
});

test('a rejected extension does not replay the model request and always ends progress', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/health')) return new Response('{}', { headers: { server: 'llama.cpp' } });
    calls++;
    if (JSON.parse(String(init.body)).return_progress)
      return Response.json({ message: 'Unsupported option return_progress' }, { status: 400 });
    return new Response(stream);
  });
  const run = {
    id: 'r',
    conversationId: 'c',
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 0,
    estimatedUsd: 0,
  } as Run;
  const frames: InferenceProgress[] = [];
  await assert.rejects(
    completeModel(
      store,
      () => new ChatProvider(),
      run,
      request('http://127.0.0.1:19245/v1', (x) => frames.push(x)),
    ),
    (error: any) => error.code === 'MODEL_HTTP_400',
  );
  assert.equal(calls, 1);
  assert.deepEqual(
    frames.map((x) => x.phase),
    ['waiting', 'done'],
  );
  const next = await new ChatProvider().complete(request('http://127.0.0.1:19245/v1', () => {}));
  assert.equal(next.message.content, 'private answer');
  assert.equal(calls, 2);
});

test('character rates exclude first burst and emissions are throttled', () => {
  let time = 100;
  const frames: InferenceProgress[] = [];
  const progress = inferenceProgress(
    (x) => frames.push(x),
    () => time,
  );
  progress.text('first burst');
  for (let i = 0; i < 9; i++) {
    time += 50;
    progress.text('a');
  }
  time += 50;
  progress.text('😊');
  assert.equal(frames.length, 2);
  assert.equal(frames[1].charactersPerSecond, 20);
  progress.report({ phase: 'done' });
  progress.text('late');
  assert.equal(frames.at(-1)?.phase, 'done');
});
