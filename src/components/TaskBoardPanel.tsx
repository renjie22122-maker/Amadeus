import { useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ConversationDetail } from '../types';
import { complete, ended, nextTask, verification } from '../task-board-view';

interface Props {
  detail: ConversationDetail;
  language: string;
  onContinue?: (runId: string, revision: number) => Promise<unknown>;
  disabled?: boolean;
}

export function TaskBoardPanel({ detail, language, onContinue, disabled }: Props) {
  const [submitting, setSubmitting] = useState('');
  const locked = useRef(false);
  const [error, setError] = useState<{ id: string; message: string }>();
  const [sent, setSent] = useState('');
  const zh = language === 'zh';
  const { conversation, runs = [], taskBoard, previousTaskBoards = [] } = detail;
  const roots = runs.filter((r) => !r.parentRunId && r.conversationId === conversation.id);
  const idle = runs.every(ended) && !detail.inputs.some((i) => i.status === 'pending');
  const boards = taskBoard?.tasks.length
    ? [taskBoard, ...previousTaskBoards.filter((b) => b.id !== taskBoard.id)]
    : previousTaskBoards;
  if (!boards.length) return null;
  return (
    <>
      {boards.map((board) => {
        const historical = board !== taskBoard;
        const index = roots.findIndex((r) => r.id === board.id);
        const source = roots[index];
        const inherited = board.continuation;
        const prior = inherited ? roots.findIndex((r) => r.id === inherited.sourceRunId) : -1;
        if (historical && (!source || !ended(source))) return null;
        const { tasks } = board;
        const done = tasks.filter(complete).length;
        const blocked = tasks.filter((t) => t.status === 'blocked').length;
        const remaining = tasks.length - done;
        const next = remaining ? nextTask(tasks) : undefined;
        const canContinue =
          source && ended(source) && !!remaining && !!board.canContinue && !!onContinue;
        const states: Record<string, string> = {
          done: zh ? '已提交' : 'Reported done',
          pending: zh ? '待开始' : 'Pending',
          blocked: zh ? '受阻' : 'Blocked',
          running: source && ended(source) ? (zh ? '已暂停' : 'Paused') : zh ? '进行中' : 'Running',
        };
        const title = historical
          ? zh
            ? '此前未完成计划'
            : 'Earlier unfinished plan'
          : zh
            ? '任务计划'
            : 'Task plan';
        return (
          <details className="team-panel task-board" key={board.id}>
            <summary
              id={
                historical && !taskBoard?.tasks.length ? 'plan-task-history-' + board.id : undefined
              }
            >
              <span className="task-board-label">
                <strong>{title}</strong>
                {source && <span>{zh ? `第 ${index + 1} 轮` : `Turn ${index + 1}`}</span>}
                {source?.status === 'interrupted' && <span>{zh ? '已中断' : 'Interrupted'}</span>}
                {source?.status === 'failed' && <span>{zh ? '运行失败' : 'Run failed'}</span>}
                <span>
                  {zh ? '已完成' : 'Done'} {done}/{tasks.length}
                </span>
                {!!remaining && (
                  <span>
                    {zh ? '剩余' : 'Remaining'} {remaining}
                  </span>
                )}
                {!!blocked && (
                  <span>
                    {zh ? '受阻' : 'Blocked'} {blocked}
                  </span>
                )}
                {error?.id === board.id && (
                  <span className="danger">{zh ? '接续失败' : 'Could not continue'}</span>
                )}
                <ChevronDown size={16} aria-hidden />
              </span>
              {prior >= 0 && prior < index && (
                <span className="task-board-next">
                  {zh ? `接续自第 ${prior + 1} 轮` : `Continued from turn ${prior + 1}`}
                  {!!inherited?.reportedDone &&
                    (zh
                      ? ` · 此前已提交 ${inherited.reportedDone} 项，本轮单独核验`
                      : ` · ${inherited.reportedDone} previously reported, checked separately this turn`)}
                </span>
              )}
              {next && (
                <span className="task-board-next">
                  {zh ? '可优先处理' : 'Suggested next'} · {next.title}
                </span>
              )}
            </summary>
            <small>
              {zh ? '版本' : 'Revision'} {board.revision} ·{' '}
              {zh
                ? '按执行记录统计，待核验项计入剩余。数量不代表实际工作量或人工验收。'
                : 'Reported counts exclude outstanding checks. Counts do not measure effort or human acceptance.'}
            </small>
            {canContinue && (
              <div className="task-board-action">
                <button
                  type="button"
                  disabled={
                    !!disabled ||
                    !idle ||
                    !!submitting ||
                    sent === board.id ||
                    !!detail.unknownEffects.length
                  }
                  onClick={async () => {
                    if (locked.current) return;
                    locked.current = true;
                    setError(undefined);
                    setSubmitting(board.id);
                    try {
                      await onContinue(board.id, board.revision);
                      setSent(board.id);
                    } catch (err) {
                      setError({
                        id: board.id,
                        message: err instanceof Error ? err.message : String(err),
                      });
                    } finally {
                      locked.current = false;
                      setSubmitting('');
                    }
                  }}
                >
                  {sent === board.id
                    ? zh
                      ? '已接续'
                      : 'Continued'
                    : submitting === board.id
                      ? zh
                        ? '正在接续…'
                        : 'Continuing…'
                      : zh
                        ? '接续此计划'
                        : 'Continue this plan'}
                </button>
                <small>
                  {detail.unknownEffects.length
                    ? zh
                      ? '请先核对未确认的操作结果。'
                      : 'Resolve pending operation outcomes first.'
                    : !idle
                      ? zh
                        ? '当前轮结束后可接续。'
                        : 'Available after the current run ends.'
                      : zh
                        ? '在新一轮继续，沿用当前权限。不会重放旧命令。'
                        : 'Starts a new turn with current permissions. Past commands are not replayed.'}
                </small>
                {error?.id === board.id && (
                  <span className="danger" role="alert">
                    {error.message}{' '}
                    {zh ? '请核对最新状态后重试。' : 'Check the latest state before retrying.'}
                  </span>
                )}
              </div>
            )}
            {tasks.map((task) => (
              <div
                className="task-board-row"
                key={task.id}
                id={historical ? undefined : 'plan-task-' + task.id}
                tabIndex={-1}
              >
                <strong>{task.title}</strong>{' '}
                <span className="pill">
                  {task.status === 'done' && !complete(task)
                    ? zh
                      ? '待复核'
                      : 'Needs review'
                    : states[task.status] || task.status}
                </span>
                <p>{task.acceptance}</p>
                {task.note && <p>{task.note}</p>}
                <small>
                  {task.id} · {verification(task, zh)}
                  {task.owner && ` · ${zh ? '执行者' : 'Owner'} ${task.owner}`}
                </small>
                {!!task.dependsOn.length && (
                  <small>
                    {zh ? '依赖' : 'Dependencies'} · {task.dependsOn.join(', ')}
                  </small>
                )}
                {!!task.evidence.length && (
                  <small>
                    {zh ? '证据事件' : 'Evidence events'} · {task.evidence.join(', ')}
                  </small>
                )}
              </div>
            ))}
          </details>
        );
      })}
    </>
  );
}
