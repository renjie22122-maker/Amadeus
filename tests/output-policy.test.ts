import test from 'node:test';
import assert from 'node:assert/strict';
import { outputCeiling } from '../shared/output-budget.js';
import { profileSchema } from '../server/services/settings.js';
import { outputProfile, recordGenerationRate, repairEffort } from '../server/core/output-policy.js';
import { OutputContinuation, mergeAnswer } from '../server/core/output-continuation.js';
import { Store } from '../server/storage/store.js';
import { AppError } from '../server/foundation/errors.js';
import type { Profile, Run } from '../shared/types.js';

const p = profileSchema.parse({
  id: 'p',
  name: 'Chat',
  transport: 'openai-chat',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com/v1',
  contextWindow: 1048576,
  maxOutputTokens: 131072,
  timeoutMs: 300000,
});
const run = () =>
  ({
    id: 'r',
    conversationId: 'c',
    profileId: 'p',
    createdAt: 1,
    updatedAt: 1,
    status: 'running',
    checkpoints: [],
  }) as unknown as Run;

test('adaptive, maximum and fixed outputs enforce independent capabilities and context reserves', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const r = run();
  const tokens = (profile: Profile, extend = 0) =>
    outputProfile(store, r, profile, [], 'none', extend).maxOutputTokens;
  assert.equal(p.outputStrategy, 'adaptive');
  assert.equal(tokens(p), 32768);
  assert.equal(tokens(p, 1), 65536);
  assert.equal(tokens({ ...p, reasoning: 'max' }), 262144);
  assert.equal(tokens({ ...p, outputStrategy: 'maximum', outputLimit: 899999 }), 393216);
  assert.equal(tokens({ ...p, outputStrategy: 'custom' }, 2), 131072);
  assert.equal(tokens({ ...p, outputStrategy: 'custom', outputLimit: 5000 }), 5000);
  assert.equal(tokens({ ...p, baseUrl: 'https://example.org', outputStrategy: 'maximum' }), 131072);
  assert.equal(profileSchema.safeParse({ ...p, outputLimit: 0 }).success, false);
  assert.equal(profileSchema.safeParse({ ...p, outputStrategy: 'unlimited' }).success, false);
  const q = {
    ...p,
    baseUrl: 'http://localhost:18084/v1',
    model: 'Qwen4-35B-A3B-1M',
    maxOutputTokens: 8192,
  };
  assert.equal(outputCeiling(q), 65536);
  assert.equal(tokens(q), 8192);
  assert.equal(tokens({ ...q, reasoning: 'high' }), 32768);
  assert.equal(tokens({ ...q, reasoning: 'max' }), 65536);
  assert.equal(tokens({ ...q, outputStrategy: 'custom' }), 8192);
  assert.equal(tokens({ ...q, outputStrategy: 'maximum', outputLimit: 100000 }), 100000);
  recordGenerationRate(store, q, 256, 64000);
  assert.equal(tokens(q), 4096);
  assert.equal(tokens(q, 1), 8192);
  assert.equal(tokens({ ...q, outputStrategy: 'maximum' }), 65536);
  r.checkpoints = [{ role: 'user', content: '中'.repeat(7000) }];
  for (const transport of ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const) {
    const limit = tokens({
      ...p,
      baseUrl: 'https://example.org',
      transport,
      contextWindow: 16384,
      outputStrategy: 'maximum',
    });
    assert.ok(limit > 2048 && limit < 16384 - 7000);
    assert.equal(r.outputBudget?.tokens, limit);
  }
});

test('empty output recovery only reduces automatic effort to a supported level', () => {
  const q: Profile = {
    ...p,
    reasoningFormat: 'qwen4',
    reasoning: 'high',
    efforts: ['auto', 'none', 'low', 'high', 'max'],
  };
  assert.equal(repairEffort(q, true, 0), q);
  assert.equal(repairEffort(q, false, 2), q);
  assert.equal(repairEffort(q, true, 1).reasoning, 'low');
  assert.equal(repairEffort(q, true, 2).reasoning, 'none');
  assert.equal(repairEffort({ ...q, efforts: ['high'] }, true, 2).reasoning, 'high');
  assert.equal(q.reasoning, 'high');
});

test('an interrupted draft is retained once after restart without becoming a final answer or user input', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('run', run());
  const draft = new OutputContinuation(store, 'r', 'c');
  const err = Object.assign(new AppError('MODEL_INCOMPLETE', 'limit'), {
    finishReason: 'length',
    pendingToolCalls: 0,
  });
  assert.ok(draft.accept(err, 'Visible draft', 'm'));
  assert.equal(store.list('output-draft').length, 1);
  store.recover();
  store.recover();
  assert.equal(store.runHeader('r').status, 'interrupted');
  assert.equal(store.list('output-draft').length, 0);
  assert.deepEqual(
    store.eventsForRun('r', ['assistant.message', 'user.message']).map((e) => e.data),
    [{ messageId: 'm', text: 'Visible draft', incomplete: true, final: false }],
  );
});

test('answer stitching preserves literal whitespace and only discards substantial exact overlap', () => {
  assert.equal(mergeAnswer('First paragraph\n\n', '   second'), 'First paragraph\n\n   second');
  assert.equal(
    mergeAnswer('第一段，下一段的前半部分', '下一段的前半部分接后半部分'),
    '第一段，下一段的前半部分接后半部分',
  );
  assert.throws(() => mergeAnswer('unchanged', 'unchanged'), /progress/);
});
