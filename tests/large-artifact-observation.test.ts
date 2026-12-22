import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ToolContext } from '../server/contracts/tool-context.js';
import { ToolExecutor } from '../server/core/tool-executor.js';
import { FileScope } from '../server/services/paths.js';
import { Configuration } from '../server/services/settings.js';
import { TaskBoard } from '../server/services/task-board.js';
import { Verification } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';
import { tools } from '../server/tools/registry.js';
import type { Run } from '../shared/types.js';

async function fixture(t: TestContext, artifact = 'report.html') {
  const dir = await mkdtemp(join(tmpdir(), 'large-artifact-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const run = {
    id: 'r',
    conversationId: 'c',
    status: 'running',
    depth: 0,
    checkpoints: [],
  } as unknown as Run;
  const conversation = { id: 'c', permission: 'auto', projectId: 'p', teamStrategy: 'off' };
  store.put('conversation', conversation);
  store.put('run', run);
  const ctx = {
    store,
    run,
    conversation,
    config: new Configuration(join(dir, 'settings.json')),
    files: new FileScope([dir]),
    signal: new AbortController().signal,
  } as unknown as ToolContext;
  const board = new TaskBoard(store);
  board.create(
    run,
    [
      {
        id: 'a',
        title: 'Publish report',
        acceptance: 'Check report',
        dependsOn: [],
        artifacts: ['@0/' + artifact],
      },
    ],
    0,
  );
  const executor = new ToolExecutor(store, tools(), dir);
  let sequence = 0;
  async function read(path = artifact, startLine = 1, lines = 1) {
    const id = 'read-' + ++sequence;
    await executor.batch(
      run,
      [{ id, name: 'read_file', arguments: { path, startLine, lines } }],
      ctx,
    );
    return store.events('c').find((e) => e.type === 'tool.completed' && e.data.callId === id)!;
  }
  return { dir, store, run, ctx, board, read };
}

test('a large artifact produces a bounded direct read receipt for the exact version, without a semantic signoff', async (t) => {
  const { dir, store, run, ctx, board, read } = await fixture(t);
  // Split a multibyte code point across the pinned reader's 256 KiB boundary.
  const body = 'x'.repeat(30 * 256 * 1024 - 2) + '\n正文\nlast\nhidden';
  const digest = createHash('sha256').update(body).digest('hex');
  await writeFile(join(dir, 'report.html'), body);
  const first = await read();
  assert.equal(first.data.outcome.status, 'succeeded');
  assert.match(first.data.output, /Excerpt only, truncated/);
  assert.ok(first.data.output.length < 13_000);
  const event = await read('report.html', 2, 2);
  assert.match(event.data.output, /2: 正文\n3: last$/);
  assert.ok(event.data.output.includes(digest));
  assert.equal(event.data.verification.passed, true);
  assert.deepEqual(event.data.verification.tasks[0].checkedPaths, ['@0/report.html']);
  assert.equal(board.get(run).tasks[0].verification, undefined);
  const done = board.update(run, 'a', board.get(run).revision, 'done', [event.id], '');
  const verifier = new Verification(store);
  const checked = await verifier.record(run, ctx.files, 'a', done.revision, event.id);
  assert.equal(checked.tasks[0].verification?.checkKind, 'file-observation');
  assert.equal(checked.tasks[0].verification?.independent, false);
  assert.equal(checked.tasks[0].verification?.stamp.files['@0/report.html'], digest);
  await writeFile(join(dir, 'report.html'), body + '!');
  await assert.rejects(verifier.record(run, ctx.files, 'a', checked.revision, event.id), {
    code: 'VERIFICATION_STALE',
  });
});

test('large previews do not opt unrelated files, binary data, or empty ranges into evidence', async (t) => {
  const { dir, read } = await fixture(t);
  const body = 'x'.repeat(1_000_001);
  await writeFile(join(dir, 'other.txt'), body);
  assert.equal((await read('other.txt')).data.outcome.code, 'FILE_SIZE');
  await writeFile(join(dir, 'report.html'), body);
  assert.equal((await read('report.html', 3)).data.outcome.code, 'READ_RANGE');
  await writeFile(join(dir, 'report.html'), body + '\0');
  const binary = await read();
  assert.equal(binary.data.outcome.code, 'FILE_ENCODING');
  assert.equal(binary.data.verification.passed, false);
  assert.ok(!binary.data.output.includes('xxxx'));
  await writeFile(join(dir, 'report.html'), 'simple');
  assert.equal((await read()).data.output, '1: simple');
});

test('a declaration cannot expand large reads to sensitive files', async (t) => {
  const { dir, read } = await fixture(t, 'credentials.json');
  await writeFile(join(dir, 'credentials.json'), 'x'.repeat(1_000_001));
  const result = await read();
  assert.equal(result.data.outcome.code, 'REVIEW_PATH');
  assert.equal(result.data.verification.passed, false);
});

test('inspect_plan locates older matching receipts without exposing output, granting acceptance or searching other runs', async (t) => {
  const { dir, store, run, ctx, board, read } = await fixture(t);
  const registry = tools();
  const inspect = async (args: Record<string, unknown>) =>
    JSON.parse((await registry.invoke('inspect_plan', args, ctx)).content);
  const file = join(dir, 'report.html');
  await writeFile(file, 'private-text');
  const event = await read();
  const observed = event.data.verification.tasks[0];
  const command = {
    ...event.data,
    name: 'run_command',
    output: JSON.stringify({ code: 0, stdout: 'private-command-output' }),
    verification: { passed: true, tasks: [{ ...observed, checkedPaths: [] }] },
  };
  const check = store.event('c', 'r', 'tool.completed', command);
  for (let i = 0; i < 83; i++)
    store.event('c', 'r', 'tool.completed', { name: 'inspect_plan', output: 'private-text' });
  store.event('c', 'other', 'tool.completed', command);
  store.event('other', 'r', 'tool.completed', command);
  store.event('c', 'r', 'tool.completed', {
    ...command,
    outcome: { status: 'succeeded', code: 'COMMAND_SCHEDULED' },
  });
  store.event('c', 'r', 'tool.completed', { ...command, output: '{"code":1}' });
  store.event('c', 'r', 'tool.completed', {
    ...command,
    verification: { passed: true, tasks: [{ ...observed, taskId: 'elsewhere' }] },
  });
  store.event('c', 'r', 'tool.completed', {
    ...event.data,
    verification: { passed: true, tasks: [observed, observed] },
  });
  const initial = board.get(run);
  assert.match((await inspect({})).guidance, /taskId.*host logs/);
  const page = await inspect({ taskId: 'a' });
  assert.deepEqual(page.candidates, []);
  assert.ok(page.nextBeforeEventId > check.id);
  const older = { taskId: 'a', beforeEventId: page.nextBeforeEventId };
  const found = await inspect(older);
  assert.ok(!JSON.stringify(found).includes('private-'));
  assert.deepEqual(found.candidates, [
    { eventId: check.id, tool: 'run_command', cited: false },
    { eventId: event.id, tool: 'read_file', cited: false, artifactIndexes: [0] },
  ]);
  assert.equal(found.nextBeforeEventId, undefined);
  assert.deepEqual(board.get(run), initial);
  await assert.rejects(inspect({ taskId: 'other' }), { code: 'TASK_NOT_FOUND' });
  const done = board.update(run, 'a', initial.revision, 'done', [event.id, check.id], '');
  await new Verification(store).record(run, ctx.files, 'a', done.revision, check.id);
  const current = await inspect(older);
  assert.equal(current.boundVerificationEventId, check.id);
  assert.equal(current.candidates[0].cited, true);
  await writeFile(file, 'changed');
  const stale = await inspect(older);
  assert.equal(stale.boundVerificationEventId, undefined);
  assert.deepEqual(stale.candidates, []);
});

test('a different stream between two matching snapshots does not release a preview or pass', async (t) => {
  const { dir, ctx, read } = await fixture(t);
  const body = 'x'.repeat(1_000_001);
  await writeFile(join(dir, 'report.html'), body);
  class Changed extends FileScope {
    calls = 0;
    override async *readChunks(name: string, signal?: AbortSignal) {
      if (++this.calls === 2) yield Buffer.from('z'.repeat(body.length));
      else yield* super.readChunks(name, signal);
    }
  }
  ctx.files = new Changed([dir]);
  const result = await read();
  assert.match(result.data.output, /version mismatch/);
  assert.ok(!result.data.output.includes('zzzz'));
  assert.equal(result.data.verification.passed, false);
});
