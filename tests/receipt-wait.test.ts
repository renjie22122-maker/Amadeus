import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Run, Conversation } from '../shared/types.js';
import { Store } from '../server/storage/store.js';
import { commandOutcome, resultSucceeded } from '../server/core/tool-outcome.js';
import {
  batchNotComplete,
  pendingReceipt,
  watchWindowMs,
} from '../server/foundation/job-receipt.js';
import { ReceiptWait } from '../server/core/receipt-wait.js';
import { observeQueue, type Observation } from '../server/services/queue-observation.js';
import { commandReceipts, OutputMonitor } from '../server/services/external-output-watch.js';

const id = 'aaaaaaaa-1234-4321-8888-000000000000',
  other = id.replace(/^a/, 'b');
const key = 'project/S30/first/v01';
const handoff = 'AMADEUS_WAIT comfyui ' + id;
const legacy = `[23:59:59] submitted key=${key} prompt_id=${id} -> kf_30
TIMEOUT ${key} prompt_id=${id}; inspect history/queue, do not resubmit
STOP_AFTER_TIMEOUT
DONE stage=first attempted=2
`.replaceAll('\n', '\r\n');

test('a local exit cannot certify an unfinished external batch, even on legacy success', () => {
  for (const stdout of [handoff, legacy, 'STOP_AFTER_TIMEOUT\nDONE']) {
    assert.equal(batchNotComplete(stdout), true);
    const result = { stdout, code: 0 };
    const outcome = commandOutcome(result);
    assert.equal(outcome.code, 'COMMAND_SCHEDULED');
    assert.equal(resultSucceeded({ outcome }), false);
    assert.equal(resultSucceeded({ name: 'run_command', output: JSON.stringify(result) }), false);
  }
  assert.equal(pendingReceipt(legacy), id);
  assert.equal(pendingReceipt(handoff), id);
  assert.deepEqual(commandReceipts(legacy), [id]);
  assert.deepEqual(commandReceipts('old log prompt_id=' + id), []);
  assert.deepEqual(commandReceipts(legacy.replace(id, other)), []);
  assert.deepEqual(commandReceipts(handoff), [id]);
  assert.deepEqual(commandReceipts(legacy, true), []);
  for (const text of [
    'TIMEOUT ' + id,
    legacy.replace(key, 'other'),
    legacy.replace(id, other),
    handoff + ' /extra',
    handoff + '\n' + handoff,
    'echo ' + handoff,
    legacy + 'log tail',
    'AMADEUS_WAIT http://localhost ' + id,
  ])
    assert.equal(pendingReceipt(text), undefined);
  assert.equal(commandOutcome({ code: 0, stdout: 'DONE' }).code, 'OK');
});

test('only exact local history and queue rows count, no redirects or media download', async () => {
  const signal = new AbortController().signal;
  const check = (history: unknown, queue?: unknown) =>
    observeQueue(id, signal, async (url, options) => {
      assert.equal(options?.method, 'GET');
      assert.equal(options?.redirect, 'error');
      if (url === 'http://127.0.0.1:8188/history/' + id) return Response.json(history);
      assert.equal(url, 'http://127.0.0.1:8188/queue');
      return Response.json(queue);
    });
  const good = { status: { completed: true, status_str: 'success' } };
  assert.equal(await check({ [id]: good }), 'finished');
  assert.equal(await check({ [id]: { ...good, prompt: [0, other] } }), 'unavailable');
  assert.equal(
    await check({ [id]: { status: { messages: [['execution_interrupted']] } } }),
    'failed',
  );
  assert.equal(
    await check({ [other]: good }, { queue_running: [[1, other, id]], queue_pending: [] }),
    'missing',
  );
  assert.equal(await check({}, { queue_running: [], queue_pending: [[1, id]] }), 'queued');
  assert.equal(await check({}, { queue_running: [[1, id]], queue_pending: [] }), 'running');
  assert.equal(await check({}, {}), 'unavailable');
  await assert.rejects(observeQueue('../queue', signal), /Invalid receipt/);
});

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = { id: 'run', conversationId: 'chat' } as Run;
  const chat = {
    id: 'chat',
    projectId: 'project',
    permission: 'auto',
    continuousReview: true,
  } as Conversation;
  store.put('conversation', chat);
  store.put('command-job', {
    id: 'job',
    conversationId: 'chat',
    runId: 'run',
    status: 'completed',
    effectId: 'effect',
    result: { code: 0, stdout: legacy, execution: { backend: 'approval-host' } },
  });
  store.put('effect-reference', {
    id: 'effect',
    runId: 'run',
    jobId: 'job',
    protocol: 'command-job',
  });
  store.event('chat', 'run', 'unattended.receipt', { jobId: 'job', prompt: id });
  const start = Date.now();
  const controller = new AbortController();
  const watch = (observe: () => Observation, sleep?: (ms: number) => void) =>
    new ReceiptWait(
      store,
      () => true,
      async (prompt) => {
        assert.equal(prompt, id);
        return observe();
      },
      async (ms) => {
        t.mock.timers.tick(ms);
        sleep?.(ms);
      },
    ).pending(run, chat, controller.signal);
  const settled = () => store.eventsForRun('run', ['unattended.settled']).map((e) => e.data.state);
  return { store, chat, run, start, controller, watch, settled };
}

test('unrelated feedback and a changed host policy win, a second ready receipt need not wait for the first', async (t) => {
  const f = fixture(t);
  let allowed = false;
  const gate = new ReceiptWait(
    f.store,
    () => allowed,
    async (prompt) => (prompt === id ? 'queued' : 'finished'),
    async () => assert.fail('ready receipt missed'),
  );
  const check = (feedback: string[] = []) =>
    gate.pending(f.run, f.chat, f.controller.signal, feedback);
  assert.equal(await check(), false);
  allowed = true;
  assert.equal(await check(['team-input']), false);
  f.store.put('command-job', {
    id: 'other',
    conversationId: 'chat',
    runId: 'run',
    status: 'completed',
    effectId: 'e2',
    result: {
      code: 0,
      stdout: handoff.replace(id, other),
      execution: { backend: 'approval-host' },
    },
  });
  f.store.put('effect-reference', {
    id: 'e2',
    protocol: 'command-job',
    runId: 'run',
    jobId: 'other',
  });
  f.store.event('chat', 'run', 'unattended.receipt', { jobId: 'other', prompt: other });
  assert.equal(await check(['job', 'other']), true);
  assert.deepEqual(f.settled(), ['finished']);
  assert.ok(f.store.pendingRuntimeInbox('run')[0].content.includes(other));
});

test('an unavailable endpoint with no observed job releases the model after a short grace period', async (t) => {
  const f = fixture(t);
  await f.watch(() => 'unavailable');
  assert.deepEqual(f.settled(), ['unavailable']);
  assert.ok(Date.now() - f.start < 300000);
});

test('a 60-hour job survives outages, with one wake-up and no model or resubmission', async (t) => {
  const f = fixture(t);
  let calls = 0;
  await f.watch(() => {
    calls++;
    const elapsed = Date.now() - f.start;
    return elapsed >= 60 * 3600000
      ? 'finished'
      : elapsed > 0 && elapsed < 3600000
        ? 'unavailable'
        : 'running';
  });
  assert.deepEqual(f.settled(), ['finished']);
  assert.ok(calls < 750);
  assert.equal(f.store.eventsForRun('run', ['unattended.wait']).length, 1);
  assert.equal(f.store.eventsForRun('run', ['tool.started']).length, 0);
  assert.match(f.store.pendingRuntimeInbox('run')[0].content, /Verify/);
  for (const item of f.store.pendingRuntimeInbox('run'))
    f.store.put('runtime-inbox', { ...item, state: 'delivered' });
  assert.equal(await f.watch(() => assert.fail()), false);
});

test('the observation window is bounded even when the service stays unreachable', async (t) => {
  const f = fixture(t);
  await f.watch(() => (Date.now() === f.start ? 'queued' : 'unavailable'));
  assert.equal(Date.now() - f.start, watchWindowMs);
  assert.deepEqual(f.settled(), ['expired']);
});
test('missing from history and queue requires reconciliation, never signals success', async (t) => {
  const f = fixture(t);
  await f.watch(() => 'missing');
  assert.deepEqual(f.settled(), ['missing']);
  assert.match(f.store.pendingRuntimeInbox('run')[0].content, /uncertain/);
});
test('steering and settings wake the watcher, cancellation does not consume the receipt', async (t) => {
  const f = fixture(t);
  await f.watch(
    () => 'running',
    () =>
      f.store.put('runtime-inbox', {
        id: 'note',
        runId: 'run',
        conversationId: 'chat',
        state: 'pending',
        content: 'review',
      }),
  );
  f.store.remove('runtime-inbox', 'note');
  await f.watch(
    () => 'running',
    () => f.store.put('conversation', { ...f.chat, continuousReview: false }),
  );
  f.store.put('conversation', f.chat);
  await assert.rejects(
    f.watch(
      () => 'running',
      () => f.controller.abort(),
    ),
    /abort/i,
  );
  assert.deepEqual(f.settled(), []);
});
test('requires this local interactive run and exact job binding', async (t) => {
  const f = fixture(t);
  for (const override of [{ scheduledTaskId: 's' }, { depth: 1 }, { recoveryOnly: true }]) {
    Object.assign(f.run, override);
    assert.equal(await f.watch(() => assert.fail()), false);
    for (const k of Object.keys(override)) Reflect.deleteProperty(f.run, k);
  }
  f.store.put('conversation', { ...f.chat, execution: { backend: 'docker', network: 'deny' } });
  assert.equal(await f.watch(() => assert.fail()), false);
  f.store.put('conversation', f.chat);
  f.store.remove('effect-reference', 'effect');
  assert.equal(await f.watch(() => assert.fail()), false);
});

test('scheduled monitoring survives more than five transient faults, then receives the output', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let calls = 0;
  const monitor = new OutputMonitor(store, async () => {
    if (++calls <= 7) throw Error('offline');
    return ['image.png'];
  });
  const item = {
    id: 'w',
    scheduleId: 's',
    conversationId: 'chat',
    prompt: id,
    state: 'pending' as const,
    tries: 0,
    next: 0,
  };
  store.put('output-watch', item);
  for (let i = 0; i <= 7; i++) {
    monitor.poll([item], i * 6 * 3600000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(item.state, 'ready');
});
