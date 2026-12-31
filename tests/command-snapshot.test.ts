import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  lstat,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { createCommandSnapshot } from '../server/services/command-snapshot.js';
import { dockerMetadataMasks } from '../server/services/protected-metadata.js';
import { NotStartedError } from '../server/foundation/errors.js';
import { inside } from '../server/services/paths.js';

const signal = () => new AbortController().signal;
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'command-copy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'work');
  await mkdir(root);
  return { root, dir };
}
test('snapshot filters metadata pointers, hidden credentials, keys and generated entries while preserving ordinary source', async (t) => {
  const { root } = await fixture(t);
  for (const name of ['.AGENTDEMO', 'node_modules', 'dist', '__pycache__', '.cache']) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'hidden.txt'), 'omit');
  }
  await mkdir(join(root, 'src'));
  for (const name of [
    '.GiT',
    '.env.local',
    'local.env',
    '.npmrc',
    'app.PEM',
    'data.key',
    'id_ed25519',
    'credentials.json',
  ]) {
    await writeFile(join(root, 'src', name), 'omit');
  }
  await writeFile(join(root, '.editorconfig'), 'cfg');
  const data = Buffer.alloc(600123, 0x5b);
  await writeFile(join(root, 'src', '数据.bin'), data);
  await writeFile(join(root, 'empty'), '');
  const copy = await createCommandSnapshot(root, signal());
  t.after(copy.dispose);
  assert.equal(inside(root, copy.path), false);
  assert.equal(copy.files, 3);
  assert.equal(copy.bytes, 3 + data.length);
  assert.equal(copy.excluded, 13);
  assert.deepEqual(await dockerMetadataMasks(copy.path), []);
  assert.deepEqual(await readFile(join(copy.path, 'src', '数据.bin')), data);
  assert.equal(await readFile(join(copy.path, '.editorconfig'), 'utf8'), 'cfg');
  for (const name of ['src/.GiT', 'src/.env.local', '.AGENTDEMO', 'node_modules']) {
    await assert.rejects(lstat(join(copy.path, name)), { code: 'ENOENT' });
  }
  await writeFile(join(copy.path, '.editorconfig'), 'changed');
  assert.equal(await readFile(join(root, '.editorconfig'), 'utf8'), 'cfg');
  await copy.dispose();
  await assert.rejects(lstat(copy.path), { code: 'ENOENT' });
  await copy.dispose();
});
test('direct mount scans can be cancelled while enumerating a large tree', async (t) => {
  const { root } = await fixture(t);
  await Promise.all(Array.from({ length: 65 }, (_, i) => writeFile(join(root, 'entry-' + i), 'x')));
  const ac = new AbortController();
  const pending = dockerMetadataMasks(root, ac.signal);
  ac.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.deepEqual(await dockerMetadataMasks(root), []);
});
test('direct mounts reject hard links and linked directories, filtered copies omit both', async (t) => {
  const { root, dir } = await fixture(t);
  const other = join(dir, 'other');
  await mkdir(other);
  await writeFile(join(other, 'sample'), 'fixture');
  await link(join(other, 'sample'), join(root, 'linked'));
  await assert.rejects(dockerMetadataMasks(root), { code: 'LINKED_WORKSPACE' });
  await symlink(other, join(root, 'alias'), 'junction');
  await assert.rejects(dockerMetadataMasks(join(root, 'alias')), { code: 'LINKED_WORKSPACE' });
  await assert.rejects(createCommandSnapshot(join(root, 'alias'), signal()), {
    code: 'LINKED_WORKSPACE',
  });
  const copy = await createCommandSnapshot(root, signal());
  t.after(copy.dispose);
  assert.equal(copy.files, 0);
  assert.equal(copy.excluded, 2);
  await assert.rejects(lstat(join(copy.path, 'linked')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(copy.path, 'alias')), { code: 'ENOENT' });
});
test('multiple I/O batches preserve empty files, executability and owner directory privacy', async (t) => {
  const { root } = await fixture(t);
  for (let i = 0; i < 18; i++)
    await writeFile(join(root, 'entry-' + i), 'x'.repeat(i), { mode: i === 1 ? 0o755 : 0o644 });
  const copy = await createCommandSnapshot(root, signal());
  t.after(copy.dispose);
  assert.equal(copy.files, 18);
  assert.equal(copy.bytes, 153);
  assert.equal(await readFile(join(copy.path, 'entry-0'), 'utf8'), '');
  assert.equal(await readFile(join(copy.path, 'entry-17'), 'utf8'), 'x'.repeat(17));
  if (process.platform !== 'win32') {
    assert.equal((await lstat(dirname(copy.path))).mode & 0o077, 0);
    assert.equal((await lstat(copy.path)).mode & 0o7777, 0o755);
    assert.equal((await lstat(join(copy.path, 'entry-0'))).mode & 0o7777, 0o644);
    assert.equal((await lstat(join(copy.path, 'entry-1'))).mode & 0o7777, 0o755);
  }
});
test('ambiguous metadata aliases, broad roots, oversized files and cancellation fail before execution', async (t) => {
  const { root } = await fixture(t);
  const metadata = join(root, '.gIt');
  await mkdir(metadata);
  for (const path of [metadata, parse(root).root]) {
    await assert.rejects(dockerMetadataMasks(path), NotStartedError);
    await assert.rejects(createCommandSnapshot(path, signal()), NotStartedError);
  }
  const huge = join(root, 'huge');
  await writeFile(huge, '');
  await truncate(huge, 512 * 1024 * 1024 + 1);
  await assert.rejects(createCommandSnapshot(root, signal()), { code: 'SNAPSHOT_SIZE' });
  await assert.rejects(createCommandSnapshot(root, AbortSignal.abort()), { code: 'CANCELLED' });
});
test('disposal refuses a replacement owner directory and does not delete its contents', async (t) => {
  const { root, dir } = await fixture(t);
  const copy = await createCommandSnapshot(root, signal());
  const owner = dirname(copy.path);
  const moved = join(dir, 'moved-owner');
  await rename(owner, moved);
  await mkdir(owner);
  try {
    await writeFile(join(owner, 'unrelated'), 'preserve');
    await assert.rejects(copy.dispose(), /Cleanup refused/);
    assert.equal(await readFile(join(owner, 'unrelated'), 'utf8'), 'preserve');
  } finally {
    await unlink(join(owner, 'unrelated'));
    await rmdir(owner);
    await rename(moved, owner);
    await copy.dispose();
  }
});
