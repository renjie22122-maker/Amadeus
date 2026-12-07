import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpath, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachmentTarget } from '../server/http/attachment-local.js';
test('native actions are limited to the registered copy; reveal does not execute files', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amadeus-file-menu-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'attachments', 'sample');
  await mkdir(dir, { recursive: true });
  for (const name of ['a [1].pdf', 'a.cmd']) await writeFile(join(dir, name), 'sample');
  const a = { id: 'sample', path: join(dir, 'a [1].pdf') };
  assert.equal(await attachmentTarget(root, a, 'open'), a.path);
  const script = { ...a, path: join(dir, 'a.cmd') };
  await assert.rejects(attachmentTarget(root, script, 'open'));
  assert.equal(await attachmentTarget(root, script, 'reveal'), script.path);
  await assert.rejects(attachmentTarget(root, { ...a, id: 'other' }, 'reveal'));
  await assert.rejects(attachmentTarget(root, a, 'delete'));
});
test('an existing generated HTML attachment opens and reveals the same named copy without overwriting edits', async (t) => {
  const { Store } = await import('../server/storage/store.js');
  const { deliverFile } = await import('../server/services/file-delivery.js');
  const { readFile } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'artifact-open-')));
  const store = new Store(join(root, 'db'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const card = await deliverFile(store, 'c', 'r', '复习笔记.html', [Buffer.from('original')]);
  const a = store.get<import('../shared/types.js').Attachment>('attachment', card.id);
  const path = await attachmentTarget(root, a, 'open');
  assert.equal(path, join(root, 'attachments', a.id, a.name));
  await writeFile(path, 'edited');
  assert.equal(await attachmentTarget(root, a, 'reveal'), path);
  assert.equal(await readFile(path, 'utf8'), 'edited');
  assert.equal(await readFile(a.path, 'utf8'), 'original');
});
