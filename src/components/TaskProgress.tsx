import { useEffect, useRef, useState, useId } from 'react';
import { ChevronUp, ChevronDown, ListChecks, ArrowUpRight } from 'lucide-react';
import type { ConversationDetail, RunView, TaskBoardView } from '../types';
import {
  automaticallyVerified,
  complete,
  ended,
  historicalTitle,
  type PlanTarget,
  previousCheck,
  primaryPlan,
  scopeSummary,
  verification,
} from '../task-board-view';

interface Props {
  detail: ConversationDetail;
  run?: RunView;
  zh: boolean;
  onInspect: (target: PlanTarget) => void;
}

function queuedMessages(detail: ConversationDetail, run?: RunView) {
  const delivered = new Set(
    detail.events.filter((e) => e.type === 'user.delivered').flatMap((e) => e.data.eventIds || []),
  );
  return detail.events.filter(
    (e) =>
      e.runId === run?.id && e.type === 'user.message' && e.data.steering && !delivered.has(e.id),
  ).length;
}

export function TaskProgress(props: Props) {
  const { detail } = props;
  const board = primaryPlan(detail);
  if (!board) return null;
  let historyTurn: number | undefined;
  if (board !== detail.taskBoard) {
    const roots = (detail.runs || []).filter(
      (r) => !r.parentRunId && r.conversationId === detail.conversation.id,
    );
    const index = roots.findIndex((r) => r.id === board.id);
    if (index < 0 || !ended(roots[index])) return null;
    historyTurn = index + 1;
  }
  return <PlanPreview key={board.id} {...props} board={board} historyTurn={historyTurn} />;
}

function PlanPreview({
  detail,
  run,
  board,
  historyTurn,
  zh,
  onInspect,
}: Props & { board: TaskBoardView; historyTurn?: number }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const preview = useRef<HTMLElement>(null);
  const historical = historyTurn !== undefined;
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !preview.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  function inspect(taskId?: string) {
    onInspect({ boardId: board.id, taskId });
    setOpen(false);
  }
  const tasks = board.tasks,
    done = tasks.filter(complete).length;
  const review = tasks.filter((t) => t.status === 'done' && !complete(t)).length;
  const verified = tasks.filter(automaticallyVerified).length;
  const priorCheck = previousCheck(board, zh);
  const historyOnly = !tasks.length;
  const paused = historical || (!!run && ended(run));
  const active = tasks.find((t) => t.status === 'running'),
    blocked = tasks.filter((t) => t.status === 'blocked');
  const running = tasks.filter((t) => t.status === 'running').length;
  const pending = tasks.filter((t) => t.status === 'pending').length;
  const historyLabel = historical
    ? (zh ? `第 ${historyTurn} 轮` : `Turn ${historyTurn}`) + ' · ' + historicalTitle(board, zh)
    : undefined;
  const liveWithoutPlan = historical && !!run && !ended(run);
  function previewLabel() {
    if (liveWithoutPlan) return zh ? '本轮暂无任务板' : 'No plan this turn';
    if (historyLabel) return historyLabel;
    if (historyOnly) return zh ? '计划变更' : 'Plan changes';
    if (detail.inputs.some((i) => i.status === 'pending'))
      return zh ? '等待你的处理' : 'Needs your input';
    if (verified > 0 && done === tasks.length) return zh ? '任务计划已核对' : 'Plan checked';
    if (run?.termination?.code === 'PLAN_INCOMPLETE') {
      if (board.canContinue) return zh ? '计划未完成 · 可接续' : 'Plan unfinished · can continue';
      return zh ? '计划未完成' : 'Plan unfinished';
    }
    if (run?.status === 'interrupted') return zh ? '任务已中断' : 'Interrupted';
    if (run?.status === 'failed') return zh ? '运行失败' : 'Run failed';
    if (blocked.length) return zh ? '有任务受阻' : 'Tasks blocked';
    if (active?.title) return active.title;
    if (done === tasks.length) return zh ? '任务均已提交' : 'All tasks reported done';
    return zh ? '任务计划' : 'Task plan';
  }
  const queued = historical ? 0 : queuedMessages(detail, run);
  const status = (s: string) =>
    ({
      pending: zh ? '待开始' : 'Pending',
      running: paused ? (zh ? '已暂停' : 'Paused') : zh ? '进行中' : 'Working',
      done: zh ? '已提交' : 'Reported done',
      blocked: zh ? '受阻' : 'Blocked',
    })[s] || s;
  const summary =
    (historyOnly ? scopeSummary(board, zh) : priorCheck) ??
    (historical && review === tasks.length
      ? zh
        ? `全部 ${review} 项待复核`
        : `All ${review} need review`
      : `${done}/${tasks.length} ${zh ? '项已完成' : 'done'}`);
  return (
    <section
      ref={preview}
      className="task-progress"
      aria-label={zh ? '任务进度' : 'Task progress'}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.stopPropagation();
          setOpen(false);
          document.getElementById(panelId + '-toggle')?.focus();
        }
      }}
    >
      {!historical && !historyOnly && (
        <div className="task-progress-counts" role="status" aria-live="polite">
          {(!priorCheck || !!done) && (
            <span>
              {zh ? '已完成' : 'Done'} {done}
            </span>
          )}
          {verified > 0 && (
            <span>
              {zh ? '其中自动核验' : 'Auto-verified'} {verified}
            </span>
          )}
          <span>
            {status('running')} {running}
          </span>
          <span>
            {zh ? '待开始' : 'Pending'} {pending}
          </span>
          {blocked.length > 0 && (
            <span>
              {zh ? '受阻' : 'Blocked'} {blocked.length}
            </span>
          )}
          {review > 0 && (
            <span>
              {zh ? '待复核' : 'Needs review'} {review}
            </span>
          )}
          {queued > 0 && (
            <span>
              {zh ? '新消息待接收' : 'New messages queued'} {queued}
            </span>
          )}
        </div>
      )}
      <button
        type="button"
        className="task-progress-toggle"
        id={panelId + '-toggle'}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <ListChecks size={16} />
        <span className="task-progress-current">{previewLabel()}</span>
        <small title={summary}>
          {liveWithoutPlan && !historyOnly
            ? zh
              ? `预览第 ${historyTurn} 轮 · ${tasks.length} 项`
              : `Preview turn ${historyTurn} · ${tasks.length} tasks`
            : summary}
        </small>
        {open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
      </button>
      {open && (
        <div className="task-progress-panel" id={panelId}>
          <header>
            <strong>{historical ? historyLabel : zh ? '任务计划' : 'Task plan'}</strong>
            <small>
              {zh ? '版本' : 'Revision'} {board.revision}
            </small>
            <button type="button" className="task-progress-details" onClick={() => inspect()}>
              {zh ? '查看完整计划' : 'View full plan'} <ArrowUpRight size={14} />
            </button>
          </header>
          {(historical || historyOnly) && <p className="muted">{summary}</p>}
          <p className="muted">
            {historyOnly
              ? zh
                ? '本计划已无活动任务。可查看完整计划了解变更原因。'
                : 'No active tasks remain. View the full plan for the reasons.'
              : zh
                ? '数量按执行记录统计，待核验项计入剩余。数量不代表实际工作量或人工验收。'
                : 'Reported counts exclude outstanding checks. Counts do not measure effort or human acceptance.'}
          </p>
          <ol>
            {tasks.map((task) => {
              const member = historical
                ? undefined
                : detail.teamMembers?.find((m) => m.runId === task.owner);
              const deps = task.dependsOn.filter(
                (id) => !tasks.some((t) => t.id === id && complete(t)),
              );
              const needsReview = task.status === 'done' && !complete(task);
              const recheck = task.autoReview?.recheck;
              return (
                <li key={task.id}>
                  <button
                    type="button"
                    className="task-progress-item"
                    onClick={() => inspect(task.id)}
                  >
                    <span
                      className={
                        'task-progress-dot ' +
                        (needsReview || (paused && task.status === 'running')
                          ? 'pending'
                          : task.status)
                      }
                    />
                    <span className="task-progress-copy">
                      <strong>{task.title}</strong>
                      <small>
                        {automaticallyVerified(task)
                          ? zh
                            ? '已完成'
                            : 'Done'
                          : needsReview
                            ? zh
                              ? '待复核'
                              : 'Needs review'
                            : status(task.status)}{' '}
                        ·{' '}
                        {task.owner
                          ? task.owner === board.id || member?.role === 'lead'
                            ? zh
                              ? '主 Agent'
                              : 'Lead'
                            : (zh ? '成员 ' : 'Worker ') + task.owner.slice(-6)
                          : zh
                            ? '待分配'
                            : 'Unassigned'}
                        {member?.status === 'waiting_approval'
                          ? zh
                            ? ' · 等待授权'
                            : ' · Awaiting approval'
                          : member?.status === 'waiting_user'
                            ? zh
                              ? ' · 等待回答'
                              : ' · Awaiting answer'
                            : ''}
                      </small>
                      {!!deps.length && (
                        <small>
                          {zh ? '等待依赖：' : 'Waiting for: '}
                          {deps.map((id) => tasks.find((t) => t.id === id)?.title || id).join(', ')}
                        </small>
                      )}
                      {(task.status === 'done' || task.autoReview) && (
                        <small>{verification(task, zh)}</small>
                      )}
                      {recheck && recheck.state !== 'passed' && recheck.reason && (
                        <small>{recheck.reason}</small>
                      )}
                      {task.status === 'blocked' && task.note && <small>{task.note}</small>}
                    </span>
                    <ArrowUpRight size={14} />
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
