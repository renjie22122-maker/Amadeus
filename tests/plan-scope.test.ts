import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { TaskBoard } from '../server/services/task-board.js';
import { scopeWindow } from '../server/services/plan-scope.js';
import { Store } from '../server/storage/store.js';
import { PlanDelivery } from '../server/core/plan-delivery.js';
import { planFocus } from '../server/core/plan-focus.js';
import { finalizeRun } from '../server/core/finalization.js';
import { deliveryEvidence } from '../server/services/delivery-evidence.js';
import { FileScope } from '../server/services/paths.js';
import type { Run } from '../shared/types.js';

const item = (id: string, dependsOn: string[] = []) => ({
  id,
  title: id,
  dependsOn,
  acceptance: 'Validate ' + id,
});
const oldIds = ['legacy', 'old-check', 'archive'];
const fresh = [
  item('interactive', ['spec']),
  { ...item('new-check', ['interactive']), kind: 'verify' as const },
  item('release', ['new-check']),
];
const instruction = '用交互式仪表盘交付，而不是旧的静态表格。';
function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = {
    id: 'lead',
    conversationId: 'chat',
    parentRunId: null,
    depth: 0,
    status: 'running',
    checkpoints: [],
    createdAt: 1,
  } as unknown as Run;
  store.put('conversation', { id: 'chat', permission: 'auto' });
  store.put('run', run);
  const api = new TaskBoard(store);
  const board = () => api.get(run);
  const steer = (text = instruction, origin = 'user', delivered = true) => {
    const e = store.event('chat', run.id, 'user.message', { text, origin, steering: true });
    store.put('user-inbox', {
      id: String(e.id),
      runId: run.id,
      conversationId: 'chat',
      state: delivered ? 'delivered' : 'pending',
      deliveredRunId: delivered ? run.id : undefined,
      content: text,
    });
    return {
      userEventId: e.id,
      quote: text,
      reason: 'Replaced by interactive output',
      taskIds: oldIds,
      replacementIds: fresh.map((t) => t.id),
    };
  };
  const done = (id: string) => {
    const e = store.event('chat', run.id, 'tool.completed', {
      name: 'read_file',
      output: 'observed',
      verification: { passed: true },
    });
    api.update(run, id, board().revision, 'done', [e.id], 'Checked files');
  };
  api.create(
    run,
    [
      item('spec'),
      { ...item('legacy', ['spec']), artifacts: ['legacy.csv'] },
      { ...item('old-check', ['legacy']), kind: 'verify' },
      item('archive', ['old-check']),
    ],
    0,
  );
  done('spec');
  done('legacy');
  return { api, board, store, run, steer, done };
}

test('late scope correction closes just the superseded branch without faking a check or dropping live work', async (t) => {
  const { api, board, store, run, steer, done } = fixture(t);
  const original = board();
  const change = steer();
  api.extend(run, fresh, original.revision);
  for (const task of fresh) done(task.id);
  const files = new FileScope([]);
  await assert.rejects(finalizeRun(store, run, files), { code: 'PLAN_INCOMPLETE' });
  assert.deepEqual(scopeWindow(store, run, board())?.previous, oldIds);
  const delivery = new PlanDelivery(store);
  assert.equal(delivery.reconcileScope(run), true);
  assert.match(run.checkpoints.at(-1)!.content, /extend_plan/);
  assert.equal(delivery.reconcileScope(run), false);
  const current = api.extend(run, [], board().revision, change);
  assert.deepEqual(
    current.superseded?.map((s) => s.task),
    original.tasks.slice(1),
  );
  assert.deepEqual(
    current.tasks.map((t) => t.id),
    ['spec', 'interactive', 'new-check', 'release'],
  );
  assert.equal(current.superseded?.[0].task.verification, undefined);
  assert.deepEqual(
    store.get<any>('compiled-plan', run.id).tasks.map((t: any) => t.id),
    current.tasks.map((t) => t.id),
  );
  assert.equal(JSON.parse(planFocus(store, run, current)).next, null);
  assert.equal(scopeWindow(store, run, current), undefined);
  assert.deepEqual(store.eventsForRun(run.id, ['plan.updated']).at(-1)!.data.replaced, oldIds);
  assert.throws(() => api.extend(run, [item('legacy')], current.revision), { code: 'TASK_EXISTS' });
  assert.equal(await finalizeRun(store, run, files), 'completed');
  assert.equal(store.eventsForRun(run.id, ['tool.started']).length, 0);
});
test('atomic replacement preserves the active frontier and cannot be submitted as proof', (t) => {
  const { api, board, store, run, steer } = fixture(t);
  const r = api.extend(
    run,
    fresh,
    board().revision,
    steer('Replace the spreadsheet with an interactive report.'),
  );
  assert.deepEqual(
    deliveryEvidence(store, run).blockers.tasks,
    fresh.map((t) => t.id),
  );
  assert.equal(JSON.parse(planFocus(store, run, r)).next, 'interactive');
  const fake = store.event('chat', run.id, 'tool.completed', { name: 'extend_plan', output: 'ok' });
  assert.throws(() => api.update(run, 'interactive', r.revision, 'done', [fake.id], ''), {
    code: 'TASK_EVIDENCE',
  });
});
test('questions, negations, additions, pending or superseded instructions and tool claims never remove work', (t) => {
  const { api, board, run, steer } = fixture(t);
  const prior = board();
  const deny = (change: ReturnType<typeof steer>) =>
    assert.throws(() => api.extend(run, fresh, prior.revision, change), {
      code: 'PLAN_SCOPE_SOURCE',
    });
  for (const text of [
    '顺便增加交互仪表盘',
    '是否改为交互报告？',
    '不是让你改成网页，继续原方案',
    '不要把图片换成网页',
    'Do not replace the old format',
    'What if we switch to another format?',
  ])
    deny(steer(text));
  deny(steer(instruction, 'automation'));
  deny({ ...steer(), quote: '而不是旧的静态表格' });
  const stale = steer();
  steer('Keep both outputs');
  deny(stale);
  deny(steer(instruction, 'user', false));
  assert.deepEqual(board(), prior);
});
test('same revision, closed dependency sets and current checks are mandatory, failed replacements roll back', (t) => {
  const { api, board, run, steer, store } = fixture(t);
  const prior = board(),
    change = steer();
  const priorCompiled = store.get('compiled-plan', run.id);
  assert.throws(() => api.extend(run, fresh, prior.revision - 1, change), { code: 'PLAN_CHANGED' });
  assert.throws(() => api.extend(run, fresh, prior.revision, { ...change, taskIds: ['legacy'] }), {
    code: 'PLAN_DEPENDENCY',
  });
  assert.throws(
    () => api.extend(run, fresh, prior.revision, { ...change, replacementIds: ['interactive'] }),
    { code: 'PLAN_SCOPE_CHECKS' },
  );
  assert.throws(
    () => api.extend(run, fresh, prior.revision, { ...change, taskIds: ['spec', ...oldIds] }),
    { code: 'PLAN_DEPENDENCY' },
  );
  assert.throws(() => api.extend(run, [], prior.revision, change), { code: 'PLAN_SCOPE_TARGET' });
  assert.throws(() => api.extend(run, [], prior.revision), { code: 'PLAN_EMPTY' });
  assert.deepEqual(board(), prior);
  assert.deepEqual(store.get('compiled-plan', run.id), priorCompiled);
});
test('unresolved owners, side effects and open challenges cannot disappear in a replan', (t) => {
  const { api, board, run, steer, store } = fixture(t);
  const prior = board(),
    change = steer();
  const attempt = () => api.extend(run, fresh, prior.revision, change);
  store.put('run', { ...run, id: 'worker', parentRunId: run.id, conversationId: 'other' });
  const lease = board();
  lease.tasks[2].owner = 'worker';
  store.put('task-board', lease);
  assert.throws(attempt, { code: 'OWNER_ACTIVE' });
  store.put('task-board', prior);
  const effect = store.beginEffect(run.id, 'background_command', {});
  assert.throws(attempt, { code: 'OUTCOME_UNKNOWN' });
  store.endEffect(effect, 'finished');
  store.put('task-challenge', { id: 'x', root: run.id, taskId: 'old-check', status: 'open' });
  assert.throws(attempt, { code: 'CHALLENGE_OPEN' });
  assert.deepEqual(board(), prior);
});
test('a successor cannot shed review requirements or use only pre-change evidence', (t) => {
  const { store, run, steer, board, api } = fixture(t);
  const previous = board();
  const checks = board();
  checks.tasks[2].requireIndependent = true;
  checks.tasks[2].requireSemantic = true;
  store.put('task-board', checks);
  const change = steer();
  for (const extra of [{ requireIndependent: true }, { requireSemantic: true }]) {
    const tasks = fresh.map((part) => (part.id === 'new-check' ? { ...part, ...extra } : part));
    assert.throws(() => api.extend(run, tasks, checks.revision, change), {
      code: 'PLAN_SCOPE_CHECKS',
    });
  }
  store.put('task-board', previous);
  api.extend(run, fresh, previous.revision);
  const stale = board();
  Object.assign(
    stale.tasks.find((part) => part.id === 'interactive')!,
    { status: 'done', evidence: previous.tasks[0].evidence },
  );
  store.put('task-board', stale);
  assert.throws(() => api.extend(run, [], stale.revision, change), { code: 'PLAN_SCOPE_EVIDENCE' });
  assert.deepEqual(board(), stale);
});
test('only an explicit continuation of the same interrupted revision can cite an earlier change', (t) => {
  const { store, run, steer, board, api } = fixture(t);
  const change = steer();
  const saved = api.extend(run, fresh, board().revision);
  store.put('run', { ...run, status: 'interrupted', termination: { code: 'PLAN_INCOMPLETE' } });
  const next = { ...run, id: 'follow' };
  const copy = { ...saved, id: next.id };
  store.put('run', next);
  store.put('task-board', copy);
  store.event('chat', next.id, 'user.message', { origin: 'resume', steering: false });
  const link = {
    id: next.id,
    sourceRunId: run.id,
    revision: saved.revision,
    conversationId: 'chat',
  };
  store.put('board-continuation', link);
  assert.equal(scopeWindow(store, next, copy), undefined);
  store.put('board-continuation', {
    ...link,
    explicitSelection: true,
    revision: saved.revision - 1,
  });
  assert.equal(scopeWindow(store, next, copy), undefined);
  store.put('board-continuation', { ...link, explicitSelection: true });
  assert.equal(scopeWindow(store, next, copy)?.userEventId, change.userEventId);
  store.event('chat', next.id, 'user.message', {
    origin: 'user',
    steering: true,
    text: 'Keep both versions',
  });
  assert.equal(scopeWindow(store, next, copy), undefined);
});

test('a named withdrawal removes only its exact branch, retains history and preserves unrelated work', (t) => {
  const { store, run, api, board, steer } = fixture(t);
  const prior = board();
  const request = { ...steer('取消 legacy 分支，其他任务继续'), replacementIds: [] };
  assert.deepEqual(scopeWindow(store, run, board())?.cancellationTaskIds, oldIds);
  assert.throws(
    () => api.extend(run, [], prior.revision, { ...request, taskIds: oldIds.slice(0, 2) }),
    { code: 'PLAN_SCOPE_TARGET' },
  );
  assert.throws(
    () => api.extend(run, [], prior.revision, { ...request, taskIds: ['spec', ...oldIds] }),
    { code: 'PLAN_SCOPE_TARGET' },
  );
  assert.throws(() => api.extend(run, fresh, prior.revision, request), {
    code: 'PLAN_SCOPE_TARGET',
  });
  assert.deepEqual(board(), prior);
  const kept = api.extend(run, [], prior.revision, request);
  assert.deepEqual(kept.tasks, [prior.tasks[0]]);
  assert.deepEqual(
    kept.superseded?.map((s) => s.task),
    prior.tasks.slice(1),
  );
  assert.equal(
    kept.superseded?.every((s) => !s.replacementIds.length),
    true,
  );
  assert.equal(scopeWindow(store, run, kept), undefined);
  assert.deepEqual(store.eventsForRun(run.id, ['plan.updated']).at(-1)!.data.cancelled, oldIds);
  const added = api.extend(run, [item('final')], kept.revision);
  assert.throws(
    () => api.update(run, 'final', added.revision, 'done', prior.tasks[1].evidence, 'earlier work'),
    { code: 'PLAN_SCOPE_EVIDENCE' },
  );
});
test('withdrawal understands exact named tasks, all remaining tasks, and dedicated checks', (t) => {
  const { store, run, api, board, steer } = fixture(t);
  const b = board();
  b.tasks[1].title = '导出 PDF';
  b.tasks[3].kind = 'deliver';
  store.put('task-board', b);
  for (const text of [
    '取消导出 PDF，其他任务继续',
    '取消导出PDF',
    '取消任务板上剩下的所有任务',
    'Cancel all remaining tasks',
    '不再需要导出 PDF',
    '取消剩下的任务',
    '不用做导出 PDF 了',
    'Cancel the legacy task',
    'We no longer need legacy.',
  ]) {
    steer(text);
    assert.deepEqual(scopeWindow(store, run, b)?.cancellationTaskIds, oldIds, text);
  }
  const change = { ...steer('取消剩下的任务'), replacementIds: [] };
  const kept = api.extend(run, [], b.revision, change);
  assert.deepEqual(kept.tasks, [b.tasks[0]]);
});
test('withdrawing all tasks leaves a trace, no compiled graph and no recyclable IDs or evidence', (t) => {
  const { store, run, api, board, steer, done } = fixture(t);
  const prior = board();
  const request = {
    ...steer('取消任务板上的所有任务'),
    taskIds: prior.tasks.map((t) => t.id),
    replacementIds: [],
  };
  const empty = api.extend(run, [], prior.revision, request);
  assert.equal(empty.tasks.length, 0);
  assert.deepEqual(
    empty.superseded?.map((s) => s.task),
    prior.tasks,
  );
  assert.equal(store.maybe('compiled-plan', run.id), undefined);
  assert.throws(() => api.create(run, [item('archive')], empty.revision), { code: 'TASK_EXISTS' });
  const next = api.create(run, [item('different')], empty.revision);
  assert.deepEqual(next.superseded, empty.superseded);
  assert.throws(
    () =>
      api.update(run, 'different', next.revision, 'done', prior.tasks[0].evidence, 'old receipt'),
    { code: 'PLAN_SCOPE_EVIDENCE' },
  );
  done('different');
  assert.equal(board().tasks[0].status, 'done');
});
test('a dismissal cannot drop a check, a shared prerequisite, a different branch, or an ambiguous match', (t) => {
  const { store, run, board, steer, api } = fixture(t);
  const prior = board();
  for (const text of [
    '不要取消 legacy 分支',
    '别取消 legacy 分支',
    '能不能取消 legacy 分支',
    '取消 legacy 分支吗',
    '取消 legacy 分支？',
    '取消审批',
    '取消全部任务，其他任务继续',
    'Cancel all tasks and continue the rest',
    '取消授权',
    '停止',
    '不需要取消 legacy 分支',
    '追加 legacy 分支',
    '取消旧任务，改成新的',
    '取消',
    'Cancel all tasks except legacy',
    'Do not cancel legacy',
    'Suppose we cancel legacy',
    '取消 old-check 分支',
    '取消 legacy',
    '不再需要 legacy 但继续原计划',
  ]) {
    const change = { ...steer(text), replacementIds: [] };
    assert.ok(!scopeWindow(store, run, prior)?.cancellationTaskIds?.length, text);
    assert.throws(() => api.extend(run, [], prior.revision, change), text);
  }
  const ambiguous = board();
  ambiguous.tasks[3].title = 'legacy';
  store.put('task-board', ambiguous);
  steer('取消 legacy 分支');
  assert.deepEqual(scopeWindow(store, run, ambiguous)?.cancellationTaskIds, []);
  const shared = prior;
  shared.tasks[3].dependsOn.push('spec');
  store.put('task-board', shared);
  assert.deepEqual(scopeWindow(store, run, shared)?.cancellationTaskIds, []);
});
test('withdrawal is blocked by approvals, running jobs, untrusted steering and unsettled workers', (t) => {
  const { store, run, board, api, steer } = fixture(t);
  const prior = board();
  for (const change of [
    steer('取消 legacy 分支', 'automation'),
    steer('取消 legacy 分支', 'user', false),
  ])
    assert.throws(() => api.extend(run, [], prior.revision, { ...change, replacementIds: [] }), {
      code: 'PLAN_SCOPE_SOURCE',
    });
  const change = { ...steer('取消 legacy 分支'), replacementIds: [] };
  const attempt = () => api.extend(run, [], prior.revision, change);
  assert.throws(attempt, { code: 'PLAN_SCOPE_SOURCE' });
  store.remove('user-inbox', String(change.userEventId - 1));
  store.put('input', {
    id: 'approval',
    runId: run.id,
    conversationId: 'chat',
    status: 'pending',
    kind: 'approval',
  });
  assert.throws(attempt, { code: 'PLAN_SCOPE_PENDING' });
  store.remove('input', 'approval');
  store.put('command-job', { id: 'job', runId: run.id, status: 'running' });
  assert.throws(attempt, { code: 'PLAN_SCOPE_PENDING' });
  store.remove('command-job', 'job');
  const child = { ...run, id: 'worker', parentRunId: run.id, conversationId: 'peer' };
  store.put('run', child);
  assert.throws(attempt, { code: 'OWNER_ACTIVE' });
  store.put('run', { ...child, status: 'interrupted' });
  store.put('team-member-held', { id: child.id, reason: 'manual stop' });
  assert.throws(attempt, { code: 'PLAN_SCOPE_PENDING' });
  assert.deepEqual(board(), prior);
});
test('a coordinator cannot finish unclaimed tasks by closing their participation', (t) => {
  const { store, run, board } = fixture(t);
  const current = board();
  current.tasks[1].artifacts = undefined;
  store.put('task-board', current);
  store.put('team-space', {
    id: run.id,
    mode: 'creative',
    members: [run.id],
    roles: { coordinator: run.id },
    closed: { lead: 'finished' },
  });
  assert.deepEqual(deliveryEvidence(store, run).blockers.tasks, ['old-check', 'archive']);
});
test('delivery recovery can renew after real progress, never by sleeping or changing notes', (t) => {
  const { store, run, board } = fixture(t);
  const plan = new PlanDelivery(store);
  const current = board();
  current.tasks = Array.from({ length: 9 }, (_, i) => ({
    ...item('part-' + i),
    status: 'pending',
    owner: null,
    evidence: [],
    note: '',
  }));
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (let i = 0; i < 7; i++) {
    if (i) current.tasks[i - 1].status = 'done';
    store.put('task-board', current);
    const msg = plan.assess(run, true);
    if (i === 6) assert.match(msg!, /计划已暂停/);
    else assert.equal(msg, undefined);
  }
  t.mock.timers.tick(610000);
  assert.equal(plan.assess(run, true), undefined);
  current.revision++;
  current.tasks[7].note = 'not a milestone';
  store.put('task-board', current);
  t.mock.timers.tick(610000);
  assert.match(plan.assess(run, true)!, /计划已暂停/);
});
