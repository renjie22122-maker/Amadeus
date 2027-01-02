import { z } from 'zod';
import type { Conversation, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { Board, BoardTask } from './task-board.js';
import { canAdjustRun, terminal } from '../foundation/lifecycle.js';
import { assert } from '../foundation/errors.js';
import { planFrontier } from './delivery-evidence.js';
import { outstanding } from './deferred-work.js';
import { TaskChallenges } from './task-challenges.js';

const ids = z.array(z.string().min(1).max(80)).min(1).max(50);
export const scopeReplacement = z
  .object({
    userEventId: z.number().int().positive(),
    quote: z.string().trim().min(3).max(500),
    taskIds: ids,
    replacementIds: z.array(z.string().min(1).max(80)).max(50),
    reason: z.string().trim().min(8).max(500),
  })
  .strict();
export type ScopeReplacement = z.infer<typeof scopeReplacement>;
export interface ReplacedTask {
  task: BoardTask;
  userEventId: number;
  revision: number;
  reason: string;
  replacementIds: string[];
}

// A conservative eligibility filter, never an instruction to remove a task.
// The planner must identify the exact withdrawal, the affected branch and its successor.
function directive(text: string) {
  if (
    !text ||
    text.length > 4000 ||
    /(?:不要|不用|别|不要再|无需|不是让|禁止|不应|不要把|不能|先不).{0,55}(?:改为|改成|更改|改用|换成|取代|替换|只保留)|(?:继续|仍按|保留|照旧|按原).{0,9}(?:原方案|原要求|原计划|旧方案|之前的|原有任务)|(?:保留全部|都要|也要保留)|\b(?:keep (?:the )?(?:old|original|both)|do not|don't|never|not asking|no need to)\b/iu.test(
      text,
    ) ||
    /[?？]|(?:是否|能不能|可不可以|要不要|如果|假如|例如|举例|建议吗|怎么样|不要改|别改|不改|不用改|不要换|不用换|不要取消|不要替换|不要放弃)|\b(?:if|suppose|example|should we|could we|can we|would it|can you explain|what if|don't (?:change|switch|replace)|do not (?:change|switch|replace))\b/iu.test(
      text,
    )
  )
    return false;
  return /(?:而不是|而非|换成|改成|改为|改用|替换为|取代|转为|不再需要|不需要.{1,80}(?:只要|我要|改|换|只保留)|只保留|不是.{1,100}而是)|\b(?:instead(?: of)?|rather than|replace|switch to|change .{1,100} to|no longer need|drop .{1,100} and)\b/iu.test(
    text,
  );
}

// Accept a self-contained withdrawal only. A vague request to stop, a permission
// change or a proposed replacement never authorizes archiving an existing plan.
function withdrawal(text: string) {
  if (
    text.length > 500 ||
    /[?？\n]|(?:能否|能不能|是否|如果|假如|比如|例如|不要取消|不取消|不用取消|暂时|先别|权限|授权|审批|命令|进程|暂停|停止|终止|改为|改成|改用|而是|而非|取代|替换|只保留|定时|调度)|(?:吗|么|呢)[。！! ]*$|\b(?:if|could|might|should|would|perhaps|maybe|not|never|instead|replace|switch|permission|approval|authorization|access|command|process|schedule|stop|pause)\b/iu.test(
      text,
    )
  )
    return;
  const statement = text.trim().replace(/[。！!.]+$/u, '');
  const request = statement
    .replace(
      /(?:[,，;；]\s*| +(?:and )?)(?:其他(?:的)?(?:任务|部分)?(?:继续|照旧|保持不变)|继续(?:做)?(?:其他|剩下的)(?:任务|部分)|(?:continue|keep|retain) (?:with )?(?:the )?(?:rest|other tasks))$/iu,
      '',
    )
    .trim();
  const match =
    /^(?:(?:请|帮我|直接|只|把|将|麻烦你|我)\s*)*(?:取消|撤下|撤销|移除|不再需要|不需要|不用做|不用再做)\s*(.+?)(?:了|吧)?$/u.exec(
      request,
    ) ??
    /^(?:请把|把|请将|将)?(.+?)\s*(?:不再需要|不需要|不用做|不用再做|取消)(?:了|吧)?$/u.exec(
      request,
    ) ??
    /^(?:please\s+)?(?:cancel|drop|remove|(?:i |we )?no longer need)\s+(.+)$/iu.exec(request) ??
    /^(.+?)\s+(?:is|are) no longer (?:needed|required)$/iu.exec(request);
  if (!match) return;
  const target = match[1]
    .trim()
    .replace(/^the\s+/iu, '')
    .replace(/\s+from (?:the )?(?:board|plan)$/iu, '');
  if (
    !target ||
    /[。，；,;！!]|^(?:不|别|先|无需|暂|不要|不用|任务$|当前任务$|这个任务$|这项任务$|任务板$|计划$|task$|plan$|board$)|\b(?:cancel|abort|drop|remove)\b/iu.test(
      target,
    )
  )
    return;
  if (
    /^(?:(?:当前|本轮|整个)?(?:任务板|计划)(?:上)?(?:的|里)?\s*)?(?:(?:所有|全部)?(?:剩下|剩余|未完成)(?:的)?(?:所有|全部)?|(?:所有|全部)的?)(?:任务|事项|待办)$|^(?:整个|全部|当前)(?:任务板|计划)$|^(?:all (?:the )?)?(?:remaining |unfinished )?tasks(?: on (?:the )?board)?$|^(?:entire|whole) (?:board|plan)$/iu.test(
      target,
    ) &&
    !/^tasks(?: on (?:the )?board)?$/iu.test(target)
  ) {
    if (statement !== request) return; // “Cancel everything, keep the rest” is contradictory.
    return { all: true, remaining: /剩下|剩余|未完成|remaining|unfinished/iu.test(target), target };
  }
  return { all: false, remaining: false, target };
}

// The host computes the exact set. Only an explicitly named branch or its
// dedicated verification/delivery steps may include unmentioned descendants.
function cancellationTargets(
  store: Store,
  board: Board,
  previous: string[],
  request: NonNullable<ReturnType<typeof withdrawal>>,
) {
  const eligible = new Set(previous);
  const selected = new Set<string>();
  if (request.all) {
    const satisfied = request.remaining
      ? planFrontier(store, board, board.id).satisfied
      : new Set<string>();
    for (const id of previous) if (!satisfied.has(id)) selected.add(id);
  } else {
    const normalize = (s: string) =>
      s
        .trim()
        .replace(/(?<=\p{Script=Han})\s+|\s+(?=\p{Script=Han})/gu, '')
        .replace(/\s+/gu, ' ')
        .toLowerCase();
    const branch = /(?:分支|及其后续任务|\s+branch)$/iu.test(request.target);
    const label = normalize(
      request.target
        .replace(/^(?:整个|任务项?\s*)/u, '')
        .replace(/(?:分支|及其后续任务|任务|\s+(?:task|branch))$/iu, ''),
    );
    const labels = new Set([label, normalize(request.target)]);
    labels.delete('');
    const roots = board.tasks.filter((t) => [t.id, t.title].some((s) => labels.has(normalize(s))));
    if (roots.length !== 1 || !eligible.has(roots[0].id) || roots[0].kind === 'verify') return [];
    selected.add(roots[0].id);
    for (let n = -1; n !== selected.size;) {
      n = selected.size;
      for (const t of board.tasks)
        if (
          eligible.has(t.id) &&
          (branch || t.kind === 'verify' || t.kind === 'deliver') &&
          t.dependsOn.length &&
          t.dependsOn.every((id) => selected.has(id))
        )
          selected.add(t.id);
    }
  }
  if (
    board.tasks.some((t) =>
      selected.has(t.id)
        ? t.kind === 'verify' && !t.dependsOn.every((id) => selected.has(id))
        : t.dependsOn.some((id) => selected.has(id)),
    )
  )
    return [];
  return [...selected];
}

function steering(store: Store, run: Run): { id: number; text: string } | undefined {
  const event = store.db
    .prepare(
      "SELECT id,data FROM events WHERE conversation_id=? AND run_id=? AND type='user.message' ORDER BY id DESC LIMIT 1",
    )
    .get(run.conversationId, run.id);
  if (!event) return;
  const data = JSON.parse(String(event.data));
  const inbox = store.maybe<{
    state: string;
    deliveredRunId: string;
    content: string;
    runId: string;
    conversationId: string;
  }>('user-inbox', String(event.id));
  if (
    inbox?.state !== 'delivered' ||
    inbox.runId !== run.id ||
    inbox.conversationId !== run.conversationId ||
    inbox.deliveredRunId !== run.id ||
    inbox.content !== data.text
  )
    return;
  if (
    data.origin === 'user' &&
    data.steering === true &&
    !data.scheduledTrigger &&
    typeof data.text === 'string' &&
    (directive(data.text) || withdrawal(data.text))
  )
    return { id: Number(event.id), text: data.text };
}

export function scopeWindow(store: Store, run: Run, board: Board) {
  if (
    !board.tasks.length ||
    board.id !== run.id ||
    run.parentRunId ||
    run.scheduledTaskId ||
    run.recoveryOnly ||
    run.controlTicket ||
    run.commandMode === 'lab'
  )
    return;
  let source = run;
  let change = steering(store, source);
  // Only a user-selected continuation may refer to the original delivered change.
  // No text from task notes, models, schedules or prior unrelated boards is eligible.
  if (!change) {
    const link = store.maybe<{
      sourceRunId: string;
      revision: number;
      conversationId: string;
      explicitSelection?: boolean;
    }>('board-continuation', run.id);
    if (!link?.explicitSelection || link.conversationId !== run.conversationId) return;
    const inputs = store.eventsForRun(run.id, ['user.message']);
    if (
      inputs.length !== 1 ||
      !['resume', 'user'].includes(inputs[0].data.origin) ||
      inputs[0].data.steering
    )
      return;
    const prior = store.maybeRunHeader(link.sourceRunId);
    if (
      !prior ||
      prior.conversationId !== run.conversationId ||
      prior.status !== 'interrupted' ||
      prior.termination?.code !== 'PLAN_INCOMPLETE' ||
      store.maybe<Board>('task-board', prior.id)?.revision !== link.revision
    )
      return;
    source = prior;
    change = steering(store, source);
  }
  if (!change || board.superseded?.some((t) => t.userEventId === change!.id)) return;
  const request = withdrawal(change.text);
  if (request && source.id !== run.id) return;
  const c = store.get<Conversation>('conversation', run.conversationId);
  if (
    !canAdjustRun(c, run) ||
    c.remoteSharedKnowledge ||
    store.hasPendingInbox('user-inbox', run.id)
  )
    return;
  const events = store.eventsForRun(source.id, ['plan.updated', 'plan.continued']);
  if (!events.some((e) => e.id < change!.id)) return;
  const added = new Set<string>();
  for (const e of events) if (e.id > change.id) for (const id of e.data.added ?? []) added.add(id);
  if (source.id !== run.id)
    for (const e of store.eventsForRun(run.id, ['plan.updated']))
      for (const id of e.data.added ?? []) added.add(id);
  const needed = new Set(added);
  // Protect shared prerequisites, including inferred resource dependencies.
  for (let n = -1; n !== needed.size;) {
    n = needed.size;
    for (const t of board.tasks)
      if (needed.has(t.id)) for (const d of t.dependsOn ?? []) needed.add(d);
  }
  const previous = board.tasks.filter((t) => !needed.has(t.id)).map((t) => t.id);
  if (!previous.length) return;
  return {
    userEventId: change.id,
    text: change.text,
    previous,
    ...(request
      ? { cancellationTaskIds: cancellationTargets(store, board, previous, request) }
      : {}),
    added: board.tasks.filter((t) => added.has(t.id)).map((t) => t.id),
  };
}

export const changeAdvice =
  'When the user explicitly replaces or withdraws a deliverable, reconcile it BEFORE revisiting earlier work. Use inspect_plan.scopeChange first. Call extend_plan with revision, tasks and supersede {userEventId,quote,taskIds,replacementIds,reason}. For withdrawal use the full instruction, tasks=[], replacementIds=[] and exactly the nonempty cancellationTaskIds. Describe withdrawn tasks as cancelled, never completed. No permission to cancel jobs or delete outputs. For replacement, quote the complete change, identify the entire obsolete branch and preserve each verification and independent or semantic review requirement in the replacement IDs. Use tasks=[] for existing replacements. Return planning to the original lead if delegated. Keep shared prerequisites and unrelated obligations. New work needs its own evidence. Never infer cancellation from a question, an addition, a note or a failed check.';

export function scopeHint(store: Store, run: Run, board: Board) {
  const window = scopeWindow(store, run, board);
  if (!window) return;
  return {
    userEventId: window.userEventId,
    instruction: window.text.slice(0, 500),
    priorOutsideNewDependencies: window.previous,
    added: window.added,
    cancellationTaskIds: window.cancellationTaskIds,
    guidance: changeAdvice,
  };
}

// Archiving is bookkeeping. It cannot cancel an operation, discard a pending
// approval or take a running assignment away from another worker.
function checkWithdrawal(store: Store, run: Run) {
  const tree = [run, ...store.descendantRuns([run.id])];
  const ids = new Set(tree.map((r) => r.id));
  const chats = new Set(tree.map((r) => r.conversationId));
  assert(
    !store.pendingInputs().some((i) => ids.has(i.runId) || chats.has(i.conversationId)),
    'PLAN_SCOPE_PENDING',
    'Resolve pending decisions before withdrawing tasks.',
  );
  for (const r of tree) {
    assert(
      r.id === run.id || terminal(r.status),
      'OWNER_ACTIVE',
      'Wait for members to settle before withdrawing work.',
    );
    assert(
      !store.unknownEffects(r.conversationId).length &&
        !outstanding(store, r).length &&
        !store.hasPendingInbox('runtime-inbox', r.id) &&
        !store.hasPendingInbox('user-inbox', r.id) &&
        !store.maybe('model-retry-wait', r.id) &&
        !store.maybe('team-member-held', r.id) &&
        !store
          .recoveryActions(r.id)
          .some((a) =>
            ['executing', 'waiting-action', 'waiting-check', 'unknown'].includes(a.status),
          ),
      'PLAN_SCOPE_PENDING',
      'Check outstanding operations, messages and decisions before withdrawing tasks.',
    );
  }
  const pending = store.db
    .prepare(
      'WITH tree(id) AS (SELECT value FROM json_each(?)) SELECT 1 FROM records WHERE ' +
        "(kind IN ('command-job','mcp-job','media-job') AND json_extract(data,'$.runId') IN tree AND coalesce(json_extract(data,'$.status'),'') NOT IN ('completed','failed','denied','cancelled')) OR " +
        "(kind='team-control-operation' AND json_extract(data,'$.root')=? AND json_extract(data,'$.state')='reserved') OR " +
        "(kind='isolation' AND json_extract(data,'$.parentRunId') IN tree AND json_extract(data,'$.state') IS NOT 'merged') LIMIT 1",
    )
    .get(JSON.stringify([...ids]), run.id);
  assert(
    !pending,
    'PLAN_SCOPE_PENDING',
    'Settle current jobs, isolated work and reservations first.',
  );
}

// Called inside the same transaction as graph compilation and the board write.
export function replacedTasks(
  store: Store,
  run: Run,
  board: Board,
  input: ScopeReplacement,
  additions: Pick<BoardTask, 'id' | 'kind' | 'requireIndependent' | 'requireSemantic'>[],
): ReplacedTask[] {
  const value = scopeReplacement.parse(input);
  const scope = scopeWindow(store, run, board);
  const cancelling = value.replacementIds.length === 0;
  assert(
    scope &&
      scope.userEventId === value.userEventId &&
      (cancelling
        ? scope.cancellationTaskIds && scope.text.trim() === value.quote
        : !scope.cancellationTaskIds &&
          (scope.text.trim() === value.quote ||
            scope.text.split(/[。！!\n]/u).some((s) => s.trim() === value.quote)) &&
          directive(value.quote)),
    'PLAN_SCOPE_SOURCE',
    'Use inspect_plan. Cite the latest delivered, explicit human scope instruction verbatim. Never drop work based on a note, a status question or a failed check.',
  );
  const retired = new Set(value.taskIds);
  const targets = new Set(value.replacementIds);
  assert(
    retired.size === value.taskIds.length &&
      targets.size === value.replacementIds.length &&
      value.taskIds.every((id) => scope.previous.includes(id)) &&
      value.replacementIds.every(
        (id) => scope.added.includes(id) || additions.some((t) => t.id === id),
      ),
    'PLAN_SCOPE_TARGET',
    'Use distinct old task IDs and actual new replacement IDs. Keep all prerequisites of the new work.',
  );
  if (cancelling) {
    const allowed = scope.cancellationTaskIds;
    assert(
      allowed?.length &&
        !additions.length &&
        allowed.length === retired.size &&
        allowed.every((id) => retired.has(id)),
      'PLAN_SCOPE_TARGET',
      'Use exactly the named tasks and their dedicated checks from cancellationTaskIds. Keep shared requirements. Ask for a precise target if ambiguous.',
    );
  }
  const archived = board.tasks.filter((t) => retired.has(t.id));
  const dependents = board.tasks.filter(
    (t) => !retired.has(t.id) && t.dependsOn.some((d) => retired.has(d)),
  );
  assert(
    !dependents.length,
    'PLAN_DEPENDENCY',
    'Keep shared prerequisites. Name all replaced downstream tasks together. Still dependent: ' +
      dependents.map((t) => t.id).join(', '),
  );
  assert(
    archived.length === retired.size && (board.superseded?.length ?? 0) + archived.length <= 150,
    'PLAN_SIZE',
    'Scope history limit reached. Keep the existing plan.',
  );
  const successors = [...board.tasks, ...additions].filter((t) => targets.has(t.id));
  // Match by required properties, not input order. One new check cannot discharge
  // several older review obligations, even if it has additional safeguards.
  const obligations = archived.filter(
    (t) => t.requireIndependent || t.requireSemantic || t.kind === 'verify',
  );
  const matched = new Map<number, BoardTask>();
  function match(old: BoardTask, seen: Set<number>): boolean {
    for (const [index, next] of successors.entries()) {
      if (
        seen.has(index) ||
        (old.kind === 'verify' && next.kind !== 'verify') ||
        (old.requireIndependent && !next.requireIndependent) ||
        (old.requireSemantic && !next.requireSemantic)
      )
        continue;
      seen.add(index);
      const assigned = matched.get(index);
      if (!assigned || match(assigned, seen)) {
        matched.set(index, old);
        return true;
      }
    }
    return false;
  }
  assert(
    cancelling || obligations.every((t) => match(t, new Set())),
    'PLAN_SCOPE_CHECKS',
    'Preserve each verification step, independent review and semantic requirement in the replacement plan. Include the replacement check IDs.',
  );
  for (const successor of successors) {
    if ('status' in successor && successor.status === 'done') {
      const task = successor as BoardTask;
      assert(
        task.evidence?.some((id) => id > scope.userEventId),
        'PLAN_SCOPE_EVIDENCE',
        'A replacement already reported done needs evidence from after the scope change. Inspect current work and update its evidence first.',
      );
    }
  }
  const checkedOwners = new Set([run.id]);
  for (const task of archived) {
    if (!task.owner || checkedOwners.has(task.owner)) continue;
    const owner = store.maybeRunHeader(task.owner);
    assert(
      owner &&
        [owner, ...store.descendantRuns([owner.id])].every(
          (r) => terminal(r.status) && !store.unknownEffects(r.conversationId).length,
        ),
      'OWNER_ACTIVE',
      'Wait for prior owners and reconcile their outstanding operations before retiring their branch.',
    );
    checkedOwners.add(task.owner);
  }
  assert(
    store.runHeader(run.id).status === 'running' &&
      !store.unknownEffects(run.conversationId).length &&
      !store
        .recoveryActions(run.id)
        .some((r) =>
          ['executing', 'waiting-action', 'waiting-check', 'unknown'].includes(r.status),
        ),
    'OUTCOME_UNKNOWN',
    'Settle pending operations first. Do not replay.',
  );
  assert(
    !new TaskChallenges(store).list(run).some((c) => c.status === 'open' && retired.has(c.taskId)),
    'CHALLENGE_OPEN',
    'Resolve active challenges first.',
  );
  if (cancelling) checkWithdrawal(store, run);
  return archived.map((task) => ({
    task,
    revision: board.revision + 1,
    userEventId: value.userEventId,
    reason: value.reason,
    replacementIds: value.replacementIds,
  }));
}
