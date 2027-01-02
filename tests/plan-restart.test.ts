import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

const result = (content: string, ...calls: ToolCall[]): ModelResult => ({
  message: { role: 'assistant', content, calls },
  usage: { input: 10, output: 2, cached: 0, measured: true },
});

async function until(done: () => boolean) {
  const deadline = performance.now() + 30_000;
  while (!done()) {
    assert.ok(performance.now() < deadline, 'Timed out waiting for runtime state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Boundary = 'in flight' | 'abrupt shutdown' | 'quick retry' | 'rate limit' | 'empty response';
type Stop =
  | 'step limit'
  | 'request limit'
  | 'manual stop'
  | 'opt out'
  | 'permission change'
  | 'workspace change'
  | 'expired window'
  | 'unknown effect'
  | 'pending approval'
  | 'restart limit'
  | 'empty response limit';

async function restart(t: TestContext, boundary: Boundary, stop?: Stop, steering = false) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-plan-restart-'));
  const data = join(dir, 'data'),
    workspace = join(dir, 'workspace');
  await mkdir(data);
  await mkdir(workspace);
  await writeFile(join(workspace, 'evidence.txt'), 'checked value 42');
  const db = join(data, 'db.sqlite'),
    settings = join(data, 'config.json');
  let store = new Store(db),
    config = new Configuration(settings);
  const empty = boundary === 'empty response';
  const exhausted = stop === 'empty response limit';
  const stalled = stop === 'restart limit';
  // Two successful tools, followed by one interrupted request or three empty frames
  // (two protocol repairs before the plugin begins its first delayed attempt).
  const beforeRestart = empty ? 5 : 3;
  const ceiling = stalled || exhausted ? 10 : beforeRestart + 2;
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
    recoveryPlugin: {
      mode: 'unattended',
      resumeOnRestart: true,
      resumePlans: stop !== 'opt out',
      retryMax: 8,
      continueMax: exhausted ? 1 : 2,
      windowMinutes: 90,
    },
    taskBudget: { maxRequests: stop === 'request limit' ? 3 : ceiling },
  });
  store.put('project', { id: 'p', name: 'Test', folders: [workspace], createdAt: 1 });
  store.put('conversation', {
    id: 'chat',
    title: 'Read evidence',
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

  let calls = 0,
    receipt = 0;
  const provider: ModelProvider = {
    complete: async ({ messages, signal }) => {
      const call = (name: string, args: ToolCall['arguments']) =>
        result('', { id: 'call-' + calls, name, arguments: args });
      calls++;
      if (calls === 1)
        return call('create_plan', {
          revision: 0,
          tasks: [{ id: 'inspect', title: 'Inspect evidence', acceptance: 'Read evidence.txt' }],
        });
      if (calls === 2) return call('read_file', { path: 'evidence.txt' });
      if (empty && (calls <= beforeRestart || exhausted)) return result('');
      if (stalled || calls === 3) {
        if (boundary === 'quick retry') throw new AppError('MODEL_NETWORK', 'offline');
        if (boundary === 'rate limit')
          throw Object.assign(new AppError('MODEL_HTTP_429', 'throttled'), {
            retryAfterMs: 180_000,
          });
        return new Promise<never>((_, reject) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (calls === beforeRestart + 1) {
        if (steering)
          assert.ok(messages.some((m) => m.content.includes('Include evidence references.')));
        assert.ok(
          messages.some((m) => m.role === 'tool' && m.content.includes('checked value 42')),
        );
        return call('update_task', {
          revision: 1,
          id: 'inspect',
          status: 'done',
          evidence: [receipt],
        });
      }
      return result('The checked value was 42.');
    },
  };
  let runtime = new Runtime(store, config, data, () => provider);
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { id } = runtime.start(
    'chat',
    'Read evidence.txt and report the value.',
    stop === 'step limit' ? 3 : ceiling,
  );
  const events = (type: string) => store.eventsForRun(id, [type]);
  const requests = () => store.get<{ requests: number }>('task-budget', id).requests;
  const retrying = boundary === 'quick retry' || boundary === 'rate limit' || empty;
  await until(
    () =>
      !runtime.active('chat') ||
      (calls === beforeRestart && (!retrying || events('model.reconnecting').length > 0)),
  );
  assert.equal(calls, beforeRestart);
  assert.equal(requests(), beforeRestart);
  assert.deepEqual(
    events('tool.completed').map((e) => e.data.name),
    ['create_plan', 'read_file'],
  );
  receipt = events('tool.completed')[1].id;
  if (empty) assert.equal(events('model.reconnecting')[0].data.recoveryKind, 'empty');
  else if (retrying)
    assert.equal(events('model.reconnecting')[0].data.extended, boundary === 'rate limit');
  if (stop === 'manual stop') {
    runtime.stop(id);
    await until(() => !runtime.active('chat'));
  }
  // Simulate loss of power with the last committed state, before graceful shutdown can park the run.
  const restartDb = boundary === 'abrupt shutdown' ? join(data, 'snapshot.sqlite') : db;
  if (restartDb !== db) store.db.prepare('VACUUM INTO ?').run(restartDb);
  await runtime.shutdown();
  store.close();

  function reopen() {
    store = new Store(restartDb);
    config = new Configuration(settings);
    runtime = new Runtime(store, config, data, () => provider);
  }
  function restore(eligible = true) {
    const keys = recoverModelWaits(store, config);
    assert.deepEqual(keys, eligible ? [id] : []);
    runtime.restoreModelWaits(keys);
    runtime.restoreModelWaits(keys);
  }

  // Make three consecutive restarts without a new tool result. Leave four
  // requests in the budget so the next restart is stopped by the circuit breaker.
  if (stalled) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      reopen();
      restore();
      await until(() => calls >= beforeRestart + attempt || !runtime.active('chat'));
      assert.equal(calls, beforeRestart + attempt);
      assert.equal(events('plan.resumed').length, attempt);
      await runtime.shutdown();
      store.close();
    }
  }
  // A second restart during Retry-After must neither submit a request early nor lose the plan.
  if (boundary === 'rate limit') {
    reopen();
    restore();
    const resumedWait = () => events('model.reconnecting').find((e) => e.data.resumed);
    await until(() => !!resumedWait() || calls > 3 || !runtime.active('chat'));
    assert.equal(calls, 3);
    assert.equal(resumedWait()?.data.retryAt, events('model.reconnecting')[0].data.retryAt);
    await runtime.shutdown();
    store.close();
  }
  // Let both retry delays elapse offline, without editing the persisted recovery state.
  const now = Date.now;
  let offset = steering ? 0 : stop === 'expired window' ? 91 * 60_000 : 240_000;
  t.mock.method(Date, 'now', () => now() + offset);
  reopen();
  if (stop === 'permission change')
    store.put('conversation', {
      ...store.get<Conversation>('conversation', 'chat'),
      permission: 'ask',
    });
  if (stop === 'workspace change') {
    const other = join(dir, 'other');
    await mkdir(other);
    store.put('project', { id: 'p', name: 'Test', folders: [other], createdAt: 1 });
  }
  if (stop === 'unknown effect') store.beginEffect(id, 'test', {});
  if (stop === 'pending approval')
    store.put('input', {
      id: 'approval',
      kind: 'approval',
      conversationId: 'chat',
      runId: id,
      status: 'pending',
    });
  restore(!stop || exhausted);
  if (steering) {
    await until(
      () =>
        events('model.reconnecting').filter((e) => e.data.resumed).length === 2 ||
        !runtime.active('chat'),
    );
    assert.equal(calls, 3);
    runtime.steer('chat', 'Include evidence references.');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 3);
    assert.ok(runtime.active('chat'));
    offset = 240000;
    runtime.steer('chat', 'Keep it concise.');
  }
  await until(() => !runtime.active('chat'));
  const run = store.runHeader(id);
  assert.equal(run.status, stop ? 'interrupted' : 'completed', run.error ?? undefined);
  assert.equal(store.runMetadata('chat').length, 1);
  assert.equal(events('user.message').length, steering ? 3 : 1);
  const resumes = events('plan.resumed');
  if (stalled) {
    assert.equal(resumes.length, 3);
    assert.equal(calls, beforeRestart + 3);
  } else {
    assert.equal(resumes.length, !stop || exhausted ? 1 : 0);
    if (resumes.length) assert.equal(resumes[0].data.steps, beforeRestart);
    assert.equal(calls, beforeRestart + (exhausted ? 1 : stop ? 0 : 2));
  }
  if (empty) assert.equal(events('model.protocol-repair').length, 2);
  if (exhausted) {
    assert.equal(run.termination?.code, 'EMPTY_RESPONSE');
    assert.equal(events('model.reconnecting').length, 1);
  }
  assert.equal(requests(), calls);
  assert.equal(events('model.started').length, calls);
  assert.deepEqual(
    events('tool.started').map((e) => e.data.name),
    stop ? ['create_plan', 'read_file'] : ['create_plan', 'read_file', 'update_task'],
  );
  const board = store.get<{ tasks: { status: string; evidence: number[] }[] }>('task-board', id);
  assert.equal(board.tasks.length, 1);
  if (stop === 'unknown effect') assert.equal(store.unknownEffects('chat').length, 1);
  if (!stop) {
    assert.equal(board.tasks[0].status, 'done');
    assert.deepEqual(board.tasks[0].evidence, [receipt]);
  }
  assert.deepEqual(recoverModelWaits(store, config), []);
}

for (const boundary of [
  'in flight',
  'abrupt shutdown',
  'quick retry',
  'rate limit',
  'empty response',
] as const)
  test('unattended board resumes once after restart during ' + boundary, (t) =>
    restart(t, boundary),
  );

for (const reason of [
  'step limit',
  'request limit',
  'manual stop',
  'opt out',
  'permission change',
  'workspace change',
  'expired window',
  'unknown effect',
  'pending approval',
] as const)
  test('unattended board stays interrupted after ' + reason, (t) =>
    restart(t, 'in flight', reason),
  );

test('empty response recovery does not reset the repair or plugin allowance on restart', (t) =>
  restart(t, 'empty response', 'empty response limit'));

test('three consecutive resumes without progress prevent a fourth despite spare budget', (t) =>
  restart(t, 'in flight', 'restart limit'));
test('human steering while a restored cooldown is still live waits out throttling and joins the original run', (t) =>
  restart(t, 'rate limit', undefined, true));
