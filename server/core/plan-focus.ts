import { scopeHint } from '../services/plan-scope.js';
import { restrictionKeys } from '../services/deferred-followup.js';
import type { Run, ToolOutcome } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { Board, BoardTask } from '../services/task-board.js';
import { planFrontier } from '../services/delivery-evidence.js';
import { outstanding } from '../services/deferred-work.js';

export function notExecuted(outcome?: ToolOutcome) {
  return (
    outcome?.executionStarted === false &&
    (outcome.status === 'denied' || outcome.status === 'not_started') &&
    outcome.code !== 'BATCH_DEFERRED'
  );
}

// Use host outcomes only. No raw tool output, model claims or earlier user scope.
// Later attempts supersede the hint for that tool, never the actual audit history.
export function receiptAdvice(store: Store, run: Run) {
  const recent = store.db
    .prepare(
      `SELECT id, type, json_extract(data,'$.name') AS name, json_extract(data,'$.outcome') AS outcome
     FROM events WHERE run_id=? AND conversation_id=? AND type IN ('tool.completed','user.message')
     ORDER BY id DESC LIMIT 16`,
    )
    .all(run.id, run.conversationId);
  const seen = new Set<string>();
  const stopped = [];
  for (const row of recent) {
    if (row.type === 'user.message') break;
    if (typeof row.name !== 'string' || seen.has(row.name)) continue;
    seen.add(row.name);
    if (typeof row.outcome !== 'string') continue;
    const outcome = JSON.parse(row.outcome);
    if (!notExecuted(outcome)) continue;
    stopped.push({
      eventId: Number(row.id),
      tool: row.name.slice(0, 80),
      ...(row.name === 'schedule_followup' &&
      outcome.status === 'not_started' &&
      ['SCHEDULE_LIMIT', 'SCHEDULE_PLAN'].includes(outcome.code)
        ? { invalidSchedule: true }
        : {}),
      needsEvidence: outcome.code === 'REVIEW_NEEDS_EVIDENCE',
    });
    if (stopped.length === 4) break;
  }
  if (!stopped.length) return '';
  return (
    'Host receipts for operations that did not start: ' +
    JSON.stringify(stopped) +
    '. ' +
    (stopped.some((t) => t.tool === 'schedule_followup')
      ? 'The unsuccessful scheduling request created no wake-up. Use inspect_schedules to verify any other schedule. '
      : '') +
    (stopped.some((t) => t.invalidSchedule)
      ? 'Configuration was rejected before storage. If the requested wake is still needed and absent, correct the options once under the same limits and normal approval. For ordinary work omit continueBatches and verifyExternalOutputs. Do not change the deadline or enable external access. A failed timer alone does not stop the main task. '
      : '') +
    (stopped.some((t) => t.needsEvidence)
      ? 'Inspect the declared project inputs or prior receipts within current permissions. Use inspect_plan with taskId for missing task evidence. Do not expand access to find host metadata. An evidence request grants no permission. '
      : '') +
    'Do not repeat blocked operations or rely on unconfirmed handoffs. Continue independent authorized work in this run. '
  );
}

export function readyTasks(store: Store, board: Board, run: Run) {
  const { ready: open, satisfied } = planFrontier(store, board, run.id);
  const decisionLinks = outstanding(store, run).map(({ item }) => {
    // Paths are matching hints, never proof of ownership, independence, denial
    // or authorization. An arbitrary command has no reliable declared paths.
    const paths = new Set(
      item.kind === 'approval' && item.payload.action === 'file-write'
        ? restrictionKeys(item.kind, item.payload)
        : [],
    );
    const linked = new Set<string>();
    if (paths.size) {
      for (const task of board.tasks)
        if (
          [...(task.artifacts ?? []), ...(task.writePaths ?? []), ...(task.readPaths ?? [])].some(
            (path) => paths.has(restrictionKeys('approval', { action: 'file-write', path })[0]),
          )
        )
          linked.add(task.id);
      let previous;
      do {
        previous = linked.size;
        for (const task of board.tasks)
          if (task.dependsOn?.some((id) => linked.has(id))) linked.add(task.id);
      } while (linked.size !== previous);
    }
    return { inputId: item.id, taskIds: [...linked] };
  });
  const affected = new Set(decisionLinks.flatMap((i) => i.taskIds));
  const candidates = open.filter(({ task }) => !affected.has(task.id));
  const ready = candidates.filter((t) => t.task.status !== 'done').map((t) => t.task);
  const checks = candidates
    .filter((t) => t.task.status === 'done')
    .map(({ task, gap }) => ({
      id: task.id,
      gap,
      artifacts: task.artifacts?.slice(0, 4).map((p) => p.slice(0, 135)),
      citedEvents: task.evidence?.slice(-6),
    }));
  return { done: satisfied, ready, checks, decisionLinks };
}

// A later branch is a focus hint, never proof that prior requirements were withdrawn.
// Only the user's messages can change the scope. Never replay operations from a plan.
export function planFocus(
  store: Store,
  run: Run,
  board: Board,
  { ready, checks, decisionLinks } = readyTasks(store, board, run),
) {
  const events = store.eventsForRun(run.id, ['user.message', 'plan.updated']);
  const change = events.findLast(
    (e) =>
      e.type === 'user.message' && e.data.steering && (!e.data.origin || e.data.origin === 'user'),
  );
  const recent = new Set<string>(
    change
      ? events.flatMap((e) =>
          e.id > change.id && e.type === 'plan.updated' && Array.isArray(e.data.added)
            ? e.data.added
            : [],
        )
      : [],
  );
  const priority = (t: BoardTask) => (recent.has(t.id) ? 2 : 0) + (t.status === 'running' ? 1 : 0);
  const order = (a: BoardTask, b: BoardTask) => priority(b) - priority(a);
  const choices = [...ready].sort(order).slice(0, 4);
  const remaining = board.tasks
    .filter(
      (t) =>
        (t.status === 'pending' || t.status === 'running') &&
        !choices.includes(t) &&
        (!t.owner || t.owner === run.id),
    )
    .sort(order)
    .slice(0, 6);
  return JSON.stringify({
    revision: board.revision,
    scopeChange: scopeHint(store, run, board),
    ...(decisionLinks.length
      ? {
          possibleDecisionDependencies: decisionLinks
            .slice(0, 8)
            .map(({ inputId, taskIds }) => ({ inputId, taskIds: taskIds.slice(0, 10) })),
        }
      : {}),
    ...(recent.size ? { addedAfterUserChange: [...recent].slice(-12) } : {}),
    next:
      choices[0] && priority(choices[0])
        ? choices[0].id
        : (checks[0]?.id ?? choices[0]?.id ?? null),
    checks: checks.slice(0, 4),
    ready: choices.map((t) => ({
      id: t.id,
      title: t.title?.slice(0, 120),
      acceptance: t.acceptance?.slice(0, 320),
      artifacts: t.artifacts?.slice(0, 3).map((p) => p.slice(0, 135)),
      note: t.note?.slice(0, 250),
    })),
    otherOpen: remaining.map((t) => ({ id: t.id, title: t.title?.slice(0, 90) })),
  });
}
