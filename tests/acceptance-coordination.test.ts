import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { Configuration } from '../server/services/settings.js';
import { FileScope } from '../server/services/paths.js';
import { Store } from '../server/storage/store.js';
import { tools, type ToolContext, ToolRegistry } from '../server/tools/registry.js';
import { stamp } from '../server/services/verification.js';
import { TaskAcceptance } from '../server/services/task-acceptance.js';
import {
  commitCoordination,
  prepareCoordination,
  type CoordinationReceipt,
} from '../server/services/coordination-journal.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'acceptance-coord-'));
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const files = new FileScope([dir]);
  const run = { id: 'r', conversationId: 'c', status: 'running', depth: 0, checkpoints: [] };
  const conversation = { id: 'c', permission: 'ask', projectId: 'p', teamStrategy: 'off' };
  store.put('conversation', conversation);
  store.put('run', run);
  store.put('run', { ...run, id: 'other' });
  const ctx = {
    run,
    conversation,
    files,
    store,
    config: new Configuration(join(dir, 'settings.json')),
    signal: new AbortController().signal,
  } as unknown as ToolContext;
  await files.write('result.txt', 'checked');
  const snapshot = await stamp(files, ['result.txt']);
  const observation = {
    taskId: 't',
    revision: 1,
    checkedPaths: ['result.txt'],
    before: snapshot,
    after: snapshot,
  };
  const unrelated = { ...observation, taskId: 'other' };
  const evidence = (tasks: unknown, runId = 'r') =>
    store.event('c', runId, 'tool.completed', {
      name: 'read_file',
      outcome: { status: 'succeeded' },
      verification: { passed: true, tasks },
    }).id;
  const valid = evidence([unrelated, observation]);
  const invalid = [
    store.event('c', 'r', 'tool.completed', {
      name: 'wait_background_command',
      outcome: { status: 'succeeded' },
    }).id,
    evidence([unrelated]),
    evidence([{ ...observation, before: undefined }]),
    evidence([observation, observation]),
    evidence([observation], 'other'),
    evidence([{ ...observation, after: { ...snapshot, scope: 'different' } }]),
  ];
  const task = {
    id: 't',
    title: 'Review',
    acceptance: 'Output must be checked.',
    status: 'done',
    owner: 'r',
    dependsOn: [],
    artifacts: ['result.txt'],
    evidence: [valid, ...invalid],
  };
  store.put('task-board', { id: 'r', revision: 1, tasks: [task] });
  const registry = tools();
  await registry.invoke(
    'record_verification',
    { id: 't', revision: 1, eventId: valid },
    { ...ctx, callId: 'verify' },
  );
  const args = {
    taskId: 't',
    revision: 2,
    verdict: 'accepted' as const,
    eventIds: [valid],
    rationale: 'Observed the required output',
    counterexample: 'Tried a mismatched output',
  };
  const invoke = (callId: string, eventIds = args.eventIds) =>
    registry.invoke('record_task_acceptance', { ...args, eventIds }, { ...ctx, callId });
  return { ctx, args, store, invoke, valid, invalid, files };
}

test('async acceptance binds the right per-task evidence and reuses the committed receipt', async (t) => {
  const { invoke, store } = await fixture(t);
  const first = await invoke('accept');
  const receipt = store.get<CoordinationReceipt>('coordination-receipt', 'r:accept');
  assert.equal(receipt.atomic, true);
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.result, first.content);
  assert.deepEqual(store.get('task-acceptance', 'r:t'), JSON.parse(first.content));
  assert.equal((await invoke('accept')).content, first.content);
  assert.equal(store.events('c', 0, 'task.acceptance').length, 1);
});

test('mixed, malformed, stale and foreign citations fail cleanly with a reusable check ID', async (t) => {
  const { invoke, store, valid, invalid } = await fixture(t);
  for (const bad of invalid) {
    await assert.rejects(invoke('bad-' + bad, [valid, bad]), {
      code: 'ACCEPTANCE_EVIDENCE',
      message: new RegExp('Event ' + bad + ' .*verification event ' + valid),
    });
  }
  assert.equal(store.events('c', 0, 'task.acceptance').length, 0);
  assert.equal(store.maybe('task-acceptance', 'r:t'), undefined);
  assert.equal(JSON.parse((await invoke('corrected')).content).verdict, 'accepted');
});

test('receipt failure rolls back the assessment and its event', async (t) => {
  const { store, files, args, ctx } = await fixture(t);
  await assert.rejects(
    new TaskAcceptance(store).record(ctx.run, files, args, () => {
      throw new Error('receipt failure');
    }),
    /receipt failure/,
  );
  assert.equal(store.events('c', 0, 'task.acceptance').length, 0);
  assert.equal(store.maybe('task-acceptance', 'r:t'), undefined);
});

test('a reviewer who leaves while files are being checked cannot commit a verdict', async (t) => {
  const { store, files, args, ctx } = await fixture(t);
  const pending = new TaskAcceptance(store).record(ctx.run, files, args);
  store.put('team-space', { id: 'r', closed: { r: true }, roles: { reviewer: 'other' } });
  await assert.rejects(pending, { code: 'ACCEPTANCE_AUTHORITY' });
  assert.equal(store.events('c', 0, 'task.acceptance').length, 0);
  assert.equal(store.maybe('task-acceptance', 'r:t'), undefined);
});

test('synchronous coordination rejects async registrations and observes unexpected rejections', async (t) => {
  const registry = new ToolRegistry();
  assert.throws(
    () => {
      // @ts-expect-error Async functions cannot be registered as synchronous transactions.
      registry.add({
        name: 'invalid',
        description: '',
        schema: z.object({}),
        effect: 'coordinate',
        atomic: true,
        run: async () => ({ content: '' }),
      });
    },
    { code: 'TOOL_ASYNC_ATOMIC' },
  );
  const { store, ctx } = await fixture(t);
  const receipt = prepareCoordination(store, ctx.run, 'mistake', 'invalid', {}, true);
  assert.throws(
    () =>
      commitCoordination(store, receipt, () => {
        store.put('test-change', { id: 'rolled-back' });
        return Promise.reject(new Error('late async failure')) as never;
      }),
    /cannot await/,
  );
  await setImmediate();
  assert.equal(store.maybe('test-change', 'rolled-back'), undefined);
  assert.equal(
    store.get<CoordinationReceipt>('coordination-receipt', receipt.id).state,
    'prepared',
  );
});

test('SQLite rejects async callbacks before invocation and rolls back disguised promises', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let invoked = false;
  assert.throws(() => {
    store.transaction(async () => {
      invoked = true;
    });
  }, /must be synchronous/);
  assert.equal(invoked, false);
  assert.throws(
    () =>
      store.transaction(() => {
        store.put('test', { id: 'rollback' });
        return Promise.reject(new Error('delayed rejection')) as never;
      }),
    /must be synchronous/,
  );
  await setImmediate();
  assert.equal(store.maybe('test', 'rollback'), undefined);
  assert.equal(
    store.transaction(() => 1),
    1,
  );
});
