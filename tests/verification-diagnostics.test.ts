import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileScope } from '../server/services/paths.js';
import { TaskBoard } from '../server/services/task-board.js';
import { observeTasks, stamp, Verification } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';
import { installPlanning } from '../server/tools/planning.js';
import type { Run } from '../shared/types.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-check-paths-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const files = new FileScope([dir]);
  const run = { id: 'r', conversationId: 'c', status: 'running', depth: 0 } as Run;
  const conversation = { id: 'c', permission: 'auto' };
  store.put('run', run);
  store.put('conversation', conversation);
  const board = new TaskBoard(store);
  const artifacts = ['one.txt', '@0/two.txt'];
  await writeFile(join(dir, 'one.txt'), 'one');
  await writeFile(join(dir, 'two.txt'), 'two');
  board.create(
    run,
    [{ id: 'a', title: 'Produce pair', acceptance: 'Check both files', dependsOn: [], artifacts }],
    0,
  );
  const verification = new Verification(store);
  async function observe(path?: string, overrides = {}) {
    const current = board.get(run);
    const targets = await observeTasks(files, current.tasks, path);
    const tasks = await Promise.all(
      targets.map(async ({ paths, ...item }) => ({
        ...item,
        revision: current.revision,
        after: await stamp(files, paths),
      })),
    );
    return store.event('c', run.id, 'tool.completed', {
      name: path ? 'read_file' : 'run_command',
      outcome: { status: 'succeeded', code: 'OK' },
      output: path ? 'observed' : JSON.stringify({ code: 0, stdout: 'ok' }),
      verification: { passed: true, tasks },
      ...overrides,
    }).id;
  }
  const tools = new Map<string, any>();
  installPlanning({ add: (tool: any) => tools.set(tool.name, tool) } as any);
  const ctx = { store, conversation, run, files, config: { get: () => ({ profiles: [] }) } };
  return {
    dir,
    board,
    store,
    files,
    verification,
    run,
    observe,
    inspect: async () => JSON.parse((await tools.get('inspect_plan').run({}, ctx)).content),
    done: (evidence: number[]) =>
      board.update(run, 'a', board.get(run).revision, 'done', evidence, ''),
    check: (id: number, revision = board.get(run).revision) =>
      verification.record(run, files, 'a', revision, id),
  };
}

test('a passing command lacks direct file observations even with unchanged snapshots', async (t) => {
  const f = await fixture(t);
  const command = await f.observe();
  f.done([command]);
  const claim = f.board.get(f.run);
  await assert.rejects(f.check(command), {
    code: 'VERIFICATION_MISSING_READS',
    message:
      /one\.txt.*two\.txt.*read_file.*inspect_plan.*update_task.*record_verification.*revision/,
  });
  assert.deepEqual(f.board.get(f.run), claim);
  const one = await f.observe('one.txt');
  await assert.rejects(f.check(one), {
    code: 'VERIFICATION_EVIDENCE',
    message: /not cited.*update_task.*record_verification/,
  });
  f.done([command, one]);
  await assert.rejects(f.check(command), {
    code: 'VERIFICATION_MISSING_READS',
    message: /^(?!.*one\.txt).*two\.txt/,
  });
  const two = await f.observe('two.txt');
  await f.observe('one.txt', { outcome: { status: 'failed', code: 'ERROR' } });
  const plan = await f.inspect();
  assert.deepEqual(plan.artifactReads.candidates, [
    { taskId: 'a', path: '@0/two.txt', eventId: two, cited: false },
    { taskId: 'a', path: 'one.txt', eventId: one, cited: true },
  ]);
  const updated = f.done([command, one, two]);
  await assert.rejects(f.check(command, plan.board.revision), { code: 'PLAN_CHANGED' });
  const verified = await f.check(command, updated.revision);
  assert.equal(verified.tasks[0].verification?.status, 'checked');
  assert.equal(verified.tasks[0].verification?.independent, false);
  assert.equal((await f.inspect()).artifactReads, undefined);
});

test('an edited dependency takes precedence over read hints and invalidates earlier reads', async (t) => {
  const f = await fixture(t);
  const command = await f.observe();
  const one = await f.observe('one.txt');
  f.done([command, one]);
  await writeFile(join(f.dir, 'two.txt'), 'new');
  await assert.rejects(f.check(command), {
    code: 'VERIFICATION_STALE',
    message: /changed.*two\.txt/,
  });
  const two = await f.observe('two.txt');
  f.done([one, two]);
  await assert.rejects(f.check(two), { code: 'VERIFICATION_MISSING_READS', message: /one\.txt/ });
  assert.equal(f.board.get(f.run).tasks[0].verification, undefined);
});

test('verification and later invalidation publish one revision each, without disclosing checks', async (t) => {
  const f = await fixture(t);
  const one = await f.observe('one.txt');
  const two = await f.observe('two.txt');
  f.done([one, two]);
  const done = f.board.get(f.run);
  const changes = () => f.store.eventsForRun(f.run.id, ['plan.updated']).map((e) => e.data);
  await assert.rejects(
    f.verification.record(f.run, f.files, 'a', done.revision, one, () => {
      throw Error('rollback verification');
    }),
    /rollback verification/,
  );
  assert.equal(changes().length, 2);
  assert.deepEqual(f.board.get(f.run), done);
  assert.equal((await f.check(one)).revision, 3);
  const refresh = () => f.verification.refresh(f.run, f.files);
  assert.equal((await refresh()).revision, 3);
  await writeFile(join(f.dir, 'one.txt'), 'changed');
  const current = await refresh();
  assert.equal(current.tasks[0].verification?.status, 'stale');
  assert.equal((await refresh()).revision, 4);
  assert.deepEqual(changes().slice(2), [{ revision: 3 }, { revision: 4 }]);
});
