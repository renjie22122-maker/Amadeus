import { canRememberApproval, rememberedApprovalScope } from '../../shared/approval-grants.js';
import { PolicyReceipt, approvalBoundary } from './ExecutionBoundary';
import { ReadAloud } from './ReadAloud';
import { AttachmentPreview } from './AttachmentPreview';
import { CopyButton } from './CopyButton';
import { approvalPresentation, reviewSourceStatus } from '../../shared/approval-presentation';
import {
  AlertCircle,
  ChevronDown,
  GitBranch,
  Sparkles,
  Terminal,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { useState } from 'react';
import type { AgentEvent } from '../../shared/types';
import { api } from '../api';
import { reasoningName } from '../reasoning';
import { swarmRestartNotice } from '../conversation-process';
import { Markdown } from './LazyMarkdown';
export function Message({
  event,
  zh,
  t,
  onBranch,
  completed,
  labReport,
  notify,
  onPreviewResult,
}: {
  onPreviewResult?: (text: string) => boolean | void;
  event: AgentEvent;
  zh: boolean;
  t: (s: string) => string;
  onBranch: (id: number) => void;
  completed: boolean;
  labReport?: boolean;
  notify: (s: string) => void;
}) {
  const user = event.type === 'user.message';
  const scheduled = event.data.scheduledTrigger;
  return (
    <article className={'message ' + (user ? 'user' : 'assistant')} id={'event-' + event.id}>
      <div className="message-heading">
        {user ? (
          <span className="avatar user-avatar">{scheduled ? '◷' : 'Y'}</span>
        ) : (
          <span className="avatar">
            <Sparkles size={15} />
          </span>
        )}
        <strong>
          {scheduled ? (zh ? '定时任务触发' : 'Scheduled task') : user ? 'You' : t('Amadeus')}
        </strong>
        {scheduled && <span className="pill">{scheduled.name}</span>}
        <time>
          {new Date(event.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </time>
        {event.data.incomplete && <span className="pill">{t('Interrupted output')}</span>}
        {event.data.steering && <span className="pill">↳</span>}
        {user && event.data.delivery === 'pending' && (
          <span className="pill">
            {event.data.steering
              ? !zh
                ? 'Queued for the next step in this conversation'
                : '已收到；当前步骤结束后交给模型，可停止当前任务'
              : !zh
                ? 'Starting this conversation'
                : '正在启动本对话'}
          </span>
        )}
        <div className="message-actions">
          <CopyButton label={t('copy')} text={event.data.text || ''} zh={zh} />
          {!user && (
            <>
              {completed && event.data.final === true && !event.data.incomplete && (
                <button title={t('branch')} onClick={() => onBranch(event.id)}>
                  <GitBranch size={14} />
                </button>
              )}
              {['up', 'down'].map((r) => (
                <button
                  key={r}
                  title={r === 'up' ? 'Helpful' : 'Not helpful'}
                  onClick={() =>
                    void api('/feedback', {
                      conversationId: event.conversationId,
                      eventId: event.id,
                      rating: r,
                    })
                      .then(() => notify(t('feedback')))
                      .catch((e) => notify(e.message))
                  }
                >
                  {r === 'up' ? <ThumbsUp size={14} /> : <ThumbsDown size={14} />}
                </button>
              ))}
              <ReadAloud
                conversationId={event.conversationId}
                text={event.data.text || ''}
                zh={zh}
                notify={notify}
              />
            </>
          )}
        </div>
      </div>
      <div className="message-body">
        <Markdown
          text={event.data.text || ''}
          interaction={{
            zh,
            sourceId: String(event.id),
            labSource:
              labReport &&
              completed &&
              event.type === 'assistant.message' &&
              event.data.final === true &&
              !event.data.incomplete &&
              event.runId
                ? { runId: event.runId, conversationId: event.conversationId }
                : undefined,
            onResult: user ? undefined : onPreviewResult,
          }}
        />
        {user && event.data.attachments?.length > 0 && (
          <div className="message-attachments">
            {event.data.attachments.map((a: { id: string; name: string; mime: string }) => (
              <AttachmentPreview key={a.id} attachment={a} />
            ))}
          </div>
        )}
      </div>
    </article>
  );
}
function retryLabel(data: AgentEvent['data'], zh: boolean, live = false) {
  if (!data.plugin) {
    if (!data.extended) return zh ? '自动重连' : 'Reconnecting';
    if (live) return zh ? '延长重试' : 'Extended retry';
    return zh ? '等待模型服务恢复' : 'Waiting for the model service';
  }
  const parts = [zh ? '自动恢复插件' : 'Automatic recovery plugin'];
  if (data.resumed) parts.push(zh ? '重启后接续' : 'Resumed after restart');
  if (data.phase === 'compaction') parts.push(zh ? '上下文压缩' : 'Context compaction');
  else parts.push(zh ? '模型请求' : 'Model request');
  if (data.recoveryKind === 'empty') parts.push(zh ? '空响应恢复' : 'Empty response');
  else parts.push(zh ? '连接重试' : 'Connection retry');
  return parts.join(' · ');
}
export function ModelRetryNotice({ event, zh }: { event?: AgentEvent; zh: boolean }) {
  if (event?.type !== 'model.reconnecting' || !Number.isFinite(event.data.retryAt)) return null;
  const { failure, retryAt, attempt, maxAttempts } = event.data;
  const next = new Date(retryAt);
  const time = next.toLocaleString(zh ? 'zh-CN' : 'en-GB', {
    dateStyle: next.toDateString() === new Date().toDateString() ? undefined : 'medium',
    timeStyle: 'medium',
    hourCycle: 'h23',
  });
  return (
    <div className="run-result" role="status">
      <span className="working-dot" />
      <strong>
        {retryLabel(event.data, zh, true)} {attempt}/{maxAttempts}
      </strong>
      <span>
        {failure?.code} · {zh ? '预计重试时间' : 'Next attempt'} {time}
      </span>
      <span>
        {zh
          ? '保留已完成的步骤，可随时停止。'
          : 'Completed steps are preserved. You can stop at any time.'}
      </span>
    </div>
  );
}
function backgroundLabel(data: AgentEvent['data'], zh: boolean) {
  const parts = [
    data.terminal
      ? zh
        ? '交互终端'
        : 'Interactive terminal'
      : zh
        ? '后台命令'
        : 'Background command',
  ];
  if (data.terminal?.inputOpen)
    parts.push(zh ? '输入已开启，写入需确认' : 'Input open, approval required');
  if (data.notStarted && data.errorCode === 'REVIEW_NEEDS_EVIDENCE')
    parts.push(zh ? '未执行，需补充审核依据' : 'Not started, additional evidence needed');
  else if (data.notStarted && data.errorCode === 'REVIEW_SOURCE_CHANGED')
    parts.push(zh ? '未执行，审核期间文件已变化' : 'Not started, source changed during review');
  else if (data.notStarted && data.errorCode === 'PROCESS_IDENTITY_CHANGED')
    parts.push(
      zh
        ? '未执行，无法再次核实进程归属，请勿复用原进程号'
        : 'Not started. Process ownership changed. Do not reuse the PID.',
    );
  else if (data.notStarted && data.errorCode === 'REVIEW_INSTRUCTIONS_CHANGED')
    parts.push(
      zh
        ? '未执行，启动前收到新指令，需重新核对'
        : 'Not started, new instructions received before launch',
    );
  else if (data.notStarted && data.errorCode === 'REVIEW_DEFERRED')
    parts.push(zh ? '未执行，已暂缓待你核对' : 'Not started, deferred for your review');
  else if (data.notStarted) parts.push(zh ? '未执行' : 'Not started', data.errorCode);
  else parts.push(data.status);
  parts.push(data.jobId || data.id);
  if (
    !data.notStarted ||
    ![
      'REVIEW_NEEDS_EVIDENCE',
      'REVIEW_SOURCE_CHANGED',
      'PROCESS_IDENTITY_CHANGED',
      'REVIEW_INSTRUCTIONS_CHANGED',
      'REVIEW_DEFERRED',
    ].includes(data.errorCode)
  )
    parts.push((data.stdout || data.error || '').slice(-160));
  return parts.filter(Boolean).join(' · ');
}

export function Activity({
  events,
  zh,
  t,
  quiet = false,
}: {
  events: AgentEvent[];
  zh: boolean;
  t: (s: string) => string;
  quiet?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const activityLabel = (e: AgentEvent) =>
    e.type === 'unattended.wait'
      ? e.data.external === 'comfyui'
        ? zh
          ? `正在核对原 ComfyUI 任务 ${String(e.data.prompt).slice(0, 8)}，等待期间不调用模型，也不重复提交`
          : `Watching original ComfyUI job ${String(e.data.prompt).slice(0, 8)} without model calls or resubmission`
        : zh
          ? `等待原任务状态变化，最多 ${e.data.delayMs / 1000} 秒，期间不请求模型`
          : `Waiting up to ${e.data.delayMs / 1000}s for the original job without model calls`
      : e.type === 'unattended.wake'
        ? zh
          ? '等待结束，继续核对任务状态'
          : 'Wait ended. Checking current progress.'
        : e.type === 'deferred.checked'
          ? zh
            ? `核对替代结果，已确认 ${e.data.confirmed} 项`
            : `Verified ${e.data.confirmed} alternative outcomes`
          : e.type === 'tool.progress'
            ? (e.data.name || 'Tool') +
              ' · ' +
              (e.data.phase || 'progress') +
              (typeof e.data.elapsedMs === 'number'
                ? ' · ' + Math.round(e.data.elapsedMs / 1000) + 's'
                : ' · ' + (e.data.completed ?? e.data.completedCalls ?? 0))
            : e.type === 'tool.hook'
              ? 'Hook · ' + e.data.stage + ' · ' + e.data.message
              : e.type === 'cognitive.intervention'
                ? (!zh ? 'Runtime guidance' : '运行建议') +
                  ' · ' +
                  ((!zh
                    ? {
                        'change-strategy': 'Change approach',
                        'diagnose-blocker': 'Inspect tool failures',
                        'review-plan': 'Review blocked tasks',
                        replan: 'Continue independent tasks',
                        verify: 'Check pending verification',
                        stop: 'Repeated loop stopped',
                      }
                    : ({
                        'change-strategy': '调整重复操作',
                        'diagnose-blocker': '检查工具失败原因',
                        'review-plan': '检查受阻任务',
                        replan: '重新规划，继续可独立完成的工作',
                        verify: '补充待完成验证',
                        stop: '重复循环已停止',
                      } as Record<string, string>))[e.data.action as string] || e.data.action)
                : e.type === 'command.background'
                  ? backgroundLabel(e.data, zh)
                  : e.type === 'command.yielded'
                    ? !zh
                      ? 'Command continues in background; independent work can proceed'
                      : '命令已转后台继续，可处理独立工作'
                    : e.type === 'command.progress'
                      ? (!zh ? 'Command running' : '命令执行中') +
                        ' · ' +
                        e.data.elapsedSeconds +
                        's / ' +
                        e.data.timeoutSeconds +
                        's · ' +
                        (e.data.outputTail || (!zh ? 'Waiting for output' : '等待输出'))
                      : e.type === 'model.reconnecting'
                        ? retryLabel(e.data, zh) +
                          ' · ' +
                          (e.data.failure?.code || '') +
                          ' ' +
                          e.data.attempt +
                          '/' +
                          e.data.maxAttempts +
                          ' · ' +
                          e.data.delayMs / 1000 +
                          's'
                        : e.type === 'model.protocol-repair'
                          ? (e.data.code === 'RESPONSE_SIZE'
                              ? zh
                                ? '响应过大，已缩小本步输出上限'
                                : 'Stream too large. Reducing this step’s output limit'
                              : e.data.code === 'SCHEDULE_REPORT_MISSING'
                                ? zh
                                  ? '正在补充本轮定时任务报告'
                                  : 'Requesting this run’s schedule report'
                                : t(
                                    e.data.code === 'OUTPUT_LIMIT'
                                      ? 'Output truncated; retrying one smaller step'
                                      : 'Correcting model tool arguments',
                                  )) +
                            [
                              e.data.tool,
                              e.data.issue === 'syntax'
                                ? !zh
                                  ? 'invalid JSON'
                                  : 'JSON 格式错误'
                                : e.data.issue === 'object_required'
                                  ? !zh
                                    ? 'expected object'
                                    : '参数必须为对象'
                                  : '',
                              typeof e.data.offset === 'number'
                                ? (!zh ? 'offset ' : '字符偏移 ') + e.data.offset
                                : '',
                              typeof e.data.characters === 'number'
                                ? String(e.data.characters) + (!zh ? ' characters' : ' 字符')
                                : '',
                              e.data.attempt && e.data.maxAttempts
                                ? e.data.attempt + '/' + e.data.maxAttempts
                                : '',
                            ]
                              .filter(Boolean)
                              .map((x) => ' · ' + x)
                              .join('')
                          : e.type === 'model.started'
                            ? e.data.effectiveReasoning
                              ? e.data.model +
                                (zh ? ' · 推理 · ' : ' · Reasoning · ') +
                                reasoningName(e.data.effectiveReasoning, zh)
                              : 'Thinking · ' + e.data.model
                            : e.type === 'tool.started'
                              ? e.data.name + ' · ' + JSON.stringify(e.data.arguments)
                              : e.type === 'tool.completed' &&
                                  e.data.outcome?.code === 'REVIEW_DEFERRED'
                                ? (zh ? '已暂缓，待你核对 · ' : 'Deferred for your review · ') +
                                  e.data.name
                                : e.type === 'tool.completed'
                                  ? (e.data.outcome?.code === 'RECOVERY_READ_ONLY' ||
                                    (e.data.outcome?.code === 'TOOL_DENIED' &&
                                      String(e.data.output).includes(
                                        'did not execute: recovery-read-only',
                                      ))
                                      ? !zh
                                        ? 'Deferred during read-only recovery · '
                                        : '只读恢复期间暂缓 · '
                                      : e.data.outcome?.status === 'denied' ||
                                          ['TOOL_DENIED', 'POLICY_DENIED'].includes(
                                            e.data.outcome?.code,
                                          )
                                        ? !zh
                                          ? 'Permission denied · '
                                          : '权限未获准 · '
                                        : '') +
                                    e.data.name +
                                    ' · ' +
                                    String(e.data.output).slice(0, 100)
                                  : e.type === 'context.compacted'
                                    ? 'Context compacted'
                                    : e.type === 'child.started'
                                      ? 'Delegated · ' + e.data.task
                                      : e.type;
  const label = (event: AgentEvent) => {
    const restartNotice = swarmRestartNotice(event, zh);
    if (restartNotice) return restartNotice;
    if (event.type === 'plan.resumed') {
      const { phase, steps, checked, remaining, attempt, team, member } = event.data;
      const phases: Record<string, string> = {
        ready: zh ? '安全检查点' : 'Safe checkpoint',
        waiting: zh ? '等待协作成员' : 'Waiting for teammates',
        queued: zh ? '已排队，等待首次模型请求' : 'Queued for the first model request',
        model: zh ? '模型请求' : 'Model request',
        quick: zh ? '快速重连' : 'Quick reconnect',
        transport: zh ? '连接重试' : 'Connection retry',
        empty: zh ? '空响应恢复' : 'Empty response retry',
      };
      const stage = phases[phase] ?? phases.ready;
      const retained = zh ? `保留 ${steps} 步` : `${steps} steps retained`;
      if (member === true) {
        const heading = zh ? '子任务重启后接续' : 'Subtask resumed after restart';
        return `${heading} #${attempt} · ${stage} · ${retained}`;
      }
      const summary = zh
        ? `剩余 ${remaining} 项 · 已核对 ${checked} 项`
        : `${remaining} remaining · ${checked} checked`;
      if (Number.isSafeInteger(team?.members) && Number.isSafeInteger(team?.waiting)) {
        const group = zh
          ? `Swarm 重启后接续 #${attempt} · 接续子任务 ${team.members} 个 · 全组等待中 ${team.waiting} 个`
          : `Swarm resumed after restart #${attempt} · Subtasks resumed ${team.members} · Waiting across team ${team.waiting}`;
        const board = event.data.revision === 0 ? (zh ? '暂无任务板' : 'No task board') : summary;
        return `${group} · ${zh ? '主任务' : 'Lead'} · ${stage} · ${retained} · ${board}`;
      }
      return `${zh ? '重启后接续' : 'Resumed after restart'} #${attempt} · ${stage} · ${retained} · ${summary}`;
    }
    if (event.type === 'plan.autocontinue') {
      const { action, taskId, checked, remaining, attempt } = event.data;
      const actions: Record<string, string> = {
        verify: zh ? '核验已有产物' : 'Check existing outputs',
        work: zh ? '继续未完成的工作' : 'Continue open work',
        handoff: zh ? '接手未完成的任务' : 'Pick up unfinished work',
        scope: zh ? '核对最新目标' : 'Check the latest goal',
      };
      const step = actions[action] ?? (zh ? '核对任务板' : 'Check the task board');
      const summary = zh
        ? `自动接续 #${attempt} · ${step} · 剩余 ${remaining} 项 · 已核对 ${checked} 项`
        : `Auto-continue #${attempt} · ${step} · ${remaining} remaining · ${checked} checked`;
      return taskId ? summary + ' · ' + taskId : summary;
    }
    if (event.type !== 'model.output_continuation') return activityLabel(event);
    const { reason, attempt, limit } = event.data;
    const progress = attempt + '/' + limit;
    if (reason === 'size')
      return zh
        ? '响应过大，分段续写 · ' + progress
        : 'Response too large. Continuing in parts · ' + progress;
    return zh
      ? '达到单次输出上限，自动续写 · ' + progress
      : 'Output limit reached. Continuing the reply · ' + progress;
  };
  const continuation =
    !quiet && !expanded && events.findLast((event) => event.type === 'model.output_continuation');
  return (
    <details
      className={'activity' + (quiet ? ' activity-quiet' : '')}
      onToggle={(e) => {
        if (e.target === e.currentTarget) setExpanded(e.currentTarget.open);
      }}
    >
      <summary>
        <Terminal size={14} />
        <span>
          {t('steps')} · {events.length}
        </span>
        {continuation && <span role="status">{label(continuation)}</span>}
        <ChevronDown size={14} />
      </summary>
      <div className="activity-preview">
        {events.slice(-2).map((e) => (
          <div key={e.id}>{label(e).replace(/\s+/g, ' ').slice(0, 220)}</div>
        ))}
      </div>
      <div className="activity-full">
        {expanded &&
          events.map((e) => (
            <details key={e.id}>
              <summary>
                <span className="dot" />
                <span
                  className={
                    e.type === 'plan.autocontinue' ||
                    e.type === 'plan.resumed' ||
                    e.type === 'plan.restart-blocked'
                      ? 'plan-step-label'
                      : undefined
                  }
                >
                  {label(e).replace(/\s+/g, ' ').slice(0, 220)}
                </span>
                <time>{new Date(e.createdAt).toLocaleTimeString()}</time>
              </summary>
              <pre>{JSON.stringify(e.data, null, 2)}</pre>
            </details>
          ))}
      </div>
    </details>
  );
}
function OutcomeEvidence({ evidence, zh }: { evidence: string; zh: boolean }) {
  return (
    <div className="review-question" role="note">
      <strong>
        {zh ? '模型提供的核对依据 · 尚未经系统验证' : 'Model evidence · unverified by the system'}
      </strong>
      <pre dir="auto" style={{ maxHeight: 'min(40vh, 24rem)' }}>
        {evidence}
      </pre>
    </div>
  );
}

function OutcomeHint({ tool, zh }: { tool?: string; zh: boolean }) {
  if (tool !== 'background_command' && tool !== 'run_command') return null;
  return (
    <p className="muted">
      {zh
        ? '系统未取得完整的执行结果。请先核对原任务日志、输出文件和进程状态，避免重复启动。'
        : 'The execution result is incomplete. Check the original logs, output files and process state before considering another attempt.'}
    </p>
  );
}

export function InterruptedOperation({
  effect,
  zh,
  running,
  onDecision,
}: {
  effect: {
    id: string;
    tool: string;
    args?: string;
    waitingFor?: { jobId: string; tool: string };
    reviewEvidence?: string;
  };
  zh: boolean;
  running: boolean;
  onDecision: (decision: 'resolve' | 'allow-retry', note?: string) => Promise<unknown>;
}) {
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const { id, tool, args, waitingFor, reviewEvidence } = effect;
  const valid = note.trim().length >= 5 && note.length <= 4000;
  const submit = async (decision: 'resolve' | 'allow-retry') => {
    if (waitingFor || running || sending || (decision === 'resolve' && !valid)) return;
    setSending(true);
    try {
      await onDecision(decision, decision === 'resolve' ? note.trim() : undefined);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="notice">
      <strong>{tool}</strong> · {zh ? '操作编号' : 'Operation ID'}{' '}
      <code style={{ overflowWrap: 'anywhere' }}>{id}</code>
      {args && (
        <details>
          <summary>{zh ? '查看原操作参数' : 'Original parameters'}</summary>
          <pre>{args}</pre>
        </details>
      )}
      {waitingFor ? (
        <div className="review-question" role="status">
          <strong>{zh ? '后台任务仍在执行' : 'Background job still running'}</strong>
          <pre>
            {waitingFor.tool} · {waitingFor.jobId}
          </pre>
          <p>
            {zh
              ? '请等待任务结束后再核对。执行期间无法记录结论或允许重试。'
              : 'Wait for the job to finish. Recording an outcome and authorizing a retry are disabled while it runs.'}
          </p>
        </div>
      ) : (
        <>
          <OutcomeHint tool={tool} zh={zh} />
          {reviewEvidence?.trim() && <OutcomeEvidence evidence={reviewEvidence} zh={zh} />}
          {running ? (
            <p className="muted">
              {zh
                ? '当前任务仍在进行。如有核对卡片，请在卡片中处理。任务结束后可在这里手动记录。'
                : 'The task is active. Use the verification card if shown, or record your findings here once the task ends.'}
            </p>
          ) : (
            <>
              <details>
                <summary>{zh ? '记录人工核对结果' : 'Record inspected outcome'}</summary>
                <label>
                  {zh
                    ? '请写下你实际核实的结果（5 至 4000 字）。记录后不会执行操作或授权重试。'
                    : 'Describe the outcome you verified (5–4000 characters). Recording it will neither execute the operation nor authorize a retry.'}
                  <textarea
                    value={note}
                    maxLength={4000}
                    rows={3}
                    disabled={sending}
                    onChange={(event) => setNote(event.target.value)}
                  />
                </label>
                <button
                  className="primary"
                  disabled={sending || !valid}
                  onClick={() => void submit('resolve')}
                >
                  {zh ? '保存核对结果' : 'Save outcome'}
                </button>
              </details>
              <details>
                <summary>
                  {zh ? '结果无法确定，需要再次尝试' : 'Outcome unknown, consider a retry'}
                </summary>
                <p className="muted">
                  {zh
                    ? '再次尝试可能重复产生副作用。此按钮不立即执行，后续仍遵守正常权限与审批。'
                    : 'Retrying may duplicate side effects. This button does not execute anything. Normal permissions and approval still apply.'}
                </p>
                <button disabled={sending} onClick={() => void submit('allow-retry')}>
                  {zh ? '允许下次重新尝试' : 'Allow another attempt'}
                </button>
              </details>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function InputCard({ input, zh, t, refresh, notify, resume, followup }: any) {
  const [answer, setAnswer] = useState('');
  const [sending, setSending] = useState(false);
  const pending = input.status === 'pending';
  const deferred = input.status === 'deferred';
  const resolution = deferred && input.payload.deferredResolution;
  const risk = approvalPresentation(input.payload, zh);
  const clarification = !risk.superseded && input.payload.clarification;
  const { autoReview } = input.payload;
  const reviewSummary = [
    risk.updates,
    !risk.superseded && autoReview?.reason,
    autoReview?.usage &&
      ((autoReview.usage.input || 0) + (autoReview.usage.output || 0)).toLocaleString() + ' tokens',
  ]
    .filter(Boolean)
    .join(' · ');
  const inspection = input.kind === 'approval' && input.payload.action === 'resolve-effect';
  const { effectId, tool, evidence } = input.payload;
  const canConfirm =
    typeof effectId === 'string' &&
    effectId.trim().length > 0 &&
    typeof evidence === 'string' &&
    evidence.trim().length > 0;
  const inspectionStatus: Record<string, string> = {
    pending: sending ? (zh ? '提交中…' : 'Submitting…') : zh ? '待核对' : 'Needs verification',
    answered: input.payload.hostReconciled
      ? zh
        ? '系统已核对'
        : 'Verified by host'
      : zh
        ? '已确认'
        : 'Confirmed',
    denied: zh ? '未确认' : 'Unconfirmed',
    cancelled: zh ? '已中断' : 'Interrupted',
  };
  const respond = async (allow: boolean, alternative = false, remember = false) => {
    if (!pending || sending || (inspection && allow && !canConfirm)) return;
    setSending(true);
    try {
      await api('/inputs/' + input.id, {
        answer: inspection
          ? allow
            ? zh
              ? '已核实结果，未授权重试。'
              : 'Outcome confirmed. No retry authorized.'
            : zh
              ? '无法核实结果，保留待核对。'
              : 'Outcome unconfirmed. Keep for inspection.'
          : answer ||
            (alternative
              ? 'Do not execute this operation. Propose a safer or narrower alternative and explain it.'
              : allow
                ? remember
                  ? 'Approved with the displayed bounded remembered scope.'
                  : 'Approved once for the exact operation shown.'
                : 'Denied'),
        allow,
        remember,
      });
      await refresh();
    } catch (e: any) {
      notify(e.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <details
      key={input.id + ':' + input.status}
      open={pending}
      id={'input-' + input.id}
      tabIndex={-1}
      className={'input-card ' + (deferred ? 'deferred' : !pending ? 'answered' : '')}
    >
      <summary className="input-title">
        <AlertCircle size={17} />
        <strong>
          {inspection
            ? risk.label
            : input.kind === 'approval'
              ? deferred
                ? zh
                  ? '操作审批记录'
                  : 'Approval record'
                : t('approval')
              : input.payload.question}
        </strong>
        {input.kind === 'approval' && !inspection && (
          <span className={'risk-badge risk-' + risk.level} title={risk.detail}>
            {risk.label}
          </span>
        )}
        {!pending && !deferred && !inspection && (
          <span className="input-answer-preview">{input.answer}</span>
        )}
        <span className="pill">
          {deferred
            ? resolution
              ? zh
                ? '目标已核实'
                : 'Goal verified'
              : zh
                ? '已暂缓'
                : 'Deferred'
            : inspection
              ? inspectionStatus[input.status]
              : input.kind === 'approval' && pending && zh
                ? '待审批'
                : input.status}
        </span>
      </summary>
      <div className="input-content">
        {deferred && (
          <div className="review-question" role="note">
            <strong>
              {input.kind === 'question'
                ? zh
                  ? '问题已保留，仍需你回答'
                  : 'Question saved for your answer'
                : zh
                  ? '操作未获批准，未执行'
                  : 'No approval was granted. The action did not run.'}
            </strong>
            <p>
              {resolution
                ? resolution.kind === 'file-match'
                  ? zh
                    ? '已核对所有目标文件，内容符合预期，无需重复写入。'
                    : 'All target files match the requested contents. No repeat write is needed.'
                  : zh
                    ? '已通过后续任务回执核实替代方案，原请求不再阻塞本轮。'
                    : 'A later verified receipt establishes the alternative result. This request no longer blocks the run.'
                : zh
                  ? '持续值守期间，助手可继续独立工作。核实替代结果后，这项记录不再阻塞任务。若仍需你决定，请在对话中补充要求后继续。'
                  : 'During continuous review, independent work can continue. A verified alternative can clear this blocker. If a decision remains necessary, add your instructions in the chat.'}
              {resolution?.jobId && (
                <small>
                  {' '}
                  · {zh ? '回执 ' : 'Receipt '}
                  {resolution.jobId}
                </small>
              )}
            </p>
            {!resolution && clarification && <p>{clarification}</p>}
            {!resolution && followup && (
              <button type="button" onClick={followup}>
                {zh ? '补充决定并继续' : 'Review and continue'}
              </button>
            )}
            {input.kind === 'question' && !!input.payload.options?.length && (
              <ul>
                {input.payload.options.map((value: string, index: number) => (
                  <li key={index}>{value}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {input.status === 'cancelled' && resume && (
          <div className="review-question">
            <p>
              {inspection
                ? zh
                  ? '任务已停止或服务已重启。继续后将重新核对，不会自动重试。'
                  : 'The task stopped or the service restarted. Continuing will recheck the outcome without retrying.'
                : zh
                  ? '等待已因任务停止或服务重启而中断，并非审批超时。继续会重新核对请求，不会把旧请求直接当作已批准。'
                  : 'Waiting was interrupted by a stopped run or service restart, not approval expiry. Continue to reassess; the old request is not approved.'}
            </p>
            <button
              disabled={sending}
              onClick={async () => {
                setSending(true);
                try {
                  await resume(
                    'Continue the unfinished task. First inspect existing results and interrupted request ' +
                      input.id +
                      '. Reassess any unapproved action using current scope. Do not replay completed or unknown side effects.',
                  );
                } catch (e: any) {
                  notify(e.message);
                } finally {
                  setSending(false);
                }
              }}
            >
              {zh ? '核对并继续任务' : 'Inspect and continue task'}
            </button>
          </div>
        )}
        {pending && !inspection && (
          <p className="muted">
            {zh
              ? '等待你的决定；等待不计入命令执行时限，可稍后返回处理。'
              : 'Waiting for your decision. Approval waiting does not consume the command execution timeout.'}
          </p>
        )}

        {inspection ? (
          <>
            <p>
              {zh ? '中断操作' : 'Interrupted operation'} ·{' '}
              {typeof tool === 'string' && <strong>{tool} · </strong>}
              <code style={{ overflowWrap: 'anywhere' }}>
                {typeof effectId === 'string' ? effectId : '—'}
              </code>
            </p>
            {pending && <p>{risk.detail}</p>}
            {pending && <OutcomeHint tool={tool} zh={zh} />}
            {canConfirm ? (
              <OutcomeEvidence evidence={evidence} zh={zh} />
            ) : (
              <p>
                {zh
                  ? '缺少操作编号或核对依据，请保留待核对。'
                  : 'Missing operation ID or evidence. Leave this outcome unconfirmed.'}
              </p>
            )}
            {pending && (
              <div className="row end">
                <button disabled={sending} onClick={() => void respond(false)}>
                  {zh ? '保留待核对' : 'Leave unconfirmed'}
                </button>
                <button
                  className="primary"
                  disabled={sending || !canConfirm}
                  onClick={() => void respond(true)}
                >
                  {zh ? '确认并记录结果' : 'Confirm and record'}
                </button>
              </div>
            )}
          </>
        ) : input.kind === 'approval' ? (
          <>
            {pending && input.payload.autoReview?.decision === 'ask' && (
              <div className="review-question" role="note">
                <strong>{zh ? '需要你确认' : 'Your confirmation is needed'}</strong>
                <p>
                  {clarification ||
                    (zh
                      ? '是否允许执行下方这一项具体操作？请核对对象、范围及审核原因；批准仅限本次。'
                      : 'May I carry out the exact operation below? Review its target, scope and assessment. Approval applies once only.')}
                </p>
                <small>
                  {zh
                    ? '你也可以补充限制或选择换一种方案。补充限制时请点“换一种方案”，不会执行当前操作。'
                    : 'You may add constraints or request an alternative. Use “Request alternative” for changed constraints; the current operation will not execute.'}
                </small>
              </div>
            )}
            <p>{input.payload.reason}</p>
            <p className={'risk-explanation risk-' + risk.level}>
              {risk.detail}
              {!zh ? ' · Heuristic signal, not a safety guarantee.' : ' · 自动提示，不是安全保证。'}
            </p>
            {risk.gaps.length > 0 && (
              <ul className="review-evidence-gaps">
                {risk.gaps.map((gap: string) => (
                  <li key={gap}>{gap}</li>
                ))}
              </ul>
            )}
            {input.payload.background && !deferred && (
              <p className="muted">
                {!zh
                  ? 'Deferred command: independent work may continue. This command starts only after approval; its execution timeout does not include approval waiting.'
                  : '后台审批：可先做独立工作；此命令获批后才执行，等待审批不计入命令执行时限。'}
              </p>
            )}
            {reviewSummary && <p className="review-rationale">{reviewSummary}</p>}
            {input.payload.autoReview?.cache && (
              <details>
                <summary>
                  {zh
                    ? '审核用量与缓存（独立于主对话）'
                    : 'Review usage and cache (separate from chat)'}
                </summary>
                {input.payload.autoReview.sharedReviewId ? (
                  <p>
                    {zh
                      ? '共用进行中的审核调用，费用记在原审核：'
                      : 'Shared in-flight review; usage charged to: '}
                    {input.payload.autoReview.sharedReviewId}
                  </p>
                ) : (
                  <p>
                    {zh ? '输入 / 缓存输入 / 输出：' : 'Input / cached input / output: '}
                    {input.payload.autoReview.usage?.measured
                      ? [
                          input.payload.autoReview.usage.input,
                          input.payload.autoReview.usage.cached,
                          input.payload.autoReview.usage.output,
                        ].join(' / ')
                      : zh
                        ? '未取得 API 实测用量'
                        : 'Measured API usage unavailable'}
                    {' · '}
                    {zh ? '估算费用：' : 'Estimated cost: '}
                    {typeof input.payload.autoReview.estimatedUsd === 'number'
                      ? '$' + input.payload.autoReview.estimatedUsd.toFixed(6)
                      : zh
                        ? '未知'
                        : 'Unknown'}
                  </p>
                )}
                <p>
                  {zh ? '审核缓存命中：' : 'Review cache hit: '}
                  {typeof input.payload.autoReview.cache.hitRate === 'number'
                    ? (input.payload.autoReview.cache.hitRate * 100).toFixed(1) + '%'
                    : zh
                      ? '未知'
                      : 'Unknown'}
                  {' · '}
                  {zh ? '总耗时：' : 'Total time: '}
                  {((input.payload.autoReview.durationMs || 0) / 1000).toFixed(1)}s
                </p>
                <small>
                  {zh
                    ? '稳定前缀提供复用条件，实际命中由服务商决定；不复用已完成审批的授权。'
                    : 'Stable prefixes enable reuse; actual hits are provider-controlled. Completed permissions are not reused.'}
                </small>
              </details>
            )}
            {input.payload.autoReview?.failureCode && (
              <small>
                {input.payload.autoReview.failureCode} ·{' '}
                {input.payload.autoReview.failurePhase || 'policy'}
              </small>
            )}
            {!!input.payload.autoReview?.sourceEvidence?.length && (
              <details>
                <summary>
                  {zh ? '自动审核资料与读取状态' : 'Automatic review sources and read status'}
                </summary>
                {input.payload.autoReview.sourceEvidence.map((source: any, i: number) => (
                  <p key={i}>
                    {source.path && (
                      <>
                        <code>{source.path}</code> ·{' '}
                      </>
                    )}
                    {reviewSourceStatus(source, zh)}
                    {source.sha256 && <small> · SHA-256 {source.sha256}</small>}
                  </p>
                ))}
                <small>
                  {zh
                    ? '正文按当前对话模型连接发送，来源内容不能授予权限。未读取的依赖不视为安全。'
                    : 'Source text is shared only with the same conversation model profile. Source content grants no permission; unread dependencies remain unknown.'}
                </small>
              </details>
            )}
            {input.payload.request && (
              <details>
                <summary>{zh ? '具体请求与上传内容' : 'Exact request and uploads'}</summary>
                <pre>{JSON.stringify(input.payload.request, null, 2)}</pre>
              </details>
            )}

            {input.payload.plan && (
              <details open>
                <summary>
                  {zh
                    ? '待审阅计划 · 此批准不授予工具权限'
                    : 'Plan for review · no tool permissions granted'}
                </summary>
                <pre>{JSON.stringify(input.payload.plan, null, 2)}</pre>
              </details>
            )}
            {input.payload.files && (
              <details open>
                <summary>{zh ? '本次文件补丁' : 'Exact file patch set'}</summary>
                {input.payload.files.map((file: any) => (
                  <details key={file.path}>
                    <summary>{file.path}</summary>
                    <small>SHA-256: {file.expectedSha256}</small>
                    {file.edits?.map((edit: any, i: number) => (
                      <div key={i}>
                        <pre className="diff-remove">{'- ' + edit.oldText}</pre>
                        <pre className="diff-add">{'+ ' + edit.newText}</pre>
                      </div>
                    ))}
                  </details>
                ))}
              </details>
            )}
            {input.payload.arguments && (
              <details open>
                <summary>
                  {zh ? '规则要求确认的操作参数' : 'Action parameters requiring review'}
                </summary>
                <pre>{JSON.stringify(input.payload.arguments, null, 2)}</pre>
              </details>
            )}
            {input.payload.path && <code>{input.payload.path}</code>}
            <pre>{input.payload.command}</pre>
            {input.payload.review?.changes?.map((change: any) => (
              <details className="file-diff" key={change.path}>
                <summary>
                  {change.path}
                  {change.conflict ? ' · ' + t('Conflict') : ''}
                </summary>
                <pre>{change.diff}</pre>
              </details>
            ))}
            {input.payload.backend && (
              <small>
                {[
                  input.payload.cwd,
                  input.payload.backend === 'approval-host'
                    ? zh
                      ? '宿主执行 · 无沙箱'
                      : 'Host execution · No sandbox'
                    : input.payload.backend,
                  input.payload.timeoutSeconds && input.payload.timeoutSeconds + 's',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            )}
            {input.payload.policy && input.payload.backend === input.payload.policy.backend ? (
              <PolicyReceipt
                policy={input.payload.policy}
                digest={input.payload.policyDigest}
                imageId={input.payload.imageId}
                zh={zh}
              />
            ) : (
              !deferred && (
                <p className="muted">
                  {input.payload.backend
                    ? approvalBoundary(input.payload.backend, zh)
                    : t('trustedWarning')}
                </p>
              )
            )}
          </>
        ) : null}
        {inspection || deferred ? null : pending ? (
          <>
            <div className="choice-row">
              {input.payload.options?.map((s: string) => (
                <button key={s} onClick={() => setAnswer(s)}>
                  {s}
                </button>
              ))}
            </div>
            <input
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              disabled={sending}
              placeholder={
                input.kind === 'approval'
                  ? zh
                    ? '补充说明或限制（可选）'
                    : 'Notes or constraints (optional)'
                  : t('answer')
              }
            />
            {input.kind === 'approval' && canRememberApproval(input.payload) && (
              <p className="muted">
                {zh
                  ? rememberedApprovalScope(input.payload)
                  : input.payload.backend === 'media-service'
                    ? 'Same media service configuration in this conversation; text, voices, parameters and authorized references may change. No higher per-call estimate; 24 hours, up to 100 calls; revocable.'
                    : 'Exactly matching operation parameters, command, backend and target in this conversation. 24 hours, up to 100 calls; revocable.'}
              </p>
            )}
            <div className="row end">
              {input.kind === 'approval' && (
                <>
                  <button disabled={sending} onClick={() => void respond(false)}>
                    {t('deny')}
                  </button>
                  {input.payload.autoReview?.decision === 'ask' && (
                    <button disabled={sending} onClick={() => void respond(false, true)}>
                      {zh ? '换一种方案' : 'Request alternative'}
                    </button>
                  )}
                </>
              )}
              {input.kind === 'approval' && canRememberApproval(input.payload) && (
                <button disabled={sending} onClick={() => void respond(true, false, true)}>
                  {zh ? '允许并记住此范围' : 'Allow and remember scope'}
                </button>
              )}
              <button className="primary" disabled={sending} onClick={() => void respond(true)}>
                {sending
                  ? zh
                    ? '提交中…'
                    : 'Submitting…'
                  : input.kind === 'approval'
                    ? zh
                      ? '仅本次允许'
                      : 'Allow once'
                    : t('answer')}
              </button>
            </div>
          </>
        ) : (
          <>
            <p>{input.answer}</p>
            {input.payload.rememberedGrantId && (
              <button
                disabled={sending}
                onClick={async () => {
                  setSending(true);
                  try {
                    await api(
                      '/approval-grants/' + input.payload.rememberedGrantId,
                      undefined,
                      'DELETE',
                    );
                    await refresh();
                    notify(zh ? '该范围授权已撤销' : 'Scope revoked');
                  } catch (e) {
                    notify(String(e));
                  } finally {
                    setSending(false);
                  }
                }}
              >
                {zh ? '撤销此范围授权' : 'Revoke scope'}
              </button>
            )}
          </>
        )}
      </div>
    </details>
  );
}
