// Extracted by NSIS and run by the *incoming* Node binary before uninstall.
// This file must remain standalone. Do not read settings through Configuration,
// decrypt secrets, start services or modify the live database during an upgrade.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const busy = 11,
  unsafe = 12,
  full = 13,
  failed = 14;
function stop(status = failed) {
  throw Object.assign(new Error('Upgrade backup could not be completed'), { status });
}

function absolute(path) {
  if (!path || !isAbsolute(path)) stop(unsafe);
  const value = resolve(path);
  if (value === dirname(value)) stop(unsafe);
  return value;
}

// Resolve existing ancestors as well as the final path. Setup can be pointed at
// an as-yet missing folder underneath a junction.
function physical(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync.native(path);
  if (path === dirname(path)) stop(unsafe);
  return join(physical(dirname(path)), basename(path));
}
function inside(base, path) {
  const suffix = relative(base, path);
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix);
}
function separate(a, b) {
  if (inside(a, b) || inside(b, a)) stop(unsafe);
  const left = physical(a),
    right = physical(b);
  if (inside(left, right) || inside(right, left)) stop(unsafe);
}

export function upgradePaths(env) {
  const user = env.AMADEUS_DESKTOP_USER_DATA
    ? absolute(env.AMADEUS_DESKTOP_USER_DATA)
    : join(absolute(env.APPDATA), 'Amadeus');
  return {
    data: env.AGENTDEMO_DATA_DIR ? absolute(env.AGENTDEMO_DATA_DIR) : join(user, 'agent'),
    dot: join(user, 'personal-dot.json'),
    backups: join(absolute(env.LOCALAPPDATA), 'Amadeus', 'Backups'),
  };
}

// Protect a newly created directory before placing any private content there.
// Never adjust permissions on existing parent folders or on the original data.
function secure(path) {
  mkdirSync(path, { mode: 0o700 });
  if (process.platform !== 'win32') return;
  const system = join(absolute(process.env.SystemRoot), 'System32');
  const run = (name, args) =>
    execFileSync(join(system, name), args, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const sid = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/S-1-5-[0-9-]+/)?.[0];
  if (!sid) stop();
  run('icacls.exe', [
    path,
    '/inheritance:r',
    '/grant:r',
    '*' + sid + ':(OI)(CI)(F)',
    '*S-1-5-18:(OI)(CI)(F)',
  ]);
}

function digest(path) {
  const hash = createHash('sha256'),
    page = Buffer.allocUnsafe(256 * 1024);
  const handle = openSync(path, 'r');
  try {
    for (;;) {
      const n = readSync(handle, page);
      if (!n) break;
      hash.update(page.subarray(0, n));
    }
  } finally {
    closeSync(handle);
  }
  return hash.digest('hex');
}

const lockFile = 'service-lock.sqlite';
const database = 'agent.sqlite';
const transient =
  /^(?:service-lock\.sqlite(?:-(?:wal|shm|journal))?|agent\.sqlite-(?:wal|shm|journal))$/i;

function inventory(data, dot) {
  const files = [],
    folders = [];
  let bytes = 0;
  function walk(path, name) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) stop(unsafe);
    if (stat.isDirectory()) {
      folders.push(name);
      for (const child of readdirSync(path).sort()) {
        if (name === 'agent' && (transient.test(child) || child === 'logs')) continue;
        walk(join(path, child), name + '/' + child);
      }
    } else {
      if (!stat.isFile()) stop(unsafe);
      bytes += stat.size;
      files.push({ path, name, bytes: stat.size, mtime: stat.mtimeMs });
    }
  }
  if (lstatSync(data, { throwIfNoEntry: false })) walk(data, 'agent');
  if (lstatSync(dot, { throwIfNoEntry: false })) walk(dot, 'personal-dot.json');
  return { files, folders, bytes };
}

function lock(data) {
  // Same exclusion protocol as server/services/service-lock.ts. With old
  // profiles that predate locking there may not be a lock file yet.
  const db = new DatabaseSync(join(data, lockFile));
  try {
    db.exec(
      'PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS owner(id INTEGER); BEGIN EXCLUSIVE;',
    );
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) stop(busy);
    throw error;
  }
}

// Never follow external project references into the backup. A referenced
// folder under the installation would be removed by NSIS, so block the update.
function checkReferences(db, roots) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get())
    return;
  for (const row of db
    .prepare("SELECT kind,data FROM records WHERE kind IN ('project','skill')")
    .iterate()) {
    const item = JSON.parse(row.data);
    const names = row.kind === 'skill' ? [item.source] : item.folders;
    if (!Array.isArray(names)) continue;
    for (const name of names) {
      if (
        typeof name !== 'string' ||
        !isAbsolute(name) ||
        !roots.some((root) => inside(root, name))
      )
        continue;
      if (lstatSync(name, { throwIfNoEntry: false })) stop(unsafe);
    }
  }
}

async function snapshot(source, target, roots) {
  const original = new DatabaseSync(source, { readOnly: true });
  try {
    checkReferences(original, roots);
    await backup(original, target, { rate: 1024 });
  } finally {
    original.close();
  }
  const copy = new DatabaseSync(target);
  try {
    // Make the recovery copy independent of the original WAL and SHM files.
    copy.exec('PRAGMA journal_mode=DELETE');
    if (copy.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') stop();
  } finally {
    copy.close();
  }
}

export async function backupBeforeUpgrade(installed, target, version, env = process.env) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) stop();
  const roots = [absolute(installed), absolute(target)];
  const { data, dot, backups } = upgradePaths(env);
  for (const root of roots) {
    separate(data, root);
    separate(dot, root);
    separate(backups, root);
  }
  separate(data, backups);
  const source = lstatSync(data, { throwIfNoEntry: false });
  const pref = lstatSync(dot, { throwIfNoEntry: false });
  if ((source && !source.isDirectory()) || (pref && !pref.isFile())) stop(unsafe);
  if (!source && !pref) return null;
  if (source) {
    const children = readdirSync(data);
    for (const child of children) {
      const entry = join(data, child);
      if (lstatSync(entry).isSymbolicLink()) stop(unsafe);
      if (
        /^agent\.sqlite-(?:wal|journal)$/i.test(child) &&
        !lstatSync(join(data, database), { throwIfNoEntry: false })
      )
        stop();
    }
    if (!pref && !children.length) return null;
  }
  const held = source ? lock(data) : undefined;
  let stage;
  try {
    const list = inventory(data, dot);
    if (!list.files.length) return null;
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    if (!lstatSync(backups).isDirectory()) stop(unsafe);
    const space = statfsSync(backups);
    const wal = lstatSync(join(data, database + '-wal'), { throwIfNoEntry: false })?.size ?? 0;
    if (space.bavail * space.bsize < list.bytes + wal + 16 * 1024 * 1024) stop(full);
    const now = new Date().toISOString(),
      id = randomUUID();
    const destination = join(
      backups,
      now.replace(/[:.]/g, '-') + '-before-' + version + '-' + id.slice(0, 8),
    );
    const temp = join(backups, '.partial-' + id);
    if (lstatSync(temp, { throwIfNoEntry: false })) stop();
    stage = temp;
    secure(stage);
    for (const folder of list.folders) mkdirSync(join(stage, folder), { mode: 0o700 });
    const files = [];
    for (const item of list.files) {
      const out = join(stage, item.name);
      if (!lstatSync(item.path).isFile()) stop(unsafe);
      const sqlite = item.name === 'agent/' + database;
      if (sqlite) await snapshot(item.path, out, roots);
      else copyFileSync(item.path, out, constants.COPYFILE_EXCL);
      const sha256 = digest(out);
      if (!sqlite && sha256 !== digest(item.path)) stop();
      files.push({ name: item.name, size: lstatSync(out).size, sha256 });
    }
    if (JSON.stringify(inventory(data, dot)) !== JSON.stringify(list)) stop(busy);
    writeFileSync(
      join(stage, 'manifest.json'),
      JSON.stringify({ format: 1, createdAt: now, beforeVersion: version, files }, null, 2),
      { flag: 'wx', mode: 0o600 },
    );
    writeFileSync(
      join(stage, 'README.txt'),
      [
        'Amadeus 升级前备份 / Pre-upgrade backup',
        '正常升级会直接沿用原数据，无需恢复。此目录包含私人数据，请勿分享。',
        '仅在需要回退时，先完全退出 Amadeus。将现有数据目录整体改名保留，再复制此处的 agent 文件夹到原位置。不要混合两份 SQLite 文件。请使用原 Windows 账号。',
        'Only for recovery. Quit Amadeus, rename the current data directory and copy the backed-up agent folder to the original path. Use the original Windows account. Keep this backup private.',
        'Data folder: ' + data,
        ...(pref ? ['Optional shell preference: ' + dot] : []),
      ].join('\r\n'),
      { flag: 'wx', mode: 0o600 },
    );
    renameSync(stage, destination);
    stage = undefined;
    return destination;
  } finally {
    held?.close();
    if (
      stage &&
      dirname(stage) === backups &&
      /^\.partial-[0-9a-f-]{36}$/.test(basename(stage)) &&
      lstatSync(stage, { throwIfNoEntry: false })?.isDirectory()
    ) {
      rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (
  import.meta.main ??
  (process.argv[1] &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
) {
  try {
    if (process.argv.length !== 5) stop();
    const result = await backupBeforeUpgrade(process.argv[2], process.argv[3], process.argv[4]);
    console.log(result ? 'Amadeus backup verified.' : 'No previous Amadeus data found.');
  } catch (error) {
    process.exitCode = error.code === 'ENOSPC' ? full : (error.status ?? failed);
    console.error('Amadeus backup failed (' + process.exitCode + ').');
  }
}
