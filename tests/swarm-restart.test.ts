import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AppError } from '../server/core/errors.js';
import { recoverModelWaits } from '../server/core/recovery-plugin.js';
import { Runtime } from '../server/core/runtime.js';
import type { ModelProvider, ModelResult } from '../server/providers/protocol.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import type { Conversation, ToolCall } from '../shared/types.js';

const reply = (content: string, ...calls: ToolCall[]): ModelResult => ({
  message: { role: 'assistant', content, calls },
  usage: { input: 10, output: 2, cached: 0, measured: true },
});
function pending(signal: AbortSignal) {
  return new Promise<never>((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
async function until(done: () => boolean, details: () => unknown) {
  const deadline = performance.now() + 30_000;
  while (!done()) {
    if (performance.now() >= deadline) assert.fail(JSON.stringify(details()));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
type Phase =
  | 'implicit wait'
  | 'explicit wait'
  | 'model'
  | 'queued sibling'
  | 'second restart'
  | 'completed sibling'
  | 'member cooldown'
  | 'mixed isolation'
  | 'unplanned';
type Block =
  | 'unknown effect'
  | 'no tickets'
  | 'missing copy'
  | 'pending approval'
  | 'changed member'
  | 'manual stop'
  | 'budget exhausted'
  | 'disabled';
async function exercise(t: TestContext, phase: Phase, abrupt: boolean, block?: Block) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-swarm-resume-'));
  const data = join(dir, 'data'),
    workspace = join(dir, 'project'),
    db = join(data, 'db.sqlite'),
    settings = join(data, 'config.json');
  await mkdir(data);
  await mkdir(workspace);
  const names = ['north', 'south'] as const;
  for (const name of ['root', ...names])
    await writeFile(join(workspace, name + '.txt'), 'checked ' + name);
  const twice = phase === 'second restart';
  const single = phase === 'queued sibling';
  const cooling = phase === 'member cooldown';
  const finishedSibling = phase === 'completed sibling' || cooling;
  const isolated = phase === 'mixed isolation';
  const planned = phase !== 'unplanned';
  const inFlight = phase === 'model';
  const explicit = phase === 'explicit wait' || inFlight || twice;
  const maxRequests =
    block === 'budget exhausted' ? 8 : twice ? 14 : isolated || inFlight ? 13 : 12;
  let store = new Store(db),
    config = new Configuration(settings);
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'test',
        name: 'Test',
        transport: 'openai-chat',
        baseUrl: 'https://example.invalid',
        model: 'test',
      },
    ],
    defaultProfileId: 'test',
    maxParallelRuns: single ? 1 : 3,
    recoveryPlugin: {
      mode: 'unattended',
      resumeOnRestart: true,
      resumePlans: true,
      retryMax: 8,
      continueMax: 2,
      windowMinutes: 90,
    },
    taskBudget: { maxRequests },
  });
  store.put('project', { id: 'p', name: 'Demo', folders: [workspace], createdAt: 1 });
  store.put('conversation', {
    id: 'chat',
    title: 'Shared evidence',
    projectId: 'p',
    profileId: 'test',
    reasoning: 'auto',
    permission: 'auto',
    continuousReview: true,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    archived: false,
    parentId: null,
    forkEvent: null,
    skillIds: [],
    knowledge: false,
    memory: false,
  });
  const calls = { root: 0, north: 0, south: 0 };
  let root = '',
    receipt = 0,
    afterRestart = false;
  const children = () => store.childRuns(root);
  const events = (id: string, type: string) => store.eventsForRun(id, [type]);
  const members = () => store.runMetadata().map((r) => [r.id, r.status, r.error]);
  const retrying = () => children().find((r) => events(r.id, 'model.reconnecting').length > 0);
  const provider: ModelProvider = {
    complete: async ({ messages, signal }) => {
      const facts = messages.findLast((m) => m.contextKind === 'runtime-snapshot')!.content;
      if (facts.includes('"depth":1')) {
        const name = names.find((n) =>
          messages.some((m) => m.content.includes('Inspect ' + n + '.txt')),
        );
        assert.ok(name, 'child retained original instructions');
        if (++calls[name] === 1)
          return reply('', {
            id: 'read-' + name,
            name: 'read_file',
            arguments: { path: name + '.txt' },
          });
        assert.ok(messages.some((m) => m.role === 'tool' && m.content.includes('checked ' + name)));
        if (cooling && !afterRestart) {
          if (name === 'south')
            throw Object.assign(
              new AppError(abrupt ? 'MODEL_HTTP_429' : 'MODEL_NETWORK', 'temporary outage'),
              { retryAfterMs: 180_000 },
            );
          // The independent worker completes only after the other enters
          // extended retry. The coordinator must not force it to wait too.
          await until(() => !!retrying() || signal.aborted, members);
          signal.throwIfAborted();
        }
        if (!afterRestart && !(finishedSibling && name === 'north')) return pending(signal);
        if (isolated && name === 'north') {
          if (calls.north === 3)
            return reply('', {
              id: 'copy-read',
              name: 'read_file',
              arguments: { path: 'local-only.txt' },
            });
          assert.ok(
            messages.some((m) => m.role === 'tool' && m.content.includes('member-private')),
          );
        }
        return reply('Verified ' + name + '.');
      }
      // The no-board variant starts directly with a root read.
      // A lost provider request counts as a step, but the model must still
      // choose its first wait when it resumes in the middle of that request.
      switch (++calls.root + Number(!planned) - Number(inFlight && afterRestart)) {
        case 1:
          return reply('', {
            id: 'plan',
            name: 'create_plan',
            arguments: {
              revision: 0,
              tasks: [
                {
                  id: 'inspect',
                  title: 'Review evidence',
                  acceptance: 'Read root.txt and collect both reports',
                },
              ],
            },
          });
        case 2:
          return reply('', { id: 'root-read', name: 'read_file', arguments: { path: 'root.txt' } });
        case 3:
          return reply(
            '',
            ...names.map((name) => ({
              id: 'delegate-' + name,
              name: 'spawn_agent',
              arguments: {
                task: 'Inspect ' + name + '.txt and return only the observed value.',
                ...(isolated && name === 'north' ? { mode: 'isolated' } : {}),
                deliverable: 'Return a concise report.',
              },
            })),
          );
        case 4:
          assert.equal(children().length, 2);
          if (inFlight && !afterRestart) return pending(signal);
          if (explicit)
            return reply('', {
              id: 'wait',
              name: 'wait_agents',
              arguments: { runIds: children().map((r) => r.id) },
            });
          // An attempted final answer parks the parent in DelegationManager.wait.
          return reply('Collecting member reports.');
        case 5:
          assert.ok(afterRestart);
          if (!planned) return reply('Collected both results.');
          assert.ok(messages.some((m) => m.role === 'tool' && m.content.includes('checked root')));
          return reply('', {
            id: 'finish',
            name: 'update_task',
            arguments: { revision: 1, id: 'inspect', status: 'done', evidence: [receipt] },
          });
        default:
          return reply('Verified all results.');
      }
    },
  };
  let runtime = new Runtime(store, config, data, () => provider);
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  root = runtime.start(
    'chat',
    '/swarm Review root.txt and delegate two independent checks.',
    inFlight ? 7 : 6,
    {
      commandMode: 'swarm',
    },
  ).id;
  const started = () =>
    calls.root === (planned ? 4 : 3) &&
    calls.north + calls.south === (single ? 2 : 4) &&
    (!finishedSibling || children().some((r) => r.status === 'completed')) &&
    store.runHeader(root).status === (phase === 'model' ? 'running' : 'waiting_children');
  await until(() => !runtime.active('chat') || started(), members);
  assert.ok(
    started(),
    JSON.stringify({
      calls,
      members: members(),
      outputs: events(root, 'tool.completed').map((e) => String(e.data.output).slice(0, 120)),
    }),
  );
  const waitingId = retrying()?.id;
  const retryEvents = () => events(waitingId!, 'model.reconnecting');
  if (cooling) {
    assert.ok(waitingId);
    const first = retryEvents()[0];
    assert.equal(first.data.extended, true);
    assert.equal(first.data.maxAttempts, 8);
    const sibling = children().find((r) => r.id !== waitingId)!;
    assert.ok(
      events(sibling.id, 'assistant.message').some((e) => e.id > first.id && e.data.final === true),
    );
  }
  const ids = [root, ...children().map((r) => r.id)];
  assert.equal(ids.length, 3);
  if (single) assert.equal(children().filter((r) => r.status === 'queued').length, 1);
  receipt = events(root, 'tool.completed').find((e) => e.data.name === 'read_file')!.id;
  const budget = () => store.get<{ requests: number; startedAt: number }>('task-budget', root);
  const spent = budget();
  assert.equal(spent.requests, single ? 6 : planned ? 8 : 7);
  const copyId = () =>
    children()
      .map((child) => store.get<Conversation>('conversation', child.conversationId).isolationId)
      .find(Boolean);
  const copy = copyId();
  if (isolated) {
    assert.ok(copy);
    const { roots } = store.get<{ roots: string[] }>('isolation', copy);
    assert.equal(roots[0], join(data, 'isolated', copy, '0'));
    await writeFile(join(roots[0], 'local-only.txt'), 'member-private');
    await writeFile(join(workspace, 'local-only.txt'), 'project');
  }
  if (block === 'manual stop') {
    runtime.stop(root);
    await until(() => !runtime.active('chat'), members);
  }
  if (block === 'no tickets') {
    for (const id of ids) store.remove('plan-restart', id);
    store.put('team-automation', {
      id: root,
      enabled: true,
      autoRecover: true,
      maxRecoveries: 1,
      costLimitUsd: null,
    });
  }
  const target = abrupt ? join(data, 'snapshot.sqlite') : db;
  if (abrupt) store.db.prepare('VACUUM INTO ?').run(target);
  await runtime.shutdown();
  store.close();
  store = new Store(target);
  config = new Configuration(settings);
  if (block === 'disabled') {
    const prev = config.get();
    config.save({ ...prev, recoveryPlugin: { ...prev.recoveryPlugin!, resumePlans: false } });
  }
  const child = store.runHeader(ids[1]);
  if (block === 'unknown effect') store.beginEffect(child.id, 'test', {});
  if (block === 'pending approval')
    store.put('input', {
      id: 'pending',
      runId: child.id,
      conversationId: child.conversationId,
      kind: 'approval',
      status: 'pending',
    });
  if (block === 'changed member') {
    const c = store.get<Conversation>('conversation', child.conversationId);
    store.put('conversation', { ...c, permission: 'auto' });
  }
  if (block === 'missing copy') {
    assert.ok(copy);
    const folder = join(data, 'isolated', copy, '0');
    await rename(folder, join(data, 'detached-copy'));
  }
  if (twice) {
    const first = recoverModelWaits(store, config);
    assert.deepEqual([...first].sort(), [...ids].sort());
    runtime = new Runtime(store, config, data, () => provider);
    runtime.restoreModelWaits(first);
    await until(() => (calls.north === 3 && calls.south === 3) || !runtime.active('chat'), members);
    assert.equal(store.runHeader(root).status, 'waiting_children');
    assert.equal(budget().requests, 10);
    await runtime.shutdown();
    store.close();
    store = new Store(target);
    config = new Configuration(settings);
  }
  afterRestart = true;
  const keys = recoverModelWaits(store, config);
  runtime = new Runtime(store, config, data, () => provider);
  assert.equal(keys.length > 0, !block, JSON.stringify({ keys, members: members() }));
  runtime.restoreModelWaits(keys);
  runtime.restoreModelWaits(keys);
  if (block === 'no tickets') {
    assert.equal(store.get<{ enabled: boolean }>('team-automation', root).enabled, false);
    assert.equal(events(root, 'plan.restart-blocked').length, 1);
    await runtime.teamAutomation.tick();
  }
  if (cooling) {
    await until(() => retryEvents().length > 1 || !runtime.active('chat'), members);
    const [first, resumed] = retryEvents();
    assert.equal(resumed?.data.resumed, true);
    assert.equal(resumed.data.retryAt, first.data.retryAt);
    assert.equal(resumed.data.attempt, first.data.attempt);
    assert.equal(budget().requests, spent.requests);
    assert.equal(calls.south, 2);
    const now = Date.now;
    t.mock.method(Date, 'now', () => now() + 240_000);
  }
  await until(
    () =>
      ids.every((id) =>
        ['completed', 'interrupted', 'failed'].includes(store.runHeader(id).status),
      ),
    members,
  );
  assert.deepEqual(
    store
      .runMetadata()
      .map((r) => r.id)
      .sort(),
    [...ids].sort(),
  );
  assert.equal(budget().startedAt, spent.startedAt);
  const requests = ids.reduce((n, id) => n + events(id, 'model.started').length, 0);
  assert.equal(budget().requests, requests);
  assert.equal(requests, calls.root + calls.north + calls.south);
  const tools = ids.flatMap((id) => events(id, 'tool.started').map((e) => e.data.name));
  assert.equal(tools.filter((n) => n === 'spawn_agent').length, 2);
  assert.equal(tools.filter((n) => n === 'wait_agents').length, Number(explicit));
  assert.equal(tools.filter((n) => n === 'create_plan').length, Number(planned));
  assert.equal(events(root, 'user.message').length, 1);
  if (block) {
    assert.equal(requests, spent.requests);
    if (block === 'unknown effect')
      assert.equal(store.unknownEffects(child.conversationId).length, 1);
  } else {
    assert.deepEqual(
      ids.map((id) => store.runHeader(id).status),
      ['completed', 'completed', 'completed'],
      JSON.stringify(members()),
    );
    assert.equal(
      requests,
      single || finishedSibling ? 11 : !planned ? 10 : twice ? 14 : isolated || inFlight ? 13 : 12,
    );
    if (isolated) {
      assert.equal(copyId(), copy);
      assert.equal(store.get<{ state: string }>('isolation', copy!).state, 'ready');
    }
    if (twice) {
      assert.equal(events(root, 'plan.resumed').at(-1)?.data.attempt, 2);
      for (const member of children())
        assert.equal(events(member.id, 'plan.resumed').at(-1)?.data.attempt, 2);
    }
    if (phase === 'explicit wait' || twice) {
      const waits = events(root, 'tool.completed').filter((e) => e.data.name === 'wait_agents');
      assert.equal(waits.length, 1);
      assert.equal(waits[0].data.recoveredObservation, true);
    }
    if (cooling) {
      assert.equal(calls.south, 3);
      assert.equal(retryEvents().length, 2);
      assert.equal(events(waitingId!, 'plan.resumed')[0]?.data.phase, 'transport');
    }
    if (finishedSibling) assert.equal(calls.north, 2, 'finished sibling never called again');
    for (const child of children()) {
      assert.match(store.finalAnswerForRun(child), /^Verified (north|south)\.$/);
      const inCopy = store.get<Conversation>('conversation', child.conversationId).isolationId;
      assert.equal(events(child.id, 'tool.started').length, inCopy ? 2 : 1);
    }
    assert.equal(tools.filter((n) => n === 'read_file').length, isolated ? 4 : 3);
    assert.equal(tools.filter((n) => n === 'update_task').length, Number(planned));
    if (!planned) assert.equal(store.maybe('task-board', root), undefined);
    else {
      const board = store.get<{ tasks: { status: string; evidence: number[] }[] }>(
        'task-board',
        root,
      );
      assert.equal(board.tasks[0].status, 'done');
      assert.deepEqual(board.tasks[0].evidence, [receipt]);
    }
  }
  assert.deepEqual(recoverModelWaits(store, config), []);
}

for (const phase of [
  'implicit wait',
  'explicit wait',
  'model',
  'queued sibling',
  'second restart',
  'completed sibling',
  'member cooldown',
  'mixed isolation',
  'unplanned',
] as const)
  for (const abrupt of [false, true])
    test(
      'swarm resumes original members once after ' +
        (abrupt ? 'power loss' : 'shutdown') +
        ' during ' +
        phase,
      (t) => exercise(t, phase, abrupt),
    );
test('a missing isolated copy blocks the team instead of falling back to project files', (t) =>
  exercise(t, 'mixed isolation', true, 'missing copy'));
test('shutdown holds a team without a safe member checkpoint', (t) =>
  exercise(t, 'implicit wait', false, 'no tickets'));
for (const block of [
  'unknown effect',
  'no tickets',
  'pending approval',
  'changed member',
  'manual stop',
  'budget exhausted',
  'disabled',
] as const)
  test('swarm restart does not launch any branch after ' + block, (t) =>
    exercise(t, 'implicit wait', true, block),
  );
