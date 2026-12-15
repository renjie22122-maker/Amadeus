import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Conversation, Run, ToolCall } from '../shared/types.js';
import { Runtime } from '../server/core/runtime.js';
import { UnattendedWait } from '../server/core/unattended-wait.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const bus = new EventEmitter();
  store.onEvent = (event) => bus.emit('event', event);
  const controller = new AbortController();
  const gate = new UnattendedWait(store, bus);
  const chat = { id: 'chat', permission: 'auto', continuousReview: true } as Conversation;
  const run = { id: 'run', conversationId: chat.id } as Run;
  store.put('conversation', chat);
  const raw = { id: 'media-1', runId: run.id, conversationId: chat.id, status: 'queued' };
  const cmd = { ...raw, id: 'cmd-1', status: 'running' };
  const mcp = { ...raw, id: 'mcp-1', status: 'running' };
  store.put('media-job', raw);
  store.put('command-job', cmd);
  store.put('mcp-job', mcp);
  const call = (name: string, args: ToolCall['arguments']): ToolCall => ({
    id: 'call',
    name,
    arguments: args,
  });
  const media = call('media_status', { jobId: raw.id });
  const background = call('background_commands', { id: cmd.id });
  const inspect = call('mcp_job', { operation: 'status', jobId: mcp.id });
  const batch = (calls = [media], results: unknown[] = [raw]) =>
    gate.afterBatch(
      run,
      chat,
      calls,
      results.map((r) => JSON.stringify(r)),
      controller.signal,
    );
  const emit = (type: string, data = {}, scope = run.id) => store.event(chat.id, scope, type, data);
  const clean = () => {
    assert.equal(bus.listenerCount('event'), 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  };
  const waits = () => store.eventsForRun(run.id, ['unattended.wait']).map((e) => e.data.delayMs);
  const wakes = () => store.eventsForRun(run.id, ['unattended.wake']).map((e) => e.data.reason);
  const consume = () => {
    for (const i of store.pendingRuntimeInbox(run.id))
      store.put('runtime-inbox', { ...i, state: 'delivered' });
  };
  return {
    chat,
    run,
    store,
    bus,
    controller,
    gate,
    raw,
    cmd,
    mcp,
    media,
    background,
    inspect,
    call,
    batch,
    emit,
    clean,
    waits,
    wakes,
    consume,
  };
}

test('only repeated active status reads back off, with a bounded local timer and no command replay', async (t) => {
  const f = fixture(t);
  await f.batch();
  assert.deepEqual(f.waits(), []);
  for (const ms of [5000, 20000, 60000, 120000, 120000, 900000]) {
    const waiting = f.batch([f.media], [{ ...f.raw, updatedAt: Date.now() }]);
    assert.equal(f.waits().at(-1), ms);
    for (let elapsed = 5000; elapsed < ms; elapsed += 5000) t.mock.timers.tick(5000);
    t.mock.timers.tick(4999);
    assert.equal(f.bus.listenerCount('event'), 1);
    t.mock.timers.tick(1);
    await waiting;
    f.clean();
    assert.equal(f.wakes().at(-1), 'timeout');
    assert.match(f.store.pendingRuntimeInbox('run')[0].content, /No completion/);
    f.consume();
  }
  assert.equal(f.store.list('media-job').length, 1);
  assert.equal(f.store.eventsForRun('run', ['tool.started']).length, 0);
});

test('finishing an unfinished plan waits only for this run’s own live generation', async (t) => {
  const f = fixture(t);
  const finish = () => f.gate.beforeFinal(f.run, f.chat, f.controller.signal);
  f.store.put('task-board', { id: f.run.id, tasks: [{ status: 'pending' }] });
  const job = { ...f.raw, createdAt: Date.now() - 48 * 3600000 };
  f.store.put('media-job', job);
  await finish();
  assert.deepEqual(f.waits(), []);
  f.store.put('effect-reference', {
    id: 'e',
    protocol: 'media-job',
    jobId: job.id,
    runId: f.run.id,
  });
  const waiting = finish();
  const ms = f.waits()[0];
  assert.ok(ms <= 24 * 3600000 && ms > 23 * 3600000);
  f.emit('command.background', { ...f.cmd, status: 'completed' });
  assert.deepEqual(f.wakes(), []);
  const result = { ...job, status: 'completed' };
  f.store.put('media-job', result);
  f.emit('media.updated', { job: result });
  assert.equal(await waiting, true);
  f.clean();
  assert.deepEqual(f.wakes(), ['changed']);
  f.consume();
  await finish();
  assert.equal(f.waits().length, 1);
});

test('same-state media heartbeats and other tasks are ignored, a changed receipt wakes immediately', async (t) => {
  const f = fixture(t);
  await f.batch();
  const waiting = f.batch();
  f.emit('media.updated', { job: { ...f.raw, updatedAt: 123 } });
  f.emit('media.updated', { job: { ...f.raw, status: 'completed' } }, 'different-run');
  f.emit('command.background', { ...f.cmd, status: 'completed' });
  f.emit('user.message', {}, 'different-run');
  assert.equal(f.bus.listenerCount('event'), 1);
  const receipt = { ...f.raw, status: 'failed', error: 'untrusted error' };
  f.store.put('media-job', receipt);
  f.emit('media.updated', { job: receipt });
  await waiting;
  f.clean();
  assert.deepEqual(f.wakes(), ['changed']);
  const msg = f.store.pendingRuntimeInbox('run')[0].content;
  assert.match(msg, /Check the latest receipt/);
  assert.doesNotMatch(msg, /untrusted error/);
  f.consume();
  await f.batch([f.media], [receipt]);
  assert.deepEqual(f.waits(), [5000]);
});

test('one completed job releases a multi-job wait, even if its receipt arrived in a different order', async (t) => {
  const f = fixture(t);
  await f.batch([f.background, f.inspect], [f.cmd, f.mcp]);
  const waiting = f.batch([f.inspect, f.background], [f.mcp, { ...f.cmd, stdout: 'working' }]);
  f.emit('command.background', { ...f.cmd, stdout: 'still working' });
  assert.equal(f.bus.listenerCount('event'), 1);
  f.store.put('mcp-job', { ...f.mcp, status: 'completed' });
  f.emit('mcp.background', { id: f.mcp.id, status: 'completed' });
  await waiting;
  f.clean();
  assert.deepEqual(f.wakes(), ['changed']);
});

test('host command readiness can wake a wait but cannot establish success', async (t) => {
  const f = fixture(t);
  const list = f.call('background_commands', {});
  await f.batch([list], [[f.cmd]]);
  const sleep = f.batch([list], [[f.cmd]]);
  f.emit('command.background', { ...f.cmd, readyObserved: true });
  await sleep;
  f.clean();
  assert.equal(f.wakes()[0], 'changed');
  assert.match(f.store.pendingRuntimeInbox('run')[0].content, /Check the latest receipt/);
});

test('rewritten log checks wait on the original job, wake on steering, and leave other actions alone', async (t) => {
  const f = fixture(t);
  const command = 'python batch.py > project/production/render.log 2>&1';
  const job = { ...f.cmd, explicitlyBackground: true, command, cwd: 'work' };
  f.store.put('command-job', job);
  await f.batch([f.call('run_command', { command, background: true })], [job]);
  const probe = (command: string, cwd = 'work', code = 0) =>
    f.batch(
      [f.call('run_command', { command, background: false })],
      [{ code, execution: { cwd } }],
    );
  const log = 'Get-Content project/production/render.log -Tail 5';
  for (let i = 0; i < 2; i++) {
    await probe(log, 'different');
    await probe(log, 'work', 1);
    await probe('Get-Content another/production/render.log');
    await probe(log + ' > project/summary.txt');
  }
  assert.deepEqual(f.waits(), []);
  await probe(log);
  const pending = probe(
    "python -c \"root='project'; p=join(root,'production','render.log');print(open(p).read()[-180:])\"",
  );
  assert.deepEqual(f.waits(), [5000]);
  f.emit('user.message');
  await pending;
  assert.deepEqual(f.wakes(), ['input']);
  await probe(log);
  const next = probe(log.replace('5', '8'));
  f.store.put('command-job', { ...job, status: 'completed' });
  f.emit('command.background', { ...job, status: 'completed' });
  await next;
  assert.deepEqual(f.wakes(), ['input', 'changed']);
  assert.match(f.store.pendingRuntimeInbox(f.run.id)[0].content, /wait_background_command.*cmd-1/);
  f.consume();
  await probe(log);
  await probe(log);
  assert.equal(f.waits().length, 2);
  f.clean();
});

test('steering, team messages and cancellation release both the timer and event listener', async (t) => {
  const f = fixture(t);
  for (const name of ['user.message', 'team.message.received']) {
    await f.batch();
    const waiting = f.batch();
    f.emit(name);
    await waiting;
    f.clean();
    assert.equal(f.wakes().at(-1), 'input');
  }
  await f.batch();
  const waiting = f.batch();
  f.controller.abort(new Error('Budget expired'));
  await assert.rejects(waiting, /Budget expired/);
  f.clean();
  t.mock.timers.tick(300000);
  assert.deepEqual(f.wakes(), ['input', 'input']);
  assert.equal(f.store.pendingRuntimeInbox('run').length, 0);
});

test('subscriptions cannot miss a queued update or a newly disabled continuous mode', async (t) => {
  const f = fixture(t);
  await f.batch();
  f.bus.once('event', () => {
    f.store.put('user-inbox', {
      id: '99',
      runId: 'run',
      conversationId: 'chat',
      state: 'pending',
      content: 'update',
    });
  });
  await f.batch();
  assert.equal(f.wakes()[0], 'input');
  f.store.remove('user-inbox', '99');
  await f.batch();
  const waiting = f.batch();
  f.store.put('conversation', { ...f.chat, continuousReview: false });
  t.mock.timers.tick(5000);
  await waiting;
  assert.equal(f.wakes().at(-1), 'settings');
  f.clean();
});

test('manual, stale, mixed, unscheduled receipt, recovery and explicit wait paths never sleep', async (t) => {
  const f = fixture(t);
  const twice = async (calls = [f.media], outputs: unknown[] = [f.raw]) => {
    await f.batch(calls, outputs);
    await f.batch(calls, outputs);
  };
  await twice([f.media, f.call('read_file', { path: 'notes.txt' })], [f.raw, 'read']);
  await twice([f.call('wait_background_command', { id: f.cmd.id, seconds: 2 })], [f.cmd]);
  await twice([f.call('mcp_job', { jobId: f.mcp.id, operation: 'resume' })], [f.mcp]);
  await twice([f.media], [{ ...f.raw, id: 'another' }]);
  await twice([f.media], [{ ...f.raw, status: 'completed' }]);
  await twice([f.media], [{ ...f.raw, runId: 'another' }]);
  await twice([f.media], ['Tool error: unavailable']);
  f.run.recoveryOnly = true;
  await twice();
  f.run.recoveryOnly = false;
  f.run.scheduledTaskId = 'scheduled';
  await twice();
  delete f.run.scheduledTaskId;
  f.chat.continuousReview = false;
  await twice();
  f.chat.continuousReview = true;
  f.store.put('media-job', { ...f.raw, conversationId: 'another' });
  await twice();
  f.clean();
  assert.deepEqual(f.waits(), []);
});

test(
  'runtime suspends repeated media reads and delivers steering on the next model request',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'unattended-wait-fixture-'));
    const store = new Store(':memory:');
    const config = new Configuration(join(root, 'settings.json'));
    config.save({
      ...config.get(),
      profiles: [
        {
          id: 'test',
          name: 'fixture',
          model: 'fixture',
          transport: 'openai-chat',
          baseUrl: 'https://example.invalid',
        },
      ],
      defaultProfileId: 'test',
    });
    store.put('conversation', {
      id: 'test',
      profileId: 'test',
      title: 'test',
      permission: 'auto',
      continuousReview: true,
      skillIds: [],
      knowledge: false,
      memory: false,
      reasoning: 'auto',
      updatedAt: 1,
      createdAt: 1,
      projectId: null,
      parentId: null,
      archived: false,
    });
    let requests = 0,
      steered = false;
    const runtime = new Runtime(store, config, root, () => ({
      complete: async (req) => {
        ++requests;
        if (requests === 3)
          steered = req.messages.some(
            (m) => m.role === 'user' && m.content.includes('independent work'),
          );
        return {
          message: {
            role: 'assistant',
            content: requests < 3 ? '' : 'The original job is still queued.',
            calls:
              requests < 3
                ? [{ name: 'media_status', id: 'req' + requests, arguments: { jobId: 'm' } }]
                : [],
          },
          usage: { input: 4, output: 3, cached: 0, measured: true },
        };
      },
    }));
    t.after(async () => {
      await runtime.shutdown();
      store.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const run = runtime.start('test', 'Check the existing media job.', 5);
    store.put('media-job', {
      id: 'm',
      conversationId: 'test',
      runId: run.id,
      status: 'queued',
      kind: 'image',
      outputs: [],
      createdAt: 1,
    });
    const until = async (condition: () => boolean) => {
      const deadline = Date.now() + 5000;
      while (!condition()) {
        assert.ok(Date.now() < deadline, 'Runtime did not reach the expected state');
        await sleep(10);
      }
    };
    await until(() => requests > 2 || store.eventsForRun(run.id, ['unattended.wait']).length === 1);
    assert.equal(requests, 2);
    await sleep(100);
    assert.equal(requests, 2);
    runtime.steer('test', 'Continue independent work.');
    await until(() => store.runHeader(run.id).status !== 'running');
    assert.equal(store.runHeader(run.id).status, 'completed');
    assert.equal(requests, 3);
    assert.equal(steered, true);
    assert.deepEqual(
      store.eventsForRun(run.id, ['unattended.wake']).map((e) => e.data.reason),
      ['input'],
    );
    assert.deepEqual(
      store.eventsForRun(run.id, ['tool.completed']).map((e) => e.data.name),
      ['media_status', 'media_status'],
    );
    assert.equal(store.list('media-job').length, 1);
    assert.equal(store.get<{ status: string }>('media-job', 'm').status, 'queued');
  },
);
