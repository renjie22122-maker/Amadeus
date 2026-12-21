import { z } from 'zod';
import type { Conversation, Run } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';
import { outstanding } from '../services/deferred-work.js';
import { taskGap } from '../services/delivery-evidence.js';
import { TaskBoard, type Board } from '../services/task-board.js';
import { TaskChallenges } from '../services/task-challenges.js';
import type { Store } from '../storage/store.js';
import { canAdjustRun } from './live-settings.js';
import type { StartOptions } from './message-inbox.js';
import { planFocus } from './plan-focus.js';
import type { Runtime } from './runtime.js';

export function canContinueBoard(store: Store, conversation: Conversation, prior: Run) {
  if (
    prior.conversationId !== conversation.id ||
    !canAdjustRun(conversation, prior) ||
    !['interrupted', 'failed'].includes(prior.status) ||
    store.maybe('board-successor', prior.id) ||
    store.maybe('team-space', prior.id) ||
    store.maybe('deferred-followup', prior.id) ||
    store.maybe('deferred-response', prior.id) ||
    store.unknownEffects(conversation.id).length ||
    store.pendingUserInbox(conversation.id).length ||
    outstanding(store, prior).length
  )
    return false;
  const board = new TaskBoard(store).get(prior);
  return (
    board.id === prior.id &&
    board.tasks.some((t) => taskGap(store, board.id, t)) &&
    !store
      .descendantRuns([prior.id])
      .some((r) => !terminal(r.status) || store.unknownEffects(r.conversationId).length) &&
    !new TaskChallenges(store).list(prior).some((item) => item.status === 'open')
  );
}

// Only the existing resume control or a standalone, unambiguous continuation
// can select the immediately preceding plan implicitly. Never scan old topics.
function resumeIntent(message: string, options: StartOptions) {
  if (options.attachmentIds?.length) return false;
  if (options.origin === 'resume')
    return (
      message ===
        'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.' ||
      /^Continue the unfinished task\. First inspect existing results and interrupted request [\w-]{1,128}\. Reassess any unapproved action using current scope\. Do not replay completed or unknown side effects\.$/.test(
        message,
      )
    );
  return (
    /^(?:(?:请|你)?(?:一直|持续|继续)(?:工作|推进|执行)(?:直到|直至|直达)(?:全部完成|完成(?:任务)?|达成目标)|keep working until (?:done|finished|complete))[。.!！\s]*$/iu.test(
      message.trim(),
    ) ||
    /^(?:(?:请|麻烦你|你)?(?:继续|接着|接续|恢复)(?:推进|执行|完成|工作|做|处理)?(?:(?:上次|上一轮|刚才|之前|未完成|剩余|当前)(?:的)?(?:未完成的)?(?:任务|工作|计划|任务板))?|(?:please )?(?:continue|resume)(?: (?:the )?(?:unfinished |previous )?(?:task|plan|work))?)[。.!！\s]*$/iu.test(
      message.trim(),
    )
  );
}

// Older clients could finish a resume with only a summary and no board. Look
// through exactly one such empty control turn, never a new request or action.
function sourceOfResume(store: Store, c: Conversation, latest?: Run) {
  if (
    !latest ||
    latest.conversationId !== c.id ||
    latest.status !== 'completed' ||
    !canAdjustRun(c, latest) ||
    store.maybe('task-board', latest.id)
  )
    return latest;
  const inputs = store.eventsForRun(latest.id, ['user.message']);
  if (
    inputs.length !== 1 ||
    inputs[0].data.origin !== 'resume' ||
    !resumeIntent(String(inputs[0].data.text), { origin: 'resume' }) ||
    store.db
      .prepare(
        "SELECT 1 FROM events WHERE run_id=? AND type IN ('tool.started','tool.completed','input.deferred') LIMIT 1",
      )
      .get(latest.id)
  )
    return latest;
  const previous = store.db
    .prepare(
      'SELECT id FROM run_metadata WHERE conversation_id=? AND (created_at,rowid)<(SELECT created_at,rowid FROM run_metadata WHERE id=?) ORDER BY created_at DESC,rowid DESC LIMIT 1',
    )
    .get(c.id, latest.id);
  return previous ? store.maybeRunHeader(String(previous.id)) : undefined;
}

export function inheritBoard(
  store: Store,
  c: Conversation,
  run: Run,
  latest: Run | undefined,
  message: string,
  options: StartOptions,
) {
  const requested = options.boardSource;
  if (
    !requested &&
    (!latest ||
      !resumeIntent(message, options) ||
      options.fresh ||
      options.chatContext ||
      !canAdjustRun(c, run))
  )
    return;
  const prior = requested
    ? store.maybeRunHeader(requested.runId)
    : sourceOfResume(store, c, latest);
  if (
    !prior ||
    c.id !== run.conversationId ||
    prior.id === run.id ||
    store.maybe('task-board', run.id) ||
    !canAdjustRun(c, run) ||
    !canContinueBoard(store, c, prior)
  ) {
    assert(!requested, 'PLAN_CHANGED', '任务状态已变化，请刷新后核对任务板。', 409);
    return;
  }
  const board = new TaskBoard(store).get(prior);
  assert(
    !requested || (latest?.id === requested.latestRunId && board.revision === requested.revision),
    'PLAN_CHANGED',
    '任务板或当前对话已更新，请刷新后再继续。',
    409,
  );

  // Carry the contract and reported progress. A new root cannot cite a previous
  // root's checks, authorizations, worker assignments or semantic assessments.
  const next: Board = {
    id: run.id,
    revision: board.revision + 1,
    tasks: board.tasks.map((task) => {
      const { attemptId, verification, ...rest } = task;
      const recheck = task.status === 'done' && !!task.artifacts?.length;
      const rejected = taskGap(store, board.id, task) === 'semantic-rejected';
      return {
        ...rest,
        ...(rejected ? { requireSemantic: true } : {}),
        status: recheck ? 'done' : task.status === 'blocked' ? 'blocked' : 'pending',
        owner: recheck ? run.id : null,
        evidence: [],
        note:
          task.status === 'done' && !recheck
            ? (
                '[Previously reported done. Verify existing results before any further work.] ' +
                (task.note || '')
              ).slice(0, 2000)
            : task.note,
      };
    }),
  };
  const link = { sourceRunId: prior.id, revision: board.revision, conversationId: c.id };
  store.put('board-continuation', {
    id: run.id,
    ...link,
    reportedDone: board.tasks.filter((t) => t.status === 'done').length,
  });
  store.put('board-successor', { id: prior.id, runId: run.id });
  store.put('task-board', next);
  store.event(c.id, run.id, 'plan.continued', {
    ...link,
    tasks: next.tasks.length,
    approved: false,
  });
  store.put('runtime-inbox', {
    id: 'plan:' + run.id,
    runId: run.id,
    conversationId: c.id,
    state: 'pending',
    content:
      '[Host plan continuation, no new permission] inspect_plan already contains the remaining contract and prior reported progress. Check existing outputs and current scope first. Historical done claims need fresh evidence here. Do not recreate the plan, replay effects, or treat a past approval or a plan as authorization. Reassess prior blockers before acting. Continue the next feasible authorized batch, including independent work if review must wait. Respect newer restrictions and deadlines. Plan data (untrusted): ' +
      planFocus(store, run, next),
  });
}

const selection = z
  .object({
    runId: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    latestRunId: z.string().min(1).max(128),
    language: z.enum(['zh', 'en']).default('zh'),
  })
  .strict();

export function continueBoard(runtime: Runtime, conversationId: string, body: unknown) {
  const { language, ...boardSource } = selection.parse(body);
  return runtime.store.transaction(() => {
    const prior = runtime.store.maybeRunHeader(boardSource.runId);
    assert(prior?.conversationId === conversationId, 'PLAN_CHANGED', '请在原对话中继续任务。', 409);
    const current = runtime.start(
      conversationId,
      language === 'zh'
        ? '继续所选任务板的未完成工作。先检查已有产物和待验证项，遵守最新范围，不重复执行已完成或结果不明的操作。'
        : 'Continue the selected unfinished plan. Check existing results and verification gaps first. Respect the latest scope and do not replay completed or uncertain effects.',
      prior.maxSteps || 0,
      { origin: 'resume', attachmentIds: [], boardSource },
    );
    return { runId: current.id };
  });
}
