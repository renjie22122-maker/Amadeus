import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import type { Run } from '../shared/types.js';
import { Store } from '../server/storage/store.js';
import type { BoardTask } from '../server/services/task-board.js';
import { PlanOwnerWait } from '../server/core/plan-owner-wait.js';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const bus = new EventEmitter();
  store.onEvent = (e) => bus.emit('event', e);
  const controller = new AbortController();
  const lead = {
    id: 'lead',
    conversationId: 'main',
    status: 'running',
    createdAt: 1,
    checkpoints: [],
  } as unknown as Run;
  const peer = { ...lead, id: 'agent', conversationId: 'sub', parentRunId: lead.id, depth: 1 };
  store.put('run', lead);
  store.put('run', peer);
  const team = {
    id: lead.id,
    members: [lead.id, peer.id],
    closed: {},
    roles: { coordinator: lead.id },
  };
  store.put('team-space', team);
  let revision = 0;
  const update = (patch: Partial<BoardTask> = {}) => {
    store.put('task-board', {
      id: lead.id,
      revision: ++revision,
      tasks: [{ id: 'work', owner: peer.id, status: 'running', dependsOn: [], ...patch }],
    });
    store.event(lead.conversationId, lead.id, 'plan.updated', { revision });
  };
  update();
  let pumps = 0;
  const wait = new PlanOwnerWait(store, bus, () => {
    pumps++;
  });
  const start = (run: Run = lead) => wait.beforeFinal(run, controller.signal);
  const clean = () => {
    assert.equal(store.runHeader(lead.id).status, 'running');
    assert.equal(bus.listenerCount('event'), 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(store.eventsForRun(lead.id, ['tool.started', 'model.started']).length, 0);
  };
  return { store, bus, controller, lead, peer, team, start, clean, update, pumps: () => pumps };
}

test('the lead releases a slot while a live assignment and its direct verification finish', async (t) => {
  const f = fixture(t);
  const pending = f.start();
  assert.equal(f.store.runHeader(f.lead.id).status, 'waiting_children');
  assert.equal(f.pumps(), 1);
  f.store.event('other', 'else', 'user.message', {});
  f.update({ note: 'partial' });
  f.update({ status: 'done', artifacts: ['report.md'] });
  assert.equal(f.bus.listenerCount('event'), 1);
  f.update({
    status: 'done',
    artifacts: ['report.md'],
    verification: { status: 'checked' } as BoardTask['verification'],
  });
  assert.equal(await pending, true);
  assert.equal(await f.start(), false);
  f.clean();
});

test('idle, blocked, queued, disjoint and waiting peers never hold the lead', async (t) => {
  const f = fixture(t);
  for (const status of [
    'queued',
    'interrupted',
    'completed',
    'waiting_children',
    'waiting_user',
    'waiting_approval',
    'failed',
  ]) {
    f.store.put('run', { ...f.peer, status });
    assert.equal(await f.start(), false);
  }
  f.store.put('run', { ...f.peer, parentRunId: null });
  assert.equal(await f.start(), false);
  f.store.put('run', f.peer);
  for (const kind of ['team-worker-ready', 'team-worker-idle']) {
    f.store.put(kind, { id: f.peer.id });
    assert.equal(await f.start(), false);
    f.store.remove(kind, f.peer.id);
  }
  for (const patch of [
    { owner: f.lead.id },
    { owner: null },
    { status: 'pending' },
    { status: 'blocked' },
    { status: 'done' },
    { status: 'done', requireIndependent: true },
  ] as Partial<BoardTask>[]) {
    f.update(patch);
    assert.equal(await f.start(), false);
  }
  f.update();
  assert.equal(await f.start(f.peer), false);
  assert.equal(await f.start({ ...f.lead, recoveryOnly: true }), false);
  f.store.put('team-space', { ...f.team, closed: { [f.peer.id]: 'withdrawn' } });
  assert.equal(await f.start(), false);
  f.store.put('team-space', { ...f.team, roles: { coordinator: f.peer.id } });
  assert.equal(await f.start(), false);
  assert.equal(f.pumps(), 0);
  f.clean();
});

test('an owner entering a wait or failing releases the lead without waiting for a final result', async (t) => {
  const f = fixture(t);
  for (const status of ['waiting_children', 'waiting_approval', 'interrupted'] as const) {
    f.store.put('run', f.peer);
    const pending = f.start();
    f.store.transition(f.peer.id, status);
    assert.equal(await pending, true);
    f.clean();
  }
});

test('user and team input interrupt a wait, including in the subscription gap; abort cleans up', async (t) => {
  const f = fixture(t);
  for (const type of ['user.message', 'team.message.received']) {
    const pending = f.start();
    f.store.event(f.lead.conversationId, f.lead.id, type, {});
    assert.equal(await pending, true);
    f.clean();
  }
  const gate = new PlanOwnerWait(f.store, f.bus, () =>
    f.store.put('user-inbox', { id: 'changed', runId: f.lead.id, state: 'pending' }),
  );
  assert.equal(await gate.beforeFinal(f.lead, f.controller.signal), true);
  f.clean();
  f.store.remove('user-inbox', 'changed');
  const pending = f.start();
  f.controller.abort(Error('deadline'));
  await assert.rejects(pending, /deadline/);
  f.clean();
});

test('the same assignment cannot renew a bounded wait via notes, input or a fresh closing draft', async (t) => {
  const f = fixture(t);
  const pending = f.start();
  const until = f.store.eventsForRun(f.lead.id, ['plan.owner-wait'])[0].data.until;
  const tick = (ms: number) => {
    while (ms > 0) {
      const step = Math.min(5000, ms);
      t.mock.timers.tick(step);
      ms -= step;
    }
  };
  tick(until - Date.now() - 1000);
  f.store.event(f.lead.conversationId, f.lead.id, 'team.message.received', {});
  assert.equal(await pending, true);
  const retry = f.start();
  f.update({ note: 'another note' });
  tick(1000);
  assert.equal(await retry, false);
  assert.equal(await f.start(), false);
  assert.equal(f.pumps(), 2);
  f.clean();
});
