import type { ResearchCase } from './research-case.js';
import { TeamCollaboration } from './team-collaboration.js';
import { acceptanceStatus } from './task-acceptance.js';
import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { TaskBoard, type Board, type BoardTask } from './task-board.js';
import { TaskChallenges } from './task-challenges.js';
import { MemoryChecks } from './memory-checks.js';
import { Teams } from './team-space.js';
export interface EvidenceItem {
  id: string;
  kind: 'task' | 'challenge' | 'memory' | 'effect' | 'recovery' | 'collaboration' | 'research';
  state: string;
  blocking: boolean;
  next: string;
}
// Keep plan recovery, scheduled handoffs and the delivery gate in agreement.
export function taskGap(store: Store, boardId: string, task: BoardTask) {
  if (task.status !== 'done') return 'unfinished';
  if (task.verification?.status === 'stale') return 'stale';
  if (
    task.requireIndependent &&
    (task.verification?.status !== 'checked' || task.verification.independent !== true)
  )
    return 'independent-required';
  if (task.artifacts?.length && task.verification?.status !== 'checked') return 'artifact-check';
  const assessment = acceptanceStatus(store, boardId, task).semanticAssessment;
  if (assessment === 'rejected') return 'semantic-rejected';
  if (task.requireSemantic && assessment !== 'accepted') return 'semantic-required';
  return undefined;
}

// The same dependency frontier drives live replanning and an authorized later wake.
export function planFrontier(store: Store, board: Board, ownerId: string) {
  const rows = board.tasks.map((t) => ({
    task: t,
    gap: taskGap(store, board.id, t),
    dependencies: t.dependsOn ?? [],
  }));
  // A downstream "done" cannot hide stale evidence upstream. Source order
  // need not be topological. Missing or cyclic dependencies stay unresolved.
  const satisfied = new Set<string>();
  let previous: number;
  do {
    previous = satisfied.size;
    for (const { task, gap, dependencies } of rows)
      if (!gap && dependencies.every((id) => satisfied.has(id))) satisfied.add(task.id);
  } while (satisfied.size > previous);
  const open = rows.filter(
    ({ task, gap }) => gap && (task.owner ? task.owner === ownerId : board.id === ownerId),
  );
  const ready = open.filter(
    ({ task, dependencies }) =>
      task.status !== 'blocked' && dependencies.every((id) => satisfied.has(id)),
  );
  return { open, ready, satisfied };
}

// Project the latest receipts in SQLite before bringing data into the model loop.
// Long conversations may contain thousands of full outputs from unrelated runs.
export function recentTaskResults(store: Store, run: Run) {
  return store.db
    .prepare(
      `SELECT id, json_extract(data,'$.name') AS tool,
              substr(json_extract(data,'$.output'),1,400) AS output,
              json_extract(data,'$.outcome.status') AS status,
              json_extract(data,'$.outcome.code') AS code
         FROM events WHERE run_id=? AND conversation_id=? AND type='tool.completed'
         ORDER BY id DESC LIMIT 20`,
    )
    .all(run.id, run.conversationId)
    .reverse();
}

/** One read-only projection over existing authorities, not another writable ledger. */
export function deliveryEvidence(
  store: Store,
  run: Run,
  phase: 'delivery' | 'progress' = 'delivery',
) {
  const board = new TaskBoard(store).get(run),
    team = new Teams(store).get(run);
  // The lead owns delivery of the whole active graph, including unclaimed steps.
  // Handed-off coordinators and workers still close only their own assignment.
  const responsible = run.id === board.id && (!team || team.roles.coordinator === run.id);
  const tasks = board.tasks.filter((t) => responsible || t.owner === run.id);
  const unfinished = tasks.filter((t) => taskGap(store, board.id, t));
  const challenges = new TaskChallenges(store)
    .list(run)
    .filter(
      (c) =>
        c.status === 'open' &&
        (run.id === board.id || board.tasks.some((t) => t.id === c.taskId && t.owner === run.id)),
    );
  const memories = new MemoryChecks(store).list(run);
  const wakeReport = run.scheduledTaskId
    ? store.maybe<{ scheduleId: string; outcome: string; externalJobIds?: string[] }>(
        'schedule-report',
        run.id,
      )
    : undefined;
  const schedule =
    run.scheduledTaskId && (phase === 'progress' || wakeReport?.scheduleId === run.scheduledTaskId)
      ? store.maybe<{
          conversationId: string;
          runId?: string;
          intervalMs?: number;
          continueBatches?: boolean;
          verifyExternalOutputs?: boolean;
          externalQueuePort?: number;
        }>('scheduled-work', run.scheduledTaskId)
      : undefined;
  const awaitingOutput =
    schedule?.verifyExternalOutputs &&
    schedule.conversationId === run.conversationId &&
    wakeReport?.outcome === 'update' &&
    wakeReport.externalJobIds?.some((id) => {
      const key =
        run.scheduledTaskId +
        ':' +
        (schedule.externalQueuePort ? schedule.externalQueuePort + ':' : '') +
        id;
      const watch = store.maybe<{ conversationId: string; state: string }>('output-watch', key);
      return (
        watch?.conversationId === run.conversationId &&
        ['pending', 'ready', 'consumed'].includes(watch.state)
      );
    });
  const periodicProgress =
    schedule?.intervalMs &&
    schedule.runId === run.id &&
    schedule.conversationId === run.conversationId &&
    ((phase === 'progress' && !wakeReport) ||
      (!schedule.verifyExternalOutputs &&
        wakeReport?.scheduleId === run.scheduledTaskId &&
        ['update', 'unchanged'].includes(wakeReport?.outcome ?? '')));
  const deferredExperience = awaitingOutput || periodicProgress;
  const effects = store.unknownEffects(run.conversationId);
  const recovery = store
    .recoveryActions(run.id)
    .filter((r) => ['executing', 'waiting-action', 'waiting-check', 'unknown'].includes(r.status));
  const collaboration = new TeamCollaboration(store);
  const collaborationSummary = collaboration.summary(run);
  const collaborationBlockers = collaboration.blockers(run);
  const researchWarnings = store
    .forConversation<ResearchCase>('research-case', run.conversationId)
    .filter((c) => c.runId === run.id && c.status !== 'concluded');
  const entries: EvidenceItem[] = [
    ...researchWarnings.map((c) => ({
      id: c.id,
      kind: 'research' as const,
      state: 'research-limits',
      blocking: false,
      next:
        c.status === 'inconclusive'
          ? 'Disclose unresolved alternatives: ' + (c.conclusion || '')
          : 'Research comparison remains open. Report its gaps; do not continue retrieval solely to clear this warning.',
    })),
    ...collaborationBlockers.map((next, index) => ({
      id: 'collaboration-' + index,
      kind: 'collaboration' as const,
      state: 'pending',
      blocking: true,
      next,
    })),
    ...collaborationSummary.items
      .filter((p) => p.state === 'retained' || p.state === 'withdrawn')
      .map((p) => ({
        id: p.id,
        kind: 'collaboration' as const,
        state: p.state,
        blocking: false,
        next:
          p.reason ||
          'Disclose unresolved disagreement or scope reduction; not a successful peer review.',
      })),
    ...recovery.map((r) => ({
      id: r.id,
      kind: 'recovery' as const,
      state: r.status,
      blocking: true,
      next: 'Inspect recorded background job and continue the same contract. Never resubmit unknown commands.',
    })),
    ...tasks.map((t) => ({
      id: t.id,
      kind: 'task' as const,
      state:
        t.requireIndependent &&
        (t.verification?.status !== 'checked' || t.verification.independent !== true)
          ? 'independent-review-required'
          : t.status === 'blocked'
            ? 'blocked'
            : t.verification?.status === 'stale'
              ? 'stale'
              : t.status === 'done'
                ? t.verification?.status === 'checked'
                  ? 'checked'
                  : 'declared-done-unverified'
                : t.status === 'running'
                  ? 'attempted'
                  : 'open',
      blocking: unfinished.some((u) => u.id === t.id),
      acceptanceState: acceptanceStatus(store, board.id, t),
      next:
        t.status === 'blocked'
          ? 'Resolve prerequisite; blocked is not passed.'
          : 'Verify acceptance against current artifacts.',
    })),
    ...challenges.map((c) => ({
      id: c.id,
      kind: 'challenge' as const,
      state: 'open',
      blocking: true,
      next: 'Test the counterexample with fresh version-bound evidence.',
    })),
    ...memories.map((c) => ({
      id: c.id,
      kind: 'memory' as const,
      state: c.status,
      blocking: c.status === 'pending' && !deferredExperience,
      next: 'Check applicability and current evidence; non-applicability is a model judgment.',
    })),
    ...effects.map((e) => ({
      id: e.id,
      kind: 'effect' as const,
      state: 'unknown',
      blocking: true,
      next: 'Inspect outcome; do not replay unknown effects.',
    })),
  ];
  const impact = tasks
    .filter((t) => t.artifacts?.length)
    .map((t) => {
      const checks = board.tasks.filter((v) => v.kind === 'verify' && v.dependsOn.includes(t.id));
      return {
        taskId: t.id,
        acceptance: t.acceptance,
        declaredArtifacts: t.artifacts,
        verificationTasks: checks.map((v) => ({
          id: v.id,
          state: v.status,
          check: v.verification?.status ?? 'not-recorded',
        })),
        ownCheck: t.verification?.status ?? 'not-recorded',
        coverage:
          checks.length > 0 &&
          checks.every((v) => v.status === 'done' && v.verification?.status === 'checked')
            ? 'declared-successor-checked'
            : t.verification?.status === 'checked'
              ? 'artifact-check-only'
              : 'unknown',
      };
    });
  const blocking = entries.filter((e) => e.blocking);
  const gaps =
    (deferredExperience && memories.some((c) => c.status === 'pending')) ||
    entries.some((e) =>
      ['declared-done-unverified', 'retained', 'withdrawn', 'research-limits'].includes(e.state),
    ) ||
    impact.some((i) => i.coverage !== 'declared-successor-checked');
  return {
    version: 1,
    collaboration: collaborationSummary,
    ...(board.superseded?.length ? { supersededCount: board.superseded.length } : {}),
    verdict: blocking.length ? 'red' : gaps ? 'yellow' : entries.length ? 'green' : 'unassessed',
    meaning:
      'Green means recorded required gates satisfied, not correctness or security proof. Yellow reports coverage gaps without inventing a pass. Snapshot checks may become stale; finalization refreshes versions.',
    counts: {
      total: entries.length,
      blocking: blocking.length,
      omitted: Math.max(0, entries.length - 100),
    },
    entries: entries.slice(0, 100),
    impact: impact.slice(0, 50),
    omittedImpact: Math.max(0, impact.length - 50),
    limitations:
      'Declared artifacts and direct verification dependencies only; no complete semantic impact graph or test-to-behavior proof.',
    blockers: {
      collaboration: collaborationBlockers,
      recoveries: recovery.map((r) => r.id),
      effects: effects.map((e) => e.id),
      tasks: unfinished.map((t) => t.id),
      challenges: challenges.map((c) => c.id),
      memories: blocking.filter((e) => e.kind === 'memory').map((e) => e.id),
    },
  };
}
