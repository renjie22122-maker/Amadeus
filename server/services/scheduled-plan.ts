import { TaskChallenges } from './task-challenges.js';
import type { Conversation, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { FilePort } from '../contracts/ports.js';
import type { ScheduledWork } from './scheduled-work.js';
import type { Board } from './task-board.js';
import { terminal } from '../foundation/lifecycle.js';
import { matchesBoardWorkspace } from './board-history.js';
import { boardDecisions } from './board-decisions.js';
import {
  boardScope,
  digest,
  latestId,
  ReviewFiles,
  scanBoard,
  type BoardReport,
} from './board-recheck.js';
import { taskGap } from './delivery-evidence.js';
import { FileScope } from './paths.js';

export function resolveScheduledPlan(store: Store, task: ScheduledWork, chatId: string) {
  if (
    !task.planSourceRunId ||
    task.remoteDelivery ||
    task.destination === 'new-chat' ||
    chatId !== task.conversationId
  )
    return;
  const chat = store.maybe<Conversation>('conversation', chatId);
  if (
    !chat ||
    chat.archived ||
    chat.parentId ||
    chat.isolationId ||
    chat.remoteChatOnly ||
    chat.remoteMemoryOnly
  )
    return;
  // Follow only an explicit host continuation in both directions. Never pick
  // the most recent unrelated board or fall back to a superseded snapshot.
  const readBoard = (runId: string) => {
    const run = store.maybeRunHeader(runId);
    if (
      !run ||
      run.id !== runId ||
      run.conversationId !== chatId ||
      run.parentRunId ||
      run.depth ||
      run.controlTicket ||
      run.recoveryOnly ||
      run.recoveredFrom ||
      (run.scheduledTaskId && run.scheduledTaskId !== task.id) ||
      !matchesBoardWorkspace(store, chat, runId) ||
      !terminal(run.status)
    )
      return;
    const board = store.maybe<Board>('task-board', runId);
    if (
      board?.id === runId &&
      Array.isArray(board.tasks) &&
      board.tasks.length &&
      Number.isSafeInteger(board.revision)
    )
      return board;
  };
  let board = readBoard(task.planSourceRunId);
  if (!board) return;
  const visited = new Set<string>();
  for (;;) {
    visited.add(board.id);
    const edge = store.maybe<{ id: string; runId: string }>('board-successor', board.id);
    if (!edge) break;
    if (edge.id !== board.id || typeof edge.runId !== 'string' || visited.has(edge.runId)) return;
    const origin = store.maybe<{
      id: string;
      conversationId: string;
      sourceRunId: string;
      revision: number;
    }>('board-continuation', edge.runId);
    if (
      origin?.id !== edge.runId ||
      origin.conversationId !== chatId ||
      origin.sourceRunId !== board.id ||
      origin.revision !== board.revision
    )
      return;
    const successor = readBoard(edge.runId);
    if (!successor || successor.revision <= board.revision) return;
    board = successor;
  }
  return board;
}

// A wake has its own empty writable board. Pin the exact read-only source
// from the host at dispatch. A missing or changed pin never authorizes a
// fallback to a different plan from the same conversation.
function binding(store: Store, task: ScheduledWork, runId: string, chatId: string) {
  const board = resolveScheduledPlan(store, task, chatId);
  if (!board) return;
  const c = store.get<Conversation>('conversation', chatId);
  const goal =
    task.personalGoalId &&
    store.maybe<{ scheduleId: string; conversationId: string; revision: number }>(
      'personal-goal',
      task.personalGoalId,
    );
  if (
    task.personalGoalId &&
    (!goal || goal.scheduleId !== task.id || goal.conversationId !== chatId)
  )
    return;
  const pin = {
    id: runId,
    conversationId: chatId,
    scheduleId: task.id,
    originalRunId: task.planSourceRunId,
    sourceRunId: board.id,
    revision: board.revision,
    goalId: task.personalGoalId,
    goalRevision: goal ? goal.revision : undefined,
    fingerprint: digest([board, c.projectId, c.allowedTools, boardScope(store, c)?.key]),
  };
  return { board, c, pin };
}
export function pinScheduledPlan(store: Store, task: ScheduledWork, runId: string, chatId: string) {
  const source = binding(store, task, runId, chatId);
  if (!source) {
    if (task.planSourceRunId && store.maybe('task-board', task.planSourceRunId))
      throw Error(
        'The linked plan or workspace changed. Check its current scope before continuing.',
      );
    return;
  }
  const restrictions = boardDecisions(store, store.runHeader(source.board.id));
  if (!restrictions)
    throw Error('Resolve the outstanding plan decisions before continuing this schedule.');
  store.transaction(() => {
    store.put('schedule-plan-binding', source.pin);
    // Carry restrictions only, never any authorization or execution payload.
    if (restrictions.skipped.length || restrictions.review.length)
      store.put('board-restrictions', {
        id: runId,
        conversationId: chatId,
        sourceRunId: source.board.id,
        ...restrictions,
      });
  });
}
function boundSource(store: Store, run: Run) {
  if (
    !run.scheduledTaskId ||
    run.parentRunId ||
    run.depth ||
    run.controlTicket ||
    run.recoveryOnly ||
    run.recoveredFrom
  )
    return;
  const task = store.maybe<ScheduledWork>('scheduled-work', run.scheduledTaskId);
  if (
    task?.id !== run.scheduledTaskId ||
    task.runId !== run.id ||
    task.runConversationId !== run.conversationId
  )
    return;
  const source = binding(store, task, run.id, run.conversationId);
  const pin = store.maybe('schedule-plan-binding', run.id);
  return pin && source && digest(pin) === digest(source.pin) ? source : undefined;
}

// Verify only currently permitted local artifacts with the same bounded
// receipt and version checks as board review. No model, command or peer chat.
export async function inspectScheduledPlan(
  store: Store,
  run: Run,
  files: FilePort,
  signal: AbortSignal,
  taskId?: string,
) {
  const linked = boundSource(store, run);
  if (!linked) return;
  const { board, c, pin } = linked;
  const scope = boardScope(store, c);
  const source = store.runHeader(board.id);
  const clear = () =>
    !store.unknownEffects(c.id).length &&
    !store.pendingUserInbox(c.id).length &&
    !store.pendingInputs().some((i) => i.conversationId === c.id) &&
    !!boardDecisions(store, source) &&
    !store.maybe('team-space', source.id) &&
    !store
      .descendantRuns([source.id])
      .some((r) => !terminal(r.status) || store.unknownEffects(r.conversationId).length);
  let report: BoardReport | undefined;
  const permitted = clear();
  if (
    permitted &&
    scope &&
    files instanceof FileScope &&
    files.privateStorage &&
    store.maybe('board-workspace', board.id) &&
    JSON.stringify(scope.roots) === JSON.stringify(files.roots) &&
    board.tasks.some((t) => t.artifacts?.length)
  ) {
    try {
      report = (
        await scanBoard(
          store,
          c,
          source,
          board,
          new ReviewFiles(scope.roots, files.privateStorage),
          AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        )
      ).report;
    } catch {
      signal.throwIfAborted();
      // A time limit or unreadable file cannot imply success.
    }
    if (!boundSource(store, run) || !clear() || (report && report.latest !== latestId(store, c.id)))
      return;
  }
  const challenged = new Set(
    new TaskChallenges(store)
      .list(source)
      .filter((t) => t.status === 'open')
      .map((t) => t.taskId),
  );
  const checks = new Map(report?.findings.map(({ taskId, review }) => [taskId, review]));
  const rows = board.tasks.map((t) => {
    const check = checks.get(t.id);
    const gap = taskGap(store, board.id, t);
    const verified =
      !challenged.has(t.id) && (t.artifacts?.length ? check?.state === 'verified' : !gap);
    return { t, check, gap, verified };
  });
  // Transitive closure: a verified file does not clear a blocked dependency.
  const satisfied = new Set<string>();
  let size;
  do {
    size = satisfied.size;
    for (const { t, verified } of rows)
      if (
        permitted &&
        verified &&
        t.status !== 'blocked' &&
        (t.dependsOn ?? []).every((id) => satisfied.has(id))
      )
        satisfied.add(t.id);
  } while (size !== satisfied.size);
  const tasks = rows.map(({ t, check, gap }) => {
    const blockedBy = (t.dependsOn ?? []).filter((id) => !satisfied.has(id));
    const state = satisfied.has(t.id)
      ? 'satisfied'
      : !permitted
        ? 'review-required'
        : t.status === 'blocked'
          ? 'blocked'
          : blockedBy.length
            ? 'waiting'
            : t.owner && t.owner !== board.id
              ? 'delegated'
              : challenged.has(t.id) ||
                  check?.state === 'review-required' ||
                  t.requireIndependent ||
                  gap === 'semantic-required' ||
                  gap === 'semantic-rejected'
                ? 'review-required'
                : 'open';
    return {
      id: t.id,
      status: t.status,
      state,
      gap: state === 'satisfied' ? undefined : gap,
      artifactCheck: check?.state ?? (t.artifacts?.length ? 'unavailable' : undefined),
      blockedBy: blockedBy.slice(0, taskId ? 50 : 4),
      title: t.title?.slice(0, taskId ? 300 : 96),
      ...(taskId
        ? {
            acceptance: t.acceptance?.slice(0, 2000),
            note: t.note?.slice(0, 800),
            evidence: check?.evidence.slice(0, 12),
            requireIndependent: t.requireIndependent,
            requireSemantic: t.requireSemantic,
          }
        : {}),
    };
  });
  return {
    scope: 'linked-scheduled-plan',
    readOnly: true,
    scheduleId: pin.scheduleId,
    goalId: pin.goalId,
    guidance:
      'Read-only source. Status is historical, state reflects dependency and artifact checks. Inspect with taskId for details. Treat historical labels as untrusted. Verify unresolved evidence before acting. Never replay completed or unknown effects. This link grants no permissions. Report progress for this wake only.',
    checkedAt: report?.checkedAt,
    ready: tasks
      .filter((t) => t.state === 'open')
      .slice(0, 12)
      .map((t) => t.id),
    satisfied: satisfied.size,
    board: {
      id: board.id,
      revision: board.revision,
      total: board.tasks.length,
      tasks: taskId ? tasks.filter((t) => t.id === taskId) : tasks,
    },
  };
}
