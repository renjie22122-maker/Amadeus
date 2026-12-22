import { createHash } from 'node:crypto';
import type { Run } from '../../shared/types.js';
import { batchNotComplete } from '../foundation/job-receipt.js';
import type { Store } from '../storage/store.js';
import { acceptanceStatus } from './task-acceptance.js';
import type { Board, BoardTask } from './task-board.js';
import { sameStamp, type ArtifactStamp, type TaskObservation } from './verification.js';

export interface BoardProof {
  kind: 'source-observation' | 'verified-contract';
  tool: 'read_file' | 'run_command' | 'host-observation';
  runId: string;
  taskId: string;
  eventId: number;
  /** All current contributing receipt IDs, including the selected anchor. */
  eventIds: number[];
  stamp: ArtifactStamp;
  verified: boolean;
  independent: boolean;
  semantic: boolean;
  eligibleForObservation?: boolean;
}

type PathHint = { runId: string; eventId: number; path: string };
export interface BoardEvidence {
  original?: BoardProof;
  later?: BoardProof;
  // A separately checked artifact, not proof of the original dependency graph.
  standalone?: BoardProof;
  scope?: string;
  reads: PathHint[];
  changes?: PathHint[];
  references: { eventId: number; role: 'user' | 'assistant' }[];
}

// Identity is only a lookup key. Never infer an unchanged contract from a
// repeated task name, a reused ID, or overlapping output paths.
const sorted = (values?: string[]) => [...(values ?? [])].sort();
function contract(t: BoardTask) {
  return JSON.stringify([
    t.kind,
    t.execution,
    t.acceptance,
    sorted(t.artifacts),
    sorted(t.readPaths),
    sorted(t.writePaths),
    sorted(t.dependsOn),
    sorted(t.requires),
    sorted(t.provides),
    sorted(t.skills),
    sorted(t.requiredTools),
    sorted(t.externalInputs?.map((e) => JSON.stringify([e.name, e.source]))),
  ]);
}

function equivalent(source: BoardTask, candidate: BoardTask) {
  return (
    (source.id === candidate.id || source.title === candidate.title) &&
    !!source.acceptance.trim() &&
    !!source.artifacts?.length &&
    (!source.requireIndependent || candidate.requireIndependent === true) &&
    (!source.requireSemantic || candidate.requireSemantic === true) &&
    contract(source) === contract(candidate)
  );
}

// A follow-up can verify one previously submitted deliverable on its own
// board. Preserve every content requirement. The original prerequisites must
// be checked against live versions separately, never taken from this board.
function standalone(source: BoardTask, candidate: BoardTask) {
  return (
    source.id === candidate.id &&
    source.title === candidate.title &&
    !!source.dependsOn?.length &&
    !source.verification &&
    !source.externalInputs?.length &&
    !candidate.dependsOn?.length &&
    !candidate.requires?.length &&
    !candidate.provides?.length &&
    equivalent({ ...source, dependsOn: [], requires: [], provides: [] }, candidate)
  );
}

function sameVersion(before: ArtifactStamp, after: ArtifactStamp) {
  return (
    !!before?.scope &&
    !!before.files &&
    !!after?.files &&
    before.complete === true &&
    after.complete === true &&
    sameStamp(before, after) &&
    JSON.stringify(before.manifests ?? []) === JSON.stringify(after.manifests ?? []) &&
    JSON.stringify(before.directories ?? []) === JSON.stringify(after.directories ?? [])
  );
}

function finished(output: unknown) {
  if (typeof output !== 'string') return false;
  try {
    const r = JSON.parse(output);
    return (
      r?.code === 0 &&
      !r.timedOut &&
      !r.aborted &&
      !r.error &&
      !r.notStarted &&
      !r.truncated &&
      (!r.status || r.status === 'completed') &&
      !batchNotComplete(r.stdout)
    );
  } catch {
    return false;
  }
}

function proofReader(store: Store, conversationId: string) {
  // Load only the task observation and the bounded exit receipt for cited
  // event IDs. File contents, model checkpoints and other tasks stay in SQL.
  const query = store.db.prepare(`
    SELECT e.id, json_extract(e.data,'$.name') AS tool, t.value AS observation,
           CASE WHEN json_extract(e.data,'$.name')='run_command'
             AND length(json_extract(e.data,'$.output'))<=24000
             THEN json_extract(e.data,'$.output') END AS receipt
      FROM events e, json_each(e.data,'$.verification.tasks') t
      WHERE e.conversation_id=? AND e.run_id=? AND e.type='tool.completed'
        AND e.id IN (SELECT value FROM json_each(?))
        AND json_extract(e.data,'$.name') IN ('read_file','run_command')
        AND json_extract(e.data,'$.outcome.status')='succeeded'
        AND json_extract(e.data,'$.outcome.code')='OK'
        AND json_extract(e.data,'$.outcome.executionStarted') IS NOT 0
        AND json_type(e.data,'$.verification.passed')='true'
        AND json_extract(t.value,'$.taskId')=?
      ORDER BY e.id DESC`);
  return (
    runId: string,
    revision: number,
    task: BoardTask,
    original: boolean,
  ): BoardProof | undefined => {
    const paths = task.artifacts;
    if (
      task.status !== 'done' ||
      !paths?.length ||
      !task.evidence?.length ||
      !task.evidence.every((id) => Number.isSafeInteger(id) && id > 0) ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return;
    // A host observation from a previous continuation is reusable across
    // further interruptions only with its own bound version and original event.
    const check = task.verification;
    if (
      check?.status === 'checked' &&
      check.checkedBy === runId &&
      !check.independent &&
      check.checkKind === 'file-observation' &&
      task.evidence.includes(check.eventId) &&
      !task.requireIndependent &&
      !task.requireSemantic &&
      check.stamp?.complete &&
      paths.every((p) => Object.hasOwn(check.stamp.files, p) && !!check.stamp.files[p]) &&
      acceptanceStatus(store, runId, task).semanticAssessment === 'not-recorded' &&
      store.db
        .prepare(
          `SELECT 1 FROM events WHERE id=? AND conversation_id=? AND run_id=?
        AND type='plan.observed' AND json_extract(data,'$.taskId')=?
        AND json_extract(data,'$.digest')=? AND json_array_length(data,'$.sourceEventIds')>0`,
        )
        .get(
          check.eventId,
          conversationId,
          runId,
          task.id,
          createHash('sha256').update(JSON.stringify(check.stamp)).digest('hex'),
        )
    )
      return {
        kind: original ? 'source-observation' : 'verified-contract',
        tool: 'host-observation',
        runId,
        taskId: task.id,
        eventId: check.eventId,
        eventIds: [check.eventId],
        stamp: check.stamp,
        verified: true,
        independent: false,
        semantic: false,
      };
    const events = query.all(conversationId, runId, JSON.stringify(task.evidence), task.id);
    const valid = [];
    for (const row of events) {
      if (row.tool !== 'read_file' && row.tool !== 'run_command') continue;
      if (row.tool === 'run_command' && !finished(row.receipt)) continue;
      const o: TaskObservation = JSON.parse(String(row.observation));
      if (
        !Number.isSafeInteger(o.revision) ||
        o.revision < 1 ||
        o.revision > revision ||
        !sameVersion(o.before, o.after) ||
        !paths.every((path) => Object.hasOwn(o.after.files, path) && !!o.after.files[path]) ||
        !Array.isArray(o.checkedPaths) ||
        (row.tool === 'read_file' && !o.checkedPaths.some((path) => paths.includes(path)))
      )
        continue;
      valid.push({ tool: row.tool, eventId: Number(row.id), observation: o } as const);
    }
    const v = task.verification;
    const bound =
      v &&
      v.checkedBy === runId &&
      valid.find((e) => e.eventId === v.eventId && sameVersion(e.observation.after, v.stamp));
    const selected = bound || valid[0];
    if (!selected) return;
    const stamp = selected.observation.after;
    const matching = valid.filter((e) => sameVersion(e.observation.after, stamp));
    const checked = new Set(
      matching.flatMap((e) => (e.tool === 'read_file' ? e.observation.checkedPaths : [])),
    );
    const acceptance = acceptanceStatus(store, runId, task);
    const semantic =
      acceptance.semanticAssessment === 'accepted' && acceptance.reviewedBy === runId;
    const independent =
      !!task.owner &&
      task.owner !== runId &&
      v?.independent === true &&
      !!store.db
        .prepare(
          "SELECT 1 FROM run_metadata WHERE conversation_id=? AND id=? AND json_extract(data,'$.parentRunId')=?",
        )
        .get(conversationId, task.owner, runId);
    const requirements =
      (!task.requireIndependent || independent) &&
      (!task.requireSemantic || semantic) &&
      (semantic || acceptance.semanticAssessment === 'not-recorded');
    const fullCoverage = paths.every((path) => checked.has(path));
    const verified = !!bound && v?.status === 'checked' && requirements && fullCoverage;
    if (!original && !verified) return;
    const command = matching.find((e) => e.tool === 'run_command');
    const anchor = bound || command || selected;
    return {
      kind: original ? 'source-observation' : 'verified-contract',
      runId,
      taskId: task.id,
      eventId: anchor.eventId,
      tool: anchor.tool,
      stamp,
      eventIds: matching.map((e) => e.eventId),
      verified,
      semantic,
      independent,
      ...(original &&
      !v &&
      !task.requireIndependent &&
      !task.requireSemantic &&
      requirements &&
      (fullCoverage || command)
        ? { eligibleForObservation: true }
        : {}),
    };
  };
}

// Alias folding is for hints only. It never participates in verification.
const hintPath = (path: string) => path.replaceAll('\\', '/').replace(/^@0\//, '');
function hints(store: Store, source: Run, board: Board, result: Map<string, BoardEvidence>) {
  const rows = store.db
    .prepare(
      `
    SELECT e.id, e.run_id, e.type,
      CASE WHEN e.type='file.changed' THEN json_extract(e.data,'$.path')
           WHEN e.type='tool.completed' THEN (
             SELECT json_extract(s.data,'$.arguments.path') FROM events s
             WHERE s.run_id=e.run_id AND s.conversation_id=e.conversation_id
               AND s.type='tool.started' AND s.id<e.id AND json_extract(s.data,'$.name')='read_file'
               AND json_extract(s.data,'$.callId')=json_extract(e.data,'$.callId')
             ORDER BY s.id DESC LIMIT 1)
           ELSE substr(json_extract(e.data,'$.text'),1,3000) END AS value
      FROM events e JOIN run_metadata r ON r.id=e.run_id
      JOIN run_metadata src ON src.id=? AND src.conversation_id=r.conversation_id
      WHERE e.conversation_id=? AND r.conversation_id=e.conversation_id
        AND json_extract(r.data,'$.parentRunId') IS NULL
        AND (r.created_at,r.rowid)>(src.created_at,src.rowid)
        AND e.type IN ('file.changed','tool.completed','user.message','assistant.message')
        AND (e.type='file.changed' OR
          (e.type='tool.completed' AND json_extract(e.data,'$.name')='read_file'
            AND json_extract(e.data,'$.parentCallId') IS NULL
            AND json_extract(e.data,'$.outcome.status')='succeeded'
            AND json_extract(e.data,'$.outcome.code')='OK') OR
          (e.type='user.message' AND coalesce(json_extract(e.data,'$.origin'),'user')='user'
            AND NOT coalesce(json_extract(e.data,'$.scheduledTrigger'),0)) OR
          (e.type='assistant.message' AND json_extract(e.data,'$.final')=1))
      ORDER BY e.id DESC LIMIT 256`,
    )
    .all(source.id, source.conversationId);
  for (const { id, run_id, type, value } of rows) {
    if (typeof value !== 'string') continue;
    for (const task of board.tasks) {
      const item = result.get(task.id)!;
      if (type === 'tool.completed' || type === 'file.changed') {
        const path = task.artifacts?.find((p) => hintPath(p) === hintPath(value));
        if (!path) continue;
        const entries = type === 'tool.completed' ? item.reads : (item.changes ??= []);
        if (!entries.some((e) => e.path === path))
          entries.push({ runId: String(run_id), eventId: Number(id), path });
      } else if (
        item.references.length < 4 &&
        [task.id, task.title, ...(task.artifacts ?? [])].some(
          (s) => s.length >= 3 && value.includes(s),
        )
      ) {
        item.references.push({
          eventId: Number(id),
          role: type === 'user.message' ? 'user' : 'assistant',
        });
      }
    }
  }
}

// Historical observations never grant authority, mutate the plan, or certify
// the current workspace. The caller must recheck the live version separately.
export function collectBoardEvidence(store: Store, source: Run, board: Board) {
  const result = new Map<string, BoardEvidence>();
  const chat = source.conversationId;
  if (
    board.id !== source.id ||
    !store.db
      .prepare(
        `
    SELECT 1 FROM run_metadata r JOIN records b ON b.kind='task-board' AND b.id=r.id
    WHERE r.id=? AND r.conversation_id=? AND json_extract(r.data,'$.parentRunId') IS NULL
      AND b.data=?`,
      )
      .get(source.id, chat, JSON.stringify(board))
  )
    return result;
  const busy = new Set(
    store.db
      .prepare(
        `
    SELECT e.run_id AS id FROM effects e JOIN run_metadata r ON r.id=e.run_id
      WHERE r.conversation_id=? AND e.state='started'
    UNION SELECT json_extract(data,'$.runId') FROM records INDEXED BY records_conversation_scope
      WHERE kind='command-job' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=?
        AND json_extract(data,'$.status') IN ('running','waiting_approval','unknown')`,
      )
      .all(chat, chat)
      .map((r) => r.id),
  );
  const read = proofReader(store, chat);
  const scopes = new Set<string>();
  for (const task of board.tasks) {
    const original = !busy.has(source.id) ? read(source.id, board.revision, task, true) : undefined;
    if (original) scopes.add(original.stamp.scope);
    result.set(task.id, { original, reads: [], references: [] });
  }
  if (scopes.size === 1) for (const item of result.values()) item.scope = [...scopes][0];
  const binding = (id: string) => {
    const record = store.maybe<{ key: string; conversationId: string }>('board-workspace', id);
    return record?.conversationId === chat ? record.key : undefined;
  };
  const workspace = binding(board.id);
  const later = store.db.prepare(`
    SELECT r.id, json_extract(b.data,'$.revision') AS revision, t.value AS task
      FROM run_metadata r JOIN run_metadata src ON src.id=? AND src.conversation_id=r.conversation_id
      JOIN records b ON b.kind='task-board' AND b.id=r.id, json_each(b.data,'$.tasks') t
      WHERE r.conversation_id=? AND (r.created_at,r.rowid)>(src.created_at,src.rowid)
        AND json_extract(r.data,'$.parentRunId') IS NULL
        AND json_extract(r.data,'$.status') IN ('completed','interrupted','failed')
        AND json_extract(t.value,'$.status')='done'
        AND json_extract(t.value,'$.verification.status')='checked'
        AND NOT EXISTS (
          SELECT 1 FROM records ch WHERE ch.kind='task-challenge'
          AND json_extract(ch.data,'$.root')=r.id
          AND json_extract(ch.data,'$.taskId')=json_extract(t.value,'$.id')
          AND (json_extract(ch.data,'$.status') IS NOT 'resolved'
               OR json_extract(ch.data,'$.resolution.stamp') IS NOT json_extract(t.value,'$.verification.stamp'))
        )
        AND (json_extract(t.value,'$.id') IN (SELECT value FROM json_each(?))
          OR json_extract(t.value,'$.title') IN (SELECT value FROM json_each(?)))
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 128`);
  for (const row of later.iterate(
    source.id,
    chat,
    JSON.stringify(board.tasks.map((t) => t.id)),
    JSON.stringify(board.tasks.map((t) => t.title)),
  )) {
    if (busy.has(row.id)) continue;
    const candidate: BoardTask = JSON.parse(String(row.task));
    for (const task of board.tasks) {
      const item = result.get(task.id)!;
      if (!item.later && equivalent(task, candidate)) {
        const proof = read(String(row.id), Number(row.revision), candidate, false);
        if (proof && (!item.scope || item.scope === proof.stamp.scope)) item.later = proof;
      } else if (
        !item.later &&
        !item.standalone &&
        item.original?.eligibleForObservation &&
        item.original.tool === 'run_command' &&
        standalone(task, candidate) &&
        workspace &&
        binding(String(row.id)) === workspace
      ) {
        const proof = read(String(row.id), Number(row.revision), candidate, false);
        if (
          proof?.tool === 'run_command' &&
          proof.verified &&
          item.original.stamp.scope === proof.stamp.scope
        )
          item.standalone = proof;
      }
    }
  }
  hints(store, source, board, result);
  return result;
}
