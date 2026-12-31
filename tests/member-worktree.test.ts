import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/storage/store.js';
import { FileScope } from '../server/services/paths.js';
import { Isolations } from '../server/services/isolation.js';
test('private Git worktrees include dirty input, hide administrative files and preserve merge conflicts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ama-working-'));
  const source = join(dir, 'project');
  await mkdir(join(source, '.git'), { recursive: true });
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await writeFile(join(source, 'new.txt'), 'uncommitted');
  await writeFile(join(source, '.env'), 'not part of baseline');
  const isolation = new Isolations(store, join(dir, 'state'));
  const files = new FileScope([source]);
  const first = await isolation.create('parent', files, 'git'),
    second = await isolation.create('parent', files, 'git');
  assert.match(first.copyReport!.gitBaseline!, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(await readdir(first.roots[0]), ['new.txt']);
  assert.equal(await readFile(join(second.roots[0], 'new.txt'), 'utf8'), 'uncommitted');
  assert.deepEqual(await readdir(join(source, '.git')), []);
  await writeFile(join(first.roots[0], 'new.txt'), 'first');
  await writeFile(join(second.roots[0], 'new.txt'), 'second');
  const before = await isolation.inspect(first.id);
  await isolation.merge(first.id, before.version);
  const conflict = await isolation.inspect(second.id);
  assert.ok(conflict.changes[0].conflict);
  await assert.rejects(isolation.merge(second.id, conflict.version), { code: 'MERGE_CONFLICT' });
  assert.equal(await readFile(join(source, 'new.txt'), 'utf8'), 'first');
});
