import type { CommandJob, FilePort } from '../contracts/ports.js';
import { batchNotComplete } from '../foundation/job-receipt.js';
import type { PendingInput, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { reviewHash } from './review-cache.js';
import { commandScopeSignals } from './process-review.js';

export type Held = { eventId: number; at: number; item: PendingInput };
type Resolution =
  { kind: 'file-match'; files: number } | { kind: 'alternative'; jobId: string; reviewId: string };

export function deferredRequests(store: Store, run: Run): Held[] {
  const items: Held[] = [];
  for (const e of store.eventsForRun(run.id, ['input.deferred'])) {
    const item =
      typeof e.data.id === 'string' ? store.maybe<PendingInput>('input', e.data.id) : undefined;
    if (
      item?.runId === run.id &&
      item.conversationId === run.conversationId &&
      item.status === 'deferred' &&
      item.answer === null &&
      item.payload
    )
      items.push({ eventId: e.id, at: e.createdAt, item });
    else {
      // Never turn a lost or inconsistent audit record into a resolved goal.
      items.push({
        eventId: e.id,
        at: e.createdAt,
        item: {
          id: String(e.data.id || e.id),
          runId: run.id,
          conversationId: run.conversationId,
          kind: 'approval',
          status: 'deferred',
          answer: null,
          createdAt: e.createdAt,
          payload: { forceManual: true },
        },
      });
    }
  }
  return items;
}

export function outstanding(store: Store, run: Run) {
  return deferredRequests(store, run).filter(({ item }) => !item.payload.deferredResolution);
}

// This is a receipt about the goal, never an answer, grant, synthetic success or replay.
// Keep the original immutable audit events and the card permanently non-actionable.
function update(store: Store, run: Run, item: PendingInput, resolution?: Resolution) {
  const current = store.maybe<PendingInput>('input', item.id);
  if (
    !current ||
    current.conversationId !== run.conversationId ||
    current.runId !== run.id ||
    current.status !== 'deferred' ||
    current.answer !== null ||
    JSON.stringify(current.payload.deferredResolution) === JSON.stringify(resolution)
  )
    return;
  store.put('input', {
    ...current,
    payload: { ...current.payload, deferredResolution: resolution },
  });
  store.event(run.conversationId, run.id, resolution ? 'input.superseded' : 'input.reopened', {
    id: item.id,
    resolution,
    executionStarted: false,
    approved: false,
  });
}

export async function reconcileFileGoals(
  store: Store,
  run: Run,
  files: FilePort,
  signal?: AbortSignal,
) {
  const matches: [PendingInput, Resolution | undefined][] = [];
  for (const { item } of deferredRequests(store, run)) {
    const p = item.payload;
    if (
      item.kind !== 'approval' ||
      p.action !== 'file-write' ||
      p.forceHuman ||
      p.forceManual ||
      !Array.isArray(p.fileChanges) ||
      !p.fileChanges.length ||
      p.fileChanges.length > 32
    )
      continue;
    let match = true;
    for (const row of p.fileChanges) {
      signal?.throwIfAborted();
      if (
        !row ||
        typeof row.path !== 'string' ||
        !['edit', 'create'].includes(row.operation) ||
        !/^[a-f0-9]{64}$/.test(row.afterSha256) ||
        !row.completeChangedRegions
      ) {
        match = false;
        break;
      }
      try {
        if (reviewHash(await files.read(row.path, 1000000)) !== row.afterSha256) {
          match = false;
          break;
        }
      } catch {
        match = false;
        break;
      }
    }
    matches.push([item, match ? { kind: 'file-match', files: p.fileChanges.length } : undefined]);
  }
  signal?.throwIfAborted();
  store.transaction(() => {
    for (const [item, result] of matches) update(store, run, item, result);
  });
}

// Only successful, independently journalled, subsequent commands can be evidence.
// A stale job, an exit code alone, a submitted job or a fabricated tool message cannot qualify.
export function successfulChecks(store: Store, run: Run, held: Held[]) {
  if (!held.length) return [];
  const after = Math.min(...held.map((h) => h.at));
  const rows = store.db
    .prepare(
      `SELECT id FROM records WHERE kind='command-job'
      AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=?
      AND json_extract(data,'$.runId')=? AND json_extract(data,'$.status')='completed'
      AND json_extract(data,'$.createdAt')>? ORDER BY rowid DESC LIMIT 12`,
    )
    .all(run.conversationId, run.id, after);
  const results: CommandJob[] = [];
  for (const row of rows) {
    const job = store.get<CommandJob>('command-job', String(row.id));
    const r = job.result;
    if (
      !r ||
      r.code !== 0 ||
      r.timedOut ||
      r.aborted ||
      r.truncated ||
      job.notStarted ||
      !job.effectId ||
      !r.stdout?.trim() ||
      batchNotComplete(r.stdout) ||
      !r.execution?.backend ||
      r.execution.cwd !== (r.execution.backend === 'docker' ? '/workspace' : job.cwd) ||
      commandScopeSignals(job.command).processTermination ||
      /^\s*(?:echo\b|printf\b|write-(?:output|host)\b)/i.test(job.command)
    )
      continue;
    const ref = store.maybe<{ runId: string; jobId: string; protocol: string }>(
      'effect-reference',
      job.effectId,
    );
    if (ref?.runId !== run.id || ref.protocol !== 'command-job' || ref.jobId !== job.id) continue;
    if (
      !store.db
        .prepare(
          `SELECT 1 FROM effects WHERE id=? AND run_id=? AND tool='background_command' AND state='completed'
       AND json_extract(args,'$.command')=? AND json_extract(args,'$.cwd')=? AND result=?`,
        )
        .get(job.effectId, run.id, job.command, job.cwd, JSON.stringify(r))
    )
      continue;
    results.push(job);
  }
  return results;
}

export function routineProposal({ item }: Held) {
  const p = item.payload,
    a = p.autoReview?.assessment;
  return (
    item.kind === 'approval' &&
    typeof p.command === 'string' &&
    !!p.cwd &&
    !!p.backend &&
    !p.forceHuman &&
    !p.forceManual &&
    !p.action &&
    !p.estimatedUsd &&
    !a?.sensitiveData &&
    !a?.securityChange &&
    !['high', 'critical'].includes(a?.risk) &&
    (['UNVERIFIED_PROCESS_OWNER', 'UNSCOPED_PROCESS_TERMINATION'].includes(
      p.autoReview?.failureCode,
    ) ||
      (!p.autoReview?.failureCode && !!a && !a.clarification && ['low', 'medium'].includes(a.risk)))
  );
}

export function canReplace(held: Held, job: CommandJob) {
  const p = held.item.payload;
  return (
    routineProposal(held) &&
    job.createdAt > held.at &&
    job.cwd === p.cwd &&
    job.result?.execution?.backend === p.backend &&
    job.command !== p.command
  );
}

export function recordAlternative(
  store: Store,
  run: Run,
  held: Held,
  job: CommandJob,
  reviewId: string,
) {
  if (canReplace(held, job) && job.runId === run.id && job.conversationId === run.conversationId)
    update(store, run, held.item, { kind: 'alternative', jobId: job.id, reviewId });
}
