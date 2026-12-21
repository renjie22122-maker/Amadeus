import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Conversation, Run } from '../shared/types.js';
import { TaskBoard } from '../server/services/task-board.js';
import { Store } from '../server/storage/store.js';
import { installPlanning } from '../server/tools/planning.js';
import type { ToolContext } from '../server/contracts/tool-context.js';
import type { ToolRegistry } from '../server/tools/registry.js';

function fixture(t: TestContext, project = false) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const conversation = {
    id: 'local',
    permission: 'auto',
    projectId: project ? 'p' : null,
  } as Conversation;
  if (project) store.put('project', { id: 'p', folders: ['original'] });
  store.put('conversation', conversation);
  const run = (id: string, createdAt: number, values: Partial<Run> = {}) =>
    store.put('run', {
      id,
      createdAt,
      updatedAt: createdAt,
      status: 'interrupted',
      conversationId: conversation.id,
      depth: 0,
      parentRunId: null,
      ...values,
    } as Run);
  const current = run('current', 100, { status: 'running' });
  const plan = (source: Run, titles: string[]) =>
    new TaskBoard(store).create(
      source,
      titles.map((title, index) => ({
        id: 'private-id-' + index,
        title,
        acceptance: 'private-criteria',
        dependsOn: [],
      })),
      0,
    );
  let inspectPlan!: (args: object, context: ToolContext) => Promise<{ content: string }>;
  installPlanning({
    add(tool) {
      if (tool.name === 'inspect_plan') inspectPlan = tool.run as typeof inspectPlan;
    },
  } as ToolRegistry);
  async function inspect(values: Partial<Run> = {}, settings: Partial<Conversation> = {}) {
    const ctx = {
      store,
      run: { ...current, ...values },
      conversation: { ...conversation, ...settings },
      config: { get: () => ({ profiles: [] }) },
    } as unknown as ToolContext;
    return JSON.parse((await inspectPlan({}, ctx)).content);
  }
  return { store, run, plan, current, inspect };
}

test('empty plan inspection reports its scope and never treats absence as verified completion', async (t) => {
  const { inspect } = fixture(t);
  const result = await inspect();
  assert.equal(result.scope, 'current-run-tree');
  assert.match(result.guidance, /does not establish/);
  assert.deepEqual(result.board, { id: 'current', revision: 0, tasks: [] });
  assert.deepEqual(result.ready, []);
  assert.deepEqual(result.history, { readOnly: true, plans: [], hasMore: false });
});

test('history hints follow source turns across boardless work without claiming or modifying tasks', async (t) => {
  const { store, run, plan, current, inspect } = fixture(t);
  const prior = run('prior', 1);
  const board = plan(prior, [
    'Review outputs',
    'Check credentials token=private-credential',
    '@0/private-path',
    'later title',
  ]);
  board.tasks[0].evidence = [982222];
  board.tasks[0].note = 'private-note';
  store.put('task-board', board);
  store.event('local', 'prior', 'tool.completed', { name: 'read_file', output: 'private-receipt' });
  const later = run('later', 2, { status: 'completed' });
  store.event('local', later.id, 'tool.completed', {
    name: 'run_command',
    output: 'private-later-receipt',
  });
  const result = await inspect();
  assert.deepEqual(result.board, { id: current.id, revision: 0, tasks: [] });
  assert.deepEqual(result.history.plans, [
    {
      turn: 1,
      revision: board.revision,
      taskCount: 4,
      openTitles: ['Review outputs', '[omitted]', '[omitted]'],
    },
  ]);
  assert.match(result.guidance, /specify the turn/);
  assert.match(result.guidance, /no permissions or acceptance/);
  assert.doesNotMatch(JSON.stringify(result), /private-|982222|later title/);
  assert.deepEqual(store.get('task-board', prior.id), board);
  assert.ok(!store.maybe('board-successor', prior.id));
  assert.ok(!store.maybe('task-board', current.id));
  plan(current, ['New plan']);
  const live = await inspect();
  assert.equal(live.history, undefined);
  assert.equal(live.board.tasks[0].title, 'New plan');
  assert.doesNotMatch(JSON.stringify(live), /Review outputs/);
});

test('only bounded current-conversation history is included and superseded plans stay hidden', async (t) => {
  const { store, run, plan, inspect } = fixture(t);
  for (const n of [1, 2, 3, 4])
    plan(run('r' + n, n), ['Plan ' + n + ' ' + 'Long task '.repeat(18)]);
  const old = run('superseded', 5);
  plan(old, ['private-superseded']);
  run('successor', 6, { status: 'completed' });
  store.put('board-successor', { id: old.id, runId: 'successor' });
  store.put('conversation', { id: 'foreign', permission: 'ask' });
  plan(run('other', 7, { conversationId: 'foreign' }), ['private-other']);
  plan(run('scheduled', 8, { scheduledTaskId: 'timer' }), ['private-scheduled']);
  const result = await inspect();
  assert.deepEqual(
    result.history.plans.map((p: { turn: number }) => p.turn),
    [4, 3, 2],
  );
  assert.equal(result.history.hasMore, true);
  assert.equal(result.history.plans[0].openTitles[0].length, 96);
  assert.doesNotMatch(JSON.stringify(result), /private-|Plan 1/);
});

test('restricted, child, remote and recovery contexts do not receive historical hints', async (t) => {
  const { run, plan, inspect } = fixture(t);
  plan(run('prior', 1), ['private-history']);
  run('root', 2);
  for (const flags of [
    { parentRunId: 'root', depth: 1 },
    { scheduledTaskId: 'timer' },
    { recoveryOnly: true },
    { controlTicket: 'x' },
    { recoveredFrom: 'prior' },
  ]) {
    const result = await inspect(flags);
    assert.equal(result.history, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private-history/);
  }
  for (const flags of [
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { remoteSharedKnowledge: true },
    { archived: true },
    { isolationId: 'isolation' },
    { parentId: 'parent' },
    { allowedTools: ['inspect_plan'] },
  ]) {
    const result = await inspect({}, flags);
    assert.equal(result.history, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private-history/);
  }
});

test('a workspace change hides previous project task titles', async (t) => {
  const { store, run, plan, inspect } = fixture(t, true);
  plan(run('prior', 1), ['Original title']);
  assert.equal((await inspect()).history.plans.length, 1);
  store.put('project', { id: 'p', folders: ['other'] });
  assert.deepEqual((await inspect()).history.plans, []);
});
