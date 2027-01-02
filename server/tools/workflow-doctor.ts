import { z } from 'zod';
import type { ToolContext } from '../contracts/tool-context.js';
import type { ToolRegistry } from './registry.js';
import { runRecoveryScope } from '../core/recovery-plugin.js';
import { terminal } from '../foundation/lifecycle.js';
import { matchesBoardWorkspace } from '../services/board-history.js';
import { collaborationPolicy } from '../services/collaboration-policy.js';
import { outstanding } from '../services/deferred-work.js';
import { planFrontier } from '../services/delivery-evidence.js';
import { waitingForEffect } from '../services/effect-recovery-protocols.js';
import { TaskBoard, type BoardTask } from '../services/task-board.js';
import { TaskChallenges } from '../services/task-challenges.js';
import { resourceConflict } from '../services/task-routing.js';
import { Teams } from '../services/team-space.js';

export const workflowDoctorGuidance =
  'For inherited plans, stalled work or Swarm coordination use workflow_doctor once at a checkpoint. Inspect current evidence before handing off or continuing. Never replay pending, deferred or unknown operations.';

// Only counts are taken from event receipts. Quick retries are separate and a resumed
// wait repeats the original attempt number. MAX avoids counting either twice.
function recovery(ctx: ToolContext) {
  const { run, conversation, store } = ctx;
  const policy = runRecoveryScope(store, ctx.config.get().recoveryPlugin, run, conversation);
  if (!policy) return { inScope: false };
  const attempts = store.db
    .prepare(
      "SELECT json_extract(data,'$.recoveryKind') AS kind, max(json_extract(data,'$.attempt')) AS used " +
        "FROM events WHERE run_id=? AND conversation_id=? AND type='model.reconnecting' " +
        "AND json_extract(data,'$.plugin')=1 AND json_type(data,'$.attempt')='integer' GROUP BY kind",
    )
    .all(run.id, conversation.id);
  const budget = (kind: string, limit: number) => {
    const used = Math.max(0, Number(attempts.find((r) => r.kind === kind)?.used ?? 0));
    return { limit, observed: used, remainingCeiling: Math.max(0, limit - used) };
  };
  return {
    inScope: true,
    transport: budget('transport', policy.retryMax),
    emptyResponse: budget('empty', policy.continueMax),
    windowMinutes: policy.windowMinutes,
    restartPolicyEnabled: policy.resumeOnRestart,
    planRestartEnabled: !!(policy.resumeOnRestart && policy.resumePlans),
    boardRestarts: store.eventsForRun(run.id, ['plan.resumed']).length,
    note: 'Policy ceilings for model calls only. Timers, spend, approvals and restart checks still apply.',
  };
}

function receipts({ store, run, conversation }: ToolContext) {
  let unknown = 0,
    interactive = 0,
    commands = 0,
    mcp = 0,
    stale = 0;
  const now = Date.now();
  for (const e of store.unknownEffects(conversation.id)) {
    let wait;
    try {
      wait = waitingForEffect(store, e, conversation.id);
    } catch {
      /* malformed is unknown */
    }
    if (!wait) {
      unknown++;
    } else if (wait.tool === 'mcp_job') {
      mcp++;
    } else {
      const job = store.maybe<{ updatedAt: number; terminal?: unknown; conversationId: string }>(
        'command-job',
        wait.jobId,
      );
      if (job?.terminal && job.conversationId === conversation.id) interactive++;
      const updated = job?.updatedAt;
      // Match the command heartbeat tolerance without guessing the job outcome.
      if (!updated || !Number.isSafeInteger(updated) || updated > now || now - updated > 30_000)
        stale++;
      commands++;
    }
  }
  const pending = Number(
    store.db
      .prepare(
        "SELECT count(*) AS n FROM records WHERE kind='input' AND json_extract(data,'$.conversationId')=? " +
          "AND json_extract(data,'$.runId')=? AND json_extract(data,'$.status')='pending'",
      )
      .get(conversation.id, run.id)?.n ?? 0,
  );
  return {
    unknown,
    commands,
    staleCommandReceipts: stale,
    ...(interactive ? { interactive } : {}),
    mcp,
    pending,
    deferred: outstanding(store, run).length,
  };
}

// A missing execution declaration is not a guarantee of read-only work.
function access(t: BoardTask): BoardTask {
  return t.execution === 'read-only' && !t.writePaths?.length ? t : { ...t, execution: 'isolated' };
}

export function workflowDoctor(ctx: ToolContext) {
  const { store, conversation: c, run } = ctx;
  const denied = {
    scope: 'unavailable',
    readOnly: true,
    guidance: 'Use only the permitted tools and assigned task in this scope.',
  };
  if (
    c.id !== run.conversationId ||
    c.parentId ||
    c.isolationId ||
    c.remoteChatOnly ||
    c.remoteMemoryOnly ||
    c.remoteSharedKnowledge ||
    c.archived ||
    c.allowedTools ||
    run.parentRunId ||
    run.depth ||
    run.controlTicket ||
    store.maybe('chat-proactive-run', run.id)
  )
    return denied;
  const header = store.maybeRunHeader(run.id);
  if (
    !header ||
    header.conversationId !== c.id ||
    header.parentRunId ||
    header.depth ||
    terminal(header.status)
  )
    return denied;
  const board = new TaskBoard(store).get(run);
  if (board.id !== run.id || !matchesBoardWorkspace(store, c, board.id)) return denied;
  const link = store.maybe<{ conversationId: string; revision: number }>(
    'board-continuation',
    run.id,
  );
  if (link && link.conversationId !== c.id) return denied;
  const scheduledLink = !!run.scheduledTaskId && !!store.maybe('schedule-plan-binding', run.id);
  const policy = collaborationPolicy(ctx, []);
  const coordinator = new Teams(store).authority(run);
  const scheduled = !!store.maybe<{ enabled: boolean }>('team-scheduling', run.id)?.enabled;
  const effects = receipts(ctx);
  const held = !!store.maybe('team-member-held', run.id);
  const inspectOnly = !!(
    run.recoveryOnly ||
    header.recoveryOnly ||
    held ||
    effects.unknown ||
    effects.staleCommandReceipts
  );
  const challenged = new Set(
    new TaskChallenges(store)
      .list(run)
      .filter((t) => t.status === 'open')
      .map((t) => t.taskId),
  );
  const tasks = board.tasks;
  // Preserve the host's fixed-point dependency rule. An open challenge also
  // withholds downstream candidates even when the original task is marked done.
  const { satisfied } = planFrontier(
    store,
    {
      ...board,
      tasks: tasks.map((t) => (challenged.has(t.id) ? { ...t, status: 'blocked' } : t)),
    },
    run.id,
  );
  const occupied = tasks
    .filter((t) => t.status === 'running' || t.status === 'blocked')
    .map(access);
  const members = new Map(store.descendantRuns([run.id]).map((r) => [r.id, r.status]));
  const ready: BoardTask[] = [];
  const kinds = {
    challenged: [] as number[],
    verify: [] as number[],
    dependency: [] as number[],
    blocked: [] as number[],
    activeWorker: [] as number[],
    inspectHandoff: [] as number[],
    missingOwner: [] as number[],
    conflict: [] as number[],
    resume: [] as number[],
    permission: [] as number[],
  };
  // Never echo titles, task IDs, notes, error text, command arguments or model content.
  const slots = new Map(tasks.map((t, i) => [t.id, i + 1]));
  for (const [i, t] of tasks.entries()) {
    const slot = i + 1;
    if (satisfied.has(t.id)) continue;
    if (challenged.has(t.id)) kinds.challenged.push(slot);
    else if (t.dependsOn.some((id) => !satisfied.has(id))) kinds.dependency.push(slot);
    else if (t.status === 'done') kinds.verify.push(slot);
    else if (t.status === 'blocked') kinds.blocked.push(slot);
    else if (t.owner && t.owner !== run.id) {
      const status = members.get(t.owner);
      if (!status) kinds.missingOwner.push(slot);
      else if (terminal(status)) kinds.inspectHandoff.push(slot);
      else kinds.activeWorker.push(slot);
    } else if (access(t).execution === 'isolated' && c.permission === 'read-only')
      kinds.permission.push(slot);
    else if (t.status === 'running' || t.owner) kinds.resume.push(slot);
    else if (occupied.some((a) => resourceConflict(a, access(t)))) kinds.conflict.push(slot);
    else ready.push(t);
  }
  // Prefer explicitly prioritized work, then the work holding up the most direct dependents.
  const demand = new Map<string, number>();
  for (const t of tasks) for (const d of t.dependsOn) demand.set(d, (demand.get(d) ?? 0) + 1);
  ready.sort(
    (a, b) =>
      (b.priority ?? 0) - (a.priority ?? 0) || (demand.get(b.id) ?? 0) - (demand.get(a.id) ?? 0),
  );
  const eligible = coordinator && policy.eligible && !inspectOnly && !scheduled;
  const candidates: BoardTask[] = [];
  if (eligible) {
    for (const t of ready) {
      if (candidates.length >= Math.min(12, policy.remainingActiveChildren ?? 12)) break;
      const candidate = access(t);
      if (!candidates.some((x) => resourceConflict(x, candidate))) candidates.push(candidate);
    }
  }
  const next: string[] = [];
  if (held) next.push('Respect the host pause.');
  if (inspectOnly && !held)
    next.push('Use inspect_operations to reconcile existing results only. No retry or handoff.');
  if (effects.interactive)
    next.push(
      'Check the existing interactive job using terminal_output and its next cursor. Input always requires fresh operator approval. Leave blocked sessions untouched and advance independent board work.',
    );
  if (effects.commands || effects.mcp)
    next.push('Check linked job receipts before dependent work. Never launch a duplicate.');
  if (effects.pending || effects.deferred)
    next.push(
      'Leave pending and deferred operations untouched. Only independent work can continue.',
    );
  if (scheduledLink)
    next.push(
      'Use inspect_plan with linked=true to check the pinned read-only source. Do not substitute another board.',
    );
  if (!tasks.length && !scheduledLink)
    next.push(
      'No local plan. Check inspect_plan for history hints if continuing prior work. An empty board does not prove completion.',
    );
  if (kinds.challenged.length)
    next.push(
      'Inspect open counterexamples using inspect_task_challenges before accepting results.',
    );
  if (kinds.verify.length || link)
    next.push(
      'Check current artifacts and existing receipts before doing more work. Independent review cannot be self-certified.',
    );
  if ((kinds.inspectHandoff.length || kinds.missingOwner.length) && !inspectOnly)
    next.push(
      'Inspect former worker results and effects. Only the coordinator may use handoff_task after owners exit and host checks pass.',
    );
  if (kinds.resume.length && !inspectOnly)
    next.push('Check current results before resuming your existing task.');
  if (kinds.permission.length)
    next.push('Keep this conversation read-only. Report any remaining write requirements.');
  if (ready.length && !inspectOnly)
    next.push(
      'Use inspect_plan to confirm revision, scope and prerequisites. Advance an authorized independent item.',
    );
  if (scheduled)
    next.push('Check existing scheduler assignments via inspect_team before any new delegation.');
  if (!next.length)
    next.push(
      satisfied.size === tasks.length
        ? 'Check remaining delivery obligations before reporting.'
        : 'Inspect dependencies, blocked tasks and active members. Do not mark blocked work complete.',
    );
  return {
    readOnly: true,
    scope: link ? 'inherited' : 'current',
    grantsPermission: false,
    inspectOnly,
    plan: {
      revision: board.revision,
      inheritedRevision: link?.revision,
      scheduledLink,
      total: tasks.length,
      recordedSatisfied: satisfied.size,
      remaining: tasks.length - satisfied.size,
      indexing:
        'One-based positions in inspect_plan board.tasks at this revision. Recorded state only. Each group shows up to 12 positions.',
      ready: inspectOnly ? [] : ready.slice(0, 12).map((t) => slots.get(t.id)),
      ...Object.fromEntries(Object.entries(kinds).map(([k, slots]) => [k, slots.slice(0, 12)])),
    },
    effects,
    recovery: recovery(ctx),
    swarm: {
      coordinator,
      schedulerEnabled: scheduled,
      active: policy.activeChildren,
      remainingSlots: policy.remainingActiveChildren,
      modelConcurrency: policy.modelConcurrencyLimit,
      blockers: [
        ...policy.blockers,
        ...(!coordinator ? ['coordinator-required'] : []),
        ...(scheduled ? ['scheduler-active'] : []),
        ...(inspectOnly ? ['inspect-only'] : []),
      ],
      candidates: candidates.map((t) => slots.get(t.id)),
      note: 'Based on declared paths and dependencies only. No reservation. Check actual read/write scope, capabilities and active workers.',
    },
    next,
  };
}

// Attach only bounded host facts to the initial context. No task text, command
// output or historical authorization enters the stable system prompt.
export function workflowCheckpoint(ctx: ToolContext) {
  const { run, conversation: c } = ctx;
  if (
    !c.projectId ||
    run.depth ||
    c.allowedTools ||
    c.remoteChatOnly ||
    c.remoteMemoryOnly ||
    c.remoteSharedKnowledge ||
    c.isolationId ||
    run.controlTicket ||
    run.commandMode === 'computer' ||
    run.commandMode === 'guide'
  )
    return;
  try {
    if (
      !c.continuousReview &&
      !run.scheduledTaskId &&
      !run.recoveryOnly &&
      !ctx.store.maybe('board-continuation', run.id) &&
      !ctx.store.maybe('task-board', run.id)
    )
      return;
    const status = workflowDoctor(ctx);
    if (!('plan' in status)) return;
    const { plan, effects, swarm } = status;
    return {
      guidance: workflowDoctorGuidance,
      scope: status.scope,
      atRunStart: true,
      revision: plan.revision,
      remaining: plan.remaining,
      inspectOnly: status.inspectOnly,
      readyPositions: plan.ready.slice(0, 4),
      parallelPositions: swarm.candidates.slice(0, 4),
      effects,
      next: status.next.slice(0, 3),
    };
  } catch {
    // Unavailable diagnostics cannot interrupt independent authorized work.
    return { guidance: workflowDoctorGuidance, unavailable: true };
  }
}

export function installWorkflowDoctor(registry: ToolRegistry) {
  registry.add({
    name: 'workflow_doctor',
    effect: 'read',
    parallelSafe: true,
    description:
      'Read-only local lead checkpoint for inherited plans, blocked dependencies, pending receipts, recovery ceilings and non-overlapping Swarm candidates. No commands, approvals, retries or task mutations.',
    schema: z.object({}),
    run: (_a, c) => ({ content: JSON.stringify(workflowDoctor(c)) }),
  });
}
