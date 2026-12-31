import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';

export function checkpointReport(db) {
  const value = (sql) => Number(db.prepare(sql).get().n || 0);
  const shared = value(
    "SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name='checkpoint_blocks'",
  );
  const inline = value('SELECT sum(octet_length(data)) n FROM run_checkpoints');
  const deltas = value('SELECT sum(octet_length(data)) n FROM run_checkpoint_deltas');
  const blocks = shared ? value('SELECT sum(octet_length(data)) n FROM checkpoint_blocks') : 0;
  return {
    scope:
      'Checkpoint payload bytes only. Excludes indexes, references, WAL, attachments and free pages. No data was changed.',
    databasePagesBytes:
      value('SELECT page_count n FROM pragma_page_count') *
      value('SELECT page_size n FROM pragma_page_size'),
    runs: value('SELECT count(*) n FROM run_checkpoints'),
    sharedRuns: shared ? value('SELECT count(distinct run_id) n FROM checkpoint_refs') : 0,
    inlineAndManifestBytes: inline,
    deltaBytes: deltas,
    blockBytes: blocks,
    totalPayloadBytes: inline + deltas + blocks,
  };
}
const path =
  process.argv[2] ||
  join(process.env.AGENTDEMO_DATA_DIR || resolve(import.meta.dirname, '../.data'), 'agent.sqlite');
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=2000;BEGIN');
  console.log(JSON.stringify(checkpointReport(db), null, 2));
  db.exec('COMMIT');
} finally {
  db.close();
}
