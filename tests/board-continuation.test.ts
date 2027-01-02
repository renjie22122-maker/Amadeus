import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ZodError } from 'zod';
import {
  canContinueBoard,
  continueBoard,
  inheritBoard,
} from '../server/core/board-continuation.js';
import type { StartOptions } from '../server/core/message-inbox.js';
import { recordInput } from '../server/core/message-inbox.js';
import { continueDeferred } from '../server/core/deferred-continuation.js';
import { followupDecision, restrictionKeys } from '../server/services/deferred-followup.js';
import { eligibleBoard } from '../server/services/board-recheck.js';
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

test('only an explicit board request can find a unique unfinished board across later work', (t) => {
  for (const text of [
    '继续完成任务板上未完成的所有任务',
    '请继续处理任务看板中剩余的事项。',
    '请帮我完成任务板里全部的任务吧',
    '把任务板上所有未完成的任务都做完！',
    '请接续第 1 轮的任务板',
    '继续第 1 轮',
    '继续完成任务板上未完成的',
    'Resume turn 1',
    'Finish all remaining tasks on the task board.',
    'Continue the board from turn 1',
  ]) {
    const { store, prior, next, inherit, board } = fixture(t);
    for (let i = 1; i < 9; i++) {
      const intermediate = {
        ...prior,
        id: 'other' + i,
        createdAt: 2,
        status: 'completed' as const,
      };
      store.put('run', intermediate);
      store.event('chat', intermediate.id, 'tool.started', { name: 'read_file' });
    }
    const latest = store.runHeader('other8');
    store.put('run', next);
    inherit('继续', {}, latest);
    assert.equal(store.maybe('task-board', next.id), undefined);
    inherit(text, {}, latest);
    const continued = store.get<Board>('task-board', next.id);
    assert.equal(continued.revision, board.revision + 1, text);
    assert.deepEqual(continued.tasks[0].evidence, []);
    assert.equal(continued.tasks[0].owner, null);
    assert.equal(continued.tasks[0].id, board.tasks[0].id);
    assert.equal(
      store.get<{ sourceRunId: string }>('board-continuation', next.id).sourceRunId,
      prior.id,
    );
    assert.equal(store.list('board-successor').length, 1);
  }
});

test('multiple boards need selection and never fall through to another turn', (t) => {
  for (const [text, expected] of [
    ['继续完成任务板上的剩余任务', undefined],
    ['继续第 1 轮任务板', 'old'],
    ['继续第 2 轮任务板', 'second'],
    ['继续第 3 轮任务板', undefined],
    ['Continue the board for turn 2', 'second'],
  ] as const) {
    const { store, prior, board, next, inherit } = fixture(t);
    const second = { ...prior, id: 'second' };
    store.put('run', second);
    store.put('task-board', { ...board, id: second.id });
    store.put('run', next);
    inherit(text, {}, second);
    assert.equal(
      store.maybe<{ sourceRunId: string }>('board-continuation', next.id)?.sourceRunId,
      expected,
      text,
    );
    if (!expected) {
      assert.equal(store.list('board-successor').length, 0);
      assert.equal(store.maybe('task-board', next.id), undefined);
      assert.match(
        store.get<{ content: string }>('runtime-inbox', 'plan-selection:' + next.id).content,
        /empty current board/,
      );
    }
  }
});

test('a numbered status correction stays read-only until a standalone continuation', (t) => {
  for (const [text, tool, resume] of [
    ['第1轮的也没全部完成啊', 'inspect_plan', true],
    ['继续完成任务板上未完成的', 'inspect_plan', true],
    ['第1轮的也没全部完成啊，先别改', 'inspect_plan', false],
    ['第1轮的也没全部完成啊', 'run_command', false],
    ['说下其他项目进展', 'inspect_plan', false],
  ] as const) {
    const { store, prior, next, inherit } = fixture(t);
    const status = store.put<Run>('run', {
      ...prior,
      id: 'status',
      status: 'completed',
      createdAt: 2,
    });
    store.event('chat', status.id, 'user.message', { origin: 'user', text });
    store.event('chat', status.id, 'tool.completed', { name: tool });
    store.put('run', next);
    inherit('第1轮的也没全部完成啊', {}, status);
    assert.equal(store.maybe('task-board', next.id), undefined);
    inherit('继续完成', {}, status);
    assert.equal(!!store.maybe('task-board', next.id), resume, text);
  }
});

function deferredFixture(t: TestContext) {
  const f = fixture(t);
  const { store, chat } = f;
  chat.projectId = 'local';
  store.put('conversation', chat);
  store.put('project', { id: 'local', folders: ['test-only'] });
  function defer(from: Run, action: 'review' | 'skip') {
    const payload = { command: 'run ' + from.id, backend: 'approval-host' };
    const item = store.put('input', {
      id: 'item-' + from.id,
      conversationId: chat.id,
      runId: from.id,
      kind: 'approval',
      status: 'deferred',
      answer: null,
      payload,
    });
    store.event(chat.id, from.id, 'input.deferred', { id: item.id });
    return { item, decision: { inputId: item.id, action } };
  }
  function closed(from: Run, to: Run, action: 'review' | 'skip') {
    const { item, decision } = defer(from, action);
    const keys = restrictionKeys('approval', item.payload);
    store.put('run', to);
    store.put('deferred-response', {
      id: from.id,
      runId: to.id,
      conversationId: chat.id,
      fingerprint: 'host',
    });
    store.put('deferred-followup', {
      id: to.id,
      sourceRunId: from.id,
      conversationId: chat.id,
      skipped: action === 'skip' ? keys : [],
      review: action === 'review' ? keys : [],
    });
    store.event(chat.id, to.id, 'input.followup', {
      sourceRunId: from.id,
      approved: false,
      executionStarted: false,
      decisions: [decision],
    });
    return item;
  }
  return { ...f, closed, defer };
}

test('legacy boardless decision turns restore the original graph with both restrictions intact', (t) => {
  const { store, prior, chat, eligible, closed, inherit, next } = deferredFixture(t);
  const second = { ...prior, id: 'second', createdAt: 2 };
  const third = { ...second, id: 'third', status: 'completed' as const };
  const skipped = closed(prior, second, 'skip');
  const reviewed = closed(second, third, 'review');
  assert.equal(eligible(), true);
  assert.equal(eligibleBoard(store, chat, prior), true);
  store.put('run', next);
  inherit('继续完成任务板上未完成的', {}, third);
  assert.equal(store.get<Board>('task-board', next.id).tasks[0].id, 'write');
  assert.equal(followupDecision(store, next, 'approval', skipped.payload), 'skip');
  assert.equal(followupDecision(store, next, 'approval', reviewed.payload), 'review');
  assert.equal(followupDecision(store, next, 'approval', { command: 'ordinary' }), undefined);
  assert.equal(store.maybe('deferred-followup', next.id), undefined);
  assert.deepEqual(store.get('input', reviewed.id), reviewed);
  assert.deepEqual(store.get('input', skipped.id), skipped);
  assert.equal(store.eventsForRun(next.id, ['tool.started']).length, 0);
});

test('a fresh deferred submission attaches the pending contract before the run starts', (t) => {
  const { store, prior, chat, defer, next, board } = deferredFixture(t);
  const { item, decision } = defer(prior, 'review');
  const runtime = {
    store,
    active: () => undefined,
    start: (_id: string, text: string, _limit: number, opts: StartOptions) => {
      store.put('run', next);
      inheritBoard(store, chat, next, prior, text, opts);
      recordInput(store, next, text, false, opts);
      return next;
    },
  } as unknown as Runtime;
  const submit = () =>
    continueDeferred(runtime, chat.id, { runId: prior.id, decisions: [decision] });
  assert.deepEqual(submit(), { runId: next.id, duplicate: false });
  assert.equal(submit().duplicate, true);
  assert.equal(store.eventsForRun(next.id, ['plan.continued']).length, 1);
  assert.equal(store.get<Board>('task-board', next.id).revision, board.revision + 1);
  assert.equal(followupDecision(store, next, 'approval', item.payload), 'review');
  assert.deepEqual(store.get('input', item.id), item);
});

test('bare continuation bridges a legacy chain only when no new request intervened', (t) => {
  for (const steering of [true, false]) {
    const { store, prior, closed, next, inherit } = deferredFixture(t);
    const second = { ...prior, id: 'second', createdAt: 2 };
    const third = { ...second, id: 'third', status: 'completed' as const };
    closed(prior, second, 'skip');
    closed(second, third, 'review');
    if (steering)
      store.event('chat', second.id, 'user.message', { steering, text: 'Change topic' });
    store.put('run', next);
    inherit('继续完成', {}, third);
    assert.equal(!!store.maybe('task-board', next.id), !steering);
  }
});

test('missing, inconsistent or still open deferred chains cannot release a board', (t) => {
  for (const breakage of [
    'scope',
    'receipt',
    'missing',
    'running',
    'additional',
    'foreign',
    'pending',
  ]) {
    const { store, prior, chat, eligible, closed, defer } = deferredFixture(t);
    const second = { ...prior, id: 'second', createdAt: 2 };
    const held = closed(prior, second, 'review');
    if (breakage === 'scope')
      store.put('deferred-followup', {
        ...store.get<any>('deferred-followup', second.id),
        review: [],
      });
    if (breakage === 'receipt') store.remove('deferred-response', prior.id);
    if (breakage === 'missing') store.remove('input', held.id);
    if (breakage === 'running') store.put('run', { ...second, status: 'running' });
    if (breakage === 'foreign') store.put('run', { ...second, conversationId: 'other' });
    if (breakage === 'additional') defer(second, 'review');
    if (breakage === 'pending') store.put('input', { ...held, id: 'another', status: 'pending' });
    assert.equal(eligible(), false, breakage);
    assert.equal(eligibleBoard(store, chat, prior), false, breakage);
  }
});

test('board selection respects scope, user constraints, reviews and workspace drift', (t) => {
  const { store, prior, next, inherit } = fixture(t);
  store.put('run', next);
  const text = '继续任务板上未完成的任务';
  for (const other of [
    '不要' + text,
    text + '，先别动文件',
    text + '吗？',
    '看看任务板上未完成的任务',
    '请告诉我任务板还剩什么',
    'Continue the task board but skip review',
  ])
    inherit(other);
  for (const opts of [
    { origin: 'resume' as const },
    { attachmentIds: ['file'] },
    { chatContext: '' },
    { fresh: true },
    { scheduledTrigger: { id: 'timer', name: 'Scheduled check' } },
  ])
    inherit(text, opts);
  assert.equal(store.list('runtime-inbox').length, 0);
  store.put('task-challenge', { id: 'open', root: prior.id, status: 'open' });
  inherit(text);
  assert.equal(store.list('board-successor').length, 0);
  store.remove('task-challenge', 'open');
  store.put('board-workspace', {
    id: prior.id,
    conversationId: prior.conversationId,
    key: 'old-workspace',
  });
  inherit(text);
  assert.equal(store.list('board-successor').length, 0);
  assert.equal(store.maybe('task-board', next.id), undefined);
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

function stoppedCreativeTeam(t: TestContext) {
  const f = fixture(t);
  const { store, chat, prior, board, task } = f;
  prior.termination = { code: 'PLAN_INCOMPLETE', category: 'plan', recoverable: true };
  prior.commandMode = 'swarm';
  store.put('run', prior);
  const child = store.put('conversation', { ...chat, id: 'subchat', parentId: chat.id });
  const worker = store.put<Run>('run', {
    ...prior,
    id: 'worker',
    conversationId: child.id,
    parentRunId: prior.id,
    depth: 1,
    commandMode: undefined,
    termination: undefined,
    status: 'completed',
  });
  // A prior, now idle member of the same conversation may have been replaced.
  store.put('run', {
    ...worker,
    id: 'former',
    termination: prior.termination,
    status: 'interrupted',
  });
  const team = store.put('team-space', {
    id: prior.id,
    mode: 'creative',
    revision: 2,
    members: [prior.id, worker.id],
    roles: { coordinator: prior.id, planner: prior.id, reviewer: prior.id, summarizer: prior.id },
    reviewRequired: false,
    closed: {},
    maxMessages: 30,
  });
  board.tasks[0] = { ...task, status: 'done', artifacts: ['report.md'] };
  board.superseded = [
    {
      task: { ...task, id: 'old-draft', owner: 'former' },
      userEventId: 42,
      revision: 2,
      reason: 'Format changed',
      replacementIds: ['write'],
    },
  ];
  store.put('task-board', board);
  return { ...f, worker, child, team };
}

test('an explicit local selection can recover only the contract of a fully settled creative team', (t) => {
  for (const select of ['button', 'named']) {
    const { store, board, team, prior, next, source, eligible, inherit } = stoppedCreativeTeam(t);
    store.put('run', next);
    assert.equal(eligible(), true);
    inherit('继续');
    inherit(
      'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.',
      { origin: 'resume' },
    );
    assert.equal(store.maybe('task-board', next.id), undefined);
    if (select === 'button') inherit('continue', { origin: 'resume', boardSource: source });
    else inherit('继续完成第1轮任务板');
    const copied = store.get<Board>('task-board', next.id);
    assert.deepEqual(copied.superseded, board.superseded);
    assert.equal(copied.tasks.length, 1);
    assert.equal(copied.tasks[0].owner, next.id);
    assert.equal(taskGap(store, next.id, copied.tasks[0]), 'artifact-check');
    assert.deepEqual(copied.tasks[0].evidence, []);
    assert.equal(copied.tasks[0].attemptId, undefined);
    assert.deepEqual(store.get('task-board', prior.id), board);
    assert.deepEqual(store.get('team-space', prior.id), team);
    assert.equal(store.maybe('team-space', next.id), undefined);
    assert.equal(
      store.get<{ explicitSelection?: boolean }>('board-continuation', next.id).explicitSelection,
      true,
    );
    assert.equal(store.eventsForRun(next.id, ['tool.started']).length, 0);
    assert.equal(eligible(), false);
  }
});

test('unselected board continuation carries historical scope without authorizing a new change', (t) => {
  const { store, board, task, inherit, next } = fixture(t);
  board.superseded = [
    {
      task: { ...task, id: 'prior' },
      userEventId: 10,
      revision: 2,
      reason: 'Earlier replacement',
      replacementIds: ['write'],
    },
  ];
  store.put('task-board', board);
  inherit('继续');
  assert.deepEqual(store.get<Board>('task-board', next.id).superseded, board.superseded);
  assert.equal(
    store.get<{ explicitSelection?: boolean }>('board-continuation', next.id).explicitSelection,
    undefined,
  );
});

test('explicit selection cannot take over a team with a live, foreign or unsettled member', (t) => {
  const { store, team, prior, worker, child, source, inherit, eligible } = stoppedCreativeTeam(t);
  const blocked = (reason: string) => {
    assert.equal(eligible(), false, reason);
    assert.throws(
      () => inherit('continue', { boardSource: source }),
      { code: 'PLAN_CHANGED' },
      reason,
    );
    assert.equal(store.list('board-successor').length, 0);
  };
  for (const patch of [
    { mode: 'host' },
    { roles: { ...team.roles, coordinator: worker.id } },
    { members: [prior.id, 'foreign'] },
    { members: [prior.id, prior.id] },
    { reviewRequired: true },
  ]) {
    store.put('team-space', { ...team, ...patch });
    blocked(JSON.stringify(patch));
  }
  store.put('team-space', team);
  const termination = prior.termination!;
  prior.termination = { ...termination, code: 'CANCELLED' };
  store.put('run', prior);
  blocked('different termination');
  prior.termination = termination;
  store.put('run', prior);
  store.put('run', { ...worker, status: 'queued' });
  blocked('active worker');
  store.put('run', worker);
  const effect = store.beginEffect('former', 'run_command', {});
  blocked('unknown effect of a replaced worker');
  store.endEffect(effect, 'done');
  for (const [kind, record] of [
    ['user-inbox', { id: 'u', state: 'pending', conversationId: child.id, runId: worker.id }],
    ['input', { id: 'q', status: 'pending', conversationId: child.id, runId: worker.id }],
    ['isolation', { id: 'iso', parentRunId: worker.id, state: 'ready' }],
    ['media-job', { id: 'job', runId: worker.id, status: 'running' }],
    ['mcp-job', { id: 'job', runId: prior.id, status: 'unknown' }],
    ['team-control-operation', { id: 'op', root: prior.id, state: 'reserved' }],
    ['team-automation', { id: prior.id, enabled: true }],
    ['team-scheduling', { id: prior.id, enabled: true }],
    ['chat-connection', { id: 'remote', conversationId: child.id }],
    ['task-challenge', { id: 'open', root: prior.id, status: 'open', taskId: 'write' }],
    [
      'team-proposal',
      { id: 'proposal', teamId: prior.id, reviewers: [child.id], reviews: [], responses: [] },
    ],
    ['recovery-action', { id: 'op', runId: worker.id, status: 'waiting-check' }],
  ] as const) {
    store.put(kind, record);
    blocked(kind);
    store.remove(kind, record.id);
  }
  assert.equal(eligible(), true);
  store.event(child.id, worker.id, 'input.deferred', { id: 'missing' });
  blocked('missing deferred receipt');
});
