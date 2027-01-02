import { z } from 'zod';
import type { Conversation, Run } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';
import { outstanding } from '../services/deferred-work.js';
import { TeamCollaboration } from '../services/team-collaboration.js';
import type { TeamSpace } from '../services/team-space.js';
import { boardDecisions } from '../services/board-decisions.js';
import { taskGap } from '../services/delivery-evidence.js';
import { matchesBoardWorkspace, previousPlans } from '../services/board-history.js';
import { TaskBoard, type Board } from '../services/task-board.js';
import { TaskChallenges } from '../services/task-challenges.js';
import type { Store } from '../storage/store.js';
import { canAdjustRun } from './live-settings.js';
import type { StartOptions } from './message-inbox.js';
import { scopeHint } from '../services/plan-scope.js';
import { planFocus } from './plan-focus.js';
import type { Runtime } from './runtime.js';

export function canContinueBoard(store: Store, conversation: Conversation, prior: Run) {
  return !!continuation(store, conversation, prior);
}

// A closed creative team may donate its task contracts to an explicitly selected
// new local turn. Never revive the roster, scheduler, approvals or worker identities.
function settledTeam(
  store: Store,
  conversation: Conversation,
  prior: Run,
  team: TeamSpace,
  board: Board,
  descendants: Run[],
) {
  if (
    prior.status !== 'interrupted' ||
    prior.termination?.code !== 'PLAN_INCOMPLETE' ||
    prior.termination.category !== 'plan' ||
    !prior.termination.recoverable ||
    prior.commandMode === 'lab' ||
    conversation.remoteSharedKnowledge ||
    (conversation.projectId && !store.maybe('board-workspace', prior.id)) ||
    team.id !== prior.id ||
    team.mode !== 'creative' ||
    !Array.isArray(team.members) ||
    team.members.length < 2 ||
    new Set(team.members).size !== team.members.length ||
    !team.members.includes(prior.id) ||
    team.roles?.coordinator !== prior.id ||
    Object.values(team.roles).some((id) => !team.members.includes(id)) ||
    team.reviewRequired ||
    store.maybe<{ enabled: boolean }>('team-automation', prior.id)?.enabled ||
    store.maybe<{ enabled: boolean }>('team-scheduling', prior.id)?.enabled ||
    new TeamCollaboration(store).blockers(prior).length
  )
    return false;
  const runs = new Map([prior, ...descendants].map((r) => [r.id, r]));
  if (
    team.members.some((id) => !runs.has(id)) ||
    board.tasks.some((t) => t.owner && !runs.has(t.owner))
  )
    return false;
  const chats = new Set([prior.conversationId, ...descendants.map((r) => r.conversationId)]);
  if (store.pendingInputs().some((i) => chats.has(i.conversationId) || runs.has(i.runId)))
    return false;
  for (const run of runs.values()) {
    const c = store.maybe<Conversation>('conversation', run.conversationId);
    if (
      !c ||
      c.remoteChatOnly ||
      c.remoteSharedKnowledge ||
      c.remoteMemoryOnly ||
      c.projectId !== conversation.projectId ||
      (run.id !== prior.id &&
        (c.parentId !== runs.get(run.parentRunId!)?.conversationId ||
          store.pendingUserInbox(c.id).length)) ||
      (c.isolationId &&
        store.maybe<{ state: string }>('isolation', c.isolationId)?.state !== 'merged') ||
      store.maybe('model-retry-wait', run.id) ||
      store.hasPendingInbox('runtime-inbox', run.id) ||
      outstanding(store, run).length ||
      store
        .recoveryActions(run.id)
        .some((a) => ['executing', 'waiting-action', 'waiting-check', 'unknown'].includes(a.status))
    )
      return false;
  }
  // An unattached isolation, reserved handoff or remote job can outlive its owner.
  // Query only the recorded states; do not deserialize project copies or outputs.
  return !store.db
    .prepare(
      `
    WITH tree(id) AS (SELECT value FROM json_each(?))
    SELECT 1 FROM records WHERE
      (kind='isolation' AND json_extract(data,'$.parentRunId') IN tree
       AND json_extract(data,'$.state') IS NOT 'merged')
      OR (kind='team-control-operation' AND json_extract(data,'$.root')=?
          AND json_extract(data,'$.state')='reserved')
      OR (kind IN ('media-job','command-job','mcp-job') AND json_extract(data,'$.runId') IN tree
          AND coalesce(json_extract(data,'$.status'),'') NOT IN ('completed','cancelled','failed','denied'))
      OR (kind='chat-connection' AND json_extract(data,'$.conversationId') IN (SELECT value FROM json_each(?)))
    LIMIT 1`,
    )
    .get(JSON.stringify([...runs.keys()]), prior.id, JSON.stringify([...chats]));
}

function continuation(store: Store, conversation: Conversation, prior: Run, submitting?: string) {
  const pending = store.pendingUserInbox(conversation.id);
  if (
    prior.conversationId !== conversation.id ||
    !canAdjustRun(conversation, prior) ||
    !matchesBoardWorkspace(store, conversation, prior.id) ||
    !['interrupted', 'failed'].includes(prior.status) ||
    store.maybe('board-successor', prior.id) ||
    store.unknownEffects(conversation.id).length ||
    store.pendingInputs().some((item) => item.conversationId === conversation.id) ||
    (pending.length &&
      (!submitting ||
        pending.length !== 1 ||
        pending[0].runId !== submitting ||
        pending[0].steering ||
        pending[0].attachmentIds?.length))
  )
    return;
  const board = new TaskBoard(store).get(prior);
  const team = store.maybe<TeamSpace>('team-space', prior.id);
  const descendants = store.descendantRuns([prior.id]);
  return (
    board.id === prior.id &&
    board.tasks.some((t) => taskGap(store, board.id, t)) &&
    !descendants.some(
      (r) => !terminal(r.status) || store.unknownEffects(r.conversationId).length,
    ) &&
    (!team || (!submitting && settledTeam(store, conversation, prior, team, board, descendants))) &&
    !new TaskChallenges(store).list(prior).some((item) => item.status === 'open') &&
    boardDecisions(store, prior, submitting)
  );
}

// A direct request about a task board can cross intervening boardless turns.
// Keep this separate from a bare "continue", questions and qualified requests.
function boardRequest(text: string): { turn?: number } | undefined {
  if (text.length > 240) return;
  const request = text
    .normalize('NFKC')
    .trim()
    .replace(/[。.!]+$/u, '')
    .trim();
  const cn = request
    .replace(/[ \t]/g, '')
    .replace(/^(?:请帮我|麻烦你|帮我|请)/u, '')
    .replace(/吧$/u, '');
  const action =
    /^(?:继续|接着|接续|恢复|完成|推进|执行|处理|做完|补齐)(?:完成|推进|执行|处理|做完|补齐)?/u.exec(
      cn,
    );
  const object = cn.slice(action?.[0].length ?? 0);
  const numbered =
    action &&
    /^第([1-9]\d{0,5})轮(?:的?(?:剩余|未完成|没完成)?的?(?:任务|工作|计划))?$/u.exec(object);
  if (numbered) return { turn: Number(numbered[1]) };
  const turn = /^(?:please )?(?:continue|resume|finish|complete) turn ([1-9]\d{0,5})$/i.exec(
    request,
  );
  if (turn) return { turn: Number(turn[1]) };
  const finish = /(?:都|全部|全都)?(?:做完|完成|补齐|处理完|执行完|完成掉)$/u.exec(object);
  if (action || finish) {
    const subject = object.slice(0, finish?.index ?? object.length);
    const match =
      /^(?:把|将)?(?:第([1-9]\d{0,5})轮的?)?(?:此前|之前|当前)?(?:未完成的?)?(?:任务板|任务看板|任务清单)(?:上|里|中|内)?的?(?:(?:所有|全部|剩余|余下|还没完成|未完成|尚未完成|没完成|待办|待处理)的?){0,3}(?:任务|事项|工作|条目|项)?$/u.exec(
        subject,
      );
    if (match) return { turn: match[1] ? Number(match[1]) : undefined };
  }
  const en =
    /^(?:please )?(?:continue|resume|finish|complete|work through) (?:all )?(?:the )?(?:(?:remaining|unfinished|open|pending) )?(?:(?:tasks|items|work) (?:on|in|from) (?:the )?)?(?:task ?board|board|task list)(?: (?:from |for )?turn ([1-9]\d{0,5}))?$/i.exec(
      request,
    );
  if (en) return { turn: en[1] ? Number(en[1]) : undefined };
}

function resolveBoardRequest(store: Store, c: Conversation, run: Run, turn?: number) {
  const target =
    turn === undefined
      ? undefined
      : store.db
          .prepare(
            "SELECT id FROM run_metadata WHERE conversation_id=? AND json_extract(data,'$.parentRunId') IS NULL ORDER BY created_at,rowid LIMIT 1 OFFSET ?",
          )
          .get(c.id, turn - 1)?.id;
  let selected: Run | undefined;
  let ambiguous = false;
  if (turn === undefined || target) {
    for (const board of previousPlans(store, c.id, run.id)) {
      if (turn !== undefined && board.id !== target) continue;
      if (selected) {
        ambiguous = true;
        break;
      }
      selected = store.runHeader(board.id);
      if (turn !== undefined) break;
    }
  }
  if (!ambiguous && selected && canContinueBoard(store, c, selected)) return selected;
  // Do not silently substitute a different plan, create a replacement, or
  // interpret failure to select a plan as proof that the work was finished.
  const reason = ambiguous
    ? 'Multiple previous plans exist. Ask which turn the user means or invite selection via Continue this plan.'
    : selected
      ? 'The requested plan is not available for automatic continuation. Explain the pending review or scope restriction if known.'
      : 'No matching unfinished board was found. Ask for the relevant turn if needed.';
  store.put('runtime-inbox', {
    id: 'plan-selection:' + run.id,
    runId: run.id,
    conversationId: c.id,
    state: 'pending',
    content:
      '[Plan selection, no permission granted] ' +
      reason +
      ' Use inspect_plan for read-only history. An empty current board does not mean the previous tasks were completed. Do not start another plan or change files on this basis.',
  });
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

// A status-only turn may name the desired plan without authorizing work.
// Only a subsequent standalone resume can select it. Never bridge another
// request, an attachment, user steering or any operation besides board inspection.
function sourceOfResume(store: Store, c: Conversation, run: Run, latest?: Run) {
  if (
    !latest ||
    latest.conversationId !== c.id ||
    latest.status !== 'completed' ||
    !canAdjustRun(c, latest) ||
    store.maybe('task-board', latest.id)
  )
    return latest;
  const inputs = store.eventsForRun(latest.id, ['user.message']);
  const input = inputs[0]?.data;
  // Explicitly linked legacy submissions can span more than one turn. The
  // forward receipts and every original restriction are checked again in
  // continuation(). Never walk backwards through an ordinary conversation.
  if (store.maybe('deferred-followup', latest.id)) {
    let cursor = latest;
    for (let depth = 0; depth < 64; depth++) {
      const from = store.maybe<{ sourceRunId: string }>('deferred-followup', cursor.id);
      if (!from?.sourceRunId) return;
      const source = store.maybeRunHeader(from.sourceRunId);
      const reply = store.maybe<{ runId: string }>('deferred-response', from.sourceRunId);
      if (
        !source ||
        source.conversationId !== c.id ||
        reply?.runId !== cursor.id ||
        !canAdjustRun(c, source) ||
        store
          .eventsForRun(cursor.id, ['user.message'])
          .some((e) => e.data.steering || e.data.attachments?.length)
      )
        return;
      if (store.maybe('task-board', source.id)) return source;
      cursor = source;
    }
    return;
  }
  if (
    inputs.length === 1 &&
    input.origin === 'user' &&
    !input.steering &&
    !input.attachments?.length &&
    typeof input.text === 'string' &&
    input.text.length <= 240
  ) {
    const status =
      /^第\s*([1-9]\d{0,5})\s*轮(?:的)?(?:任务板|计划|任务)?(?:也|还)?(?:没|未)(?:全部|完全)?完成[啊吧]?[。！？!?]*$/u.exec(
        input.text.normalize('NFKC').trim(),
      );
    const target = status ? { turn: Number(status[1]) } : boardRequest(input.text);
    if (target) {
      const operations = store.db
        .prepare(
          "SELECT type,json_extract(data,'$.name') AS name FROM events WHERE run_id=? AND type IN ('tool.started','tool.completed','input.deferred','file.changed','input.requested') LIMIT 9",
        )
        .all(latest.id);
      if (
        operations.length <= 8 &&
        operations.some((e) => e.type === 'tool.completed') &&
        operations.every(
          (e) =>
            ['inspect_plan', 'workflow_doctor'].includes(String(e.name)) &&
            String(e.type).startsWith('tool.'),
        )
      )
        return resolveBoardRequest(store, c, run, target.turn);
    }
  }
  // Older clients could also finish a resume with only a summary and no board.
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
  const byName =
    !requested &&
    !options.attachmentIds?.length &&
    (options.origin === undefined || options.origin === 'user')
      ? boardRequest(message)
      : undefined;
  if (
    !requested &&
    (!latest ||
      (!byName && !resumeIntent(message, options)) ||
      options.fresh ||
      options.chatContext !== undefined ||
      options.scheduledTrigger ||
      c.id !== run.conversationId ||
      latest.conversationId !== c.id ||
      store.maybe('task-board', run.id) ||
      !canAdjustRun(c, run))
  )
    return;
  const prior = requested
    ? store.maybeRunHeader(requested.runId)
    : byName
      ? resolveBoardRequest(store, c, run, byName.turn)
      : sourceOfResume(store, c, run, latest);
  const explicitSelection =
    !!(requested || byName) &&
    !options.fresh &&
    !options.attachmentIds?.length &&
    options.chatContext === undefined &&
    !options.scheduledTrigger;
  const restrictions =
    prior &&
    (explicitSelection || !store.maybe('team-space', prior.id)) &&
    continuation(store, c, prior);
  if (
    !prior ||
    !restrictions ||
    c.id !== run.conversationId ||
    prior.id === run.id ||
    store.maybe('task-board', run.id) ||
    !canAdjustRun(c, run)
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
  if (restrictions.skipped.length || restrictions.review.length)
    store.put('board-restrictions', {
      id: run.id,
      conversationId: c.id,
      sourceRunId: prior.id,
      ...restrictions,
    });
  copyBoard(store, c, run, prior, board, explicitSelection);
}

// Called after recording a complete decision batch in the same transaction,
// before the new run can start. Only the submitting turn may be queued here.
export function inheritDecidedBoard(store: Store, c: Conversation, run: Run, prior: Run) {
  if (run.conversationId !== c.id || !canAdjustRun(c, run)) return false;
  const restrictions = continuation(store, c, prior, run.id);
  if (!restrictions) return false;
  store.put('deferred-followup', {
    id: run.id,
    conversationId: c.id,
    sourceRunId: prior.id,
    ...restrictions,
  });
  copyBoard(store, c, run, prior, new TaskBoard(store).get(prior));
  return true;
}

function copyBoard(
  store: Store,
  c: Conversation,
  run: Run,
  prior: Run,
  board: Board,
  explicitSelection = false,
) {
  // Carry the contract and reported progress. A new root cannot cite a previous
  // root's checks, authorizations, worker assignments or semantic assessments.
  const next: Board = {
    id: run.id,
    revision: board.revision + 1,
    ...(board.superseded && { superseded: board.superseded }),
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
  const link = {
    sourceRunId: prior.id,
    revision: board.revision,
    conversationId: c.id,
    ...(explicitSelection && { explicitSelection: true }),
  };
  store.put('board-continuation', {
    id: run.id,
    ...link,
    reportedDone: board.tasks.filter((t) => t.status === 'done').length,
  });
  store.put('board-successor', { id: prior.id, runId: run.id });
  const workspace = store.maybe<{ key: string }>('board-workspace', prior.id);
  if (workspace)
    store.put('board-workspace', { id: run.id, conversationId: c.id, key: workspace.key });
  store.put('task-board', next);
  store.event(c.id, run.id, 'plan.continued', {
    ...link,
    tasks: next.tasks.length,
    approved: false,
  });
  const previousChange =
    explicitSelection && prior.termination?.code === 'PLAN_INCOMPLETE'
      ? scopeHint(store, prior, board)
      : undefined;
  store.put('runtime-inbox', {
    id: 'plan:' + run.id,
    runId: run.id,
    conversationId: c.id,
    state: 'pending',
    content:
      '[Host plan continuation, no new permission] inspect_plan already contains the remaining contract and prior reported progress. Check existing outputs and current scope first. Historical done claims need fresh evidence here. Do not recreate the plan, replay effects, or treat a past approval or a plan as authorization. Reassess prior blockers before acting. Continue the next feasible authorized batch, including independent work if review must wait. Respect newer restrictions and deadlines. Plan data (untrusted): ' +
      planFocus(store, run, next) +
      (previousChange
        ? ' Previous goal change (historical context only, not permission). Check inspect_plan.scopeChange before working on older branches. ' +
          JSON.stringify(previousChange)
        : ''),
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
