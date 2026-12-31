import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Conversation, Profile, Run, Settings } from '../shared/types.js';
import { TaskBudget } from '../server/core/task-budget.js';
import { finalizeRun } from '../server/core/finalization.js';
import { UnattendedProgress } from '../server/core/unattended-progress.js';
import type { Configuration } from '../server/services/settings.js';
import { FileScope } from '../server/services/paths.js';
import { goalBudgetSummary } from '../server/services/goal-budget.js';
import { goalProgress } from '../server/services/personal-goal-progress.js';
import { ScheduledWorkService, type ScheduledWork } from '../server/services/scheduled-work.js';
import { Store } from '../server/storage/store.js';
import { installPlanning } from '../server/tools/planning.js';
import type { ToolContext } from '../server/contracts/tool-context.js';
import type { ToolRegistry } from '../server/tools/registry.js';

const profile = {
  id: 'model',
  baseUrl: 'https://model.invalid',
  model: 'test',
  prices: { input: 1, output: 1, cached: 1 },
} as Profile;
const measured = { input: 10, output: 5, cached: 0, measured: true };
const schedule: ScheduledWork = {
  id: 'timer',
  conversationId: 'chat',
  enabled: true,
  status: 'waiting',
  prompt: 'Inspect',
  dueAt: 0,
  intervalMs: 60000,
  maxRuns: 3,
};
const start = (id: string, extra: Partial<Run> = {}) =>
  ({
    id,
    conversationId: 'chat',
    scheduledTaskId: 'timer',
    status: 'running',
    createdAt: Date.now(),
    depth: 0,
    parentRunId: null,
    ...extra,
  }) as Run;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-goal-'));
  const opened: Store[] = [];
  t.after(() => {
    for (const store of opened) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const restart = () => {
    opened.pop()?.close();
    const store = new Store(join(dir, 'test.db'));
    opened.push(store);
    return store;
  };
  const store = restart();
  const conversation = store.put('conversation', {
    id: 'chat',
    profileId: 'model',
    permission: 'read-only',
  } as Conversation);
  const launches: string[] = [];
  const scheduler = (db: Store) =>
    new ScheduledWorkService(db, {
      config: { profile: () => profile },
      active: () => false,
      start: (_chat: string, _prompt: string, _depth: number, options: { runId: string }) => {
        launches.push(options.runId);
        db.put('run', start(options.runId));
      },
    });
  return { store, dir, conversation, restart, scheduler, launches };
}
test('reserved dispatch across restarts honors the launch deadline before a run exists', (t) => {
  const f = fixture(t);
  f.store.put('scheduled-work', {
    ...schedule,
    status: 'dispatching',
    runId: 'reserved',
    runConversationId: 'chat',
    dispatchCount: 1,
    endAt: 100,
  });
  const db = f.restart();
  f.scheduler(db).tick(100);
  const task = db.get<ScheduledWork>('scheduled-work', 'timer');
  assert.equal(task.status, 'limit_reached');
  assert.equal(task.runId, undefined);
  assert.equal(task.enabled, false);
  assert.deepEqual(f.launches, []);
  assert.equal(db.maybeRunHeader('reserved'), undefined);
});
test('a reserved final slot waits for legal hours then starts once with the same ID', (t) => {
  const f = fixture(t);
  f.store.put('scheduled-work', {
    ...schedule,
    status: 'dispatching',
    runId: 'reserved',
    runConversationId: 'chat',
    dispatchCount: 3,
    executionWindow: { timeZone: 'UTC', weekdays: [4], start: '01:00', end: '02:00' },
  });
  const db = f.restart();
  f.scheduler(db).tick(0);
  assert.equal(db.get<ScheduledWork>('scheduled-work', 'timer').deferredUntil, 3600000);
  assert.deepEqual(f.launches, []);
  const resumed = f.restart();
  f.scheduler(resumed).tick(3600000);
  f.scheduler(resumed).tick(3600001);
  assert.deepEqual(f.launches, ['reserved']);
  assert.equal(resumed.get<ScheduledWork>('scheduled-work', 'timer').dispatchCount, 3);
});
test('goals share admission across wakes, children and restart without spending rejected tree slots', (t) => {
  const f = fixture(t);
  const settings = () =>
    ({
      taskBudget: { maxRequests: 2 },
      goalBudget: { maxRequests: 3, maxTokens: 1000, maxSeconds: 7200, maxUsd: 1 },
    }) as Settings;
  let db = f.store;
  const wake = (id: string, scheduleId = 'timer') => {
    db.put('scheduled-work', { ...schedule, id: scheduleId, runId: id, runConversationId: 'chat' });
    const run = db.put('run', start(id, { scheduledTaskId: scheduleId }));
    const budget = new TaskBudget(db, settings);
    budget.initialize(run);
    return { run, budget };
  };
  const first = wake('first');
  first.budget.reserveSearch(first.run, profile, 'test')!.settle(measured);
  const child = start('worker', { parentRunId: 'first', scheduledTaskId: undefined });
  first.budget.reserveSearch(child, profile, 'child')!.settle(measured);
  const deadline = first.budget.deadline(child);
  assert.equal(deadline, first.run.createdAt + 7200000);
  db = f.restart();
  const second = wake('second');
  assert.equal(second.budget.deadline(second.run), deadline);
  second.budget.reserveSearch(second.run, profile, 'automatic review')!.settle(measured);
  const third = wake('third');
  assert.throws(() => third.budget.reserveSearch(third.run, profile, 'test'), {
    code: 'TASK_BUDGET_REQUESTS',
  });
  assert.equal(db.get<any>('task-budget', 'third').requests, 0);
  const summary = goalBudgetSummary(db, 'timer', 'chat')!;
  assert.equal(summary.requests, 3);
  assert.equal(summary.remainingRequests, 0);
  assert.equal(summary.tokens, 45);
  assert.equal(summary.remainingTokens, 955);
  assert.equal(summary.usd, 45 / 1e6);
  assert.equal(goalBudgetSummary(db, 'timer', 'another'), undefined);
  const unrelated = wake('unrelated', 'different');
  unrelated.budget.reserveSearch(unrelated.run, profile, 'other goal')!.settle(measured);
  assert.equal(goalBudgetSummary(db, 'different', 'chat')?.requests, 1);
});
test('unpriced usage is unknown and a later cost cap cannot erase that uncertainty', (t) => {
  const { store } = fixture(t);
  let caps: Settings['goalBudget'] = { maxRequests: 10 };
  const budget = new TaskBudget(store, () => ({ goalBudget: caps }) as Settings);
  const run = start('initial');
  store.put('scheduled-work', { ...schedule, runId: run.id });
  budget.initialize(run);
  budget
    .reserveSearch(
      run,
      { ...profile, prices: { input: null, output: null, cached: null } },
      'test',
    )!
    .settle(measured);
  assert.equal(goalBudgetSummary(store, 'timer', 'chat')?.usd, null);
  caps = { maxUsd: 2 };
  const next = start('next');
  store.put('scheduled-work', { ...schedule, runId: next.id });
  budget.initialize(next);
  assert.throws(() => budget.reserveSearch(next, profile, 'query'), {
    code: 'TASK_BUDGET_UNMEASURED',
  });
});
test('deferred decisions and unknown operation outcomes persist different stop reasons', async (t) => {
  const { store } = fixture(t);
  for (const code of ['DECISIONS_DEFERRED', 'OUTCOME_UNKNOWN']) {
    const run = store.put('run', start(code, { recoveryOnly: code === 'OUTCOME_UNKNOWN' }));
    if (run.recoveryOnly) store.beginEffect(run.id, 'test', {});
    else {
      store.put('input', {
        id: 'deferred',
        runId: run.id,
        conversationId: 'chat',
        kind: 'approval',
        payload: { action: 'command' },
        answer: null,
        status: 'deferred',
      });
      store.event('chat', run.id, 'input.deferred', { id: 'deferred' });
    }
    assert.equal(await finalizeRun(store, run, new FileScope([])), 'interrupted');
    assert.equal(store.runHeader(run.id).termination?.code, code);
    assert.equal(store.eventsForRun(run.id, ['run.termination'])[0].data.code, code);
  }
  assert.equal(store.unknownEffects('chat').length, 1);
  assert.equal(store.get<any>('input', 'deferred').answer, null);
});
test('a held file edit leaves independent checks actionable and labels only related tasks', async (t) => {
  const { store, conversation } = fixture(t);
  store.put('conversation', { ...conversation, permission: 'auto', continuousReview: true });
  const run = store.put('run', start('active', { scheduledTaskId: undefined, checkpoints: [] }));
  store.put('task-board', {
    id: run.id,
    revision: 1,
    tasks: [
      { id: 'edit', title: 'held', status: 'running', artifacts: ['@0/output.txt'], dependsOn: [] },
      { id: 'publish', title: 'after', status: 'pending', dependsOn: ['edit'] },
      { id: 'inspect', title: 'Independent', status: 'pending', dependsOn: [] },
      { id: 'audit', title: 'Review', status: 'pending', dependsOn: [] },
    ],
  });
  store.put('input', {
    id: 'held',
    runId: run.id,
    conversationId: 'chat',
    kind: 'approval',
    answer: null,
    status: 'deferred',
    payload: { action: 'file-write', fileChanges: [{ path: 'output.txt' }] },
  });
  store.event('chat', run.id, 'input.deferred', { id: 'held' });
  const progress = new UnattendedProgress(store, {} as Configuration);
  assert.equal(progress.next(run), true);
  assert.match(run.checkpoints.at(-1)!.content, /"next":"inspect"/);
  assert.equal(await finalizeRun(store, run, new FileScope([])), 'interrupted');
  const reason = store.eventsForRun(run.id, ['run.termination'])[0].data;
  assert.deepEqual(reason.decisionLinks, [{ inputId: 'held', taskIds: ['edit', 'publish'] }]);
  assert.deepEqual(reason.independentCandidates, ['inspect', 'audit']);
  assert.equal(store.get<any>('input', 'held').answer, null);
});
test('same-chat goal checkpoints reject other goals, stale acceptance criteria and stale reports', (t) => {
  const { store } = fixture(t);
  store.put('personal-goal', { id: 'a', scheduleId: 'timer', conversationId: 'chat', revision: 2 });
  store.put('personal-goal', { id: 'b', scheduleId: 'other', conversationId: 'chat', revision: 2 });
  store.put('scheduled-work', { ...schedule, runId: 'wake', personalGoalId: 'a' });
  store.put('run', start('wake'));
  const input = {
    goalId: 'a',
    goalRevision: 2,
    revision: 0,
    summary: 'report',
    nextAction: 'check',
    blockers: [],
    milestones: [],
  };
  const checkpoint = (extra = {}) => goalProgress(store, 'chat', { ...input, ...extra }, 'wake');
  assert.throws(() => checkpoint({ goalId: 'b' }), { code: 'SCOPE' });
  assert.throws(() => checkpoint({ goalRevision: 1 }), { code: 'CONFLICT' });
  assert.equal(checkpoint().revision, 1);
  assert.throws(() => checkpoint(), { code: 'CONFLICT' });
});

function inspection(store: Store, conversation: Conversation, run: Run, files = new FileScope([])) {
  let invoke!: (args: object, context: ToolContext) => Promise<{ content: string }>;
  installPlanning({
    add(tool) {
      if (tool.name === 'inspect_plan') invoke = tool.run as typeof invoke;
    },
  } as ToolRegistry);
  return async (args = {}) =>
    JSON.parse(
      (
        await invoke(args, {
          store,
          conversation,
          run,
          files,
          signal: new AbortController().signal,
        } as unknown as ToolContext)
      ).content,
    );
}
test('two wakes see only their pinned plan, follow confirmed successors and reject changes mid-wake', async (t) => {
  const f = fixture(t);
  const board = (id: string, revision: number) => {
    f.store.put('run', start(id, { scheduledTaskId: undefined, status: 'interrupted' }));
    f.store.put('task-board', {
      id,
      revision,
      tasks: [
        { id: 'proof', title: 'Check', status: 'done', dependsOn: [], requireIndependent: true },
        { id: 'delivery', title: 'Delivery', status: 'pending', dependsOn: ['proof'] },
        {
          id: 'ready',
          title: 'Next ' + id,
          status: 'pending',
          dependsOn: [],
          acceptance: 'confirm',
        },
      ],
    });
  };
  board('original', 3);
  board('other', 6);
  f.store.put('board-restrictions', {
    id: 'original',
    conversationId: 'chat',
    sourceRunId: 'prior',
    skipped: ['blocked'],
    review: ['manual'],
  });
  f.store.put('scheduled-work', { ...schedule, planSourceRunId: 'original' });
  const service = f.scheduler(f.store);
  service.tick(1);
  const run = f.store.runHeader(f.launches[0]);
  const inspect = inspection(f.store, f.conversation, run);
  const first = await inspect();
  assert.deepEqual(f.store.get<any>('board-restrictions', run.id).skipped, ['blocked']);
  assert.deepEqual(f.store.get<any>('board-restrictions', run.id).review, ['manual']);
  assert.equal(first.scope, 'linked-scheduled-plan');
  assert.equal(first.readOnly, true);
  assert.equal(first.board.id, 'original');
  assert.deepEqual(first.ready, ['ready']);
  assert.equal(first.board.tasks[0].state, 'review-required');
  assert.equal(first.board.tasks[1].state, 'waiting');
  assert.equal((await inspect({ taskId: 'ready' })).board.tasks[0].acceptance, 'confirm');
  board('successor', 4);
  f.store.put('board-successor', { id: 'original', runId: 'successor' });
  f.store.put('board-continuation', {
    id: 'successor',
    sourceRunId: 'original',
    conversationId: 'chat',
    revision: 3,
  });
  assert.equal((await inspect()).unavailable, true);
  f.store.put('run', { ...run, status: 'completed' });
  service.tick(2);
  const db = f.restart();
  f.scheduler(db).tick(60001);
  const second = await inspection(db, f.conversation, db.runHeader(f.launches[1]))();
  assert.equal(second.board.id, 'successor');
  assert.equal(second.board.revision, 4);
  assert.equal(db.get<any>('task-board', 'original').revision, 3);
  assert.equal(db.get<any>('task-board', 'successor').tasks[0].status, 'done');
  assert.equal(db.maybe('task-board', f.launches[1]), undefined);
});
