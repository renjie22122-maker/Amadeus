import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readFile, link, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCheckpoints, checkpointRequest } from '../server/services/file-checkpoints.js';
import { recordedMerge, digest } from '../server/services/file-journal.js';
import { Store } from '../server/storage/store.js';
import { Configuration } from '../server/services/settings.js';
import { FileScope } from '../server/services/paths.js';
import { tools } from '../server/tools/registry.js';

async function setup(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-restore-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const root = join(dir, 'project');
  await mkdir(root);
  const config = new Configuration(join(dir, 'settings.json'));
  const conversation = store.put('conversation', {
    id: 'chat',
    permission: 'trusted',
    projectId: 'project',
    archived: false,
  });
  store.put('project', { id: 'project', folders: [root] });
  const run = store.put('run', {
    id: 'run',
    conversationId: 'chat',
    depth: 0,
    status: 'running',
    checkpoints: [],
  });
  const registry = tools();
  const ctx: any = {
    config,
    store,
    conversation,
    run,
    files: new FileScope([root]),
    signal: new AbortController().signal,
  };
  const service = new FileCheckpoints();
  const send = async (body: unknown): Promise<any> =>
    service.request(ctx, checkpointRequest.parse(body));
  const preview = (...ids: number[]) =>
    send({ action: 'preview', items: ids.map((eventId) => ({ eventId })) });
  const restore = (token: string) => send({ action: 'restore', token, confirmed: true });
  const list = async () => (await send({ action: 'list' })).files;
  const write = (path: string, content: string) =>
    registry.invoke('write_file', { path, content }, ctx);
  const read = (path: string) => readFile(join(root, path), 'utf8');
  const finish = () => store.transition(run.id, 'interrupted');
  return { root, dir, ctx, store, write, read, registry, send, list, preview, restore, finish };
}

test('checkpoint folds repeated native edits across aliases, selects hunks and consumes one-use confirmation', async (t) => {
  const f = await setup(t);
  const input = 'one\r\n共同部分\r\ntwo\n';
  await writeFile(join(f.root, 'a.txt'), input);
  await f.write('a.txt', 'ONE\r\n共同部分\r\ntwo\n');
  // Multiple SQL pages of unowned command observations cannot truncate the
  // turn or become selectable in the checkpoint.
  for (let n = 0; n < 29; n++)
    f.store.event('chat', 'run', 'file.changed', { path: 'observed-' + n, after: 'command' });
  await f.registry.invoke('edit_file', { path: '@0/a.txt', oldText: 'two', newText: 'TWO' }, f.ctx);
  await f.write('created.txt', 'keep');
  await assert.rejects(f.list(), { code: 'CHECKPOINT_BUSY' });
  f.finish();
  const [a, b] = await f.list();
  assert.equal(a.count, 2);
  assert.equal(b.state, 'remove');
  const { hunks } = await f.send({ action: 'hunks', eventId: a.eventId });
  assert.equal(hunks.length, 2);
  const p = await f.send({ action: 'preview', items: [{ eventId: a.eventId, hunks: [2] }] });
  assert.equal(p.changes[0].after, 'ONE\r\n共同部分\r\ntwo\n');
  assert.equal(await f.read('a.txt'), 'ONE\r\n共同部分\r\nTWO\n');
  await f.restore(p.token);
  await assert.rejects(f.restore(p.token), { code: 'CHECKPOINT_EXPIRED' });
  assert.equal(await f.read('a.txt'), p.changes[0].after);
  assert.equal(await f.read('created.txt'), 'keep');
  const [partial] = await f.list();
  assert.equal(partial.restored, true);
  await f.restore((await f.preview(partial.eventId, b.eventId)).token);
  assert.equal(await f.read('a.txt'), input);
  await assert.rejects(f.read('created.txt'), { code: 'ENOENT' });
  assert.ok((await f.list()).every((r: any) => r.state === 'unchanged'));
  assert.deepEqual(
    f.store.selectedEvents('chat', ['file.restore']).map((e) => e.data.state),
    ['started', 'completed', 'started', 'completed'],
  );
});

test('restore rejects external changes, inactive roots, active sibling jobs, unknown effects and rule changes', async (t) => {
  const f = await setup(t);
  await f.write('a', 'owned');
  await f.write('b', 'owned');
  f.finish();
  const [a, b] = await f.list();
  const p = await f.preview(a.eventId, b.eventId);
  await writeFile(join(f.root, 'b'), 'user');
  await assert.rejects(f.restore(p.token), { code: 'CHECKPOINT_CONFLICT' });
  assert.equal(await f.read('b'), 'user');
  assert.equal(await f.read('a'), 'owned');
  const approved = await f.preview(a.eventId);
  const child = f.store.put('conversation', {
    id: 'child',
    projectId: 'project',
    isolationId: 'copy',
  });
  f.store.put('run', {
    id: 'other',
    conversationId: child.id,
    status: 'running',
    depth: 1,
    parentRunId: 'run',
  });
  await assert.rejects(f.restore(approved.token), { code: 'CHECKPOINT_BUSY' });
  f.store.transition('other', 'completed');
  const id = f.store.beginEffect('other', 'background_command', {});
  await assert.rejects(f.list(), { code: 'CHECKPOINT_BUSY' });
  f.store.endEffect(id, 'done');
  const again = await f.preview(a.eventId);
  f.store.put('conversation', { ...f.ctx.conversation, permission: 'read-only' });
  await assert.rejects(f.restore(again.token), { code: 'CHECKPOINT_DENIED' });
  f.store.put('conversation', f.ctx.conversation);
  const config = f.ctx.config.get();
  f.ctx.config = {
    get: () => ({
      ...config,
      actionRules: [
        { id: 'no', tool: 'write_file', enabled: true, decision: 'deny', pathGlob: 'a' },
      ],
    }),
  };
  await assert.rejects(f.preview(a.eventId), { code: 'CHECKPOINT_DENIED' });
  f.store.put('project', { id: 'project', folders: [f.dir] });
  await assert.rejects(f.list(), { code: 'CHECKPOINT_DENIED' });
  assert.equal(await f.read('a'), 'owned');
});

test('new checkpoints bind actual roots and reject gaps, arbitrary paths, observation-only events and hard links', async (t) => {
  const f = await setup(t);
  await f.write('a', 'first');
  await writeFile(join(f.root, 'a'), 'human edit between writes');
  await f.write('a', 'second');
  await f.write('b', 'new');
  await f.write('.env', 'key');
  const id = f.store.event('chat', 'run', 'file.changed', {
    path: 'observed',
    before: 'text',
    after: null,
  }).id;
  f.finish();
  const files = await f.list();
  assert.equal(files.length, 2);
  assert.equal(files[0].state, 'conflict');
  await assert.rejects(f.preview(files[0].eventId), { code: 'CHECKPOINT_CONFLICT' });
  await assert.rejects(f.preview(id), { code: 'CHECKPOINT_CONFLICT' });
  assert.throws(() =>
    checkpointRequest.parse({ action: 'preview', items: [{ eventId: id, path: 'a' }] }),
  );
  const p = await f.preview(files[1].eventId);
  await link(join(f.root, 'b'), join(f.root, 'link'));
  await assert.rejects(f.restore(p.token));
  assert.equal(await f.read('link'), 'new');
  await unlink(join(f.root, 'link'));
  const other = join(f.dir, 'other');
  await mkdir(other);
  await writeFile(join(other, 'b'), 'new');
  f.store.put('project', { id: 'project', folders: [other] });
  f.ctx.files = new FileScope([other]);
  assert.equal((await f.list())[1].state, 'conflict');
  await assert.rejects(f.preview(files[1].eventId));
});

test('verified Swarm merges and structured patches restore exact bytes including deleted or empty files', async (t) => {
  const f = await setup(t);
  await writeFile(join(f.root, 'a'), '');
  await writeFile(join(f.root, 'b'), '\ufeffv1');
  await f.registry.invoke(
    'apply_patch',
    {
      files: [
        {
          path: 'b',
          expectedSha256: digest('\ufeffv1'),
          edits: [{ oldText: 'v1', newText: 'v2' }],
        },
      ],
    },
    f.ctx,
  );
  await recordedMerge(
    f.ctx,
    'child',
    [{ path: '@0/a', before: digest(''), after: null, alreadyApplied: false }],
    () => unlink(join(f.root, 'a')),
  );
  f.finish();
  const [b, a] = await f.list();
  assert.equal(a.swarm, true);
  assert.equal(a.state, 'recreate');
  const p = await f.preview(a.eventId, b.eventId);
  await f.restore(p.token);
  assert.equal(await f.read('b'), '\ufeffv1');
  assert.equal(await f.read('a'), '');
});
