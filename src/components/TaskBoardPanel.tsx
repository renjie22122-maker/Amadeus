import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../api';
import { ChevronDown } from 'lucide-react';
import type { ConversationDetail, TaskBoardView } from '../types';
import { complete, ended, nextTask, verification } from '../task-board-view';

interface Props {
  detail: ConversationDetail;
  language: string;
  onContinue?: (runId: string, revision: number) => Promise<unknown>;
  disabled?: boolean;
}

// Progress shortcuts always refer to the primary plan even if the user was
// looking at history. Select it before finding its (possibly reused) task ID.
export function inspectTaskBoard(id: string) {
  const panel = document.getElementById('conversation-task-board');
  if (!(panel instanceof HTMLDetailsElement)) return;
  flushSync(() => panel.dispatchEvent(new Event('show-primary-plan')));
  panel.open = true;
  const row = document.getElementById('plan-task-' + id);
  if (!row || !panel.contains(row)) return;
  if (row instanceof HTMLDetailsElement) row.open = true;
  const target = row.querySelector('summary') ?? row;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.focus({ preventScroll: true });
}

interface BoardPage {
  previousTaskBoards: TaskBoardView[];
  nextTaskBoardCursor: string | null;
}
export function TaskBoardPanel(props: Props) {
  const { detail } = props;
  const primary = detail.taskBoard?.tasks.length
    ? detail.taskBoard
    : detail.previousTaskBoards?.[0];
  if (!primary) return null;
  const latest = detail.runs?.findLast(
    (r) => r.conversationId === detail.conversation.id && !r.parentRunId,
  );
  return (
    <BoardViewer
      key={JSON.stringify([
        detail.conversation.id,
        latest?.id,
        primary.id,
        detail.nextTaskBoardCursor,
      ])}
      {...props}
      primary={primary}
    />
  );
}

function BoardViewer({
  detail,
  language,
  onContinue,
  disabled,
  primary,
}: Props & { primary: TaskBoardView }) {
  const [chosen, setChosen] = useState(primary.id);
  const [page, setPage] = useState<BoardPage>({
    previousTaskBoards: [],
    nextTaskBoardCursor: detail.nextTaskBoardCursor ?? null,
  });
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState('');
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const el = panel.current;
    const activate = () => setChosen(primary.id);
    el?.addEventListener('show-primary-plan', activate);
    return () => el?.removeEventListener('show-primary-plan', activate);
  }, [primary.id]);
  const [submitting, setSubmitting] = useState('');
  const locked = useRef(false);
  const [error, setError] = useState<{ id: string; message: string }>();
  const [sent, setSent] = useState('');
  const zh = language === 'zh';
  const { conversation, runs = [], taskBoard, previousTaskBoards = [] } = detail;
  const roots = runs.filter((r) => !r.parentRunId && r.conversationId === conversation.id);
  const idle = runs.every(ended) && !detail.inputs.some((i) => i.status === 'pending');
  const turns = new Map(roots.map((r, i) => [r.id, i]));
  const plans = new Map<string, TaskBoardView>([[primary.id, primary]]);
  for (const old of [...previousTaskBoards, ...page.previousTaskBoards]) {
    const turn = turns.get(old.id);
    if (turn !== undefined && ended(roots[turn]) && !plans.has(old.id)) plans.set(old.id, old);
  }
  const board = plans.get(chosen) ?? primary;
  const more = page.nextTaskBoardCursor;
  const others = plans.size - 1;
  async function loadMore() {
    if (!more || loading) return;
    setLoading(true);
    setPageError('');
    try {
      const result = await api<BoardPage>(
        '/conversations/' +
          encodeURIComponent(conversation.id) +
          '/task-boards?beforeRunId=' +
          encodeURIComponent(more),
      );
      setPage({
        previousTaskBoards: [...page.previousTaskBoards, ...result.previousTaskBoards],
        nextTaskBoardCursor: result.nextTaskBoardCursor,
      });
    } catch (err) {
      setPageError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }
  const historical = board !== taskBoard;
  const index = roots.findIndex((r) => r.id === board.id);
  const source = roots[index];
  const inherited = board.continuation;
  const prior = inherited ? roots.findIndex((r) => r.id === inherited.sourceRunId) : -1;
  if (historical && (!source || !ended(source))) return null;
  const { tasks } = board;
  const done = tasks.filter(complete).length;
  const reviews = tasks.filter((t) => t.status === 'done' && !complete(t)).length;
  const blocked = tasks.filter((t) => t.status === 'blocked').length;
  const remaining = tasks.length - done;
  const next = remaining ? nextTask(tasks) : undefined;
  const canContinue = source && ended(source) && !!remaining && !!board.canContinue && !!onContinue;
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
    <details className="team-panel task-board" id="conversation-task-board" ref={panel}>
      <summary id={!taskBoard?.tasks.length ? 'plan-task-history-' + primary.id : undefined}>
        <span className="task-board-label">
          <strong>{title}</strong>
          {source && <span>{zh ? `第 ${index + 1} 轮` : `Turn ${index + 1}`}</span>}
          {others > 0 && (
            <span className="task-board-count">
              {zh ? '另有 ' : 'Other plans '}
              {others}
              {more ? '+' : ''}
              {zh ? ' 个计划' : ''}
            </span>
          )}
          {source?.status === 'interrupted' && <span>{zh ? '已中断' : 'Interrupted'}</span>}
          {source?.status === 'failed' && <span>{zh ? '运行失败' : 'Run failed'}</span>}
          {reviews === tasks.length ? (
            <span>{zh ? `全部 ${reviews} 项待复核` : `All ${reviews} need review`}</span>
          ) : (
            <span>
              {zh ? '已完成' : 'Done'} {done}/{tasks.length}
            </span>
          )}
          {reviews > 0 && reviews !== tasks.length && (
            <span>
              {zh ? '待复核' : 'Needs review'} {reviews}
            </span>
          )}
          {!!remaining && reviews !== remaining && (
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
            {next.status === 'done'
              ? zh
                ? '优先核对'
                : 'Check next'
              : zh
                ? '可优先处理'
                : 'Suggested next'}{' '}
            · {next.title}
          </span>
        )}
      </summary>
      {(others > 0 || more) && (
        <div className="task-board-switch">
          <label>
            <span>{zh ? '查看计划' : 'View plan'}</span>
            <select
              className="task-board-picker"
              value={board.id}
              disabled={!!submitting}
              onChange={(e) => {
                setChosen(e.target.value);
                setError(undefined);
              }}
            >
              {Array.from(plans.values(), (p) => {
                const turn = turns.get(p.id);
                const prefix =
                  p.id === primary.id
                    ? p === taskBoard
                      ? zh
                        ? '当前'
                        : 'Current'
                      : zh
                        ? '最近'
                        : 'Latest'
                    : zh
                      ? '历史'
                      : 'Earlier';
                const name = p.tasks[0]?.title || '';
                return (
                  <option key={p.id} value={p.id}>
                    {prefix}
                    {turn === undefined
                      ? ''
                      : zh
                        ? ' · 第 ' + (turn + 1) + ' 轮'
                        : ' · Turn ' + (turn + 1)}{' '}
                    · {name.length > 48 ? name.slice(0, 48) + '…' : name}
                  </option>
                );
              })}
            </select>
          </label>
          {more && (
            <button type="button" onClick={loadMore} disabled={loading}>
              {loading ? (zh ? '加载中…' : 'Loading…') : zh ? '加载更早计划' : 'Load earlier plans'}
            </button>
          )}
          {pageError && (
            <span className="danger" role="alert">
              {pageError}
            </span>
          )}
        </div>
      )}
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
        <details
          className="task-board-row"
          key={JSON.stringify([board.id, task.id])}
          id={historical ? undefined : 'plan-task-' + task.id}
          tabIndex={-1}
        >
          <summary>
            <ChevronDown size={15} aria-hidden />
            <strong>{task.title}</strong>{' '}
            <span className="pill">
              {task.status === 'done' && !complete(task)
                ? zh
                  ? '待复核'
                  : 'Needs review'
                : states[task.status] || task.status}
            </span>
          </summary>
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
        </details>
      ))}
    </details>
  );
}
