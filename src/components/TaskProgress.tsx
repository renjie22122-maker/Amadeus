import { useState, useId } from 'react';
import { ChevronUp, ChevronDown, ListChecks, ArrowUpRight } from 'lucide-react';
import type { ConversationDetail, RunView } from '../types';
import {
  automaticallyVerified,
  complete,
  ended,
  historicalTitle,
  previousCheck,
  verification,
} from '../task-board-view';
export function TaskProgress({
  detail,
  run,
  zh,
  onInspect,
}: {
  detail: ConversationDetail;
  run?: RunView;
  zh: boolean;
  onInspect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false),
    panelId = useId();
  const board = detail.taskBoard;
  if (!board?.tasks.length) {
    const previous = detail.previousTaskBoards?.[0];
    if (!previous) return null;
    const roots = (detail.runs || []).filter(
      (r) => !r.parentRunId && r.conversationId === detail.conversation.id,
    );
    const index = roots.findIndex((r) => r.id === previous.id);
    if (index < 0 || !ended(roots[index])) return null;
    const reviewCount = previous.tasks.filter((t) => t.status === 'done' && !complete(t)).length;
    return (
      <div className="task-progress">
        <button
          type="button"
          className="task-progress-toggle"
          onClick={() => onInspect('history-' + previous.id)}
        >
          <ListChecks size={16} />
          <span className="task-progress-current">
            {zh ? `第 ${index + 1} 轮` : `Turn ${index + 1}`} · {historicalTitle(previous, zh)}
          </span>
          <small>
            {previousCheck(previous, zh) ??
              (reviewCount === previous.tasks.length ? (
                zh ? (
                  `全部 ${reviewCount} 项待复核`
                ) : (
                  `All ${reviewCount} need review`
                )
              ) : (
                <>
                  {previous.tasks.filter(complete).length}/{previous.tasks.length}{' '}
                  {zh ? '项已完成' : 'done'}
                </>
              ))}
          </small>
          <ArrowUpRight size={15} />
        </button>
      </div>
    );
  }
  const tasks = board.tasks,
    done = tasks.filter(complete).length;
  const review = tasks.filter((t) => t.status === 'done' && !complete(t)).length;
  const verified = tasks.filter(automaticallyVerified).length;
  const priorCheck = previousCheck(board, zh);
  const paused = !!run && ended(run);
  const active = tasks.find((t) => t.status === 'running'),
    blocked = tasks.filter((t) => t.status === 'blocked');
  const running = tasks.filter((t) => t.status === 'running').length;
  const pending = tasks.filter((t) => t.status === 'pending').length;
  const delivered = new Set(
    detail.events.filter((e) => e.type === 'user.delivered').flatMap((e) => e.data.eventIds || []),
  );
  const queued = detail.events.filter(
    (e) =>
      e.runId === run?.id && e.type === 'user.message' && e.data.steering && !delivered.has(e.id),
  ).length;
  const waiting = detail.inputs.some((i) => i.status === 'pending');
  const label = waiting
    ? zh
      ? '等待你的处理'
      : 'Needs your input'
    : verified > 0 && done === tasks.length
      ? zh
        ? '任务计划已核对'
        : 'Plan checked'
      : run?.termination?.code === 'PLAN_INCOMPLETE'
        ? zh
          ? board.canContinue
            ? '计划未完成 · 可接续'
            : '计划未完成'
          : board.canContinue
            ? 'Plan unfinished · can continue'
            : 'Plan unfinished'
        : run?.status === 'interrupted'
          ? zh
            ? '任务已中断'
            : 'Interrupted'
          : run?.status === 'failed'
            ? zh
              ? '运行失败'
              : 'Run failed'
            : blocked.length
              ? zh
                ? '有任务受阻'
                : 'Tasks blocked'
              : active?.title ||
                (done === tasks.length
                  ? zh
                    ? '任务均已提交'
                    : 'All tasks reported done'
                  : zh
                    ? '任务计划'
                    : 'Task plan');
  const status = (s: string) =>
    ({
      pending: zh ? '待开始' : 'Pending',
      running: paused ? (zh ? '已暂停' : 'Paused') : zh ? '进行中' : 'Working',
      done: zh ? '已提交' : 'Reported done',
      blocked: zh ? '受阻' : 'Blocked',
    })[s] || s;
  return (
    <section
      className="task-progress"
      aria-label={zh ? '任务进度' : 'Task progress'}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          setOpen(false);
          document.getElementById(panelId + '-toggle')?.focus();
        }
      }}
    >
      {open && (
        <div className="task-progress-panel" id={panelId}>
          <header>
            <strong>{zh ? '任务计划' : 'Task plan'}</strong>
            <small>
              {zh ? '版本' : 'Revision'} {board.revision}
            </small>
          </header>
          <p className="muted">
            {zh
              ? '数量按执行记录统计，待核验项计入剩余。数量不代表实际工作量或人工验收。'
              : 'Reported counts exclude outstanding checks. Counts do not measure effort or human acceptance.'}
          </p>
          <ol>
            {tasks.map((task) => {
              const member = detail.teamMembers?.find((m) => m.runId === task.owner);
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
                    onClick={() => {
                      onInspect(task.id);
                      setOpen(false);
                    }}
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
                          ? member?.role === 'lead'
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
      <button
        type="button"
        className="task-progress-toggle"
        id={panelId + '-toggle'}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <ListChecks size={16} />
        <span className="task-progress-current">{label}</span>
        <small>{priorCheck ?? `${done}/${tasks.length} ${zh ? '项已完成' : 'done'}`}</small>
        {open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
      </button>
    </section>
  );
}
