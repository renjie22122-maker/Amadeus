import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { PendingInput, Run } from '../shared/types.js';
import { Inputs } from '../server/services/approvals.js';
import { followupDecision, restrictionKeys } from '../server/services/deferred-followup.js';
import { Store } from '../server/storage/store.js';

const target = {
  command: 'python prepare.py --replace',
  cwd: 'C:\\Demo',
  backend: 'approval-host',
};
const inventory = { ...target, command: 'python -X utf8 -c "import os; print(os.listdir())"' };
const skipped = { ...target, command: 'python prepare.py --archive' };
const keys = (payload: Record<string, unknown>) => restrictionKeys('approval', payload);

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    store.close();
  });
  const run: Run = {
    id: 'next',
    conversationId: 'chat',
    profileId: 'model',
    status: 'running',
    reasoning: 'auto',
    parentRunId: null,
    depth: 0,
    createdAt: 1,
    updatedAt: 1,
    error: null,
    checkpoints: [],
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 0,
    estimatedUsd: null,
    maxSteps: 0,
  };
  store.put('conversation', { id: run.conversationId, permission: 'auto', continuousReview: true });
  store.put('run', run);
  const scope = { id: run.id, conversationId: 'chat', sourceRunId: 'prior' };
  store.put('deferred-followup', { ...scope, review: keys(target), skipped: keys(skipped) });
  const decisions: string[] = [];
  const inputs = new Inputs(store, async (_r, p) => {
    decisions.push(p.command);
    return { decision: p.command === inventory.command ? 'allow' : 'ask', reason: 'mock decision' };
  });
  return { store, run, scope, inputs, decisions, signal: controller.signal };
}

test('independent inventory goes to auto review, unknown steps and questions defer, only selected operation waits', async (t) => {
  const { store, run, inputs, decisions, signal } = fixture(t);
  assert.match(await inputs.request(run, 'approval', inventory, signal), /automatic reviewer/);
  const unrelated = { ...target, command: 'python prepare.py --validate' };
  await assert.rejects(inputs.request(run, 'approval', unrelated, signal), {
    code: 'REVIEW_DEFERRED',
  });
  await assert.rejects(inputs.request(run, 'question', { question: 'Optional title?' }, signal), {
    code: 'REVIEW_DEFERRED',
  });
  await assert.rejects(
    inputs.request(run, 'approval', { ...skipped, reason: 'new description' }, signal),
    { code: 'APPROVAL_DENIED' },
  );
  assert.equal(store.pendingInputs().length, 0);
  assert.equal(store.runHeader(run.id).status, 'running');
  const waiting = inputs.request(
    run,
    'approval',
    {
      ...target,
      cwd: 'c:/demo/.',
      reason: 'different',
      timeout: 45,
      background: true,
    },
    signal,
    { id: 'fresh' },
  );
  const item = store.get<PendingInput>('input', 'fresh');
  assert.equal(item.status, 'pending');
  assert.equal(store.runHeader(run.id).status, 'waiting_approval');
  assert.equal(item.payload.followupReview, true);
  assert.equal(item.payload.forceManual, true);
  assert.equal(item.payload.repeatableBinding, undefined);
  assert.equal(item.payload.autoReview, undefined);
  assert.throws(() => inputs.answer(item.id, 'remember', true, true));
  inputs.answer(item.id, 'only now', true);
  assert.equal(await waiting, 'only now');
  assert.equal(store.runHeader(run.id).status, 'running');
  assert.deepEqual(decisions, [inventory.command, unrelated.command]);
});

test('restrictions survive delegation, batch splitting and wording changes but never leak into a new run', (t) => {
  const { store, run, scope } = fixture(t);
  const child = { ...run, id: 'child', parentRunId: run.id };
  const batch = { action: 'file-write', fileChanges: [{ path: '@0/a.txt' }, { path: '@0/b.txt' }] };
  const document = { backend: 'document-parser', command: 'Parse document', path: '@0/a.pdf' };
  const media = {
    backend: 'media-service',
    repeatable: { kind: 'media-generation', serviceId: 'a' },
    request: { text: 'one', count: 2 },
  };
  store.put('deferred-followup', {
    ...scope,
    review: [...keys(batch), ...keys(media), ...keys(target), ...keys(document)],
    skipped: keys(target),
  });
  const decision = (p: Record<string, unknown>) => followupDecision(store, child, 'approval', p);
  assert.equal(decision(target), 'skip');
  assert.equal(decision({ action: 'file-write', path: '@0/./b.txt' }), 'review');
  assert.equal(decision({ action: 'file-write', path: '@1/b.txt' }), undefined);
  assert.equal(decision({ ...document, path: 'a.pdf' }), 'review');
  assert.equal(decision({ ...document, path: 'b.pdf' }), undefined);
  assert.equal(decision({ ...media, request: { count: 2, text: 'one' } }), 'review');
  assert.equal(decision({ ...media, request: { count: 2, text: 'two' } }), undefined);
  assert.equal(followupDecision(store, { ...run, id: 'other' }, 'approval', target), undefined);
});

test('legacy run-wide flag uses the verified host receipt and keeps the restriction if evidence is lost', (t) => {
  const { store, run, scope } = fixture(t);
  store.put('deferred-followup', { ...scope, manual: true, skipped: [] });
  const decision = (p: Record<string, unknown>) => followupDecision(store, run, 'approval', p);
  assert.equal(decision(inventory), 'review');
  const held = {
    id: 'selected',
    kind: 'approval',
    conversationId: 'chat',
    runId: scope.sourceRunId,
    status: 'deferred',
    payload: target,
    answer: null,
  };
  store.put('input', held);
  store.event('chat', run.id, 'input.followup', {
    sourceRunId: scope.sourceRunId,
    manual: true,
    decisions: [{ inputId: held.id, action: 'review' }],
  });
  assert.equal(decision(inventory), undefined);
  assert.equal(decision(target), 'review');
  store.put('input', { ...held, conversationId: 'other' });
  assert.equal(decision(inventory), 'review');
});
