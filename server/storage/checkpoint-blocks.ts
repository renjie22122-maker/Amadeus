import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../foundation/errors.js';
import type { Run } from '../../shared/types.js';

type History = Run['checkpoints'];
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const format = 'amadeus-blocks-1';
const threshold = 16384;

// Every base has its own complete manifest, never a chain of pointers to previous
// runs. Sharing is scoped to one conversation. The caller holds the store transaction.
export function createBlockTables(db: DatabaseSync) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS checkpoint_blocks(
   scope TEXT NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
   PRIMARY KEY(scope,digest)
 );
 CREATE TABLE IF NOT EXISTS checkpoint_refs(
   run_id TEXT NOT NULL REFERENCES run_checkpoints(id) ON DELETE CASCADE,
   scope TEXT NOT NULL, digest TEXT NOT NULL,
   PRIMARY KEY(run_id,scope,digest),
   FOREIGN KEY(scope,digest) REFERENCES checkpoint_blocks(scope,digest)
 ) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS checkpoint_owners ON checkpoint_refs(scope,digest);
 CREATE TRIGGER IF NOT EXISTS checkpoint_last_owner AFTER DELETE ON checkpoint_refs
 WHEN NOT EXISTS(SELECT 1 FROM checkpoint_refs WHERE scope=OLD.scope AND digest=OLD.digest)
 BEGIN
   DELETE FROM checkpoint_blocks WHERE scope=OLD.scope AND digest=OLD.digest;
 END;
 `);
}
function blocks(entries: History) {
  const parts: string[] = [];
  let group: string[] = [];
  let chars = 0;
  const flush = () => {
    if (group.length) parts.push('[' + group.join(',') + ']');
    group = [];
    chars = 0;
  };
  for (const entry of entries) {
    const value = JSON.stringify(entry) ?? 'null';
    if (chars + value.length > threshold || group.length >= 32) flush();
    group.push(value);
    chars += value.length;
  }
  flush();
  return parts;
}
export function writeCheckpoint(db: DatabaseSync, id: string, scope: string, entries: History) {
  const parts = blocks(entries);
  const data = new Map<string, string>();
  let base: string;
  if (scope && parts.length && parts.reduce((n, p) => n + p.length - 1, 1) >= threshold) {
    const total = createHash('sha256').update('[');
    const ids = parts.map((part, index) => {
      if (index) total.update(',');
      total.update(part.slice(1, -1));
      const hash = digest(part);
      data.set(hash, part);
      return hash;
    });
    base = JSON.stringify({ format, scope, ids, hash: total.update(']').digest('hex') });
  } else base = '[' + parts.map((p) => p.slice(1, -1)).join(',') + ']';
  const result = db
    .prepare(
      'INSERT INTO run_checkpoints VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE data<>excluded.data',
    )
    .run(id, base);
  if (!result.changes) return;
  const old = db.prepare('SELECT scope,digest FROM checkpoint_refs WHERE run_id=?').all(id);
  const prior = new Set(old.filter((x) => x.scope === scope).map((x) => String(x.digest)));
  if (data.size) {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO checkpoint_blocks(scope,digest,data) VALUES(?,?,?)',
    );
    const link = db.prepare('INSERT INTO checkpoint_refs(run_id,scope,digest) VALUES(?,?,?)');
    const known = db.prepare('SELECT 1 FROM checkpoint_blocks WHERE scope=? AND digest=?');
    for (const [hash, part] of data) {
      if (prior.has(hash)) continue;
      if (!known.get(scope, hash)) insert.run(scope, hash, part);
      link.run(id, scope, hash);
    }
  }
  if (old.length) {
    const remove = db.prepare(
      'DELETE FROM checkpoint_refs WHERE run_id=? AND scope=? AND digest=?',
    );
    for (const x of old)
      if (x.scope !== scope || !data.has(String(x.digest))) remove.run(id, x.scope, x.digest);
  }
}

export function restoreCheckpoint(
  db: DatabaseSync,
  id: string,
  scope: string,
  base: unknown,
): History {
  if (Array.isArray(base)) return base;
  const m = base as { format: string; scope: string; ids: string[]; hash: string };
  const corrupt = () =>
    new AppError('RECORD_CORRUPT', 'Missing or invalid checkpoint for run ' + id, 500);
  if (!scope || m?.format !== format || m.scope !== scope || !Array.isArray(m.ids) || !m.ids.length)
    throw corrupt();
  const read = db.prepare(
    'SELECT b.data FROM checkpoint_refs r JOIN checkpoint_blocks b USING(scope,digest) WHERE r.run_id=? AND r.scope=? AND r.digest=?',
  );
  const body = m.ids.map((hash) => {
    if (typeof hash !== 'string') throw corrupt();
    const part = read.get(id, scope, hash)?.data;
    if (typeof part !== 'string' || part[0] !== '[' || !part.endsWith(']') || digest(part) !== hash)
      throw corrupt();
    return part.slice(1, -1);
  });
  const json = '[' + body.join(',') + ']';
  if (digest(json) !== m.hash) throw corrupt();
  try {
    return JSON.parse(json);
  } catch {
    throw corrupt();
  }
}
