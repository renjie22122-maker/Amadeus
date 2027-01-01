import { z } from 'zod';
import { NotStartedError } from '../foundation/errors.js';
import type { Store } from '../storage/store.js';
import { parseInventory, type LabInventory } from './lab-inventory.js';

const limits = {
  workspaces: 32,
  revisions: 256,
  scopeRevisions: 1024,
  revisionBytes: 128 * 1024,
  workspaceBytes: 12 * 1024 * 1024,
  scopeBytes: 32 * 1024 * 1024,
};
const actions = z.enum([
  'create',
  'import',
  'asset',
  'finding',
  'attest',
  'credential',
  'link',
  'update',
  'archive',
  'restore',
  'rollback',
]);
const keySchema = z.string().regex(/^W[1-9]\d{0,3}$/);
const metadata = z.object({
  key: keySchema,
  version: z.number().int().min(1).max(limits.revisions),
  at: z.number().int().positive(),
  action: actions,
  archived: z.union([z.literal(0), z.literal(1)]).transform((n) => n === 1),
});
export type LabEntry = z.infer<typeof metadata> & { data: LabInventory };
const empty = z.array(z.never()).length(0);
const emptyInventory = z
  .object({
    assets: empty,
    findings: empty,
    links: empty.optional(),
    evidence: empty,
    credentials: empty,
  })
  .strict();

function validId(value: string) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}
function fail(code: string): never {
  throw new NotStartedError(
    'LAB_STORE_' + code,
    'The local research workspace request could not be committed or verified.',
    code === 'CORRUPT' ? 500 : code === 'SCOPE' ? 403 : code === 'INPUT' ? 400 : 409,
  );
}
function validate(data: unknown): LabInventory {
  // Only a newly created, empty workspace lacks a first asset. Archive,
  // restore and rollback can also reproduce that exact empty snapshot.
  if (
    Array.isArray((data as LabInventory | null)?.assets) &&
    (data as LabInventory).assets.length === 0
  )
    return emptyInventory.parse(data);
  return parseInventory(data);
}
type Row = Record<string, unknown>;
function decodeMeta(row: Row) {
  const check = metadata.safeParse(row);
  if (!check.success || check.data.archived !== (check.data.action === 'archive')) fail('CORRUPT');
  return check.data;
}
function decode(row: Row): LabEntry {
  const meta = decodeMeta(row);
  if (typeof row.data !== 'string' || Buffer.byteLength(row.data) > limits.revisionBytes)
    fail('CORRUPT');
  try {
    const data = validate(JSON.parse(row.data));
    // Also reject duplicate JSON keys or appended fields in a modified record.
    if (JSON.stringify(data) !== row.data) fail('CORRUPT');
    return { ...meta, data };
  } catch {
    fail('CORRUPT');
  }
}

// Only accepted writes provision this table. There is no global records item,
// checkpoint payload, connection, or background maintenance job for snapshots.
const ddl = `
  CREATE TABLE IF NOT EXISTS lab_workspace_versions (
    project_id TEXT NOT NULL,conversation_id TEXT NOT NULL,workspace TEXT NOT NULL,
    version INTEGER NOT NULL,run_id TEXT NOT NULL,action TEXT NOT NULL,
    at INTEGER NOT NULL,archived INTEGER NOT NULL,data TEXT NOT NULL,
    bytes INTEGER GENERATED ALWAYS AS (length(CAST(data AS BLOB))) STORED,
    PRIMARY KEY(project_id,conversation_id,workspace,version),
    UNIQUE(project_id,conversation_id,run_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS lab_versions_by_conversation ON lab_workspace_versions(conversation_id);
  CREATE TRIGGER IF NOT EXISTS lab_remove_conversation AFTER DELETE ON records
    WHEN OLD.kind='conversation' BEGIN
      DELETE FROM lab_workspace_versions WHERE conversation_id=OLD.id;
    END;
  CREATE TRIGGER IF NOT EXISTS lab_remove_project AFTER DELETE ON records
    WHEN OLD.kind='project' BEGIN
      DELETE FROM lab_workspace_versions WHERE project_id=OLD.id;
    END;`;
const columns = 'workspace AS key,version,at,action,archived';
const scoped = 'FROM lab_workspace_versions WHERE project_id=? AND conversation_id=?';

export class LabStore {
  private readonly scope: readonly [string, string];
  constructor(
    private readonly store: Store,
    projectId: string,
    conversationId: string,
  ) {
    if (!validId(projectId) || !validId(conversationId)) fail('SCOPE');
    this.scope = [projectId, conversationId];
  }
  private exists() {
    return !!this.store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lab_workspace_versions'")
      .get();
  }
  list(): LabEntry[] {
    if (!this.exists()) return [];
    const rows = this.store.db
      .prepare(
        `SELECT ${columns},data ${scoped}
      AND (workspace,version) IN (SELECT workspace,MAX(version) ${scoped} GROUP BY workspace)
      ORDER BY length(workspace),workspace LIMIT ?`,
      )
      .all(...this.scope, ...this.scope, limits.workspaces + 1);
    if (rows.length > limits.workspaces) fail('CORRUPT');
    return rows.map(decode);
  }
  get(key: string, version?: number): LabEntry | undefined {
    if (
      !keySchema.safeParse(key).success ||
      (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
    )
      fail('INPUT');
    if (!this.exists()) return;
    const q = this.store.db.prepare(
      `SELECT ${columns},data ${scoped} AND workspace=? ` +
        (version === undefined ? 'ORDER BY version DESC LIMIT 1' : 'AND version=?'),
    );
    const row =
      version === undefined ? q.get(...this.scope, key) : q.get(...this.scope, key, version);
    return row ? decode(row) : undefined;
  }
  history(key: string): Omit<LabEntry, 'data'>[] {
    if (!keySchema.safeParse(key).success) fail('INPUT');
    if (!this.exists()) return [];
    const rows = this.store.db
      .prepare(`SELECT ${columns} ${scoped} AND workspace=? ORDER BY version DESC LIMIT ?`)
      .all(...this.scope, key, limits.revisions + 1);
    if (rows.length > limits.revisions) fail('CORRUPT');
    return rows.map(decodeMeta);
  }
  commit(
    key: string,
    expectedVersion: number,
    runId: string,
    action: string,
    input: LabInventory,
    archived: boolean,
  ): LabEntry {
    const chosen = actions.safeParse(action);
    if (
      !chosen.success ||
      !validId(runId) ||
      !keySchema.safeParse(key).success ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 ||
      archived !== (action === 'archive')
    )
      fail('INPUT');
    let data: LabInventory;
    try {
      data = validate(input);
    } catch {
      fail('INPUT');
    }
    if (!data.assets.length && !['create', 'archive', 'restore', 'rollback'].includes(action))
      fail('INPUT');
    const payload = JSON.stringify(data);
    const bytes = Buffer.byteLength(payload);
    if (bytes > limits.revisionBytes) fail('LIMIT');
    const version = expectedVersion + 1;
    return this.store.transaction(() => {
      const { db } = this.store;
      if (!this.exists()) db.exec(ddl);
      const prior = db
        .prepare(`SELECT ${columns},data ${scoped} AND run_id=?`)
        .get(...this.scope, runId);
      if (prior) {
        const replay = decode(prior);
        if (
          replay.key !== key ||
          replay.version !== version ||
          replay.action !== action ||
          replay.archived !== archived ||
          payload !== prior.data
        )
          fail('CONFLICT');
        return replay;
      }
      const head = this.get(key);
      if ((head?.version ?? 0) !== expectedVersion || (head && action === 'create'))
        fail('CONFLICT');
      if (!head && action !== 'create' && action !== 'import') fail('CONFLICT');
      if (!!head?.archived !== (action === 'restore')) fail('ARCHIVED');
      if ((action === 'archive' || action === 'restore') && JSON.stringify(head?.data) !== payload)
        fail('CONFLICT');
      if (
        action === 'rollback' &&
        !db
          .prepare(`SELECT 1 ${scoped} AND workspace=? AND version<? AND data=? LIMIT 1`)
          .get(...this.scope, key, expectedVersion, payload)
      )
        fail('CONFLICT');

      const totals = db
        .prepare(
          `SELECT COUNT(*) AS revisions, COUNT(DISTINCT workspace) AS workspaces,
        COALESCE(SUM(bytes),0) AS total, COALESCE(SUM(bytes) FILTER (WHERE workspace=?),0) AS current
        ${scoped}`,
        )
        .get(key, ...this.scope)!;
      if (
        version > limits.revisions ||
        Number(totals.revisions) >= limits.scopeRevisions ||
        (!head && Number(totals.workspaces) >= limits.workspaces) ||
        Number(totals.current) + bytes > limits.workspaceBytes ||
        Number(totals.total) + bytes > limits.scopeBytes
      )
        fail('LIMIT');
      const at = Date.now();
      db.prepare(
        `INSERT INTO lab_workspace_versions
        (project_id,conversation_id,workspace,version,run_id,action,at,archived,data)
        VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(...this.scope, key, version, runId, action, at, Number(archived), payload);
      return { key, version, at, action: chosen.data, data, archived };
    });
  }
}
