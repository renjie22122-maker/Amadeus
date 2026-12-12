import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Conversation } from '../../shared/types.js';
import { Store } from '../storage/store.js';
import { assert } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';

const roots = ['chats', 'spills', 'browser-sessions', 'attachments', 'media', 'isolated'] as const;
type Target = [(typeof roots)[number], string];
type Cleanup = { id: string; deleted: string[]; pending: Target[] };
const cleanupKind = 'conversation-cleanup';

// Store only typed, relative targets. Recheck the ownership chain on every
// attempt, including after restarting with a moved data directory.
function checkedPath(root: string, [kind, id]: Target) {
  assert(
    roots.includes(kind) && typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id),
    'DELETE_SCOPE',
    'Invalid private-storage deletion path.',
  );
  const folder = join(root, kind);
  const target = join(folder, id);
  for (const path of [folder, target])
    assert(
      !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(),
      'DELETE_LINK',
      'Refusing linked storage path.',
    );
  return target;
}

function drain(store: Store, directory: string, job: Cleanup) {
  // An outer transaction can still roll back all logical removals.
  if (store.db.isTransaction) return true;
  const remaining: Target[] = [];
  for (const target of job.pending) {
    try {
      rmSync(checkedPath(realpathSync(directory), target), { recursive: true, force: true });
    } catch {
      remaining.push(target);
    }
  }
  // A crash before this update only repeats idempotent cleanup. Keep a compact
  // receipt so retries after a lost response do not require the original title.
  if (remaining.length !== job.pending.length)
    store.put(cleanupKind, { ...job, pending: remaining });
  return remaining.length > 0;
}

export function retryConversationCleanup(store: Store, directory: string) {
  let pending = 0;
  for (const row of store.db
    .prepare("SELECT data FROM records WHERE kind=? AND json_array_length(data,'$.pending')>0")
    .all(cleanupKind))
    if (drain(store, directory, JSON.parse(String(row.data)))) pending++;
  return pending;
}

// Project relationship keys in SQLite. Do not load unrelated attachments,
// transcripts, or run payloads into JS to compute a transitive closure.
function ownedRecords(store: Store, chats: Set<string>, runs: Set<string>) {
  const seed = [...chats, ...runs, ...[...chats].map((id) => 'session:' + id)];
  return store.db
    .prepare(
      `
    WITH RECURSIVE edges(owner,child) AS MATERIALIZED (
      SELECT link.value, r.id FROM records r JOIN json_each(
        CASE WHEN json_valid(r.data) THEN json_extract(r.data,
          '$.conversationId','$.runId','$.parentRunId','$.root','$.rootRunId',
          '$.teamId','$.jobId','$.sourceRunId','$.scope','$.documentId') END
      ) link
      WHERE r.kind NOT IN ('project','memory','memory-vector','memory-forgotten','conversation','conversation-cleanup')
        AND link.type='text'
    ), owned(id) AS (
      SELECT value FROM json_each(?) UNION SELECT child FROM edges JOIN owned ON owner=owned.id
    )
    SELECT kind,id,json_extract(data,'$.jobId') AS jobId FROM records
      WHERE id IN (SELECT id FROM owned)
        AND kind NOT IN ('project','memory','memory-vector','memory-forgotten','conversation','conversation-cleanup','run')
    `,
    )
    .all(JSON.stringify(seed)) as { kind: string; id: string; jobId: string | null }[];
}

function sharedAssets(store: Store, chats: Set<string>, candidates: Set<string>) {
  const shared = new Set<string>();
  if (!candidates.size) return shared;
  // Legacy forks copied user and assistant messages with attachment IDs and
  // embedded media references. Scan surviving messages only once.
  for (const row of store.db
    .prepare(
      `SELECT data FROM events WHERE conversation_id NOT IN (SELECT value FROM json_each(?))
      AND type IN ('user.message','assistant.message','file.attached','media.updated')`,
    )
    .iterate(JSON.stringify([...chats]))) {
    for (const [token] of String(row.data).matchAll(/[a-zA-Z0-9_-]+/g))
      if (candidates.has(token)) shared.add(token);
    if (shared.size === candidates.size) break;
  }
  return shared;
}

// Logical permanent deletion from application storage, not forensic disk erasure.
export function deleteConversation(store: Store, directory: string, key: string, title: string) {
  const previous = store.maybe<Cleanup>(cleanupKind, key);
  if (previous && !store.maybe('conversation', key))
    return {
      deleted: previous.deleted,
      retainedMemories: true,
      cleanupPending: drain(store, directory, previous),
    };
  const target = store.get<Conversation>('conversation', key);
  assert(
    title === target.title,
    'CONFIRM_TITLE',
    'Type the exact conversation title to confirm deletion.',
  );
  assert(
    !target.parentId || target.forkEvent !== null,
    'CHILD_CONVERSATION',
    'Delete agent children together with their parent conversation.',
  );
  const chats = new Set([key]);
  const all = store.conversations();
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of all)
      if (c.parentId && chats.has(c.parentId) && c.forkEvent === null && !chats.has(c.id)) {
        chats.add(c.id);
        changed = true;
      }
  }
  for (const chat of chats) {
    assert(
      !store.forConversation('chat-connection', chat).length,
      'CHAT_CONNECTED',
      'Pause and remove the chat connection before deleting this conversation.',
      409,
    );
    for (const kind of ['media-job', 'command-job', 'mcp-job']) {
      const busy = store.db
        .prepare(
          `
        SELECT 1 FROM records WHERE kind=? AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=?
          AND json_extract(data,'$.status') IN ('submitting','queued','running','waiting_approval') LIMIT 1
      `,
        )
        .get(kind, chat);
      assert(!busy, 'JOB_ACTIVE', 'Stop pending background operations before deleting.', 409);
    }
  }
  const runs = [...chats].flatMap((id) => store.runMetadata(id));
  assert(
    runs.every((r) => terminal(r.status)),
    'RUN_ACTIVE',
    'Stop this conversation and its agents before deleting.',
  );
  const runIds = new Set(runs.map((r) => r.id));
  const selected = ownedRecords(store, chats, runIds);
  const shared = sharedAssets(
    store,
    chats,
    new Set(selected.filter((r) => ['attachment', 'media-job'].includes(r.kind)).map((r) => r.id)),
  );
  const pending: Target[] = [];
  for (const id of chats) {
    pending.push(
      ['chats', id],
      ['spills', id],
      ['browser-sessions', createHash('sha256').update(id).digest('hex')],
    );
  }
  const removable = selected.filter((row) => {
    if (
      ['attachment', 'media-job', 'media-file'].includes(row.kind) &&
      shared.has(row.jobId || row.id)
    )
      return false;
    if (row.kind === 'attachment') pending.push(['attachments', row.id]);
    if (row.kind === 'media-job') pending.push(['media', row.id]);
    if (row.kind === 'isolation') {
      if (all.some((c) => !chats.has(c.id) && c.isolationId === row.id)) return false;
      pending.push(['isolated', row.id]);
    }
    return true;
  });
  const root = realpathSync(directory);
  for (const target of pending) checkedPath(root, target);
  const job: Cleanup = { id: key, deleted: [...chats], pending };
  store.transaction(() => {
    for (const c of all)
      if (!chats.has(c.id) && c.parentId && chats.has(c.parentId))
        store.put('conversation', { ...c, parentId: null });
    for (const id of chats) {
      store.db
        .prepare('DELETE FROM chunk_fts WHERE id IN (SELECT id FROM chunks WHERE scope=?)')
        .run('session:' + id);
      store.db.prepare('DELETE FROM chunks WHERE scope=?').run('session:' + id);
      store.db.prepare('DELETE FROM events WHERE conversation_id=?').run(id);
      store.remove('conversation', id);
    }
    for (const id of runIds) {
      store.db.prepare('DELETE FROM effects WHERE run_id=?').run(id);
      store.db.prepare('DELETE FROM ledger WHERE run_id=?').run(id);
      store.remove('run', id);
    }
    const remove = store.db.prepare('DELETE FROM records WHERE kind=? AND id=?');
    for (const row of removable) remove.run(row.kind, row.id);
    store.put(cleanupKind, job);
  });
  return {
    deleted: job.deleted,
    retainedMemories: true,
    cleanupPending: drain(store, directory, job),
  };
}
