import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { refreshAfterWait, resumeBoard } from '../server/core/plan-restart.js';
import { bindObservedFiles } from '../server/core/unattended-verification.js';
import { FileScope } from '../server/services/paths.js';
import { TaskBoard, type BoardTask } from '../server/services/task-board.js';
import { stamp } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';
import type { Conversation, Run } from '../shared/types.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-observed-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const files = new FileScope([dir]);
  const chat = {
    id: 'c',
    permission: 'auto',
    continuousReview: true,
    projectId: 'p',
  } as Conversation;
  const run = { id: 'r', conversationId: chat.id, parentRunId: null, status: 'running' } as Run;
  store.put('project', { id: 'p', name: 'Test', folders: [dir], createdAt: 1 });
  store.put('conversation', chat);
  store.put('run', run);
  const artifacts = ['one.txt', 'two.txt'];
  for (const path of artifacts) await writeFile(join(dir, path), path);
  const board = new TaskBoard(store);
  board.create(
    run,
    [{ id: 'draft', title: 'Draft', dependsOn: [], acceptance: 'Read both', artifacts }],
    0,
  );
  const snapshot = await stamp(files, artifacts);
  const read = (path: string, overrides = {}, chatId = chat.id, runId = run.id) => {
    const tasks = [
      { taskId: 'draft', revision: 1, checkedPaths: [path], before: snapshot, after: snapshot },
    ];
    return store.event(chatId, runId, 'tool.completed', {
      name: 'read_file',
      outcome: { status: 'succeeded', code: 'OK' },
      output: path,
      verification: { passed: true, tasks },
      ...overrides,
    }).id;
  };
  const ids = artifacts.map((path) => read(path));
  board.update(run, 'draft', 1, 'done', ids, '');
  const original = board.get(run);
  const setTask = (changes: Partial<BoardTask>) =>
    store.put('task-board', { ...original, tasks: [{ ...original.tasks[0], ...changes }] });
  const bind = (current = run) =>
    bindObservedFiles(store, current, files, new AbortController().signal);
  return { store, files, chat, run, dir, board, read, ids, original, setTask, bind, snapshot };
}

for (const reason of ['restart', 'long wait'] as const)
  test('changed output invalidates old evidence after ' + reason, async (t) => {
    const f = await fixture(t);
    assert.equal(await f.bind(), 1);
    const current = f.board.get(f.run);
    f.run.checkpoints = [];
    await writeFile(join(f.dir, 'two.txt'), 'new output');
    const signal = new AbortController().signal;
    if (reason === 'restart') {
      await resumeBoard(f.store, f.run, f.files, signal, { steps: 3, attempt: 1, phase: 'model' });
      const event = f.store.eventsForRun(f.run.id, ['plan.resumed'])[0];
      assert.equal(event.data.remaining, 1);
      assert.equal(event.data.checked, 0);
    } else {
      f.store.put('plan-restart', {
        id: f.run.id,
        createdAt: Date.now() - 61000,
        revision: current.revision,
      });
      await refreshAfterWait(f.store, f.run, f.files, signal);
    }
    assert.equal(f.board.get(f.run).tasks[0].verification?.status, 'stale');
    assert.equal(f.run.checkpoints.at(-1)?.contextKind, 'runtime-advice');
    assert.equal(f.store.eventsForRun(f.run.id, ['tool.started']).length, 0);
  });
test('unattended binding aggregates only cited reads and preserves the author claim', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.bind(), 1);
  const updated = f.board.get(f.run);
  const { verification, ...task } = updated.tasks[0];
  assert.deepEqual(task, f.original.tasks[0]);
  assert.equal(updated.revision, f.original.revision + 1);
  assert.equal(verification?.status, 'checked');
  assert.equal(verification?.checkKind, 'file-observation');
  assert.equal(verification?.checkedBy, f.run.id);
  assert.equal(verification?.independent, false);
  assert.ok(f.ids.includes(verification!.eventId));
  assert.equal(await f.bind(), 0);
  assert.deepEqual(f.board.get(f.run), updated);
  assert.equal(f.store.eventsForRun(f.run.id, ['unattended.observed']).length, 1);
  assert.equal(f.store.eventsForRun(f.run.id, ['tool.started']).length, 0);
});

test('binding skips partial, mismatched, foreign and stale observations', async (t) => {
  const f = await fixture(t);
  const path = 'two.txt';
  const wrong = {
    taskId: 'else',
    revision: 1,
    checkedPaths: [path],
    before: f.snapshot,
    after: f.snapshot,
  };
  const verification = { passed: true, tasks: [wrong] };
  f.store.put('run', { ...f.run, id: 'child', parentRunId: f.run.id });
  for (const evidence of [
    [f.ids[0]],
    [f.ids[0], f.read(path, { verification })],
    [
      f.ids[0],
      f.read(path, { verification: { passed: false, tasks: [{ ...wrong, taskId: 'draft' }] } }),
    ],
    [f.ids[0], f.read(path, { outcome: { status: 'succeeded', code: 'PARTIAL' } })],
    [f.ids[0], f.read(path, { name: 'run_command' })],
    [f.ids[0], f.read(path, { outcome: { status: 'failed', code: 'READ_ERROR' } })],
    [f.ids[0], f.read(path, {}, 'other')],
    [f.ids[0], f.read(path, {}, f.chat.id, 'child')],
  ]) {
    f.setTask({ evidence });
    const before = f.board.get(f.run);
    assert.equal(await f.bind(), 0, JSON.stringify(evidence));
    assert.deepEqual(f.board.get(f.run), before);
  }
  f.setTask({});
  await writeFile(join(f.dir, path), 'changed after observation');
  assert.equal(await f.bind(), 0);
  assert.deepEqual(f.board.get(f.run), f.original);
});

test('a child read cannot fill a gap between different versions of the owner observations', async (t) => {
  const f = await fixture(t);
  f.store.put('run', { ...f.run, id: 'child', parentRunId: f.run.id });
  await writeFile(join(f.dir, 'two.txt'), 'second version');
  const after = await stamp(f.files, ['one.txt', 'two.txt']);
  const current = (path: string, owner: string) => {
    const tasks = [{ taskId: 'draft', revision: 1, checkedPaths: [path], before: after, after }];
    return f.read(path, { verification: { passed: true, tasks } }, f.chat.id, owner);
  };
  f.setTask({ evidence: [current('one.txt', f.run.id), f.ids[1], current('two.txt', 'child')] });
  const before = f.board.get(f.run);
  assert.equal(await f.bind(), 0);
  assert.deepEqual(f.board.get(f.run), before);
});

test('steering during rehash rolls back the observation and revision together', async (t) => {
  const f = await fixture(t);
  const resolve = f.files.resolve.bind(f.files);
  let steered = false;
  f.files.resolve = async (path, write) => {
    const result = await resolve(path, write);
    if (!steered) {
      steered = true;
      f.store.put('user-inbox', {
        id: 'change',
        runId: f.run.id,
        conversationId: f.chat.id,
        state: 'pending',
      });
    }
    return result;
  };
  assert.equal(await f.bind(), 0);
  assert.ok(steered);
  assert.deepEqual(f.board.get(f.run), f.original);
  assert.equal(f.store.eventsForRun(f.run.id, ['unattended.observed']).length, 0);
});

test('binding neither completes work nor replaces existing or stronger verification', async (t) => {
  const f = await fixture(t);
  const changes: Partial<BoardTask>[] = [
    { status: 'running' },
    { owner: 'other' },
    { requireIndependent: true },
    { requireSemantic: true },
    {
      verification: {
        status: 'stale',
        checkedBy: 'reviewer',
        eventId: f.ids[0],
        stamp: f.snapshot,
      },
    },
  ];
  for (const change of changes) {
    f.setTask(change);
    const before = f.board.get(f.run);
    assert.equal(await f.bind(), 0);
    assert.deepEqual(f.board.get(f.run), before);
  }
});

test('binding is limited to an eligible local root run with no pending steering', async (t) => {
  const f = await fixture(t);
  for (const change of [
    { continuousReview: false },
    { permission: 'ask' },
    { remoteChatOnly: true },
  ]) {
    f.store.put('conversation', { ...f.chat, ...change });
    assert.equal(await f.bind(), 0);
  }
  f.store.put('conversation', f.chat);
  for (const change of [
    { recoveryOnly: true },
    { scheduledTaskId: 'schedule' },
    { parentRunId: 'parent' },
  ]) {
    const run = { ...f.run, ...change };
    f.store.put('run', run);
    assert.equal(await f.bind(run), 0);
  }
  f.store.put('run', f.run);
  f.store.put('user-inbox', {
    id: 'steer',
    runId: f.run.id,
    conversationId: f.chat.id,
    state: 'pending',
  });
  assert.equal(await f.bind(), 0);
  assert.deepEqual(f.board.get(f.run), f.original);
});
