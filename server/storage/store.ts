import { createBlockTables, writeCheckpoint, restoreCheckpoint } from './checkpoint-blocks.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAsyncFunction } from 'node:util/types';
import type { AgentEvent, Conversation, Memory, PendingInput, Run } from '../../shared/types.js';
import { AppError, assert } from '../foundation/errors.js';
import { checkTransition, terminal } from '../foundation/lifecycle.js';
function parseStored(data: string, kind: string, key: string) {
  try {
    return JSON.parse(data);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new AppError(
        'RECORD_CORRUPT',
        'Stored ' + kind + ' record cannot be decoded (id: ' + key + ').',
        500,
      );
    throw error;
  }
}
export const id = () => randomUUID();
export function runSynchronous<T>(fn: () => T, message: string): T {
  // Don't start a declared async function. If a wrapper unexpectedly returns a
  // promise, observe any late rejection before forcing a synchronous rollback.
  if (isAsyncFunction(fn)) throw new Error(message);
  const value = fn();
  if (value && typeof (value as any).then === 'function') {
    void Promise.resolve(value).catch(() => {});
    throw new Error(message);
  }
  return value;
}
export class Store {
  readonly db: DatabaseSync;
  private runRevisions = new Map<string, number>();
  runRevision(id: string) {
    return this.runRevisions.get(id) || 0;
  }
  private transactionDepth = 0;
  private pendingEvents: AgentEvent[] = [];
  private commitCallbacks: Array<() => void> = [];
  /** Run side effects only after the outer transaction has durably committed. */
  afterCommit(fn: () => void) {
    if (this.transactionDepth) this.commitCallbacks.push(fn);
    else fn();
  }
  onEvent: (event: AgentEvent) => void = () => {};
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,conversation_id TEXT NOT NULL,run_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_conversation ON events(conversation_id,id);
      CREATE INDEX IF NOT EXISTS events_conversation_type ON events(conversation_id,type,id);
      CREATE INDEX IF NOT EXISTS events_run ON events(run_id,id);
      CREATE INDEX IF NOT EXISTS events_tool_result ON events(run_id,json_extract(data,'$.callId')) WHERE type='tool.completed';
      CREATE INDEX IF NOT EXISTS events_settled_tools ON events(run_id,id) WHERE type='tool.progress' AND json_extract(data,'$.phase')='settled';
      CREATE INDEX IF NOT EXISTS events_tool_started ON events(run_id,json_extract(data,'$.callId'),id) WHERE type='tool.started';
      CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,scope TEXT NOT NULL,document_id TEXT NOT NULL,name TEXT NOT NULL,ordinal INTEGER NOT NULL,text TEXT NOT NULL,vector TEXT,source_hash TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chunks_scope ON chunks(scope);
      CREATE INDEX IF NOT EXISTS chunks_document_ordinal ON chunks(document_id,ordinal);
      CREATE INDEX IF NOT EXISTS chunks_scope_order ON chunks(scope,document_id,ordinal,id);
      CREATE INDEX IF NOT EXISTS chunks_vector_page ON chunks(scope,id,document_id) WHERE vector IS NOT NULL;
      CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(id UNINDEXED,terms);
      CREATE TABLE IF NOT EXISTS ledger(request_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ledger_run ON ledger(run_id);
      CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,tool TEXT NOT NULL,args TEXT NOT NULL,state TEXT NOT NULL,result TEXT);
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,applied_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS records_runs_conversation ON records(json_extract(data,'$.conversationId'),json_extract(data,'$.createdAt')) WHERE kind='run';
      INSERT OR IGNORE INTO schema_migrations VALUES(1,unixepoch()*1000);
      CREATE TABLE IF NOT EXISTS run_metadata(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,created_at INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS run_metadata_parent ON run_metadata(json_extract(data,'$.parentRunId'));
      CREATE INDEX IF NOT EXISTS run_metadata_conversation ON run_metadata(conversation_id,created_at);
      CREATE INDEX IF NOT EXISTS run_metadata_active ON run_metadata(id)
        WHERE json_extract(data,'$.status') NOT IN ('completed','failed','interrupted','cancelled');
      INSERT OR IGNORE INTO schema_migrations VALUES(2,unixepoch()*1000);
      INSERT OR IGNORE INTO run_metadata SELECT id,COALESCE(json_extract(data,'$.conversationId'),''),COALESCE(json_extract(data,'$.createdAt'),0),json_remove(data,'$.checkpoints') FROM records WHERE kind='run';
      CREATE INDEX IF NOT EXISTS records_conversation_scope ON records(kind,CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END);
      CREATE INDEX IF NOT EXISTS records_memory_scope ON records(CASE WHEN json_valid(data) THEN json_extract(data,'$.scope') END,id) WHERE kind='memory';
      CREATE INDEX IF NOT EXISTS recovery_action_run ON records(json_extract(data,'$.runId'),id) WHERE kind='recovery-action';
      CREATE INDEX IF NOT EXISTS restart_decisions ON records(json_extract(data,'$.runId'))
        WHERE kind IN ('input','command-job','media-job','mcp-job')
        AND CASE WHEN json_valid(data) THEN
          CASE WHEN kind='input' THEN json_extract(data,'$.status') IS NOT 'answered'
               ELSE coalesce(json_extract(data,'$.status'),'') NOT IN ('completed','failed','cancelled') END
        END;
      CREATE INDEX IF NOT EXISTS restart_isolation ON records(json_extract(data,'$.parentRunId'))
        WHERE kind='isolation'
        AND CASE WHEN json_valid(data) THEN json_extract(data,'$.state') IS NOT 'merged' END;
      CREATE INDEX IF NOT EXISTS effects_unfinished ON effects(run_id) WHERE state='started';
      CREATE INDEX IF NOT EXISTS records_pending_inputs ON records(json_extract(data,'$.createdAt')) WHERE kind='input' AND json_extract(data,'$.status')='pending';
      CREATE INDEX IF NOT EXISTS schedule_unsettled ON records(id) WHERE kind='scheduled-work' AND (json_extract(data,'$.enabled')=1 OR json_extract(data,'$.runId') IS NOT NULL);
      CREATE INDEX IF NOT EXISTS inbox_pending_user_conversation ON records(json_extract(data,'$.conversationId'), CAST(id AS INTEGER),id) WHERE kind='user-inbox' AND json_extract(data,'$.state')='pending';
      CREATE INDEX IF NOT EXISTS inbox_pending_user_run ON records(json_extract(data,'$.runId'),id) WHERE kind='user-inbox' AND json_extract(data,'$.state')='pending';
      CREATE INDEX IF NOT EXISTS inbox_pending_runtime_run ON records(json_extract(data,'$.runId'),id) WHERE kind='runtime-inbox' AND json_extract(data,'$.state')='pending';
      CREATE TABLE IF NOT EXISTS run_checkpoints(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_checkpoint_deltas(
        run_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(run_id, seq)
      );
      INSERT OR IGNORE INTO run_checkpoints SELECT id,COALESCE(json_extract(data,'$.checkpoints'),'[]') FROM records WHERE kind='run';
    `);
    createBlockTables(this.db);
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS state_revision (id INTEGER PRIMARY KEY, shell INTEGER NOT NULL, library INTEGER NOT NULL);
      INSERT OR IGNORE INTO state_revision VALUES(1,0,0)`);
    for (const [column, kinds] of [
      ['shell', "'conversation','project','input','skill','run'"],
      [
        'library',
        "'memory','memory-learning','memory-graph-learning','memory-index-maintenance','memory-relation-review','memory-reorganization','document'",
      ],
    ]) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const row = event === 'DELETE' ? 'OLD' : 'NEW';
        this.db
          .exec(`CREATE TRIGGER IF NOT EXISTS state_revision_${column}_${event} AFTER ${event} ON records WHEN ${row}.kind IN (${kinds}) BEGIN
          UPDATE state_revision SET ${column}=${column}+1 WHERE id=1; END`);
      }
    }
  }
  stateRevisions(epoch: string, configRevision: number) {
    const row = this.db.prepare('SELECT shell,library FROM state_revision WHERE id=1').get()!;
    const shell = `${epoch}:${configRevision}:${row.shell}`;
    return { shell, full: `${shell}:${row.library}` };
  }
  // Metadata projections never contain model checkpoints. Keep them transactionally
  // alongside records so UI reads do not deserialize every historical prompt.
  runMetadata(conversationId?: string): Run[] {
    const rows = conversationId
      ? this.db
          .prepare('SELECT data FROM run_metadata WHERE conversation_id=? ORDER BY created_at')
          .all(conversationId)
      : this.db.prepare('SELECT data FROM run_metadata ORDER BY created_at').all();
    return (rows as { data: string }[]).map((r) => ({ ...JSON.parse(r.data), checkpoints: [] }));
  }
  /** Select the latest and unfinished run trees before decoding any JSON in JS. */
  shellRunMetadata(): Run[] {
    return this.db
      .prepare(
        `
      WITH RECURSIVE latest(id) AS (
        SELECT (SELECT r.id FROM run_metadata r WHERE r.conversation_id = c.conversation_id
          ORDER BY created_at DESC, rowid DESC LIMIT 1)
        FROM (SELECT DISTINCT conversation_id FROM run_metadata) c
      ), ancestors(id) AS (
        SELECT id FROM latest
        UNION SELECT id FROM run_metadata WHERE json_extract(data,'$.status')
          NOT IN ('completed','failed','interrupted','cancelled')
        UNION SELECT json_extract(r.data,'$.parentRunId') FROM ancestors a
          JOIN run_metadata r ON r.id=a.id WHERE json_extract(r.data,'$.parentRunId') IS NOT NULL
      ), tree(id) AS (
        SELECT id FROM ancestors
        UNION SELECT r.id FROM tree t CROSS JOIN run_metadata r
          WHERE json_extract(r.data,'$.parentRunId')=t.id
      )
      SELECT r.id,r.data FROM tree t JOIN run_metadata r ON r.id=t.id ORDER BY r.created_at,r.rowid
    `,
      )
      .all()
      .map((row) => ({ ...parseStored(String(row.data), 'run', String(row.id)), checkpoints: [] }));
  }
  descendantRuns(rootIds: string[]): Run[] {
    if (!rootIds.length) return [];
    return this.db
      .prepare(
        `WITH RECURSIVE roots(id) AS (SELECT value FROM json_each(?)),
          tree(id) AS (
            SELECT id FROM roots
            UNION
            SELECT child.id FROM tree CROSS JOIN run_metadata AS child
            WHERE json_extract(child.data,'$.parentRunId') = tree.id
          )
          SELECT r.id, r.data FROM tree CROSS JOIN run_metadata AS r
          WHERE r.id = tree.id AND tree.id NOT IN (SELECT id FROM roots)`,
      )
      .all(JSON.stringify(rootIds))
      .map((row) => ({ ...parseStored(String(row.data), 'run', String(row.id)), checkpoints: [] }));
  }
  childRuns(parent: string): Run[] {
    return this.db
      .prepare(
        "SELECT data FROM run_metadata WHERE json_extract(data,'$.parentRunId')=? ORDER BY created_at,rowid",
      )
      .all(parent)
      .map((row) => ({ ...JSON.parse(String(row.data)), checkpoints: [] }));
  }
  recoveryActions(runId: string) {
    return this.db
      .prepare(
        "SELECT id,data FROM records WHERE kind='recovery-action' AND json_extract(data,'$.runId')=? ORDER BY id",
      )
      .all(runId)
      .map((row) => parseStored(String(row.data), 'recovery-action', String(row.id)));
  }
  descendantStatusCounts(root: string) {
    return this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (VALUES(?) UNION SELECT r.id FROM run_metadata AS r JOIN tree ON json_extract(r.data,'$.parentRunId')=tree.id) SELECT json_extract(r.data,'$.status') AS status,count(*) AS n FROM tree JOIN run_metadata AS r ON r.id=tree.id WHERE tree.id<>? GROUP BY status`,
      )
      .all(root, root) as { status: Run['status']; n: number }[];
  }
  finalAnswerForRun(run: Pick<Run, 'id' | 'conversationId'>): string {
    const row = this.db
      .prepare(
        `SELECT json_extract(data,'$.text') AS answer FROM events WHERE run_id=? AND conversation_id=? AND type='assistant.message' AND json_extract(data,'$.final')=1 AND coalesce(json_extract(data,'$.incomplete'),0)=0 ORDER BY id DESC LIMIT 1`,
      )
      .get(run.id, run.conversationId);
    return typeof row?.answer === 'string' ? row.answer : '';
  }
  runHeader(key: string): Run {
    const row = this.db.prepare('SELECT data FROM run_metadata WHERE id=?').get(key) as
      { data: string } | undefined;
    assert(row, 'NOT_FOUND', 'run not found', 404);
    return { ...JSON.parse(row.data), checkpoints: [] };
  }
  maybeRunHeader(key: string): Run | undefined {
    const row = this.db.prepare('SELECT data FROM run_metadata WHERE id=?').get(key) as
      { data: string } | undefined;
    return row ? { ...parseStored(row.data, 'run', key), checkpoints: [] } : undefined;
  }
  /** Exact scoped provenance lookup; never deserialize unrelated conversation history. */
  eventById(conversationId: string, eventId: number): AgentEvent | undefined {
    if (!Number.isSafeInteger(eventId) || eventId <= 0) return undefined;
    const row = this.db
      .prepare('SELECT * FROM events WHERE conversation_id=? AND id=?')
      .get(conversationId, eventId) as any;
    return row
      ? {
          id: row.id,
          conversationId: row.conversation_id,
          runId: row.run_id,
          type: row.type,
          data: parseStored(row.data, 'event', String(row.id)),
          createdAt: row.created_at,
        }
      : undefined;
  }
  // Kind is a closed choice: use literal predicates so SQLite can use the partial indices.
  hasPendingInbox(kind: 'runtime-inbox' | 'user-inbox', runId: string) {
    const predicate = kind === 'runtime-inbox' ? "kind='runtime-inbox'" : "kind='user-inbox'";
    return !!this.db
      .prepare(
        `SELECT 1 FROM records WHERE ${predicate} AND json_extract(data,'$.state')='pending' AND json_extract(data,'$.runId')=? LIMIT 1`,
      )
      .get(runId);
  }
  unsettledSchedules<T>(): T[] {
    return (
      this.db
        .prepare(
          "SELECT id,data FROM records WHERE kind='scheduled-work' AND (json_extract(data,'$.enabled')=1 OR json_extract(data,'$.runId') IS NOT NULL) ORDER BY id",
        )
        .all() as { id: string; data: string }[]
    ).map((r) => parseStored(r.data, 'scheduled-work', r.id));
  }
  pendingRuntimeInbox(runId: string) {
    return (
      this.db
        .prepare(
          "SELECT id,data FROM records WHERE kind='runtime-inbox' AND json_extract(data,'$.state')='pending' AND json_extract(data,'$.runId')=? ORDER BY id",
        )
        .all(runId) as { id: string; data: string }[]
    ).map((r) => parseStored(r.data, 'runtime-inbox', r.id));
  }
  pendingUserInbox(conversationId: string) {
    return (
      this.db
        .prepare(
          "SELECT id,data FROM records WHERE kind='user-inbox' AND json_extract(data,'$.state')='pending' AND json_extract(data,'$.conversationId')=? ORDER BY CAST(id AS INTEGER),id",
        )
        .all(conversationId) as { id: string; data: string }[]
    ).map((r) => parseStored(r.data, 'user-inbox', r.id));
  }
  pendingInputs(): PendingInput[] {
    return (
      this.db
        .prepare(
          "SELECT id,data FROM records WHERE kind='input' AND json_extract(data,'$.status')='pending'",
        )
        .all() as { id: string; data: string }[]
    ).map((row) => parseStored(row.data, 'input', row.id));
  }
  /** Filter before decoding payloads; optional tail stays chronological. */
  selectedEvents(conversationId: string, types: string[], limit?: number): AgentEvent[] {
    if (!types.length) return [];
    assert(
      limit === undefined || (Number.isSafeInteger(limit) && limit > 0),
      'EVENT_LIMIT',
      'Invalid event limit.',
    );
    const rows = this.db
      .prepare(
        'SELECT * FROM events WHERE conversation_id=? AND type IN (' +
          types.map(() => '?').join(',') +
          ') ORDER BY id ' +
          (limit === undefined ? 'ASC' : 'DESC LIMIT ?'),
      )
      .all(conversationId, ...types, ...(limit === undefined ? [] : [limit])) as any[];
    if (limit !== undefined) rows.reverse();
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id,
      type: r.type,
      data: parseStored(r.data, 'event', String(r.id)),
      createdAt: r.created_at,
    }));
  }
  attachmentMetadata(conversationId: string) {
    return (
      this.db
        .prepare(
          "SELECT id,json_remove(data,'$.path','$.text') AS data FROM records WHERE kind='attachment' AND json_extract(data,'$.conversationId')=?",
        )
        .all(conversationId) as { id: string; data: string }[]
    ).map((r) => parseStored(r.data, 'attachment', r.id));
  }
  close() {
    this.db.close();
  }
  put<T extends { id: string }>(kind: string, value: T): T {
    if (kind === 'run')
      return this.transaction(() => {
        this.runRevisions.set(value.id, this.runRevision(value.id) + 1);
        const { checkpoints, ...metadata } = value as unknown as Run;
        const header = JSON.stringify(metadata);
        this.db
          .prepare(
            'INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data',
          )
          .run(kind, value.id, header);
        writeCheckpoint(this.db, value.id, metadata.conversationId || '', checkpoints || []);
        this.db
          .prepare(
            'INSERT INTO run_metadata VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,created_at=excluded.created_at,data=excluded.data',
          )
          .run(value.id, metadata.conversationId || '', metadata.createdAt || 0, header);
        this.db.prepare('DELETE FROM run_checkpoint_deltas WHERE run_id=?').run(value.id);
        return value;
      });
    this.db
      .prepare(
        'INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data',
      )
      .run(kind, value.id, JSON.stringify(value));
    return value;
  }
  appendCheckpoint(runId: string, entry: Run['checkpoints'][number], status?: Run['status']) {
    this.transaction(() => {
      const header = this.db
        .prepare("SELECT json_extract(data,'$.status') AS status FROM run_metadata WHERE id=?")
        .get(runId);
      assert(header, 'NOT_FOUND', 'run not found', 404);
      this.db
        .prepare(
          `INSERT INTO run_checkpoint_deltas(run_id,seq,data)
         VALUES(?,COALESCE((SELECT MAX(seq)+1 FROM run_checkpoint_deltas WHERE run_id=?),0),?)`,
        )
        .run(runId, runId, JSON.stringify(entry));
      if (status !== undefined && status !== header.status) {
        this.db
          .prepare("UPDATE records SET data=json_set(data,'$.status',?) WHERE kind='run' AND id=?")
          .run(status, runId);
        this.db
          .prepare("UPDATE run_metadata SET data=json_set(data,'$.status',?) WHERE id=?")
          .run(status, runId);
      }
      this.runRevisions.set(runId, this.runRevision(runId) + 1);
    });
  }
  get<T>(kind: string, key: string): T {
    if (kind === 'run') {
      // Keep the header and base cursor open while reading deltas so a concurrent
      // consolidation cannot change the snapshot between the two queries.
      const base = this.db.prepare(
        `SELECT r.data, b.data AS checkpoints FROM records r
         LEFT JOIN run_checkpoints b ON b.id=r.id WHERE r.kind='run' AND r.id=?`,
      );
      for (const row of base.iterate(key)) {
        const run = parseStored(String(row.data), kind, key) as Run;
        run.checkpoints =
          row.checkpoints === null
            ? run.checkpoints || []
            : restoreCheckpoint(
                this.db,
                key,
                run.conversationId,
                parseStored(String(row.checkpoints), 'run-checkpoints', key),
              );
        for (const delta of this.db
          .prepare('SELECT data FROM run_checkpoint_deltas WHERE run_id=? ORDER BY seq')
          .iterate(key))
          run.checkpoints.push(parseStored(String(delta.data), 'run-checkpoint-delta', key));
        return run as T;
      }
      throw new AppError('NOT_FOUND', 'run not found', 404);
    }
    const row = this.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, key);
    assert(row, 'NOT_FOUND', kind + ' not found', 404);
    return parseStored(String(row.data), kind, key) as T;
  }
  maybe<T>(kind: string, key: string): T | undefined {
    try {
      return this.get<T>(kind, key);
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') return undefined;
      throw error;
    }
  }
  list<T>(kind: string): T[] {
    return (
      this.db.prepare('SELECT data FROM records WHERE kind=?').all(kind) as { data: string }[]
    ).map((row) => JSON.parse(row.data));
  }
  memoriesInScopes(scopes: readonly string[]): Memory[] {
    if (!scopes.length) return [];
    const rows = this.db
      .prepare(
        `SELECT id,data FROM records WHERE kind='memory' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.scope') END IN (${scopes.map(() => '?').join(',')}) ORDER BY id`,
      )
      .all(...scopes);
    return rows.map((row) => parseStored(String(row.data), 'memory', String(row.id)) as Memory);
  }
  /** Filter in SQLite before decoding unrelated conversations' payloads. */
  forConversation<T>(kind: string, conversationId: string): T[] {
    return (
      this.db
        .prepare(
          "SELECT id,data FROM records WHERE kind=? AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=?",
        )
        .all(kind, conversationId) as { id: string; data: string }[]
    ).map((row) => parseStored(row.data, kind, row.id));
  }
  latestRun(conversationId: string): Run | undefined {
    const row = this.db
      .prepare(
        'SELECT id FROM run_metadata WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      )
      .get(conversationId) as { id: string } | undefined;
    return row ? this.get<Run>('run', row.id) : undefined;
  }
  remove(kind: string, key: string) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind, key);
      if (kind === 'run') {
        this.db.prepare('DELETE FROM run_metadata WHERE id=?').run(key);
        this.db.prepare('DELETE FROM run_checkpoints WHERE id=?').run(key);
        this.db.prepare('DELETE FROM run_checkpoint_deltas WHERE run_id=?').run(key);
      }
    });
  }
  transaction<T>(fn: () => T): T {
    const depth = this.transactionDepth,
      callbackMark = this.commitCallbacks.length,
      mark = this.pendingEvents.length;
    const savepoint = 'nested_' + depth;
    this.db.exec(depth ? 'SAVEPOINT ' + savepoint : 'BEGIN IMMEDIATE');
    this.transactionDepth++;
    let value: T;
    try {
      value = runSynchronous(fn, 'SQLite transactions must be synchronous.');
      this.db.exec(depth ? 'RELEASE ' + savepoint : 'COMMIT');
    } catch (error) {
      this.pendingEvents.length = mark;
      this.commitCallbacks.length = callbackMark;
      this.db.exec(depth ? 'ROLLBACK TO ' + savepoint + '; RELEASE ' + savepoint : 'ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth--;
    }
    if (!depth) {
      const events = this.pendingEvents.splice(0);
      const callbacks = this.commitCallbacks.splice(0);
      try {
        for (const event of events) this.onEvent(event);
      } finally {
        for (const callback of callbacks) callback();
      }
    }
    return value;
  }
  event(
    conversationId: string,
    runId: string | null,
    type: string,
    data: Record<string, any>,
  ): AgentEvent {
    const now = Date.now();
    const row = this.db
      .prepare('INSERT INTO events(conversation_id,run_id,type,data,created_at) VALUES(?,?,?,?,?)')
      .run(conversationId, runId, type, JSON.stringify(data), now);
    const event = {
      id: Number(row.lastInsertRowid),
      conversationId,
      runId,
      type,
      data,
      createdAt: now,
    };
    if (this.transactionDepth) this.pendingEvents.push(event);
    else this.onEvent(event);
    return event;
  }
  events(conversationId: string, after = 0, type?: string): AgentEvent[] {
    // An optional OR predicate prevents SQLite from seeking events_conversation_type.
    // Keep the unfiltered cursor on events_conversation and bind all user values.
    const rows =
      type == null
        ? this.db
            .prepare('SELECT * FROM events WHERE conversation_id=? AND id>? ORDER BY id')
            .all(conversationId, after)
        : this.db
            .prepare('SELECT * FROM events WHERE conversation_id=? AND type=? AND id>? ORDER BY id')
            .all(conversationId, type, after);
    return (rows as any[]).map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id,
      type: r.type,
      data: JSON.parse(r.data),
      createdAt: r.created_at,
    }));
  }
  latestEventId(conversationId: string) {
    return Number(
      this.db
        .prepare('SELECT MAX(id) AS id FROM events WHERE conversation_id=?')
        .get(conversationId)?.id ?? 0,
    );
  }
  eventsForRun(runId: string, types?: string[], after = 0): AgentEvent[] {
    const filter = types?.length ? ` AND type IN (${types.map(() => '?').join(',')})` : '';
    return (
      this.db
        .prepare('SELECT * FROM events WHERE run_id=? AND id>?' + filter + ' ORDER BY id')
        .all(runId, after, ...(types || [])) as any[]
    ).map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id,
      type: r.type,
      data: JSON.parse(r.data),
      createdAt: r.created_at,
    }));
  }
  eventPage(conversationId: string, limit: number, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT ?')
      .all(conversationId, before, limit + 1) as any[];
    const hasOlderEvents = rows.length > limit;
    return {
      hasOlderEvents,
      events: rows
        .slice(0, limit)
        .reverse()
        .map((r) => ({
          id: r.id,
          conversationId: r.conversation_id,
          runId: r.run_id,
          type: r.type,
          data: JSON.parse(r.data),
          createdAt: r.created_at,
        })) as AgentEvent[],
    };
  }
  conversations() {
    return this.list<Conversation>('conversation').sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
    );
  }
  runs(conversationId?: string) {
    const rows = conversationId
      ? this.db
          .prepare(
            "SELECT data FROM records WHERE kind='run' AND json_extract(data,'$.conversationId')=? ORDER BY json_extract(data,'$.createdAt')",
          )
          .all(conversationId)
      : this.db
          .prepare(
            "SELECT data FROM records WHERE kind='run' ORDER BY json_extract(data,'$.createdAt')",
          )
          .all();
    return (rows as { data: string }[]).map((r) => this.get<Run>('run', JSON.parse(r.data).id));
  }
  transition(
    runId: string,
    status: Run['status'],
    error: string | null = null,
    termination?: Run['termination'],
  ) {
    const run = this.get<Run>('run', runId);
    checkTransition(run.status, status);
    const next = this.put('run', {
      ...run,
      status,
      error,
      ...(termination ? { termination } : {}),
      updatedAt: Date.now(),
    });
    this.event(run.conversationId, run.id, 'run.status', { status, error });
    return next;
  }
  /** Change lifecycle state without loading or rewriting historical model context. */
  private transitionHeader(runId: string, status: Run['status'], error: string | null) {
    const run = this.runHeader(runId);
    checkTransition(run.status, status);
    const { checkpoints: _checkpoints, ...metadata } = run;
    const next = JSON.stringify({
      ...metadata,
      status,
      error,
      termination: { code: 'SERVICE_RESTARTED', category: 'execution', recoverable: true },
      updatedAt: Date.now(),
    });
    this.db.prepare("UPDATE records SET data=? WHERE kind='run' AND id=?").run(next, runId);
    this.db.prepare('UPDATE run_metadata SET data=? WHERE id=?').run(next, runId);
    this.runRevisions.set(runId, this.runRevision(runId) + 1);
    this.event(run.conversationId, runId, 'run.status', { status, error });
  }
  recover(retainModelWait?: (run: Run) => boolean) {
    // Status and approval cancellation commit together. Unknown effects remain untouched.
    this.transaction(() => {
      for (const run of this.runMetadata().filter((r) => !terminal(r.status))) {
        if (
          ['running', 'queued', 'waiting_children'].includes(run.status) &&
          retainModelWait?.(run)
        )
          continue;
        const draft = this.maybe<{ messageId: string; conversationId: string; text: string }>(
          'output-draft',
          run.id,
        );
        if (draft && draft.conversationId === run.conversationId) {
          this.event(run.conversationId, run.id, 'assistant.message', {
            messageId: draft.messageId,
            text: draft.text,
            final: false,
            incomplete: true,
          });
          this.remove('output-draft', run.id);
        }
        this.transitionHeader(
          run.id,
          'interrupted',
          run.status === 'waiting_approval'
            ? 'The service restarted while awaiting approval. Waiting itself has no timeout. Resume to reassess the unapproved action; it was not authorized by waiting.'
            : 'The service restarted. Inspect unfinished operations before continuing.',
        );
      }
      // Also repair approvals orphaned by older non-atomic recovery implementations.
      for (const q of this.list<PendingInput>('input').filter((q) => q.status === 'pending')) {
        const row = this.db.prepare('SELECT data FROM run_metadata WHERE id=?').get(q.runId) as
          { data: string } | undefined;
        const run = row ? (parseStored(row.data, 'run', q.runId) as Run) : undefined;
        if (!run || terminal(run.status))
          this.put('input', {
            ...q,
            status: 'cancelled',
            payload: { ...q.payload, interruptionReason: 'service_restart' },
          });
      }
    });
  }
  beginEffect(runId: string, tool: string, args: Record<string, unknown>) {
    const key = id();
    this.db
      .prepare('INSERT INTO effects(id,run_id,tool,args,state) VALUES(?,?,?,?,?)')
      .run(key, runId, tool, JSON.stringify(args), 'started');
    return key;
  }
  endEffect(key: string, result: string, state = 'completed') {
    this.db.prepare('UPDATE effects SET state=?,result=? WHERE id=?').run(state, result, key);
  }
  unknownEffects(conversationId: string) {
    return this.db
      .prepare(
        "SELECT e.* FROM effects e JOIN run_metadata r ON r.id=e.run_id WHERE e.state='started' AND r.conversation_id=?",
      )
      .all(conversationId) as any[];
  }
  reconcileKnownEffects(conversationId: string): string[] {
    const unresolved = this.unknownEffects(conversationId),
      events = unresolved.length
        ? this.selectedEvents(conversationId, ['effect.unknown', 'input.answered'])
        : [],
      resolved: string[] = [];
    const refusals = new Map<string, AgentEvent[]>();
    for (const event of events) {
      if (event.type !== 'effect.unknown') continue;
      const key = event.data.effectId;
      const entries = refusals.get(key);
      if (entries) entries.push(event);
      else refusals.set(key, [event]);
    }
    for (const e of unresolved) {
      const failures = refusals.get(e.id) ?? [];
      const refusal = failures[0];
      const failure = refusal?.data.reason;
      const schedule =
        e.tool === 'schedule_followup' ||
        e.tool === 'update_scheduled_followup' ||
        e.tool === 'delete_scheduled_followup';
      // Only an unambiguous host rejection can close a legacy schedule write.
      // Early edit/delete records omitted the tool name. Creation must include it.
      if (
        schedule &&
        (failures.length !== 1 ||
          refusal.runId !== e.run_id ||
          (refusal.data.tool !== e.tool &&
            !(refusal.data.tool === undefined && e.tool !== 'schedule_followup')))
      )
        continue;
      let reason = '';
      if (
        (e.tool === 'update_scheduled_followup' &&
          failure === 'Tool error: [RUN_ACTIVE] Wait for the active run before editing.') ||
        (e.tool === 'delete_scheduled_followup' &&
          failure ===
            'Tool error: [RUN_ACTIVE] Wait for dispatched work to settle before deleting.')
      )
        reason =
          'Schedule mutation was rejected at the active-run guard before approval or storage.';
      if (
        (e.tool === 'schedule_followup' || e.tool === 'update_scheduled_followup') &&
        failure ===
          'Tool error: [SCHEDULE_LIMIT] Job completion wakes require a bounded recurring local same-chat schedule.'
      )
        reason = 'Schedule options failed validation before approval or storage.';
      if (
        e.tool === 'run_command' &&
        [
          'Tool error: spawn docker ENOENT',
          'Tool error: Windows native isolation requires an absolute Python interpreter path in Settings. No host fallback.',
        ].includes(failure)
      )
        reason = 'Logged launch precondition failed before the requested command started.';
      if (
        e.tool === 'edit_file' &&
        failure === 'Tool error: Expected exactly one match. Read the current file and retry.'
      )
        reason = 'Logged exact-match validation failed before writing.';
      if (
        e.tool === 'run_command' &&
        unresolved.filter((x) => x.run_id === e.run_id).length === 1
      ) {
        const q = this.list<PendingInput>('input')
          .filter((q) => q.runId === e.run_id && q.kind === 'approval')
          .at(-1);
        const run = this.runHeader(e.run_id);
        if (
          q?.status === 'cancelled' &&
          q.answer === null &&
          terminal(run.status) &&
          q.payload.command === JSON.parse(e.args).command &&
          !events.some((v) => v.type === 'input.answered' && v.data.id === q.id)
        )
          reason = 'Interrupted while awaiting approval; no approval was granted.';
      }
      if (reason) {
        const note = 'Automatic reconciliation: ' + reason + ' No replay performed.';
        if (schedule) {
          this.transaction(() => {
            this.resolveEffect(e.id, note);
            this.event(conversationId, e.run_id, 'effect.reconciled', {
              effectId: e.id,
              tool: e.tool,
              protocol: 'schedule-preflight',
              sourceEventId: refusal.id,
              executionStarted: false,
              replayed: false,
              note,
            });
          });
        } else this.resolveEffect(e.id, note);
        resolved.push(e.id);
      }
    }
    return resolved;
  }
  resolveEffect(key: string, note: string) {
    assert(note.trim(), 'NOTE_REQUIRED', 'Record what was inspected.');
    const result = this.db
      .prepare("UPDATE effects SET state='inspected',result=? WHERE id=? AND state='started'")
      .run(note, key);
    assert(
      result.changes === 1,
      'EFFECT_NOT_PENDING',
      'Operation is no longer awaiting reconciliation.',
      409,
    );
  }
}
