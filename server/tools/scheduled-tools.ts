import { goalBudgetSummary } from '../services/goal-budget.js';
import {
  pendingOutputs,
  promptId,
  registerCommandOutputs,
  registerOutputs,
} from '../services/external-output-watch.js';
import { TaskBoard } from '../services/task-board.js';
import { currentChat } from '../services/chat-interaction.js';
import { z } from 'zod';
import {
  dependenciesReady,
  validJobWake,
  wakeProblem,
  scheduleFields,
  type ScheduledWork,
} from '../services/scheduled-work.js';
import { id } from '../storage/store.js';
import { AppError, assert, errorMessage, NotStartedError } from '../foundation/errors.js';
import { guardApprovedInstructions } from '../services/message-source.js';
import type { ToolContext, ToolRegistry } from './registry.js';
const text = (value: unknown) => ({ content: JSON.stringify(value) });
// All checks and approval waits are read-only with respect to the schedule.
// Once the mutation starts, preserve uncertainty on storage/receipt failures.
function scheduleMutation(
  prepare: (
    args: any,
    ctx: ToolContext,
    commit: <T>(write: () => T) => T,
  ) => Promise<ReturnType<typeof text>>,
) {
  return async (args: any, ctx: ToolContext) => {
    let started = false;
    const instructions = guardApprovedInstructions(ctx.store, ctx.conversation.id);
    const before = ctx.store.maybe<typeof ctx.conversation>('conversation', ctx.conversation.id);
    const scope = (c: typeof before) =>
      c &&
      JSON.stringify([
        c.profileId,
        c.permission,
        c.projectId,
        c.isolationId,
        c.parentId,
        c.archived,
        c.remoteChatOnly,
        c.remoteMemoryOnly,
        c.allowedTools,
        c.execution,
      ]);
    try {
      return await prepare(args, ctx, (write) => {
        ctx.signal?.throwIfAborted();
        instructions();
        if (scope(before) !== scope(ctx.store.maybe('conversation', ctx.conversation.id)))
          throw new NotStartedError(
            'SCHEDULE_CHANGED',
            'Conversation changed during approval. Inspect again.',
          );
        ctx.beforeExecution?.();
        started = true;
        return write();
      });
    } catch (error) {
      if (started || error instanceof NotStartedError || ctx.signal?.aborted) throw error;
      throw new NotStartedError(
        error instanceof AppError ? error.code : 'SCHEDULE_PRECONDITION',
        'Schedule unchanged. ' + errorMessage(error),
        error instanceof AppError ? error.status : 400,
      );
    }
  };
}

function checkWake(task: Partial<ScheduledWork>) {
  const problem = wakeProblem(task);
  if (problem) throw new NotStartedError('SCHEDULE_LIMIT', 'Schedule unchanged. ' + problem);
}
// Remote scheduling is controller-managed; normal group members gain no scheduling authority.
function remoteRoute(c: any) {
  const hasInbox = c.store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_inbox'")
    .get();
  const row =
    hasInbox &&
    c.store.db
      .prepare("SELECT 1 FROM chat_inbox WHERE run_id=? AND state IN ('dispatching','running')")
      .get(c.run.id);
  if (!row) {
    assert(
      !c.conversation.remoteChatOnly,
      'CHAT_SCOPE',
      'Remote scheduling requires a current chat origin.',
    );
    return undefined;
  }
  const { c: connection, currentSenderId } = currentChat(c.store, c.conversation.id, c.run.id);
  assert(
    currentSenderId === connection.senderId,
    'CHAT_CONTROLLER',
    'Only the bound controller may manage remote follow-ups.',
  );
  return { connectionId: connection.id, revision: connection.revision, senderId: currentSenderId };
}
export function installScheduledTools(registry: ToolRegistry) {
  registry.add({
    name: 'inspect_schedules',
    effect: 'read',
    parallelSafe: true,
    description:
      'Inspect durable follow-ups in this conversation before creating duplicates or claiming future wake-up is unavailable. Does not run tasks or change permissions.',
    schema: z.object({}),
    run: (_a, c) => {
      const route = remoteRoute(c);
      return text({
        schedules: c.store
          .list<ScheduledWork>('scheduled-work')
          .filter((t) => t.conversationId === c.conversation.id)
          .map((t) =>
            route ? t : { ...t, goalBudget: goalBudgetSummary(c.store, t.id, c.conversation.id) },
          ),
        capabilities: {
          update: true,
          resume: true,
          delete: true,
          once: true,
          repeated: true,
          hostExecutionWindow: true,
          deferNextCheck: true,
          afterBackgroundCommand: !route,
          afterAllDependencies: !route,
          batchCompletionWithFallback: !route,
          requiresRunningService: true,
          notifications: route ? 'original-remote-chat-and-in-app' : 'in-app',
          approvalRequired: true,
        },
        recurringWork: {
          fields: ['prompt', 'dueAt', 'intervalMs', 'maxRuns', 'endAt'],
          guidance:
            'For ordinary project work use a same-chat timer. Omit continueBatches, verifyExternalOutputs and externalQueuePort. A rejected configuration does not block current work.',
        },
        guidance:
          'Use schedule_followup for authorized future model work, use waitFor for a one-shot check after all named same-chat commands, MCP jobs or runs succeed, or wakeOnOwnJobs for bounded repeated batch review plus a timer. Only claim an event wake after inspecting the persisted trigger. Technical checks do not replace semantic review. The service and computer must stay running; no wake from sleep or email notification is implied.',
      });
    },
  });
  registry.add({
    name: 'pause_scheduled_followup',
    effect: 'coordinate',
    description:
      'Pause future launches of a schedule in this conversation when no longer needed or requested. Does not interrupt an already running task, replay operations, or re-enable a schedule.',
    schema: z.object({ id: z.string() }),
    run: (a, c) => {
      remoteRoute(c);
      const task = c.store.get<ScheduledWork>('scheduled-work', a.id);
      assert(
        task.conversationId === c.conversation.id,
        'SCOPE',
        'Schedule belongs to another conversation.',
      );
      return text(
        c.store.put('scheduled-work', {
          ...task,
          enabled: false,
          status: task.runId ? task.status : 'paused',
        }),
      );
    },
  });
  registry.add({
    name: 'schedule_followup',
    effect: 'write',
    writeTarget: 'schedule',
    description:
      'For routine work, including overnight project batches and teams, use prompt, dueAt, intervalMs, maxRuns and/or endAt. Omit continueBatches and verifyExternalOutputs unless tracking an external job queue. ' +
      'Schedule a requested follow-up, once or repeatedly, in this chat or a new chat per run. Configure notifications and optionally wait for a background command. Requires confirmation. The service automatically starts a model turn without another user message while the computer/service stay running. Use jobId to review completed outputs before downstream work; maxRuns/endAt bound future launches. Preserves current permissions, and never replays unknown effects. Remote controller requests deliver back to this exact group/private chat; repeated remote follow-ups require a bounded duration/count, at least 15-minute intervals and a clear purpose (including consensual social check-ins). Use executionWindow (IANA timeZone, start/end HH:mm, weekdays 0=Sunday through 6=Saturday) for host-enforced quiet hours or working days BEFORE model calls; same endpoints mean all day, overnight windows belong to their starting weekday. Do not encode clear timing restrictions only in prose. Agree on timing and quiet hours when needed; do not create unsolicited schedules.',
    schema: scheduleFields.extend({
      continueCurrentPlan: z
        .boolean()
        .optional()
        .describe(
          'Explicitly carry a bounded progress snapshot of the current plan to a future turn in this same conversation. This does not certify completion or replay actions.',
        ),
    }),
    run: scheduleMutation(async (a, c, commit) => {
      const route = remoteRoute(c);
      if (route) {
        assert(
          a.destination !== 'new-chat' && !a.jobId,
          'CHAT_SCOPE',
          'Remote follow-ups stay in this chat and cannot watch host commands.',
        );
        assert(
          !a.intervalMs || (a.intervalMs >= 900000 && !!(a.maxRuns || a.endAt)),
          'CHAT_SCHEDULE_LIMIT',
          'Repeated remote follow-ups need an interval of at least 15 minutes and maxRuns or endAt.',
        );
      }
      assert(
        !c.conversation.archived && !c.conversation.parentId && !c.conversation.isolationId,
        'SCOPE',
        'Choose an available top-level conversation.',
      );
      checkWake({ ...a, remoteDelivery: route });
      const board = a.continueCurrentPlan ? new TaskBoard(c.store).get(c.run) : undefined;
      if (board)
        assert(
          board.tasks.length && a.destination !== 'new-chat' && !c.run.parentRunId,
          'SCHEDULE_PLAN',
          'continueCurrentPlan requires an existing top-level plan in this run. For a plain same-chat timer omit this option.',
        );
      const target = () => {
        const profile = c.config.profile(c.conversation.profileId);
        return JSON.stringify([profile.id, profile.baseUrl, c.conversation.projectId]);
      };
      const originalTarget = target();
      dependenciesReady(c.store, { ...a, conversationId: c.conversation.id });
      if (a.jobId)
        assert(
          c.store.get<any>('command-job', a.jobId).conversationId === c.conversation.id,
          'SCOPE',
          'Trigger must belong to this conversation.',
        );
      await c.inputs.request(
        c.run,
        'approval',
        { reason: 'Schedule future model work (uses quota)', ...a },
        c.signal,
      );
      assert(
        JSON.stringify(remoteRoute(c)) === JSON.stringify(route),
        'CHAT_SCOPE',
        'Chat binding changed during approval.',
      );
      assert(
        target() === originalTarget &&
          (!board || new TaskBoard(c.store).get(c.run).revision === board.revision),
        'SCHEDULE_CHANGED',
        'Model destination or linked plan changed during approval. Inspect again.',
      );
      if (a.waitFor) dependenciesReady(c.store, { ...a, conversationId: c.conversation.id });
      const task = commit(() =>
        c.store.put('scheduled-work', {
          id: id(),
          conversationId: c.conversation.id,
          ...a,
          ...(board ? { planSourceRunId: board.id } : {}),
          ...(route
            ? { remoteDelivery: route, notifications: a.notifications || 'meaningful' }
            : {}),
          enabled: true,
          status: 'waiting',
          target: originalTarget,
        }),
      );
      return text(task);
    }),
  });
  registry.add({
    name: 'update_scheduled_followup',
    effect: 'write',
    writeTarget: 'schedule',
    description:
      'Update an authorized existing follow-up in this conversation in place, preserving its identity and history. Configure host executionWindow rather than spending model calls on quiet-hour checks. Requires approval; does not change destination, permissions or recipients. Set changes.enabled=true to resume a paused task in place, false to pause. Changing its time alone preserves paused state. Inspect current schedules first. Cannot edit an active run. Resume preserves counters; explicitly extend exhausted maxRuns/endAt when authorized.',
    schema: z.object({
      id: z.string(),
      changes: scheduleFields
        .omit({ destination: true, jobId: true })
        .partial()
        .extend({ enabled: z.boolean().optional() })
        .strict(),
    }),
    run: scheduleMutation(async (a, c, commit) => {
      const route = remoteRoute(c);
      const old = c.store.get<ScheduledWork>('scheduled-work', a.id);
      assert(
        old.conversationId === c.conversation.id,
        'SCOPE',
        'Schedule belongs to another conversation.',
      );
      if (old.runId)
        throw new NotStartedError('RUN_ACTIVE', 'Wait for the active run before editing.');
      assert(
        JSON.stringify(old.remoteDelivery) === JSON.stringify(route),
        'CHAT_SCOPE',
        'Schedule route differs from current context.',
      );
      const next = { ...old, ...a.changes };
      checkWake(next);
      if (next.waitFor) dependenciesReady(c.store, next);
      if (
        Object.entries(a.changes).every(
          ([key, value]) =>
            JSON.stringify(old[key as keyof ScheduledWork]) === JSON.stringify(value),
        ) &&
        ['waiting', 'paused'].includes(old.status)
      )
        return text({ ...old, unchanged: true });
      if (a.changes.enabled === true) {
        assert(
          next.endAt == null || next.endAt > Date.now(),
          'SCHEDULE_LIMIT',
          'Schedule deadline has passed; explicitly extend endAt before resuming.',
        );
        assert(
          next.maxRuns == null || (next.dispatchCount || 0) < next.maxRuns,
          'SCHEDULE_LIMIT',
          'Launch limit exhausted; explicitly increase maxRuns before resuming.',
        );
      }
      assert(
        !route || !next.intervalMs || (next.intervalMs >= 900000 && !!(next.maxRuns || next.endAt)),
        'CHAT_SCHEDULE_LIMIT',
        'Remote interval and end bounds still apply.',
      );
      await c.inputs.request(
        c.run,
        'approval',
        { reason: 'Update future model work', id: old.id, changes: a.changes },
        c.signal,
      );
      assert(
        JSON.stringify(c.store.get('scheduled-work', old.id)) === JSON.stringify(old) &&
          JSON.stringify(remoteRoute(c)) === JSON.stringify(route),
        'SCHEDULE_CHANGED',
        'Schedule or route changed during approval; inspect again.',
      );
      if (next.waitFor) dependenciesReady(c.store, next);
      return text(
        commit(() =>
          c.store.put('scheduled-work', {
            ...next,
            deferredUntil: undefined,
            error: undefined,
            status: next.enabled ? 'waiting' : 'paused',
          }),
        ),
      );
    }),
  });
  registry.add({
    name: 'delete_scheduled_followup',
    effect: 'write',
    writeTarget: 'schedule',
    description:
      'Delete an authorized schedule in this conversation, preserving its past results and conversation history. Inspect schedules first. Requires approval. Pause instead if it should be resumed later. Wait for dispatched work to settle before deleting; deletion does not cancel or replay work.',
    schema: z.object({ id: z.string() }),
    run: scheduleMutation(async (a, c, commit) => {
      const route = remoteRoute(c);
      const old = c.store.get<ScheduledWork>('scheduled-work', a.id);
      assert(
        old.conversationId === c.conversation.id,
        'SCOPE',
        'Schedule belongs to another conversation.',
      );
      if (old.runId)
        throw new NotStartedError(
          'RUN_ACTIVE',
          'Wait for dispatched work to settle before deleting.',
        );
      assert(
        JSON.stringify(old.remoteDelivery) === JSON.stringify(route),
        'CHAT_SCOPE',
        'Schedule route differs from current context.',
      );
      await c.inputs.request(
        c.run,
        'approval',
        { reason: 'Delete future scheduled work; retain history', id: old.id, name: old.name },
        c.signal,
      );
      assert(
        JSON.stringify(c.store.get('scheduled-work', old.id)) === JSON.stringify(old) &&
          JSON.stringify(remoteRoute(c)) === JSON.stringify(route),
        'SCHEDULE_CHANGED',
        'Schedule or route changed during approval; inspect again.',
      );
      commit(() => c.store.remove('scheduled-work', old.id));
      return text({ deleted: true, id: old.id, historyPreserved: true });
    }),
  });
  registry.add({
    name: 'report_scheduled_result',
    effect: 'coordinate',
    description:
      'Report the outcome of this scheduled run only. unchanged suppresses meaningful-only notifications; update notifies; complete stops future repeats after this run succeeds. For a recurring task, optional nextCheckAt delays the next check (never accelerates its approved cadence); it does not change endAt, maxRuns or allowed hours. This is a model report, not independent verification. Never use complete while the requested follow-up remains pending.',
    schema: z.object({
      blocker: z
        .string()
        .trim()
        .min(1)
        .max(1000)
        .optional()
        .describe('For batch continuation, a concrete blocker pauses the schedule for attention.'),
      externalJobIds: z.array(z.string().regex(promptId)).max(128).optional(),
      outcome: z.enum(['unchanged', 'update', 'complete']),
      summary: z.string().trim().min(1).max(2000),
      nextCheckAt: z.number().int().nonnegative().max(8640000000000000).optional(),
    }),
    run: async (a, c) => {
      const task = c.store
        .list<ScheduledWork>('scheduled-work')
        .find(
          (t) =>
            t.runId === c.run.id && (t.runConversationId || t.conversationId) === c.conversation.id,
        );
      assert(task, 'SCOPE', 'Only the active scheduled run can report its result.');
      assert(
        a.nextCheckAt == null ||
          (!!task.intervalMs &&
            a.nextCheckAt > Date.now() &&
            (task.endAt == null || a.nextCheckAt < task.endAt)),
        'SCHEDULE_TIME',
        'Next check must be a future time within the recurring task deadline.',
      );
      if (a.externalJobIds?.length) {
        assert(
          task.verifyExternalOutputs && validJobWake(task) && !remoteRoute(c),
          'SCOPE',
          'Enable external output verification on this local schedule first.',
        );
        c.store.transaction(() => {
          registerOutputs(c.store, task, a.externalJobIds);
          if (!task.continueBatches) return;
          const active = new Set(pendingOutputs(c.store, task).map((watch) => watch.prompt));
          assert(
            a.externalJobIds!.every((id: string) => active.has(id)),
            'OUTPUT_ALREADY_REVIEWED',
            'A reported receipt was already consumed. Report only outstanding receipts. Continue authorized work after review, or report the actual blocker without resubmitting.',
          );
        });
      }
      let receiptIds = a.externalJobIds;
      if (task.continueBatches) {
        registerCommandOutputs(c.store, task, c.run.id);
        const outstanding = pendingOutputs(c.store, task);
        if (!receiptIds?.length && outstanding.length)
          receiptIds = outstanding.map((w) => w.prompt);
        assert(
          a.outcome !== 'complete' || (!outstanding.length && !a.blocker),
          'OUTPUT_PENDING',
          'Review outstanding outputs and resolve blockers before declaring completion.',
        );
        assert(
          a.outcome === 'complete' || a.blocker || outstanding.length,
          'OUTPUT_NEXT_BATCH',
          'This schedule delegates further batches. If review passed and work remains, submit the next authorized batch now and register its receipt, or report the concrete blocker.',
        );
      }
      return text(
        c.store.put('schedule-report', {
          id: c.run.id,
          scheduleId: task.id,
          ...a,
          externalJobIds: receiptIds,
        }),
      );
    },
  });
}
