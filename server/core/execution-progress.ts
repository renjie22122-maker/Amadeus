import type { AgentEvent, Conversation, Run } from '../../shared/types.js';
import { humanInput } from '../services/message-source.js';
import { TaskBoard } from '../services/task-board.js';
import type { Store } from '../storage/store.js';
import { canAdjustRun } from './live-settings.js';

// Only a direct request for substantial execution qualifies. Never infer that
// request from old turns, tool output, an attachment, or a model's own plan.
function executionRequest(text: string) {
  if (!text || text.length > 1800) return false;
  if (
    /[?？]|^\s*>|\x60{3}|只读|仅(?:需|限)|只(?:要|需|想|看|做|给|说)|先别|别(?:动|改|做|执行|操作)|暂不|不再|不要|不许|无需|暂停|停止|取消|等我|确认后|如何|怎么|是否|能否|能不能|为什么|吗|建议|思路|可行性|(?:给|写|制定|列出|生成).{0,8}(?:计划|方案)/im.test(
      text,
    ) ||
    /\b(?:read[- ]only|only|just|stop|pause|cancel|wait|before (?:starting|proceeding)|don't|don’t|do not|not yet|no changes|without|how|why|whether|advi[cs]e|suggestions?|feasibility|a plan|an? (?:implementation |migration )?proposal)\b/i.test(
      text,
    )
  )
    return false;
  const request = text.trim();
  const imperative =
    /^(?:(?:请|你|现在|帮我|给我|马上|直接|全自动|一直|持续|继续|全面|全部|分批|逐项|逐条)\s*)*(?:推进|工作|执行|补齐|实现|完成|开发|修复|迁移|改造|构建|生成|处理|落实|把.{1,160}(?:补齐|实现|完成|修复|迁移|改造|处理))/.test(
      request,
    ) ||
    /^(?:please\s+)?(?:continue|keep (?:working|going)|finish|complete|implement|build|migrate|fix|process|generate|execute|work through)\b/i.test(
      request,
    );
  return (
    imperative &&
    (/一直工作|持续推进|持续工作|直到|达成目标|所有|全部|全量|逐(?:个|条|项|一)|穷尽|每个|分批|整(?:个|套)|\d{3,}/.test(
      request,
    ) ||
      /\b(?:all|every|entire|remaining|exhaustive|end[- ]to[- ]end|in batches|until|keep working)\b/i.test(
        request,
      ))
  );
}

function postponesWork(reply: string) {
  if (!reply || reply.length > 12000) return false;
  // Leave explicit limits, requests for authority and concrete dependencies
  // visible. A required independent check alone need not block preparation.
  if (
    /(?:截止时间|时限|期限|预算|额度|配额).{0,12}(?:已到|已过|耗尽|用完|达到上限)|(?:已到|到达|超过|已过|达到).{0,10}(?:截止时间|时限|期限|预算上限)/.test(
      reply,
    ) ||
    /\b(?:deadline|time limit|quota|budget)\b.{0,30}\b(?:expired|passed|reached|exhausted|spent|used up)\b|\b(?:reached|exceeded|past|hit)\b.{0,24}\b(?:deadline|time limit|budget|quota)\b/i.test(
      reply,
    ) ||
    /权限|授权|审批|批准|许可|凭据|密钥|(?:请|需要|等待)你.{0,8}(?:确认|提供|上传)|无权|无法(?:访问|读取|写入|连接|打开)|拒绝访问|受保护|只读模式|工作区只读|文件不存在|(?:缺少|未提供)(?:必要的|必需的)?(?:源文件|输入|项目|仓库|附件)|安全策略|不允许/.test(
      reply,
    ) ||
    /\b(?:approval|permissions?|authorization|access denied|not authorized|credentials?|read[- ]only (?:mode|workspace)|(?:cannot|can't|unable to) (?:access|read|write|connect)|please (?:confirm|upload|provide)|missing (?:required )?(?:files?|inputs?|sources?)|safety policy)\b/i.test(
      reply,
    )
  )
    return false;
  const limitation =
    /(?:无法|不能|没法|不可能|做不到|不足以).{0,42}(?:完成|承诺|达成|做完|解决|全部|一次)|(?:工作量|任务|规模).{0,14}(?:太大|庞大|超出|远超)|(?:一轮|一次|本轮|当前).{0,16}(?:不完|做不到|无法|不够)/.test(
      reply,
    ) ||
    /\b(?:too (?:large|big|much)|(?:can't|cannot|unable to|won't|couldn't) (?:\w+ ){0,5}(?:finish|complete|do|promise|commit|guarantee|deliver)|(?:exceeds?|beyond) (?:one|a single))\b/i.test(
      reply,
    );
  const future =
    /下一步|下次|下(?:一)?轮|建议先|如果你愿意|若要继续|可以(?:从|先|继续)|先选|分批|按.{0,8}批次|先从/.test(
      reply,
    ) ||
    /\b(?:next steps?|next (?:time|turn)|suggest|recommend|could (?:start|begin)|can (?:start|begin)|in batches|one batch|if you (?:want|wish|like)|would you like)\b/i.test(
      reply,
    );
  const proposal =
    /^(?:#+\s*)?(?:我的计划|执行计划|实施方案|接下来我会|我(?:将|打算|计划)先|(?:here(?:'s| is) (?:my|the) )?(?:execution |implementation )?plan\s*[:：]|i(?:'ll| will) (?:start|begin))/i.test(
      reply.trim(),
    ) && /(?:\n\s*(?:[-*]|\d+[.)、])|然后|接着|再(?:做|处理|推进|实现)|\bthen\b)/i.test(reply);
  return (limitation && future) || proposal;
}

const inspections = new Set([
  'inspect_plan',
  'workflow_doctor',
  'inspect_debug_setup',
  'inspect_debug_history',
  'inspect_planning_policy',
  'preview_plan',
  'inspect_operations',
  'inspect_schedules',
  'inspect_file_version',
  'inspect_git_state',
  'inspect_git_diff',
  'list_files',
  'read_file',
  'read_json',
  'read_spill',
  'read_attachment',
  'read_document',
  'grep',
  'glob',
  'search_tools',
  'search_capabilities',
  'batch_read_tools',
  'find_skills',
  'read_skill',
  'list_skill_files',
  'read_skill_file',
  'read_clock',
]);

// This classifies past receipts only. Shell text never grants permission, and
// the advice cannot execute, approve, or replay a command.
function inspection(e: AgentEvent) {
  if (inspections.has(e.data.name)) return true;
  const args = e.data.arguments;
  return (
    e.data.name === 'run_command' &&
    !args?.background &&
    /^(?:git status(?: (?:--short|-s|--branch|-b|--porcelain))*|pwd|dir(?: \/b)?|ls(?: -[al]+)?)$/i.test(
      String(args?.command ?? '').trim(),
    )
  );
}

const advice =
  '[Host execution check, no new permission] Recheck the latest user request and actual results. ' +
  'If execution was requested, scope alone need not block the first useful batch. ' +
  'Preserve the full goal. For multi-step work use create_plan if available, choose one authorized, verifiable batch, act on it with tools now and check its result. ' +
  'Continue ready work within current limits. Keep any external approval or independent review pending until genuinely obtained. Never self-certify or invent evidence. ' +
  'Respect restrictions, deadlines, stop requests and required approvals. Never replay completed, denied or uncertain operations. ' +
  'If the request is only for advice, already satisfied, or blocked, answer directly with the actual evidence or specific missing prerequisite.';

export class ExecutionProgress {
  constructor(private store: Store) {}

  next(run: Run, reply: string, mayAdvance = true): 'redirect' | 'stalled' | undefined {
    if (run.executionBlock) return;
    const postponed = postponesWork(reply);
    // A failed optional timer can strand an execution request before a plan
    // exists. Only a host-confirmed validation failure qualifies for repair.
    if (
      !postponed &&
      !this.store.db
        .prepare(
          "SELECT 1 FROM events WHERE run_id=? AND type='tool.started' AND json_extract(data,'$.name')='schedule_followup' LIMIT 1",
        )
        .get(run.id)
    )
      return;
    const c = this.store.get<Conversation>('conversation', run.conversationId);
    if (
      !canAdjustRun(c, run) ||
      !c.projectId ||
      c.permission === 'read-only' ||
      c.allowedTools ||
      new TaskBoard(this.store).get(run).tasks.length ||
      this.store.hasPendingInbox('user-inbox', run.id) ||
      this.store.hasPendingInbox('runtime-inbox', run.id) ||
      this.store.pendingInputs().some((q) => q.runId === run.id) ||
      this.store.unknownEffects(run.conversationId).length
    )
      return;
    const last = this.store.eventsForRun(run.id, ['user.message']).at(-1);
    if (!last || !humanInput(last) || !executionRequest(String(last.data.text ?? ''))) return;
    const history = this.store.eventsForRun(run.id, [
      'tool.started',
      'input.answered',
      'input.deferred',
      'file.changed',
      'cognitive.intervention',
    ]);
    const calls = new Map<string, string>();
    let redirected = false;
    for (const e of history) {
      if (e.type === 'tool.started') {
        if (
          (!inspection(e) && e.data.name !== 'schedule_followup') ||
          !e.data.callId ||
          calls.has(e.data.callId)
        )
          return;
        calls.set(e.data.callId, e.data.name);
      } else if (e.type === 'input.answered') {
        if (e.data.allow !== true || !e.data.automatic) return;
      } else if (e.type === 'cognitive.intervention') {
        if (e.data.reason === 'EXECUTION_PROGRESS') redirected = true;
      } else return;
    }
    // Project receipt metadata only. Never read large tool outputs into the
    // continuation check or infer successful execution from their contents.
    const receipts = this.store.db
      .prepare(
        "SELECT json_extract(data,'$.callId') callId, json_extract(data,'$.name') name, " +
          "json_extract(data,'$.outcome.status') status, json_extract(data,'$.outcome.code') code, " +
          "json_extract(data,'$.outcome.executionStarted') executionStarted " +
          "FROM events WHERE run_id=? AND conversation_id=? AND type='tool.completed'",
      )
      .all(run.id, run.conversationId);
    let rejectedTimer = false;
    for (const r of receipts) {
      const invalid =
        r.name === 'schedule_followup' &&
        r.status === 'not_started' &&
        r.executionStarted === 0 &&
        (r.code === 'SCHEDULE_LIMIT' || r.code === 'SCHEDULE_PLAN');
      if (
        typeof r.callId !== 'string' ||
        calls.get(r.callId) !== r.name ||
        (!invalid && (r.status !== 'succeeded' || r.name === 'schedule_followup')) ||
        r.code === 'COMMAND_SCHEDULED'
      )
        return;
      if (invalid) rejectedTimer = true;
      calls.delete(r.callId);
    }
    if (calls.size) return;
    if (
      rejectedTimer &&
      (!c.continuousReview ||
        c.permission !== 'auto' ||
        !/(?:自动唤|定时|唤醒|wake[ -]?up|schedul)/i.test(String(last.data.text)))
    )
      return;
    if (!postponed && !rejectedTimer) return;
    if (redirected || !mayAdvance) return 'stalled';
    this.store.transaction(() => {
      run.checkpoints.push({
        role: 'user',
        contextKind: 'runtime-advice',
        content:
          advice +
          (rejectedTimer
            ? ' A follow-up failed preflight and made no change. Check existing schedules before any corrected request. Continue the independent project work now even if the timer is unavailable. Never bypass approval.'
            : ''),
      });
      this.store.put('run', run);
      this.store.event(run.conversationId, run.id, 'cognitive.intervention', {
        action: 'replan',
        reason: 'EXECUTION_PROGRESS',
        attempt: 1,
        message: 'Check whether an authorized first batch can be completed and verified now.',
      });
    });
    return 'redirect';
  }
}
