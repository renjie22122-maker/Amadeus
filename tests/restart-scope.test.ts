import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Conversation, Run, Settings } from '../shared/types.js';
import { restartBinding, swarmBinding } from '../server/core/restart-scope.js';
import type { Configuration } from '../server/services/settings.js';
import { TaskBoard } from '../server/services/task-board.js';
import { Store } from '../server/storage/store.js';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const profile = {
    id: 'example',
    model: 'test',
    baseUrl: 'https://example.invalid/',
    transport: 'openai-chat',
    apiKey: 'do-not-store-in-restart',
  };
  const settings = {
    profiles: [profile],
    commandBackend: 'docker',
    recoveryPlugin: {
      mode: 'unattended',
      resumeOnRestart: true,
      retryMax: 3,
      continueMax: 1,
      windowMinutes: 15,
    },
  } as Settings;
  const config = { get: () => settings, profile: () => profile } as unknown as Configuration;
  const chat = {
    id: 'chat',
    profileId: profile.id,
    reasoning: 'auto',
    projectId: null,
    permission: 'auto',
    continuousReview: true,
  } as Conversation;
  const run = {
    id: 'lead',
    conversationId: chat.id,
    status: 'running',
    createdAt: Date.now(),
    depth: 0,
    parentRunId: null,
    checkpoints: [],
    profileId: profile.id,
    reasoning: 'auto',
    maxSteps: 20,
  } as unknown as Run;
  store.put('conversation', chat);
  store.put('run', run);
  const user = (text: string, origin = 'user') =>
    store.event(chat.id, run.id, 'user.message', { text, origin });
  user('Finish this task');
  const bind = () => restartBinding(store, config, store.runHeader(run.id));
  assert.match(bind()!, /^[0-9a-f]{64}$/);
  return { store, settings, config, profile, chat, run, user, bind };
}

test('restart scope is stable, private and read-only without a board, and binds current execution authority', (t) => {
  const { store, chat, settings, profile, run, bind } = fixture(t);
  const key = bind();
  store.put('model-retry-wait', { id: run.id });
  store.put('plan-restart', { id: run.id });
  store.put('conversation', { ...chat, title: 'new name', pinned: true, updatedAt: 999 });
  store.put('run', { ...run, modelCalls: 2, updatedAt: 999 });
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get()?.n;
  const before = changes();
  assert.equal(bind(), key);
  assert.equal(changes(), before);
  store.put('conversation', { ...chat, execution: { backend: 'approval-host', network: 'host' } });
  assert.notEqual(bind(), key);
  store.put('conversation', chat);
  settings.hostCommandPolicy = 'manual';
  assert.notEqual(bind(), key);
  delete settings.hostCommandPolicy;
  profile.model = 'another';
  assert.notEqual(bind(), key);
  profile.model = 'test';
  assert.equal(bind(), key);
  for (const commandMode of ['swarm', 'goal', 'skill']) {
    store.put('run', { ...run, commandMode });
    assert.ok(bind());
    assert.notEqual(bind(), key);
  }
});

test('a board revision or workspace change invalidates a restart', (t) => {
  const { store, run, chat, bind } = fixture(t);
  const project = { id: 'p', folders: ['/example'] };
  store.put('conversation', { ...chat, projectId: project.id });
  store.put('project', project);
  const initial = bind();
  const board = new TaskBoard(store).create(
    run,
    [{ id: 'build', title: 'Build', acceptance: 'Build verified', dependsOn: [] }],
    0,
  );
  const key = bind();
  assert.ok(key);
  assert.notEqual(key, initial);
  store.put('task-board', { ...board, revision: board.revision + 1 });
  assert.notEqual(bind(), key);
  store.put('project', { ...project, folders: ['/different'] });
  assert.equal(bind(), undefined);
  store.put('project', { ...project, removedAt: 123 });
  assert.equal(bind(), undefined);
});

test('only a live local unattended root with matching permissions and model can resume', (t) => {
  const { store, run, chat, settings, bind, user } = fixture(t);
  settings.recoveryPlugin!.resumeOnRestart = false;
  assert.equal(bind(), undefined);
  settings.recoveryPlugin!.resumeOnRestart = true;
  settings.recoveryPlugin!.mode = 'off';
  assert.equal(bind(), undefined);
  settings.recoveryPlugin!.mode = 'all';
  for (const changes of [
    { permission: 'ask' },
    { permission: 'trusted' },
    { continuousReview: false },
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { remoteSharedKnowledge: true },
    { archived: true },
    { isolationId: 'copy' },
    { parentId: 'root' },
    { profileId: 'other' },
    { reasoning: 'high' },
  ]) {
    store.put('conversation', { ...chat, ...changes });
    assert.equal(bind(), undefined, JSON.stringify(changes));
  }
  store.put('conversation', chat);
  for (const changes of [
    { termination: { code: 'CANCELLED' } },
    { status: 'waiting_approval' },
    { status: 'completed' },
    { commandMode: 'computer' },
    { commandMode: 'lab' },
    { commandMode: 'review' },
    { executionBlock: {} },
    { controlTicket: 'x' },
    { scheduledTaskId: 'wake' },
    { providerFingerprint: 'changed' },
    { parentRunId: 'owner' },
  ]) {
    store.put('run', { ...run, ...changes });
    assert.equal(bind(), undefined, JSON.stringify(changes));
  }
  store.put('run', run);
  user('stop');
  assert.equal(bind(), undefined);
  user('start', 'automation');
  assert.equal(bind(), undefined);
  user('continue');
  assert.ok(bind());
  store.put('run', { ...run, id: 'later', createdAt: run.createdAt + 10, status: 'completed' });
  assert.equal(bind(), undefined);
});

test('unsettled operations, refused decisions and undelivered messages block the whole tree', (t) => {
  const { store, run, chat, bind } = fixture(t);
  const child = { ...run, id: 'helper', parentRunId: run.id, conversationId: 'member', depth: 1 };
  const childChat = { ...chat, id: child.conversationId, parentId: chat.id };
  store.put('conversation', childChat);
  store.put('run', child);
  assert.equal(bind(), undefined);
  store.put('run', { ...child, status: 'interrupted', termination: { code: 'CANCELLED' } });
  assert.equal(bind(), undefined);
  store.put('run', { ...child, status: 'completed' });
  for (const changes of [
    { projectId: 'another' },
    { remoteMemoryOnly: true },
    { isolationId: 'missing' },
  ]) {
    store.put('conversation', { ...childChat, ...changes });
    assert.equal(bind(), undefined);
  }
  store.put('conversation', childChat);
  assert.ok(bind());
  const scope = { id: 'item', runId: child.id, conversationId: child.conversationId };
  for (const [kind, changes] of [
    ['input', { status: 'pending' }],
    ['input', { status: 'denied' }],
    ['input', { status: 'deferred' }],
    ['runtime-inbox', { state: 'pending' }],
    ['user-inbox', { state: 'pending' }],
    ['isolation', { parentRunId: run.id, state: 'active' }],
    ['team-member-held', { id: run.id }],
    ['output-draft', { id: run.id }],
    ['chat-connection', {}],
    ['recovery-action', { status: 'waiting-check' }],
    ['command-job', { status: 'running' }],
    ['mcp-job', { status: 'unknown' }],
    ['media-job', { status: 'queued' }],
    ['team-control-operation', { root: run.id, state: 'reserved' }],
  ] as const) {
    const row = { ...scope, ...changes };
    store.put(kind, row);
    assert.equal(bind(), undefined, kind);
    store.remove(kind, row.id);
  }
  const effect = store.beginEffect(child.id, 'example', {});
  assert.equal(bind(), undefined);
  store.endEffect(effect, 'ok');
  store.put('command-job', { ...scope, status: 'completed' });
  store.event(chat.id, run.id, 'input.answered', { allow: true });
  assert.ok(bind());
  store.event(child.conversationId, child.id, 'input.answered', { allow: false });
  assert.equal(bind(), undefined);
});

test('original budget remains binding without resetting charges or admitting unknown usage', (t) => {
  const { store, run, chat, bind, settings } = fixture(t);
  const limits = { maxRequests: 5, maxTokens: 500, maxUsd: 1, maxSeconds: 300 };
  settings.taskBudget = limits;
  assert.equal(bind(), undefined);
  const budget = {
    id: run.id,
    conversationId: chat.id,
    limits,
    deadline: run.createdAt + 300000,
    requests: 1,
    tokens: 1,
    usd: 0.01,
    reservedTokens: 0,
    reservedUsd: 0,
  };
  store.put('task-budget', budget);
  const key = bind();
  assert.ok(key);
  store.put('task-budget', { ...budget, tokens: 20, requests: 2, usd: 0.02 });
  assert.equal(bind(), key);
  store.put('task-budget', { ...budget, limits: { ...limits, maxRequests: 7 } });
  assert.notEqual(bind(), key);
  for (const changes of [
    { deadline: Date.now() - 1 },
    { unmeasured: true },
    { unpriced: true },
    { reservedTokens: 10 },
    { requests: 5 },
    { tokens: 500 },
    { usd: 1 },
  ]) {
    store.put('task-budget', { ...budget, ...changes });
    assert.equal(bind(), undefined, JSON.stringify(changes));
  }
  settings.taskBudget = { maxRequests: 5 };
  store.put('task-budget', { ...budget, limits: settings.taskBudget, unmeasured: true });
  assert.ok(bind());
});

test('index upgrade preserves legacy records and catches existing pending state', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-restart-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.db');
  const old = new DatabaseSync(file);
  const job = JSON.stringify({
    id: 'job',
    conversationId: 'chat',
    runId: 'lead',
    status: 'running',
  });
  try {
    old.exec(
      'CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id))',
    );
    const insert = old.prepare('INSERT INTO records VALUES(?,?,?)');
    insert.run('command-job', 'job', job);
    insert.run('mcp-job', 'legacy', 'bad legacy data');
    insert.run('isolation', 'unrelated', 'bad legacy data');
  } finally {
    old.close();
  }
  const db = new Store(file);
  try {
    const { chat, run, config } = fixture(t);
    db.put('conversation', chat);
    db.put('run', run);
    db.event(chat.id, run.id, 'user.message', { text: 'Continue' });
    assert.equal(restartBinding(db, config, run), undefined);
    assert.equal(db.db.prepare("SELECT data FROM records WHERE id='job'").get()?.data, job);
    assert.equal(
      db.db.prepare("SELECT data FROM records WHERE id='legacy'").get()?.data,
      'bad legacy data',
    );
    db.put('command-job', { ...JSON.parse(job), status: 'completed' });
    assert.ok(restartBinding(db, config, run));
  } finally {
    db.close();
  }
});

function swarmFixture(t: TestContext, project = true) {
  const f = fixture(t),
    { store, settings, chat, run, config } = f;
  settings.recoveryPlugin!.resumePlans = true;
  const team = { ...chat, projectId: project ? 'project' : null };
  const roots = project ? ['D:/example'] : [join('chats', chat.id, 'files')];
  if (project) store.put('project', { id: 'project', folders: roots });
  store.put('conversation', team);
  const bind = (r = run, cursor = 0) => swarmBinding(store, config, store.runHeader(r.id), cursor);
  const member = (id: string, parent = run) => {
    const owner = store.get<Conversation>('conversation', parent.conversationId);
    const childChat = {
      ...team,
      id: id + '-chat',
      permission: 'read-only' as const,
      parentId: owner.id,
    };
    const child = {
      ...run,
      id,
      conversationId: childChat.id,
      parentRunId: parent.id,
      depth: parent.depth + 1,
      controlTicket: parent.id + ':' + id,
    };
    const binding = {
      id: childChat.id,
      owner: owner.id,
      roots: project ? roots : [join('chats', owner.id, 'files')],
      mode: 'read-only',
    };
    const receipt = {
      id: child.controlTicket,
      runId: parent.id,
      callId: id,
      tool: 'spawn_agent',
      state: 'completed',
      result: JSON.stringify({ runId: id, agentId: childChat.id }),
    };
    store.put('conversation', childChat);
    store.put('run', child);
    store.put('agent-binding', binding);
    store.put('coordination-receipt', receipt);
    return { child, childChat, binding, receipt };
  };
  return { ...f, chat: team, bind, member, roots };
}

test('swarm scope follows stable member lineage across queue, independent board revisions and peer activity', (t) => {
  const { store, run, bind, member, chat } = swarmFixture(t);
  const lead = bind();
  const { child, childChat } = member('worker');
  const key = bind(child);
  assert.ok(lead && key);
  assert.notEqual(lead, key);
  const peer = member('peer');
  store.put('task-board', { id: run.id, revision: 4, tasks: [] });
  store.put('run', { ...run, status: 'waiting_children' });
  store.put('run', { ...peer.child, status: 'queued' });
  assert.ok(bind(peer.child));
  assert.equal(bind(), lead);
  assert.equal(bind(child), key);
  store.put('runtime-inbox', {
    id: 'note',
    runId: child.id,
    conversationId: childChat.id,
    state: 'pending',
    origin: 'team',
    senderRunId: peer.child.id,
  });
  assert.equal(bind(child), key);
  store.put('runtime-inbox', {
    id: 'note',
    runId: child.id,
    conversationId: childChat.id,
    state: 'pending',
    origin: 'automation',
  });
  assert.equal(bind(child), key);
  for (const patch of [
    { origin: 'team', senderRunId: 'other' },
    { origin: 'user' },
    { origin: 'team', senderRunId: run.id, conversationId: 'foreign' },
  ]) {
    store.put('runtime-inbox', {
      id: 'note',
      runId: child.id,
      conversationId: childChat.id,
      state: 'pending',
      ...patch,
    });
    assert.equal(bind(), undefined);
    assert.equal(bind(child), undefined);
  }
  store.remove('runtime-inbox', 'note');
  store.put('run', { ...peer.child, status: 'completed' });
  store.put('run', { ...child, status: 'waiting_children' });
  assert.equal(bind(), lead);
  assert.equal(bind(child), key);
  const latest = store.selectedEvents(chat.id, ['user.message'], 1)[0];
  const e = store.event(chat.id, run.id, 'user.message', {
    text: 'Keep working and show a summary.',
    origin: 'user',
    steering: true,
  });
  store.put('user-inbox', {
    id: String(e.id),
    steering: true,
    state: 'pending',
    origin: 'user',
    runId: run.id,
    conversationId: chat.id,
  });
  assert.equal(bind(child), undefined);
  assert.equal(bind(child, latest.id), key);
  store.event(chat.id, run.id, 'user.message', { text: 'stop', origin: 'user', steering: true });
  assert.equal(bind(child, latest.id), undefined);
});

test('child scope rejects replacement authority, reserved control, stale parent, missing receipt or another active root', (t) => {
  const { store, bind, run, member, settings } = swarmFixture(t, false);
  const { child, childChat, binding, receipt } = member('worker');
  const nested = member('nested', child).child;
  const key = bind(nested);
  assert.ok(key);
  for (const patch of [
    { parentId: 'other' },
    { permission: 'auto' },
    { archived: true },
    { remoteMemoryOnly: true },
    { isolationId: 'unexpected' },
    { profileId: 'missing' },
  ]) {
    store.put('conversation', { ...childChat, ...patch });
    assert.equal(bind(nested), undefined, JSON.stringify(patch));
  }
  store.put('conversation', childChat);
  store.put('agent-binding', { ...binding, roots: ['different'] });
  assert.equal(bind(child), undefined);
  store.put('agent-binding', binding);
  for (const patch of [
    { state: 'prepared' },
    { result: '{}' },
    { runId: 'other' },
    { tool: 'create_plan' },
  ]) {
    store.put('coordination-receipt', { ...receipt, ...patch });
    assert.equal(bind(nested), undefined, JSON.stringify(patch));
  }
  store.put('coordination-receipt', receipt);
  const op = { id: 'control', root: run.id, kind: 'scale', state: 'reserved', next: child.id };
  store.put('run', { ...child, controlTicket: op.id });
  store.put('team-control-operation', op);
  assert.equal(bind(), undefined);
  store.put('team-control-operation', { ...op, state: 'completed' });
  assert.ok(bind(child));
  store.put('run', child);
  assert.equal(bind(nested), key);
  const foreign = { ...child, id: 'foreign', createdAt: child.createdAt - 1, parentRunId: null };
  store.put('run', foreign);
  assert.equal(bind(), undefined);
  store.put('run', { ...foreign, status: 'completed' });
  assert.equal(bind(nested), key);
  const effect = store.beginEffect(child.id, 'test', {});
  assert.equal(bind(), undefined);
  store.endEffect(effect, 'done');
  settings.taskBudget = { maxRequests: 4 };
  assert.equal(bind(child), undefined);
  const ledger = {
    id: run.id,
    conversationId: run.conversationId,
    limits: settings.taskBudget,
    requests: 3,
  };
  store.put('task-budget', ledger);
  assert.ok(bind(nested));
  store.put('task-budget', { ...ledger, requests: 4 });
  assert.equal(bind(nested), undefined);
});

test('isolated members accept their bound copy only, before any merge begins', (t) => {
  const { store, bind, run, roots, member } = swarmFixture(t);
  const { child, childChat, binding } = member('worker');
  const copy = {
    id: 'copy',
    parentRunId: run.id,
    roots: [join('isolated', 'copy', '0')],
    originals: roots,
    state: 'ready',
  };
  store.put('conversation', { ...childChat, permission: 'auto', isolationId: copy.id });
  store.put('agent-binding', { ...binding, mode: 'isolated' });
  store.put('isolation', copy);
  assert.ok(bind());
  assert.ok(bind(child));
  for (const patch of [
    { state: 'uncertain' },
    { state: 'merging' },
    { mergePlan: [] },
    { applied: [] },
  ]) {
    store.put('isolation', { ...copy, ...patch });
    assert.equal(bind(child), undefined);
    assert.equal(bind(), undefined);
  }
  for (const patch of [
    { state: 'merged' },
    { parentRunId: 'different' },
    { roots: ['D:/wrong'] },
    { originals: ['other'] },
  ]) {
    store.put('isolation', { ...copy, ...patch });
    assert.equal(bind(child), undefined);
  }
  store.put('isolation', {
    ...copy,
    roots: [join('isolated', 'copy', 'work', '0')],
    copyReport: { gitBaseline: 'abc' },
  });
  assert.ok(bind(child));
});
