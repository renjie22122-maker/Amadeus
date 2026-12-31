import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupBeforeUpgrade, upgradePaths } from './upgrade-backup.mjs';
import { desktopMenus } from './menus.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'Amadeus 备份 '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const env = { APPDATA: join(root, '漫游'), LOCALAPPDATA: join(root, '本地') };
  const old = join(root, '旧目录'),
    target = join(root, '新目录');
  mkdirSync(old);
  writeFileSync(join(old, 'Amadeus.exe'), 'old version');
  const paths = upgradePaths(env);
  const run = () => backupBeforeUpgrade(old, target, '0.1.5', env);
  const cli = () =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'upgrade-backup.mjs'), old + '/.', target + '/.', '0.1.5'],
      {
        env: { ...process.env, AGENTDEMO_DATA_DIR: '', AMADEUS_DESKTOP_USER_DATA: '', ...env },
        windowsHide: true,
        encoding: 'utf8',
      },
    );
  return { root, env, old, target, ...paths, run, cli };
}
const marker = '{"example":"保留设置，no decryption"}';
test('first install does not create a profile or backup, and File opens the backup folder only when available', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(), null);
  const result = f.cli();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No previous/);
  assert.equal(existsSync(f.data), false);
  assert.equal(existsSync(f.backups), false);
  const action = (openBackups) =>
    desktopMenus({ openBackups })[0].submenu.find((x) => x.label?.includes('升级备份'));
  assert.equal(action(), undefined);
  let opened = false;
  action(() => (opened = true)).click();
  assert.equal(opened, true);
});

test('backup includes WAL-only transactions and unchanged private files, with independent verified snapshots', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.data, 'skill-packages', 'demo'), { recursive: true });
  writeFileSync(join(f.data, 'skill-packages', 'demo', 'SKILL.md'), 'demo bytes');
  mkdirSync(join(f.data, 'attachments'));
  writeFileSync(join(f.data, 'attachments', '照片.png'), Buffer.from([0, 255, 93]));
  writeFileSync(join(f.data, 'settings.json'), marker);
  writeFileSync(f.dot, '{"visible":true}');
  const original = new DatabaseSync(join(f.data, 'agent.sqlite'));
  try {
    original.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE records(kind TEXT,data TEXT); INSERT INTO records VALUES('memory','{}'),('conversation','{}');",
    );
    assert.ok(existsSync(join(f.data, 'agent.sqlite-wal')));
    const first = await f.run();
    const reopened = new DatabaseSync(join(first, 'agent', 'agent.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(
        reopened
          .prepare('SELECT kind FROM records ORDER BY kind')
          .all()
          .map((row) => row.kind),
        ['conversation', 'memory'],
      );
      assert.equal(reopened.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    } finally {
      reopened.close();
    }
    const metadata = JSON.parse(readFileSync(join(first, 'manifest.json'), 'utf8'));
    assert.equal(metadata.beforeVersion, '0.1.5');
    assert.deepEqual(metadata.files.map((f) => f.name).sort(), [
      'agent/agent.sqlite',
      'agent/attachments/照片.png',
      'agent/settings.json',
      'agent/skill-packages/demo/SKILL.md',
      'personal-dot.json',
    ]);
    for (const { name, sha256 } of metadata.files)
      assert.equal(
        createHash('sha256')
          .update(readFileSync(join(first, name)))
          .digest('hex'),
        sha256,
      );
    assert.equal(readFileSync(join(first, 'agent', 'settings.json'), 'utf8'), marker);
    assert.equal(readFileSync(join(f.data, 'settings.json'), 'utf8'), marker);
    assert.equal(original.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    writeFileSync(join(f.data, 'settings.json'), '{}');
    const second = await f.run();
    assert.notEqual(first, second);
    assert.equal(readFileSync(join(first, 'agent', 'settings.json'), 'utf8'), marker);
    assert.equal(readFileSync(join(second, 'agent', 'settings.json'), 'utf8'), '{}');
    assert.equal(readdirSync(f.backups).length, 2);
  } finally {
    original.close();
  }
});

test('busy service blocks setup and a later attempt uses the custom profile without changing it', (t) => {
  const f = fixture(t);
  f.env.AGENTDEMO_DATA_DIR = join(f.root, '指定目录');
  f.env.AMADEUS_DESKTOP_USER_DATA = join(f.root, 'other user');
  mkdirSync(f.env.AGENTDEMO_DATA_DIR);
  const settings = join(f.env.AGENTDEMO_DATA_DIR, 'settings.json');
  writeFileSync(settings, marker);
  const lock = new DatabaseSync(join(f.env.AGENTDEMO_DATA_DIR, 'service-lock.sqlite'));
  try {
    lock.exec('CREATE TABLE owner(id INTEGER); BEGIN EXCLUSIVE;');
    const before = f.cli();
    assert.equal(before.status, 11, before.stderr);
    assert.equal(existsSync(f.backups), false);
    assert.equal(readFileSync(join(f.old, 'Amadeus.exe'), 'utf8'), 'old version');
  } finally {
    lock.close();
  }
  const after = f.cli();
  assert.equal(after.status, 0, after.stderr);
  assert.equal(
    readFileSync(join(f.backups, readdirSync(f.backups)[0], 'agent', 'settings.json'), 'utf8'),
    marker,
  );
  assert.equal(readFileSync(settings, 'utf8'), marker);
  assert.equal(existsSync(f.data), false);
});

test('partially copied or unreadable databases never become recovery points', async (t) => {
  const f = fixture(t);
  mkdirSync(f.data, { recursive: true });
  writeFileSync(join(f.data, 'agent.sqlite'), 'invalid');
  const result = f.cli();
  assert.equal(result.status, 14, result.stderr);
  assert.equal(result.stderr.includes('invalid'), false);
  assert.deepEqual(readdirSync(f.backups), []);
  assert.equal(readFileSync(join(f.data, 'agent.sqlite'), 'utf8'), 'invalid');
  assert.equal(readFileSync(join(f.old, 'Amadeus.exe'), 'utf8'), 'old version');
});

test('overlapping paths, linked folders and external skills inside the old installation stop upgrades', async (t) => {
  const f = fixture(t);
  for (const dir of [f.old, join(f.old, 'nested'), f.target, f.backups, f.root, 'relative']) {
    f.env.AGENTDEMO_DATA_DIR = dir;
    await assert.rejects(f.run(), { status: 12 });
  }
  delete f.env.AGENTDEMO_DATA_DIR;
  mkdirSync(f.data, { recursive: true });
  const link = join(f.data, 'link');
  symlinkSync(f.old, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.run(), { status: 12 });
  rmSync(link);
  const db = new DatabaseSync(join(f.data, 'agent.sqlite'));
  db.exec('CREATE TABLE records(kind TEXT,data TEXT)');
  const nested = join(f.old, 'SKILL.md');
  writeFileSync(nested, 'retained');
  db.prepare("INSERT INTO records VALUES ('skill',?)").run(JSON.stringify({ source: nested }));
  db.close();
  await assert.rejects(f.run(), { status: 12 });
  assert.equal(readFileSync(nested, 'utf8'), 'retained');
  assert.deepEqual(readdirSync(f.backups), []);
});
