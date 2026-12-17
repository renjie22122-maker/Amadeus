import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Store } from '../server/storage/store.js';
import { inspectionRoutes } from '../server/http/inspection.js';
import type { Runtime } from '../server/core/runtime.js';
import { describeContext } from '../src/components/context-reading.js';
import { ContextUsage } from '../src/components/ContextUsage.js';

function fixture(t: TestContext) {
  const app = Fastify();
  const store = new Store(':memory:');
  t.after(async () => {
    await app.close();
    store.close();
  });
  const profile = {
    id: 'long',
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    transport: 'openai-chat',
    model: 'long-context',
    baseUrl: 'http://localhost:18084/v1',
  };
  const settings = {
    compactionRatio: 0.85,
    profiles: [profile, { ...profile, id: 'short', contextWindow: 131072 }],
  };
  const chat = { id: 'c', profileId: profile.id };
  const run = {
    id: 'r',
    conversationId: chat.id,
    profileId: profile.id,
    providerFingerprint: JSON.stringify([profile.transport, profile.baseUrl, profile.model]),
    createdAt: 1,
    updatedAt: 1,
    status: 'running',
    checkpoints: [{ role: 'user', content: 'question' }],
    lastContextMeasuredAt: 10,
    lastContextInputTokens: 1234,
  };
  const check = {
    id: run.id,
    profileId: profile.id,
    capacity: profile.contextWindow,
    checkedAt: 20,
    tokens: 1262424,
    method: 'estimated',
    required: true,
    softLimit: 98304,
    threshold: 891289,
  };
  store.put('conversation', chat);
  store.put('run', run);
  store.put('context-check', check);
  inspectionRoutes(app, {
    store,
    config: { get: () => settings, public: () => settings },
    registry: { modelSpecs: () => [] },
    context: async () => ({}),
  } as unknown as Runtime);
  async function read(suffix = 'context-meter') {
    const result = await app.inject({ url: '/api/conversations/c/' + suffix });
    assert.equal(result.statusCode, 200);
    return result.json();
  }
  return { store, chat, run, check, profile, read };
}

test('context meter separates an oversized compaction plan from model usage and reports its result', async (t) => {
  const { read, store, check, run } = fixture(t);
  const before = await read();
  assert.equal(before.phase, 'compacting');
  const label = describeContext(before, true);
  assert.equal(label.status, '压缩中');
  assert.equal(label.percent, null);
  assert.match(label.amount, /压缩前/);
  const snapshot = await read('context');
  assert.deepEqual(snapshot.meter, before);
  const markup = renderToStaticMarkup(createElement(ContextUsage, { data: snapshot, zh: true }));
  assert.match(markup, /正在压缩历史/);
  assert.doesNotMatch(markup, /120%|role="meter"/);
  assert.match(markup, /日常预算/);
  assert.match(markup, /模型窗口/);

  store.put('context-check', {
    ...check,
    checkedAt: 30,
    tokens: 78000,
    required: false,
    beforeTokens: check.tokens,
  });
  const after = await read();
  assert.equal(after.phase, 'ready');
  assert.equal(after.budget.tokens, 78000);
  assert.equal(after.beforeTokens, check.tokens);
  assert.equal(describeContext(after, true).status, '≈7%');
  store.put('run', { ...run, lastContextMeasuredAt: 40, lastContextInputTokens: 83000 });
  const measured = await read();
  assert.equal(measured.budget.method, 'measured');
  assert.equal(describeContext(measured, true).status, '8%');
  const latest = renderToStaticMarkup(
    createElement(ContextUsage, { data: await read('context'), zh: false }),
  );
  assert.match(latest, /Measured input/);
  assert.match(latest, /Working budget/);
  assert.match(latest, /role="meter"/);
});

test('an interrupted compaction cannot appear to be running or filling the model window', async (t) => {
  const { read, store, run } = fixture(t);
  store.put('run', { ...run, status: 'interrupted' });
  const result = await read();
  assert.equal(result.phase, 'unresolved');
  assert.equal(describeContext(result, false).percent, null);
});

test('keeping a warm prefix above the working budget does not imply a cache hit or window overflow', async (t) => {
  const { read, store, check } = fixture(t);
  store.put('context-check', {
    ...check,
    warm: true,
    required: false,
    tokens: 630000,
    method: 'calibrated',
  });
  const meter = await read();
  assert.equal(meter.phase, 'ready');
  assert.equal(describeContext(meter, true).status, '≈60%');
  const markup = renderToStaticMarkup(
    createElement(ContextUsage, { data: await read('context'), zh: true }),
  );
  assert.match(markup, /尝试复用缓存/);
  assert.match(markup, /校准估算/);
  assert.match(markup, /role="meter"/);
  assert.doesNotMatch(markup, /压缩中|待压缩|超出窗口/);
});

test('switching profile or changing the same model configuration does not rebase old inputs', async (t) => {
  const { read, store, chat, profile, run } = fixture(t);
  store.put('run', {
    ...run,
    status: 'completed',
    lastContextMeasuredAt: 40,
    lastContextInputTokens: 600000,
  });
  store.put('conversation', { ...chat, profileId: 'short' });
  const changed = await read();
  assert.equal(changed.phase, 'changed');
  assert.equal(changed.capacity, 131072);
  assert.equal(changed.budget, null);
  assert.equal(describeContext(changed, false).percent, null);
  const previous = await read('context?runId=r');
  assert.equal(previous.selectionChanged, true);
  assert.equal(previous.meter.budget.tokens, 600000);
  assert.equal(previous.meter.capacity, 1048576);
  store.put('conversation', chat);
  profile.contextWindow = 32768;
  assert.equal((await read()).phase, 'changed');
  profile.contextWindow = 1048576;
  profile.model = 'another';
  assert.equal((await read()).phase, 'changed');
});
