import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ToolContext } from '../server/contracts/tool-context.js';
import type { BoardTask } from '../server/services/task-board.js';
import { Store } from '../server/storage/store.js';
import { installWorkflowDoctor, workflowCheckpoint } from '../server/tools/workflow-doctor.js';

const task = (id: string, fields: Partial<BoardTask> = {}): BoardTask => ({
  id,
  status: 'pending',
  execution: 'read-only',
  title: 'private title',
  acceptance: 'private contract',
  note: 'private note',
  evidence: [],
  dependsOn: [],
  owner: null,
  ...fields,
});
function fixture(t: TestContext, tasks: BoardTask[] = []) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = store.put('run', {
    id: 'r',
    conversationId: 'chat',
    status: 'running',
    parentRunId: null,
    depth: 0,
    createdAt: 1,
    checkpoints: [],
  });
  const conversation = store.put('conversation', {
    id: 'chat',
    permission: 'auto',
    continuousReview: true,
    profileId: 'p',
    teamStrategy: 'auto',
  });
  store.put('task-board', { id: run.id, revision: 4, tasks });
  const settings = {
    profiles: [{ id: 'p' }],
    maxChildren: 3,
    maxAgentDepth: 2,
    maxParallelRuns: 3,
    recoveryPlugin: {
      mode: 'unattended',
      retryMax: 6,
      continueMax: 2,
      windowMinutes: 15,
      resumeOnRestart: true,
    },
  };
  const ctx = {
    store,
    run,
    conversation,
    config: { get: () => settings },
  } as unknown as ToolContext;
  let tool: any;
  installWorkflowDoctor({ add: (d: unknown) => (tool = d) } as any);
  assert.equal(tool.name, 'workflow_doctor');
  assert.equal(tool.effect, 'read');
  assert.equal(tool.schema.strict().safeParse({ conversationId: 'other' }).success, false);
  function inspect() {
    const before = store.db.prepare('SELECT total_changes() AS changes').get();
    const raw = tool.run({}, ctx).content;
    assert.deepEqual(store.db.prepare('SELECT total_changes() AS changes').get(), before);
    assert.doesNotMatch(raw, /private/);
    return JSON.parse(raw);
  }
  return { store, ctx, settings, inspect };
}

test('the lead receives bounded run-start hints without cross-channel disclosure', (t) => {
  const { ctx } = fixture(t, [task('a'), task('b', { dependsOn: ['a'] })]);
  ctx.conversation.projectId = 'project';
  const snapshot = workflowCheckpoint(ctx);
  assert(snapshot && 'remaining' in snapshot);
  assert.equal(snapshot.remaining, 2);
  assert.deepEqual(snapshot.readyPositions, [1]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
  ctx.conversation.remoteChatOnly = true;
  assert.equal(workflowCheckpoint(ctx), undefined);
});

test('workflow doctor ranks disjoint work while withholding transitive gaps and challenged dependencies', (t) => {
  const { store, inspect } = fixture(t, [
    task('leaf', { dependsOn: ['middle'] }),
    task('middle', { dependsOn: ['source'], status: 'done' }),
    task('source', { status: 'done', requireIndependent: true }),
    task('private-id', { execution: 'isolated', writePaths: ['private-folder'], priority: 2 }),
    task('other', { readPaths: ['private-folder/subfile'] }),
    task('independent'),
    task('review', { status: 'done' }),
    task('dependent', { dependsOn: ['review'] }),
    task('closed', { status: 'done' }),
    task('blocked', { status: 'blocked', execution: 'isolated', writePaths: ['pending'] }),
    task('overlap', { readPaths: ['pending/a'] }),
  ]);
  store.put('task-challenge', { id: 'c', root: 'r', status: 'open', taskId: 'review' });
  store.put('board-continuation', { id: 'r', conversationId: 'chat', revision: 3 });
  const d = inspect();
  assert.equal(d.scope, 'inherited');
  assert.equal(d.plan.inheritedRevision, 3);
  assert.equal(d.plan.recordedSatisfied, 1);
  assert.deepEqual(d.plan.dependency, [1, 2, 8]);
  assert.deepEqual(d.plan.verify, [3]);
  assert.deepEqual(d.plan.challenged, [7]);
  assert.deepEqual(d.plan.ready, [4, 5, 6]);
  assert.deepEqual(d.plan.conflict, [11]);
  assert.deepEqual(d.swarm.candidates, [4, 6]);
});
test('workflow doctor respects worker ownership, released capacity, scheduler and delegation policy', (t) => {
  const { store, inspect, settings, ctx } = fixture(t, [
    task('busy', { status: 'running', owner: 'worker' }),
    task('exited', { status: 'running', owner: 'former' }),
    task('missing', { status: 'running', owner: 'foreign' }),
    task('a'),
    task('b'),
  ]);
  settings.maxChildren = 2;
  store.put('run', {
    id: 'worker',
    conversationId: 'worker-chat',
    status: 'running',
    parentRunId: 'r',
    depth: 1,
  });
  store.put('run', {
    id: 'former',
    conversationId: 'worker-2',
    status: 'failed',
    parentRunId: 'r',
    depth: 1,
  });
  store.put('run', {
    id: 'foreign',
    conversationId: 'other',
    status: 'failed',
    parentRunId: null,
    depth: 0,
  });
  const d = inspect();
  assert.deepEqual(d.plan.activeWorker, [1]);
  assert.deepEqual(d.plan.inspectHandoff, [2]);
  assert.deepEqual(d.plan.missingOwner, [3]);
  assert.equal(d.swarm.remainingSlots, 1);
  assert.deepEqual(d.swarm.candidates, [4]);
  store.put('team-scheduling', { id: 'r', enabled: true });
  assert.deepEqual(inspect().swarm.candidates, []);
  store.put('team-scheduling', { id: 'r', enabled: false });
  ctx.conversation.teamStrategy = 'off';
  assert.deepEqual(inspect().swarm.candidates, []);
});
test('workflow doctor reports retry ceilings without double counting restored or quick attempts', (t) => {
  const { store, ctx, inspect } = fixture(t);
  for (const row of [
    { attempt: 1, plugin: true, recoveryKind: 'empty' },
    { attempt: 3, plugin: true, recoveryKind: 'transport' },
    { attempt: 3, plugin: true, recoveryKind: 'transport', resumed: true },
    { attempt: 8, recoveryKind: 'transport' },
  ])
    store.event('chat', 'r', 'model.reconnecting', { ...row, failure: 'private provider data' });
  store.event('other', 'r', 'model.reconnecting', {
    attempt: 6,
    plugin: true,
    recoveryKind: 'transport',
  });
  const r = inspect().recovery;
  assert.equal(r.inScope, true);
  assert.equal(r.transport.remainingCeiling, 3);
  assert.equal(r.emptyResponse.remainingCeiling, 1);
  ctx.conversation.continuousReview = false;
  assert.equal(inspect().recovery.inScope, false);
});
test('workflow doctor treats a stale heartbeat as unresolved and does not replay or settle effects', (t) => {
  const { store, inspect } = fixture(t, [task('a')]);
  const e = store.beginEffect('r', 'background_command', { command: 'private payload' });
  store.put('effect-reference', { id: e, runId: 'r', protocol: 'command-job', jobId: 'j' });
  const job = {
    id: 'j',
    effectId: e,
    conversationId: 'chat',
    runId: 'r',
    status: 'running',
    updatedAt: Date.now() - 60000,
  };
  store.put('command-job', job);
  const first = inspect();
  assert.equal(first.effects.staleCommandReceipts, 1);
  assert.equal(first.inspectOnly, true);
  assert.deepEqual(first.swarm.candidates, []);
  store.put('command-job', { ...job, updatedAt: Date.now() });
  assert.equal(inspect().effects.commands, 1);
  assert.equal(inspect().effects.staleCommandReceipts, 0);
  store.beginEffect('r', 'write_file', { path: 'private file' });
  const last = inspect();
  assert.equal(last.effects.unknown, 1);
  assert.equal(last.inspectOnly, true);
  assert.deepEqual(last.swarm.candidates, []);
  assert.equal(store.unknownEffects('chat').length, 2);
});
test('workflow doctor preserves deferred and pending decisions while excluding unrelated requests', (t) => {
  const { store, inspect } = fixture(t, [task('a')]);
  store.event('chat', 'r', 'input.deferred', { id: 'd' });
  const input = {
    id: 'd',
    runId: 'r',
    conversationId: 'chat',
    status: 'deferred',
    answer: null,
    payload: { reason: 'private reason' },
  };
  store.put('input', input);
  store.put('input', { ...input, id: 'p', status: 'pending' });
  store.put('input', { ...input, id: 'foreign', conversationId: 'other', status: 'pending' });
  const report = inspect();
  assert.equal(report.effects.pending, 1);
  assert.equal(report.effects.deferred, 1);
  assert.equal(report.grantsPermission, false);
  store.put('input', {
    ...input,
    payload: { deferredResolution: { kind: 'file-match', files: 1 } },
  });
  assert.equal(inspect().effects.deferred, 0);
});
test('empty scheduled board defers linked source to the host and never imports historical content', (t) => {
  const { store, inspect, ctx } = fixture(t);
  assert.match(inspect().next.join(' '), /empty board/i);
  ctx.run.scheduledTaskId = 'wake';
  store.put('schedule-plan-binding', { id: 'r', sourceRunId: 'private-source' });
  const d = inspect();
  assert.match(d.next.join(' '), /linked=true/);
  assert.equal(d.plan.total, 0);
});
test('prioritize upstream work without suggesting writes in a read-only scope', (t) => {
  const { inspect, ctx } = fixture(t, [
    task('other'),
    task('foundation'),
    task('follow', { dependsOn: ['foundation'] }),
    task('write', { execution: 'isolated' }),
    task('unspecified', { execution: undefined }),
  ]);
  ctx.conversation.permission = 'read-only';
  const d = inspect();
  assert.deepEqual(d.plan.ready, [2, 1]);
  assert.deepEqual(d.swarm.candidates, [2, 1]);
  assert.deepEqual(d.plan.permission, [4, 5]);
  ctx.run.recoveryOnly = true;
  const restricted = inspect();
  assert.deepEqual(restricted.plan.ready, []);
  assert.deepEqual(restricted.swarm.candidates, []);
  assert.equal(restricted.recovery.inScope, false);
});
test('workflow doctor does not read the lead board from restricted, child or mismatched contexts', (t) => {
  const { store, inspect, ctx } = fixture(t, [task('private-id')]);
  const c = ctx.conversation;
  for (const patch of [
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { parentId: 'x' },
    { archived: true },
    { allowedTools: ['workflow_doctor'] },
    { id: 'other' },
  ]) {
    ctx.conversation = { ...c, ...patch };
    assert.equal(inspect().scope, 'unavailable');
  }
  ctx.conversation = c;
  ctx.run.depth = 1;
  assert.equal(inspect().scope, 'unavailable');
  ctx.run.depth = 0;
  store.put('board-workspace', { id: 'r', conversationId: 'other', key: 'private' });
  assert.equal(inspect().scope, 'unavailable');
});
