import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Run } from '../shared/types.js';
import type { CommandJob } from '../server/contracts/ports.js';
import { finalizeRun } from '../server/core/finalization.js';
import { FileScope } from '../server/services/paths.js';
import { TaskBoard, taskEffectState } from '../server/services/task-board.js';
import { observeTasks, stamp } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const run = { id: 'r', conversationId: 'c', status: 'running', parentRunId: null } as Run;
  store.put('run', run);
  store.put('conversation', { id: 'c', permission: 'ask' });
  // Test versioned observations against private files, even in a synced checkout.
  const workspace = mkdtempSync(join(tmpdir(), 'amadeus-active-receipt-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(join(workspace, 'README.md'), 'Fixture documentation');
  writeFileSync(join(workspace, 'package.json'), '{"name":"receipt-fixture"}');
  const files = new FileScope([workspace]);
  const board = new TaskBoard(store);
  const plan = board.create(
    run,
    [
      {
        id: 'dev',
        kind: 'implement',
        title: 'prepare',
        acceptance: 'two files',
        dependsOn: [],
        artifacts: ['README.md', 'package.json'],
      },
      { id: 'render', title: 'render', acceptance: 'rendered', dependsOn: [] },
      {
        id: 'deliver',
        kind: 'deliver',
        title: 'deliver',
        acceptance: 'delivered',
        dependsOn: [],
        artifacts: ['README.md'],
      },
    ],
    0,
  );
  const result = (name: string, output: unknown, verification?: unknown) =>
    store.event('c', 'r', 'tool.completed', {
      name,
      output: JSON.stringify(output),
      outcome: { status: 'succeeded', code: 'OK' },
      verification,
    }).id;
  async function read(path: string, revision = 1) {
    const observed = await observeTasks(files, plan.tasks, path);
    const tasks = await Promise.all(
      observed.map(async ({ paths, ...entry }) => ({
        ...entry,
        revision,
        after: await stamp(files, paths),
      })),
    );
    return result('read_file', await files.read(path), { passed: true, tasks });
  }
  function launch() {
    now += 100;
    const args = { command: 'render', cwd: 'workspace', timeoutSeconds: 900 };
    const effectId = store.beginEffect(run.id, 'background_command', args);
    const job: CommandJob = {
      ...args,
      id: 'job',
      effectId,
      runId: run.id,
      conversationId: run.conversationId,
      status: 'running',
      explicitlyBackground: true,
      stdout: '',
      stderr: '',
      createdAt: now,
      updatedAt: now,
      readyObserved: false,
    };
    store.put('command-job', job);
    store.put('effect-reference', {
      id: effectId,
      runId: 'r',
      protocol: 'command-job',
      jobId: job.id,
    });
    return job;
  }
  return { store, run, board, files, read, launch, result };
}

test('a live job permits backfilling a complete earlier artifact observation only; finalization still blocks', async (t) => {
  const f = fixture(t);
  const docs = await f.read('README.md');
  const pkg = await f.read('package.json');
  const old = await f.read('package.json', 0);
  const job = f.launch();
  const concurrent = await f.read('package.json');
  assert.deepEqual(taskEffectState(f.store, f.run), {
    unknown: false,
    active: [{ id: job.id, createdAt: job.createdAt }],
  });
  for (const evidence of [[docs], [docs, old], [docs, concurrent]]) {
    assert.throws(() => f.board.update(f.run, 'dev', 1, 'done', evidence, ''), {
      code: 'TASK_JOB_RUNNING',
    });
  }
  assert.throws(() => f.board.update(f.run, 'deliver', 1, 'done', [docs], ''), {
    code: 'TASK_JOB_RUNNING',
  });
  assert.throws(() => f.board.update(f.run, 'render', 1, 'pending', [], ''), {
    code: 'TASK_JOB_RUNNING',
  });
  const board = f.board.update(f.run, 'dev', 1, 'done', [docs, pkg], 'already finished');
  assert.equal(board.tasks[0].status, 'done');
  assert.equal(board.tasks[0].verification, undefined);
  assert.equal(board.tasks[1].status, 'pending');
  assert.equal(f.store.unknownEffects('c')[0].id, job.effectId);
  await assert.rejects(finalizeRun(f.store, f.run, f.files), { code: 'OUTCOME_UNKNOWN' });
});

test('empty evidence while a bound command runs tells the agent how to wait and backfill', (t) => {
  const f = fixture(t);
  f.launch();
  assert.throws(() => f.board.update(f.run, 'dev', 1, 'done', [], ''), {
    code: 'TASK_EVIDENCE',
    message:
      /inspect_plan.*event IDs.*update_task.*wait_background_command.*"id":"job".*"seconds":0.*Do not resubmit/,
  });
  assert.equal(f.board.get(f.run).revision, 1);
});

test('a foreground command counts as active for planning only after it yielded to the same run', (t) => {
  const f = fixture(t);
  const job = { ...f.launch(), explicitlyBackground: false };
  f.store.put('command-job', job);
  f.store.event('c', 'other-run', 'command.yielded', { id: job.id });
  f.store.event('c', f.run.id, 'command.yielded', { id: 'other-job' });
  assert.equal(taskEffectState(f.store, f.run).unknown, true);
  f.store.event('c', f.run.id, 'command.yielded', { id: job.id });
  assert.equal(taskEffectState(f.store, f.run).active[0].id, job.id);
});

test('unbound, stale, foreign, uncertain and mixed effects keep the original barrier', async (t) => {
  const f = fixture(t);
  const evidence = [await f.read('README.md'), await f.read('package.json')];
  const job = f.launch();
  const blocked = () =>
    assert.throws(() => f.board.update(f.run, 'dev', 1, 'done', evidence, ''), {
      code: 'OUTCOME_UNKNOWN',
    });
  for (const changed of [
    { runId: 'other' },
    { conversationId: 'other' },
    { status: 'unknown' },
    { status: 'completed' },
    { notStarted: true },
    { effectId: 'mismatch' },
    { command: 'different' },
    { explicitlyBackground: false },
    { createdAt: Date.now() - 40_000, updatedAt: Date.now() - 31_000 },
  ]) {
    f.store.put('command-job', { ...job, ...changed });
    blocked();
  }
  f.store.put('command-job', job);
  assert.equal(taskEffectState(f.store, { ...f.run, recoveryOnly: true }).unknown, true);
  const second = f.store.beginEffect('r', 'write_file', { path: 'unsettled' });
  blocked();
  f.store.endEffect(second, 'checked');
  f.store.put('effect-reference', {
    id: job.effectId,
    runId: 'r',
    protocol: 'command-job',
    jobId: 'missing',
  });
  blocked();
  assert.equal(f.board.get(f.run).revision, 1);
});

test('launch, readiness, pending and failed job snapshots cannot become evidence after the job settles', (t) => {
  const f = fixture(t);
  const job = f.launch();
  const launch = f.result('run_command', job);
  const ready = f.result('wait_background_command', { ...job, readyObserved: true });
  const pending = f.result('background_commands', { ...job, status: 'waiting_approval' });
  const failed = f.result('wait_background_command', {
    ...job,
    status: 'failed',
    result: { code: 1 },
  });
  const timedOut = f.result('wait_background_command', {
    ...job,
    status: 'completed',
    result: { code: 0, timedOut: true },
  });
  const media = f.result('media_status', { status: 'queued' });
  const mcp = f.result('mcp_job', { status: 'running' });
  const completed = { ...job, status: 'completed', result: { code: 0, timedOut: false } };
  f.store.put('command-job', completed);
  f.store.endEffect(job.effectId, 'finished');
  for (const event of [launch, ready, pending, failed, timedOut, media, mcp])
    assert.throws(() => f.board.update(f.run, 'render', 1, 'done', [event], ''), {
      code: 'TASK_EVIDENCE',
    });
  const ok = f.result('wait_background_command', completed);
  assert.equal(f.board.update(f.run, 'render', 1, 'done', [ok], '').tasks[1].status, 'done');
});

test('exit zero with an external wait receipt or stopped batch does not complete a plan step', (t) => {
  const f = fixture(t);
  for (const stdout of [
    'STOP_AFTER_TIMEOUT\r\nDONE stage=first attempted=1',
    'AMADEUS_WAIT comfyui 5565f36a-6eb8-46ec-b1df-113fe189de24',
  ]) {
    const command = { code: 0, timedOut: false, stdout };
    const receipt = { status: 'completed', result: command };
    for (const id of [
      f.result('run_command', command),
      f.result('background_commands', receipt),
      f.result('wait_background_command', receipt),
    ])
      assert.throws(() => f.board.update(f.run, 'render', 1, 'done', [id], ''), {
        code: 'TASK_EVIDENCE',
        message: /pending external receipt without resubmitting/,
      });
  }
  const finished = f.result('run_command', {
    code: 0,
    timedOut: false,
    stdout: 'checked all frames',
  });
  assert.equal(f.board.update(f.run, 'render', 1, 'done', [finished], '').tasks[1].status, 'done');
});
