import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../shared/types.js';
import { continueActivePlan } from '../server/core/active-plan.js';
import { FileScope } from '../server/services/paths.js';
import { TaskBoard } from '../server/services/task-board.js';
import { Store } from '../server/storage/store.js';

const tools = [
  'inspect_plan',
  'update_task',
  'read_file',
  'record_verification',
  'extend_plan',
  'handoff_task',
].map((name) => ({ name }));

function fixture(t: TestContext, count = 1) {
  const store = new Store(':memory:');
  const run = {
    id: 'lead',
    conversationId: 'chat',
    status: 'running',
    createdAt: 1,
    parentRunId: null,
    depth: 0,
    checkpoints: [],
  } as unknown as Run;
  const chat = { id: run.conversationId, permission: 'auto', continuousReview: true };
  store.put('conversation', chat);
  store.put('run', run);
  const user = (text: string, origin = 'user') =>
    store.event(chat.id, run.id, 'user.message', { text, origin });
  user('Finish the plan');
  const api = new TaskBoard(store);
  const board = () => api.get(run);
  api.create(
    run,
    Array.from({ length: count }, (_, i) => ({
      id: 'task' + i,
      title: 'Step ' + i,
      acceptance: 'Verify step ' + i,
      dependsOn: i ? ['task' + (i - 1)] : [],
    })),
    0,
  );
  const done = (id: string) => {
    const read = store.event(chat.id, run.id, 'tool.completed', {
      name: 'read_clock',
      outcome: { status: 'succeeded', code: 'OK' },
      output: 'checked',
    });
    api.update(run, id, board().revision, 'done', [read.id], 'Verified');
  };
  const events = () => store.eventsForRun(run.id, ['plan.autocontinue']).map((e) => e.data);
  const controller = new AbortController();
  const start = (canAdvance = () => true, available = tools) =>
    continueActivePlan(store, run, new FileScope([]), controller.signal, available, canAdvance);
  t.after(() => {
    assert.equal(store.eventsForRun(run.id, ['tool.started', 'assistant.message']).length, 0);
    assert.equal(store.maybe('board-successor', run.id), undefined);
    store.close();
  });
  return { store, run, chat, user, board, api, done, controller, events, start };
}

test('only the current local unattended turn can continue its own active board', async (t) => {
  const f = fixture(t);
  for (const patch of [
    { continuousReview: false },
    { permission: 'read-only' },
    { permission: 'ask' },
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { remoteSharedKnowledge: true },
    { archived: true },
    { isolationId: 'private' },
    { parentId: 'other' },
  ]) {
    f.store.put('conversation', { ...f.chat, ...patch });
    assert.equal(await f.start(), false, JSON.stringify(patch));
  }
  f.store.put('conversation', f.chat);
  f.user('Scheduled follow-up', 'schedule');
  assert.equal(await f.start(), false);
  f.user('继续');
  assert.equal(
    await f.start(
      undefined,
      tools.filter((x) => x.name !== 'update_task'),
    ),
    false,
  );
  f.store.put('run', { ...f.run, id: 'newer', status: 'completed', createdAt: 2 });
  assert.equal(await f.start(), false);
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.run.checkpoints, []);
});

test('a stop request, a manual hold, cancellation or budget exhaustion beats automatic continuation', async (t) => {
  const f = fixture(t);
  for (const text of ['停止当前任务', 'Please stop now']) {
    f.user(text);
    assert.equal(await f.start(), false);
  }
  f.user('Continue');
  f.store.put('team-member-held', { id: f.run.id, reason: 'Explicit stop' });
  assert.equal(await f.start(), false);
  f.store.remove('team-member-held', f.run.id);
  assert.equal(await f.start(() => false), false);
  let checks = 0;
  assert.equal(await f.start(() => ++checks === 1), false);
  const pending = f.start();
  f.controller.abort(Error('stopped during inventory'));
  await assert.rejects(pending, /stopped during inventory/);
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.run.checkpoints, []);
});

test('recheck the latest user input, permission and revision after the asynchronous inventory', async (t) => {
  const f = fixture(t);
  const input = f.start();
  f.user('Use the latest criteria');
  assert.equal(await input, false);
  const permission = f.start();
  f.store.put('conversation', { ...f.chat, continuousReview: false });
  assert.equal(await permission, false);
  f.store.put('conversation', f.chat);
  const revision = f.start();
  f.api.update(f.run, 'task0', f.board().revision, 'pending', [], 'updated note');
  assert.equal(await revision, false);
  assert.deepEqual(f.events(), []);
  assert.deepEqual(await Promise.all([f.start(), f.start()]), [true, false]);
  assert.equal(f.events().length, 1);
});

test('unresolved effects, pending approval and active jobs prevent resumption without changing them', async (t) => {
  const f = fixture(t);
  const effect = f.store.beginEffect(f.run.id, 'run_command', {});
  assert.equal(await f.start(), false);
  assert.equal(f.store.unknownEffects(f.chat.id).length, 1);
  f.store.endEffect(effect, 'checked');
  const pending = {
    id: 'approval',
    runId: f.run.id,
    conversationId: f.chat.id,
    status: 'pending',
    kind: 'approval',
    answer: null,
    payload: {},
  };
  f.store.put('input', pending);
  assert.equal(await f.start(), false);
  assert.deepEqual(f.store.pendingInputs(), [pending]);
  f.store.remove('input', pending.id);
  for (const kind of ['command-job', 'media-job', 'mcp-job']) {
    const job = { id: 'job', runId: f.run.id, status: 'running' };
    f.store.put(kind, job);
    assert.equal(await f.start(), false);
    assert.deepEqual(f.store.get(kind, job.id), job);
    f.store.remove(kind, job.id);
  }
  assert.deepEqual(f.events(), []);
  assert.equal(await f.start(), true);
});

function team(t: TestContext) {
  const f = fixture(t);
  const worker = {
    ...f.run,
    id: 'member',
    parentRunId: f.run.id,
    conversationId: 'worker',
    depth: 1,
    status: 'completed' as const,
    createdAt: 2,
  };
  f.store.put('run', worker);
  const childChat = { id: worker.conversationId, parentId: f.chat.id };
  f.store.put('conversation', childChat);
  f.store.put('team-space', {
    id: f.run.id,
    mode: 'creative',
    closed: {},
    members: [f.run.id, worker.id],
    roles: { coordinator: f.run.id },
  });
  const assigned = f.board();
  Object.assign(assigned.tasks[0], { owner: worker.id, status: 'running' });
  f.store.put('task-board', assigned);
  return { ...f, worker, assigned, childChat };
}

test('only a settled member can suggest a handoff and ownership changes through the regular tool', async (t) => {
  const f = team(t);
  assert.equal(
    await f.start(
      undefined,
      tools.filter((x) => x.name !== 'handoff_task'),
    ),
    false,
  );
  const pending = f.start();
  f.store.put('run', { ...f.worker, status: 'running' });
  assert.equal(await pending, false);
  for (const status of [
    'queued',
    'running',
    'waiting_user',
    'waiting_approval',
    'interrupted',
    'failed',
  ]) {
    f.store.put('run', { ...f.worker, status });
    assert.equal(await f.start(), false, status);
  }
  f.store.put('run', f.worker);
  assert.equal(await f.start(), true);
  assert.equal(f.events()[0].action, 'handoff');
  assert.deepEqual(f.board(), f.assigned);
  assert.equal(f.store.runHeader(f.worker.id).status, 'completed');
  const updated = f.api.handoff(
    f.run,
    'task0',
    f.assigned.revision,
    f.run.id,
    'Reviewed remaining work',
  );
  assert.equal(updated.tasks[0].owner, f.run.id);
});

test('a manual member stop, unmerged copy or unresolved descendant prevents even a proposed handoff', async (t) => {
  const f = team(t);
  f.store.put('run', {
    ...f.worker,
    status: 'interrupted',
    termination: { code: 'CANCELLED', category: 'cancelled', recoverable: true },
  });
  assert.equal(await f.start(), false);
  f.store.put('run', {
    ...f.worker,
    status: 'interrupted',
    termination: { code: 'PLAN_INCOMPLETE', category: 'plan', recoverable: true },
  });
  f.store.put('team-member-held', { id: f.worker.id });
  assert.equal(await f.start(), false);
  f.store.remove('team-member-held', f.worker.id);
  f.store.put('conversation', { ...f.childChat, isolationId: 'copy' });
  assert.equal(await f.start(), false);
  f.store.put('conversation', f.childChat);
  const child = {
    ...f.worker,
    id: 'sub',
    conversationId: 'subchat',
    parentRunId: f.worker.id,
    depth: 2,
  };
  f.store.put('conversation', { id: child.conversationId, parentId: f.childChat.id });
  f.store.put('run', child);
  const effect = f.store.beginEffect(child.id, 'run_command', {});
  assert.equal(await f.start(), false);
  f.store.endEffect(effect, 'checked');
  assert.equal(await f.start(), true);
  assert.equal(f.events()[0].action, 'handoff');
  assert.deepEqual(f.board(), f.assigned);
});

test('progress is durable across refreshes and cannot be manufactured by notes, time or repeat checks', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture(t, 3);
  assert.equal(await f.start(), true);
  f.api.update(f.run, 'task0', f.board().revision, 'pending', [], 'New note');
  t.mock.timers.tick(610000);
  assert.equal(await f.start(), false);
  f.done('task0');
  assert.equal(await f.start(), true);
  f.done('task0');
  assert.equal(await f.start(), false);
  f.done('task1');
  assert.equal(await f.start(), true);
  f.done('task2');
  assert.equal(await f.start(), false);
  assert.deepEqual(
    f.events().map((e) => [e.taskId, e.checked, e.remaining, e.attempt]),
    [
      ['task0', 0, 3, 1],
      ['task1', 1, 2, 2],
      ['task2', 2, 1, 3],
    ],
  );
  assert.equal(f.store.runMetadata(f.chat.id).length, 1);
  assert.equal(f.run.checkpoints.filter((m) => m.contextKind === 'plan-focus').length, 1);
});

test('even a progressing plan has a bounded retry window and time cannot replace evidence', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = fixture(t, 10);
  for (let i = 0; i < 8; i++) {
    assert.equal(await f.start(), true);
    f.done('task' + i);
  }
  assert.equal(await f.start(), false);
  t.mock.timers.tick(610000);
  assert.equal(await f.start(), true);
  assert.equal(await f.start(), false);
  assert.equal(f.events().length, 9);
});
