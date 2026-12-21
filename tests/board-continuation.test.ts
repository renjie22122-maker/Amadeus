import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ZodError } from 'zod';
import {
  canContinueBoard,
  continueBoard,
  inheritBoard,
} from '../server/core/board-continuation.js';
import type { StartOptions } from '../server/core/message-inbox.js';
import type { Runtime } from '../server/core/runtime.js';
import { taskGap } from '../server/services/delivery-evidence.js';
import type { Board, BoardTask } from '../server/services/task-board.js';
import { Store } from '../server/storage/store.js';
import type { Conversation, Run } from '../shared/types.js';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('conversation', { id: 'chat', permission: 'ask', projectId: null });
  const chat = store.get<Conversation>('conversation', 'chat');
  store.put('run', {
    id: 'old',
    conversationId: chat.id,
    status: 'interrupted',
    parentRunId: null,
    depth: 0,
    createdAt: 1,
    updatedAt: 2,
    maxSteps: 30,
    checkpoints: [],
  });
  const prior = store.runHeader('old');
  const next: Run = { ...prior, id: 'new', status: 'queued', createdAt: 3, updatedAt: 3 };
  const task: BoardTask = {
    id: 'write',
    title: 'Write the report',
    status: 'running',
    owner: 'worker',
    acceptance: 'Compare both sources',
    dependsOn: [],
    evidence: [99],
    attemptId: 'old-attempt',
    note: 'Two sections drafted',
  };
  const board = store.put<Board>('task-board', { id: prior.id, revision: 3, tasks: [task] });
  const source = { runId: prior.id, revision: board.revision, latestRunId: prior.id };
  const inherit = (message: string, options: StartOptions = {}, latest = prior) =>
    inheritBoard(store, chat, next, latest, message, options);
  const eligible = () => canContinueBoard(store, chat, prior);
  return { store, chat, prior, next, board, source, task, eligible, inherit };
}

test('continuation keeps contracts but never transfers an approval, worker, or verification', (t) => {
  const { store, board, task, next, prior, inherit, eligible, source } = fixture(t);
  board.tasks.push(
    { ...task, id: 'check', status: 'blocked', dependsOn: ['write'] },
    {
      ...task,
      id: 'artifact',
      artifacts: ['@0/report.md'],
      status: 'done',
      requireIndependent: true,
      requireSemantic: true,
      verification: {
        status: 'checked',
        independent: true,
        checkedBy: 'reviewer',
        eventId: 100,
        stamp: { scope: 'fixture', files: {}, complete: true },
      },
    },
    { ...task, id: 'inspect', status: 'done' },
  );
  store.put('task-board', board);
  assert.equal(eligible(), true);
  inherit('请继续推进。');
  const copy = store.get<Board>('task-board', next.id);
  assert.deepEqual(store.get('task-board', prior.id), board);
  assert.equal(copy.revision, board.revision + 1);
  assert.deepEqual(
    copy.tasks.map((item) => item.id),
    board.tasks.map((item) => item.id),
  );
  assert.deepEqual(copy.tasks[1].dependsOn, ['write']);
  assert.equal(copy.tasks[0].acceptance, task.acceptance);
  assert.match(copy.tasks[0].note, /Two sections drafted/);
  for (const item of copy.tasks) {
    assert.equal(item.attemptId, undefined);
    assert.equal(item.verification, undefined);
    assert.deepEqual(item.evidence, []);
    assert.ok(item.owner === null || item.owner === next.id);
    assert.ok(taskGap(store, copy.id, item));
  }
  assert.deepEqual(copy.tasks[2].artifacts, ['@0/report.md']);
  assert.equal(copy.tasks[2].requireSemantic, true);
  assert.equal(copy.tasks[2].requireIndependent, true);
  assert.equal(store.eventsForRun(next.id, ['plan.continued'])[0].data.approved, false);
  assert.equal(store.get<{ reportedDone: number }>('board-continuation', next.id).reportedDone, 2);
  assert.equal(store.list('runtime-inbox').length, 1);
  assert.equal(eligible(), false);
  assert.throws(() => inherit('继续', { boardSource: source }), {
    code: 'PLAN_CHANGED',
    status: 409,
  });
  assert.equal(store.eventsForRun(next.id, ['plan.continued']).length, 1);
});

test('a deliberate selection can resume an older board across a completed unrelated turn', (t) => {
  const { store, prior, source, inherit, next } = fixture(t);
  const latest = store.put<Run>('run', {
    ...prior,
    id: 'other',
    status: 'completed',
    createdAt: 2,
  });
  inherit('continue', {}, latest);
  assert.equal(store.maybe('task-board', next.id), undefined);
  inherit('continue', { boardSource: { ...source, latestRunId: latest.id } }, latest);
  assert.equal(
    store.get<{ sourceRunId: string }>('board-continuation', next.id).sourceRunId,
    prior.id,
  );
  assert.equal(store.maybe('board-successor', latest.id), undefined);
});

test('one legacy resume summary can be bridged without treating new work as an empty control turn', (t) => {
  const { store, prior, next, inherit } = fixture(t);
  const latest = store.put<Run>('run', {
    ...prior,
    id: 'empty',
    status: 'completed',
    createdAt: 2,
  });
  store.event('chat', latest.id, 'user.message', {
    origin: 'resume',
    text: 'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.',
  });
  inherit('持续工作直到完成', {}, latest);
  assert.equal(store.get<any>('board-continuation', next.id).sourceRunId, prior.id);
  const other = fixture(t);
  other.store.put('run', latest);
  other.store.event('chat', latest.id, 'user.message', {
    origin: 'resume',
    text: 'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.',
  });
  other.store.event('chat', latest.id, 'tool.started', { name: 'read_file' });
  other.inherit('继续', {}, latest);
  assert.equal(other.store.maybe('task-board', next.id), undefined);
});

test('implicit resume only considers an unambiguous request about the immediately preceding turn', (t) => {
  const { store, prior, inherit, next } = fixture(t);
  inherit('不要继续之前的任务');
  inherit('Continue, but do not edit any files');
  inherit('继续', { attachmentIds: ['file'] });
  inherit('继续', { fresh: true });
  inherit('继续', { chatContext: 'remote' });
  inherit('继续', {}, { ...prior, id: 'other', status: 'completed' });
  assert.equal(store.maybe('task-board', next.id), undefined);
  assert.equal(store.list('board-successor').length, 0);
  inherit('Please resume the unfinished plan!');
  assert.equal(store.list('board-continuation').length, 1);
});

test('selection rejects stale revisions and conversation drift without creating a successor', (t) => {
  const { store, source, inherit, next } = fixture(t);
  for (const boardSource of [
    { ...source, revision: source.revision - 1 },
    { ...source, latestRunId: 'newer' },
    { ...source, runId: 'missing' },
  ])
    assert.throws(() => inherit('continue', { boardSource }), {
      code: 'PLAN_CHANGED',
      status: 409,
    });
  assert.equal(store.maybe('task-board', next.id), undefined);
  for (const kind of ['board-continuation', 'board-successor', 'runtime-inbox'])
    assert.equal(store.list(kind).length, 0);
});

test('resume controls require the entire host message and no attachments', (t) => {
  for (const text of [
    'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.',
    'Continue the unfinished task. First inspect existing results and interrupted request item-1. Reassess any unapproved action using current scope. Do not replay completed or unknown side effects.',
  ]) {
    const { store, inherit } = fixture(t);
    inherit(text, { origin: 'resume', attachmentIds: ['other'] });
    inherit(text + ' Change the scope.', { origin: 'resume' });
    inherit(text.slice(0, -10), { origin: 'resume' });
    assert.equal(store.list('board-successor').length, 0);
    inherit(text, { origin: 'resume' });
    assert.equal(store.list('board-successor').length, 1);
  }
});

test('the destination must be a different, empty root in the same conversation', (t) => {
  const { store, source, prior, next, chat, board } = fixture(t);
  const existing = store.put('task-board', { ...board, id: 'taken', revision: 7 });
  for (const target of [
    { ...next, conversationId: 'other' },
    { ...next, id: prior.id },
    { ...next, id: existing.id },
    { ...next, parentRunId: prior.id, depth: 1 },
  ]) {
    inheritBoard(store, chat, target, prior, '继续', {});
    assert.throws(() => inheritBoard(store, chat, target, prior, '继续', { boardSource: source }), {
      code: 'PLAN_CHANGED',
      status: 409,
    });
  }
  assert.deepEqual(store.get('task-board', existing.id), existing);
  assert.deepEqual(store.get('task-board', prior.id), board);
  assert.equal(store.list('board-successor').length, 0);
});

test('open decisions, outstanding effects, challenges, and running descendants block continuation', (t) => {
  const { store, prior, chat, eligible } = fixture(t);
  for (const kind of ['team-space', 'deferred-followup', 'deferred-response']) {
    store.put(kind, { id: prior.id });
    assert.equal(eligible(), false, kind);
    store.remove(kind, prior.id);
  }
  store.put('user-inbox', { id: 'prompt', conversationId: chat.id, state: 'pending' });
  assert.equal(eligible(), false);
  store.remove('user-inbox', 'prompt');
  store.put('task-challenge', { id: 'challenge', root: prior.id, taskId: 'write', status: 'open' });
  assert.equal(eligible(), false);
  store.remove('task-challenge', 'challenge');
  const child = {
    ...prior,
    id: 'worker',
    conversationId: 'subchat',
    depth: 1,
    parentRunId: prior.id,
  };
  store.put('run', { ...child, status: 'running' });
  assert.equal(eligible(), false);
  store.put('run', child);
  assert.equal(eligible(), true);
  for (const id of [child.id, prior.id]) {
    const effect = store.beginEffect(id, 'fixture', {});
    assert.equal(eligible(), false);
    store.endEffect(effect, 'done');
    assert.equal(eligible(), true);
  }
  store.event(chat.id, prior.id, 'input.deferred', { id: 'lost-approval' });
  assert.equal(eligible(), false, 'a missing approval record cannot count as a resolution');
});

test('ordinary local roots only, with a real verification gap', (t) => {
  const { store, prior, chat, board, eligible } = fixture(t);
  for (const patch of [
    { archived: true },
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { isolationId: 'clone' },
    { parentId: 'team' },
    { id: 'another-chat' },
  ])
    assert.equal(canContinueBoard(store, { ...chat, ...patch }, prior), false);
  for (const patch of [
    { parentRunId: 'parent' },
    { depth: 1 },
    { recoveryOnly: true },
    { controlTicket: 'ticket' },
    { scheduledTaskId: 'schedule' },
    { recoveredFrom: 'worker' },
  ])
    assert.equal(canContinueBoard(store, chat, { ...prior, ...patch }), false);
  assert.equal(canContinueBoard(store, chat, { ...prior, status: 'running' }), false);
  assert.equal(canContinueBoard(store, chat, { ...prior, status: 'failed' }), true);
  board.tasks[0].status = 'done';
  store.put('task-board', board);
  assert.equal(eligible(), false);
  board.tasks[0].requireIndependent = true;
  store.put('task-board', board);
  assert.equal(eligible(), true);
});

test('selection input is strict, conversation-bound and transactional on start failure', (t) => {
  const { store, prior, next, source, chat, inherit, eligible } = fixture(t);
  let starts = 0;
  const runtime = {
    store,
    start: (id: string, message: string, limit: number, options: StartOptions) => {
      starts++;
      assert.equal(id, chat.id);
      assert.equal(limit, prior.maxSteps);
      assert.deepEqual(options.boardSource, source);
      store.put('run', next);
      inherit(message, options);
      throw new Error('start failed');
    },
  } as unknown as Runtime;
  for (const body of [
    { ...source, approved: true },
    { ...source, revision: -1 },
    { ...source, revision: 0.5 },
    { ...source, latestRunId: '' },
    { ...source, runId: 'x'.repeat(129) },
  ])
    assert.throws(() => continueBoard(runtime, chat.id, body), ZodError);
  assert.throws(() => continueBoard(runtime, 'another-chat', source), {
    code: 'PLAN_CHANGED',
    status: 409,
  });
  assert.equal(starts, 0);
  assert.throws(() => continueBoard(runtime, chat.id, source), /start failed/);
  assert.equal(starts, 1);
  assert.equal(eligible(), true);
  assert.equal(store.maybeRunHeader(next.id), undefined);
  assert.equal(store.list('board-continuation').length, 0);
  assert.equal(store.list('runtime-inbox').length, 0);
  assert.equal(store.eventsForRun(next.id, ['plan.continued']).length, 0);
});
