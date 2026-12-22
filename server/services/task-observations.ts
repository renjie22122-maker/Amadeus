import type { ToolContext } from '../contracts/tool-context.js';
import { assert } from '../foundation/errors.js';
import { successfulReceipt, type Board } from './task-board.js';
import { sameStamp, taskEvidence } from './verification.js';
import { dependencyStamp, verificationPaths } from './verification-inputs.js';

// Focused retrieval for evidence that has fallen out of the board's recent
// window. IDs are suggestions only. The normal update and verification gates
// still recheck ownership, freshness, dependencies and acceptance.
export async function inspectTaskObservations(
  { store, run, files, signal }: ToolContext,
  board: Board,
  taskId: string,
  beforeEventId = Number.MAX_SAFE_INTEGER,
) {
  const task = board.tasks.find((t) => t.id === taskId);
  assert(task, 'TASK_NOT_FOUND', 'Use inspect_plan without filters for current task IDs.');
  const artifacts = task.artifacts ?? [];
  const paths = verificationPaths(task);
  const current = paths.length ? await dependencyStamp(files, paths, signal) : undefined;
  const bound = task.verification;
  const candidates = [];
  let nextBeforeEventId: number | undefined;
  if (current?.complete) {
    // Bound work even for runs containing thousands of unrelated receipts.
    // Never copy raw commands, check output or file contents into this index.
    const rows = store.db
      .prepare(
        `SELECT id, CASE WHEN json_extract(data,'$.name') IN ('read_file','run_command')
           AND json_extract(data,'$.outcome.status')='succeeded'
           AND json_extract(data,'$.verification.passed')=1 THEN data END AS observation
         FROM events WHERE run_id=? AND conversation_id=? AND type='tool.completed' AND id<?
         ORDER BY id DESC LIMIT 81`,
      )
      .iterate(run.id, run.conversationId, beforeEventId);
    let scanned = 0;
    let last: number | undefined;
    for (const row of rows) {
      if (scanned++ === 80 || candidates.length === 30) {
        nextBeforeEventId = last;
        break;
      }
      last = Number(row.id);
      if (typeof row.observation !== 'string') continue;
      const data = JSON.parse(row.observation);
      const check = taskEvidence(data.verification, taskId);
      if (
        !check ||
        !successfulReceipt(data) ||
        !sameStamp(check.before, current) ||
        !sameStamp(check.after, current) ||
        JSON.stringify(check.after.manifests ?? []) !== JSON.stringify(current.manifests)
      )
        continue;
      const indexes = artifacts.flatMap((path, index) =>
        Object.hasOwn(current.files, path) &&
        Array.isArray(check.checkedPaths) &&
        check.checkedPaths.includes(path)
          ? [index]
          : [],
      );
      if (data.name === 'read_file' && !indexes.length) continue;
      candidates.push({
        eventId: last,
        tool: data.name,
        cited: task.evidence.includes(last),
        artifactIndexes: data.name === 'read_file' ? indexes : undefined,
      });
    }
  }
  return {
    scope: 'current-run',
    revision: board.revision,
    taskId,
    status: task.status,
    owner: task.owner,
    evidence: task.evidence,
    artifacts: artifacts.map((path) => (path.length > 240 ? path.slice(0, 237) + '...' : path)),
    snapshot: !current ? 'no-declared-inputs' : current.complete ? 'complete' : 'incomplete',
    boundVerificationEventId:
      bound?.status === 'checked' &&
      sameStamp(bound.stamp, current) &&
      (!task.requireIndependent ||
        (bound.independent === true && bound.checkedBy !== task.owner)) &&
      task.evidence.includes(bound.eventId)
        ? bound.eventId
        : undefined,
    requireIndependent: !!task.requireIndependent,
    requireSemantic: !!task.requireSemantic,
    candidates,
    nextBeforeEventId,
    guidance:
      'Matching versions alone do not establish relevance or acceptance. Artifact indexes start at 0. ' +
      'If nextBeforeEventId is present, pass it as beforeEventId with this taskId for older checks. ' +
      'For missing file observations use read_file directly, including large text artifacts. Never search host storage or replay commands to recover IDs. ' +
      'Cite relevant successful checks and reads together in update_task, then record_verification with its returned revision. ' +
      'For record_task_acceptance prefer the boundVerificationEventId when applicable. Honor independent review requirements.',
  };
}
