import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { canRememberApproval } from '../shared/approval-grants.js';
import type { Settings } from '../shared/types.js';
import { Inputs } from '../server/services/approvals.js';
import { restrictionKeys } from '../server/services/deferred-followup.js';
import { Store } from '../server/storage/store.js';

const host = { command: 'cd', backend: 'approval-host', cwd: '/fixture' };

function fixture(t: TestContext, continuousReview = false) {
  const store = new Store(':memory:');
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    store.close();
  });
  store.put('conversation', { id: 'chat', permission: 'auto', continuousReview });
  store.put('run', { id: 'r', conversationId: 'chat', status: 'running' });
  const run = store.runHeader('r');
  const state = {
    policy: 'configured' as Settings['hostCommandPolicy'],
    reviews: 0,
    onReview: () => {},
  };
  const inputs = new Inputs(
    store,
    async () => {
      state.reviews++;
      state.onReview();
      return { decision: 'allow', reason: 'simulated' };
    },
    () => state.policy,
  );
  const request = (payload: Record<string, unknown> = host, background = false) =>
    inputs.request(run, 'approval', payload, abort.signal, { background });
  return { store, inputs, request, state };
}

test('manual host policy suppresses a matching stored grant and built-in automatic review', async (t) => {
  const { store, inputs, request, state } = fixture(t);
  inputs.grants.create('chat', { ...host, repeatableBinding: inputs.grants.binding('chat') });
  assert.match(await request(), /remembered scope/);
  state.policy = 'manual';
  for (const detached of [false, true]) {
    const pending = request(host, detached);
    const [card] = store.pendingInputs();
    assert.equal(card.payload.forceManual, true);
    assert.equal(card.payload.repeatableBinding, undefined);
    assert.equal(canRememberApproval(card.payload), false);
    assert.equal(store.runHeader('r').status, detached ? 'running' : 'waiting_approval');
    assert.throws(() => inputs.answer(card.id, 'never reusable', true, true), {
      code: 'APPROVAL_SCOPE',
    });
    inputs.answer(card.id, 'approved once', true);
    assert.equal(await pending, 'approved once');
  }
  assert.equal(inputs.grants.list('chat')[0].remaining, 99);
  assert.equal(state.reviews, 0);
});

test('human-only commands defer once when unattended, and an explicit re-review gets a fresh waiter', async (t) => {
  const { store, inputs, request, state } = fixture(t, true);
  state.policy = 'manual';
  for (const detached of [false, true]) {
    await assert.rejects(request(host, detached), { code: 'REVIEW_DEFERRED' });
  }
  const held = store.eventsForRun('r', ['input.deferred']);
  assert.equal(held.length, 1);
  assert.equal(held[0].data.executionStarted, false);
  assert.equal(store.pendingInputs().length, 0);
  assert.equal(store.runHeader('r').status, 'running');
  assert.throws(() => inputs.answer(held[0].data.id, 'stale', true), { code: 'STALE_INPUT' });
  store.put('deferred-followup', {
    id: 'r',
    conversationId: 'chat',
    sourceRunId: 'previous',
    review: restrictionKeys('approval', host),
    skipped: [],
  });
  const pending = request();
  const [fresh] = store.pendingInputs();
  assert.notEqual(fresh.id, held[0].data.id);
  assert.equal(fresh.payload.followupReview, true);
  inputs.answer(fresh.id, 'denied', false);
  await assert.rejects(pending, { code: 'APPROVAL_DENIED' });
  assert.equal(state.reviews, 0);
});

test('deny blocks host commands without affecting separate file or container review', async (t) => {
  const { store, request, state } = fixture(t);
  state.policy = 'deny';
  await assert.rejects(request(), { code: 'HOST_EXECUTION_DISABLED' });
  assert.equal(store.pendingInputs().length, 0);
  assert.equal(state.reviews, 0);
  assert.match(await request({ ...host, backend: 'docker' }), /automatic reviewer/);
  assert.match(await request({ action: 'file-write', path: 'fixture' }), /automatic reviewer/);
  assert.equal(state.reviews, 2);
});

test('a changed host policy rejects stale model decisions, requests and pending approvals', async (t) => {
  const { store, inputs, request, state } = fixture(t);
  state.onReview = () => {
    state.policy = 'manual';
  };
  await assert.rejects(request(), { code: 'EXECUTION_CHANGED' });
  await assert.rejects(request({ ...host, policy: { hostCommandPolicy: 'configured' } }), {
    code: 'EXECUTION_CHANGED',
  });
  const pending = request();
  const [card] = store.pendingInputs();
  state.policy = 'deny';
  assert.throws(() => inputs.answer(card.id, 'stale', true), { code: 'HOST_EXECUTION_DISABLED' });
  await assert.rejects(pending, { code: 'HOST_EXECUTION_DISABLED' });
  assert.equal(store.pendingInputs().length, 0);
  assert.equal(store.runHeader('r').status, 'running');
  assert.equal(store.eventsForRun('r', ['input.answered']).length, 0);
  assert.equal(inputs.grants.list('chat').length, 0);
});
