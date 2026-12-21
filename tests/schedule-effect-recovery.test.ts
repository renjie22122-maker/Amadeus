import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { reconcileReceipts } from '../server/services/recovery.js';
import { Store } from '../server/storage/store.js';

const refusal =
  'Tool error: [SCHEDULE_LIMIT] Job completion wakes require a bounded recurring local same-chat schedule.';
const create = 'schedule_followup';
const update = 'update_scheduled_followup';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (const id of ['first', 'second'])
    store.put('run', { id, conversationId: 'c', status: 'interrupted' });
  const effect = (tool = create) => store.beginEffect('first', tool, { continueBatches: true });
  const reject = (id: string, tool = create, reason = refusal) =>
    store.event('c', 'first', 'effect.unknown', { effectId: id, tool, reason });
  return { store, effect, reject };
}

test('legacy schedule rejections settle once with a host reference and never mutate scheduled work', (t) => {
  const { store, effect, reject } = fixture(t);
  const existing = { id: 'saved', conversationId: 'c', enabled: true, status: 'waiting' };
  store.put('scheduled-work', existing);
  const a = effect();
  const b = effect(update);
  const host = [reject(a), reject(b, update)];
  assert.deepEqual(new Set(reconcileReceipts(store, 'c')), new Set([a, b]));
  assert.deepEqual(reconcileReceipts(store, 'c'), []);
  assert.deepEqual(store.list('scheduled-work'), [existing]);
  const events = store.eventsForRun('first', ['effect.reconciled']);
  assert.equal(events.length, 2);
  for (const source of host) {
    const receipt = events.find((event) => event.data.effectId === source.data.effectId)!;
    assert.equal(receipt.data.sourceEventId, source.id);
    assert.equal(receipt.data.protocol, 'schedule-preflight');
    assert.equal(receipt.data.executionStarted, false);
    assert.equal(receipt.data.replayed, false);
  }
});

test('empty schedules, model reports and unbound, ambiguous or approximate failures are insufficient', (t) => {
  const { store, effect, reject } = fixture(t);
  const missing = effect();
  store.event('c', 'first', 'assistant.message', { final: true, text: refusal });
  store.event('c', 'first', 'tool.completed', {
    name: create,
    output: refusal,
    outcome: { effectId: missing, status: 'unknown' },
  });
  const mismatched = { tool: create, reason: refusal };
  store.event('c', 'second', 'effect.unknown', { ...mismatched, effectId: effect() });
  store.event('other', 'first', 'effect.unknown', { ...mismatched, effectId: effect() });
  store.event('c', 'first', 'effect.unknown', { effectId: effect(), reason: refusal });
  reject(effect(), update);
  reject(effect(update), create);
  reject(effect('delete_scheduled_followup'), 'delete_scheduled_followup');
  reject(effect(), create, refusal + ' Additional failure.');
  reject(effect(), create, 'Tool error: [SCHEDULE_LIMIT] Unexpected error after storage.');
  const duplicate = effect();
  reject(duplicate);
  reject(duplicate, create, 'Unknown result');
  const before = store.unknownEffects('c');
  assert.deepEqual(store.list('scheduled-work'), []);
  assert.deepEqual(reconcileReceipts(store, 'c'), []);
  assert.deepEqual(store.unknownEffects('c'), before);
  assert.deepEqual(store.eventsForRun('first', ['effect.reconciled']), []);
});

test('legacy recovery preserves completed and manually reviewed results', (t) => {
  const { store, effect, reject } = fixture(t);
  const completed = effect();
  const reviewed = effect();
  reject(completed);
  reject(reviewed);
  store.endEffect(completed, 'saved schedule');
  store.resolveEffect(reviewed, 'existing decision');
  const results = () => store.db.prepare('SELECT id,state,result FROM effects ORDER BY id').all();
  const before = results();
  assert.deepEqual(reconcileReceipts(store, 'c'), []);
  assert.deepEqual(results(), before);
  assert.deepEqual(store.eventsForRun('first', ['effect.reconciled']), []);
});
