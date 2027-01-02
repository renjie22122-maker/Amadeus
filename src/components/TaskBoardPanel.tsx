import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../api';
import { ChevronDown } from 'lucide-react';
import type { ConversationDetail, TaskBoardView } from '../types';
import {
  automaticallyVerified,
  complete,
  ended,
  historicalTitle,
  nextTask,
  type PlanTarget,
  previousCheck,
  primaryPlan,
  reviewLabel,
  scopeSummary,
  verification,
} from '../task-board-view';

interface Props {
  detail: ConversationDetail;
  language: string;
  onContinue?: (runId: string, revision: number) => Promise<unknown>;
  onRecheck?: (
    runId: string,
    automatic: boolean,
    revision: number,
    supplement?: boolean,
  ) => Promise<unknown>;
  onModelReviewChange?: (
    runId: string,
    enabled: boolean,
    revision: number,
    shareProjectChecks?: boolean,
  ) => Promise<unknown>;
  disabled?: boolean;
}

// Only explicit detail links navigate. Ignore a stale preview if a new plan arrived.
export function inspectTaskBoard({ boardId, taskId }: PlanTarget) {
  const panel = document.getElementById('conversation-task-board');
  if (!(panel instanceof HTMLDetailsElement) || panel.dataset.primaryBoard !== boardId) return;
  flushSync(() => panel.dispatchEvent(new Event('show-primary-plan')));
  if (panel.dataset.boardId !== boardId) return;
  const row =
    taskId === undefined
      ? panel
      : Array.from(panel.querySelectorAll<HTMLDetailsElement>(':scope > .task-board-row')).find(
          (item) => item.dataset.taskId === taskId,
        );
  if (!row) return;
  panel.open = true;
  row.open = true;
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
  const primary = primaryPlan(detail);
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
  onRecheck,
  onModelReviewChange,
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
  const [checking, setChecking] = useState('');
  const [reviewError, setReviewError] = useState<{ id: string; message: string }>();
  const checked = useRef(new Set<string>());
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
      setPage((previous) => ({
        previousTaskBoards: [...previous.previousTaskBoards, ...result.previousTaskBoards],
        nextTaskBoardCursor: result.nextTaskBoardCursor,
      }));
    } catch (err) {
      setPageError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }
  const historical = board !== taskBoard;
  const index = roots.findIndex((r) => r.id === board.id);
  const source = roots[index];
  const historyOnly = !board.tasks.length;
  const reviewable = !historyOnly && source && ended(source) && !!onRecheck;
  const canRecheck = !!(reviewable && board.canRecheck);
  const canSupplement = !!(reviewable && board.canSupplement);
  const review = useCallback(async (id: string, submit: () => Promise<unknown>) => {
    if (locked.current) return;
    locked.current = true;
    checked.current.add(id);
    setChecking(id);
    setReviewError(undefined);
    try {
      const result = await submit();
      // The parent refreshes the first page. Older pages live in this viewer.
      if (result && typeof result === 'object' && 'board' in result) {
        const fresh = result.board as TaskBoardView | undefined;
        if (fresh?.id === id && Array.isArray(fresh.tasks))
          setPage((previous) => ({
            ...previous,
            previousTaskBoards: previous.previousTaskBoards.map((old) => {
              if (old.id === id && old.revision <= fresh.revision) return fresh;
              if (old.modelReviewEnabled !== undefined && fresh.modelReviewEnabled !== undefined)
                return {
                  ...old,
                  modelReviewEnabled: fresh.modelReviewEnabled,
                  shareProjectChecks: fresh.shareProjectChecks,
                };
              return old;
            }),
          }));
      }
    } catch (err) {
      setReviewError({ id, message: err instanceof Error ? err.message : String(err) });
    } finally {
      locked.current = false;
      setChecking('');
    }
  }, []);
  // Changing callbacks, live snapshots and the check's own response are not new requests.
  useEffect(() => {
    if (
      !onRecheck ||
      !canRecheck ||
      !idle ||
      disabled ||
      checking ||
      submitting ||
      checked.current.has(board.id)
    )
      return;
    void review(board.id, () => onRecheck(board.id, true, board.revision));
  }, [
    board.id,
    board.revision,
    canRecheck,
    idle,
    disabled,
    checking,
    submitting,
    onRecheck,
    review,
  ]);
  const inherited = board.continuation;
  const prior = inherited ? roots.findIndex((r) => r.id === inherited.sourceRunId) : -1;
  if (historical && (!source || !ended(source))) return null;
  const { tasks } = board;
  const done = tasks.filter(complete).length;
  const priorCheck = previousCheck(board, zh);
  const verified = tasks.filter(automaticallyVerified).length;
  const modelState =
    board.modelReviewState &&
    {
      pending: zh ? '模型复核中…' : 'Model review in progress…',
      complete: zh ? '模型复核结束' : 'Model review finished',
      failed: zh ? '模型复核失败' : 'Model review failed',
      limited: zh ? '模型复核达到频率或预算上限' : 'Model review rate or budget limit reached',
    }[board.modelReviewState];
  const reviews = tasks.filter((t) => t.status === 'done' && !complete(t)).length;
  const blocked = tasks.filter((t) => t.status === 'blocked').length;
  const remaining = tasks.length - done;
  const next = remaining ? nextTask(tasks) : undefined;
  const canContinue = source && ended(source) && !!remaining && !!board.canContinue && !!onContinue;
  const preferenceDisabled =
    !!disabled || !idle || !onModelReviewChange || !!checking || !!submitting;
  function updateReview(enabled: boolean, shareProjectChecks?: boolean) {
    if (!onModelReviewChange || preferenceDisabled) return;
    void review(board.id, async () => {
      const result = await (shareProjectChecks === undefined
        ? onModelReviewChange(board.id, enabled, board.revision)
        : onModelReviewChange(board.id, enabled, board.revision, shareProjectChecks));
      // The setting affects the whole conversation, including paginated plans.
      // Refresh another plan only when selected, never in a background loop.
      if (result && typeof result === 'object' && 'board' in result)
        checked.current = new Set([board.id]);
      return result;
    });
  }
  const states: Record<string, string> = {
    done: zh ? '已提交' : 'Reported done',
    pending: zh ? '待开始' : 'Pending',
    blocked: zh ? '受阻' : 'Blocked',
    running: source && ended(source) ? (zh ? '已暂停' : 'Paused') : zh ? '进行中' : 'Running',
  };
  const title = historical ? historicalTitle(board, zh) : zh ? '任务计划' : 'Task plan';
  return (
    <details
      className="team-panel task-board"
      id="conversation-task-board"
      data-primary-board={primary.id}
      data-board-id={board.id}
      ref={panel}
      aria-busy={checking === board.id}
    >
      <summary>
        <span className="task-board-label">
          <strong>{title}</strong>
          {checking === board.id && <span role="status">{zh ? '核对中…' : 'Checking…'}</span>}
          {source && <span>{zh ? `第 ${index + 1} 轮` : `Turn ${index + 1}`}</span>}
          {others > 0 && (
            <span className="task-board-count">
              {zh ? '另有 ' : 'Other plans '}
              {others}
              {more ? '+' : ''}
              {zh ? ' 个计划' : ''}
            </span>
          )}
          {source?.status === 'interrupted' && <span>{zh ? '原轮已中断' : 'Run interrupted'}</span>}
          {source?.status === 'failed' && <span>{zh ? '原轮运行失败' : 'Run failed'}</span>}
          {priorCheck && <span role="status">{priorCheck}</span>}
          {historyOnly ? (
            <span>{scopeSummary(board, zh)}</span>
          ) : priorCheck && !done ? null : reviews === tasks.length ? (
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
          {verified > 0 && (
            <span className="task-board-verified" role="status">
              {zh ? '其中自动核验' : 'Auto-verified'} {verified}
            </span>
          )}
          {!priorCheck && !!remaining && reviews !== remaining && (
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
            {next.status === 'done' || next.autoReview?.recheck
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
                const name = p.tasks[0]?.title || scopeSummary(p, zh) || '';
                return (
                  <option key={p.id} value={p.id}>
                    {prefix}
                    {turn === undefined
                      ? ''
                      : zh
                        ? ' · 第 ' + (turn + 1) + ' 轮'
                        : ' · Turn ' + (turn + 1)}
                    {p.tasks.some(automaticallyVerified) &&
                      p.tasks.every(complete) &&
                      (zh ? ' · 已核对' : ' · Checked')}{' '}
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
        {historyOnly
          ? zh
            ? '本计划已无活动任务，仅保留变更记录。'
            : 'No active tasks remain. Only the change history is shown.'
          : zh
            ? '按执行记录统计，待核验项计入剩余。数量不代表实际工作量或人工验收。'
            : 'Reported counts exclude outstanding checks. Counts do not measure effort or human acceptance.'}
      </small>
      <ScopeHistory key={board.id} board={board} zh={zh} />
      {(canRecheck ||
        canSupplement ||
        (!historyOnly && board.modelReviewEnabled !== undefined) ||
        tasks.some((task) => task.autoReview)) && (
        <div className="task-board-review">
          {canRecheck && onRecheck && (
            <button
              type="button"
              disabled={!!disabled || !idle || !!submitting || !!checking}
              onClick={() =>
                void review(board.id, () => onRecheck(board.id, false, board.revision))
              }
            >
              {checking === board.id
                ? zh
                  ? '核对中…'
                  : 'Checking…'
                : zh
                  ? '只读复查'
                  : 'Recheck evidence'}
            </button>
          )}
          <small>
            {zh
              ? '对照执行记录核验当前产物，大文件会分段读取。核验通过后自动更新进度，不重跑旧命令。'
              : 'Checks current files against execution records and reads large files in chunks. Verified tasks update automatically without rerunning past commands.'}
          </small>
          {board.modelReviewEnabled !== undefined && (
            <div className="task-board-model">
              <label>
                <input
                  type="checkbox"
                  checked={board.modelReviewEnabled}
                  disabled={preferenceDisabled}
                  aria-describedby="task-board-model-notice"
                  onChange={(e) => {
                    const enabled = e.currentTarget.checked;
                    updateReview(enabled, !enabled && board.shareProjectChecks ? false : undefined);
                  }}
                />
                {zh
                  ? '自动用会话模型复核存疑项'
                  : 'Automatically review uncertain items with the conversation model'}
              </label>
              <small id="task-board-model-notice">
                {zh
                  ? '开启后，会将验收条件、相关后续记录和产物片段发给当前会话模型。24 小时内最多自动复核 6 次，可能产生费用。单凭模型建议不会标记完成。'
                  : 'Sends acceptance criteria, relevant later records and output excerpts to this conversation’s model for up to 6 automatic checks per 24 hours. Charges may apply. Model advice alone cannot mark work complete.'}
              </small>
              {board.modelReviewEnabled && board.shareProjectChecks !== undefined && (
                <div className="task-board-sharing">
                  <label>
                    <input
                      type="checkbox"
                      checked={board.shareProjectChecks}
                      disabled={preferenceDisabled}
                      aria-describedby="task-board-sharing-notice"
                      onChange={(e) => updateReview(true, e.currentTarget.checked)}
                    />
                    {zh
                      ? '与同项目对话共享检查回执'
                      : 'Share check receipts across project conversations'}
                  </label>
                  <small id="task-board-sharing-notice">
                    {zh
                      ? '仅当两个对话属于同一项目、使用相同模型且双方都开启共享时，才能互用脱敏检查回执。不会共享聊天内容。关闭模型复核会同时关闭共享。'
                      : 'Both conversations must use the same project and model and opt in. Only redacted check receipts are shared. Chat messages stay private. Turning off model review also turns off sharing.'}
                  </small>
                </div>
              )}
              {modelState && <small role="status">{modelState}</small>}
            </div>
          )}
          {canSupplement && onRecheck && (
            <div className="task-board-supplement">
              <button
                type="button"
                className="team-secondary"
                disabled={!!disabled || !idle || !!submitting || !!checking}
                aria-describedby="task-board-supplement-notice"
                onClick={() =>
                  void review(board.id, () => onRecheck(board.id, false, board.revision, true))
                }
              >
                {zh ? '补充核验一次 · 可能计费' : 'Run one extra check · Charges may apply'}
              </button>
              <small id="task-board-supplement-notice">
                {zh
                  ? '仅在点击后额外调用当前会话模型，单独计费。每块任务板 24 小时内限 1 次，不占用自动复核额度。'
                  : 'Only a click calls the current model for an extra, separately billed check. Each board allows one per 24 hours, separate from the automatic review quota.'}
              </small>
            </div>
          )}
          {reviewError?.id === board.id && (
            <span className="danger" role="alert">
              {zh ? '核对失败' : 'Check failed'} · {reviewError.message}
            </span>
          )}
        </div>
      )}
      {canContinue && (
        <div className="task-board-action">
          <button
            type="button"
            disabled={
              !!disabled ||
              !idle ||
              !!checking ||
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
          data-task-id={task.id}
          key={JSON.stringify([board.id, task.id])}
          id={historical ? undefined : 'plan-task-' + task.id}
          tabIndex={-1}
        >
          <summary>
            <ChevronDown size={15} aria-hidden />
            <strong>{task.title}</strong>{' '}
            <span className={automaticallyVerified(task) ? 'pill task-board-verified' : 'pill'}>
              {automaticallyVerified(task) || task.autoReview?.recheck
                ? reviewLabel(task, zh)
                : task.status === 'done' && !complete(task)
                  ? zh
                    ? '待复核'
                    : 'Needs review'
                  : states[task.status] || task.status}
            </span>
          </summary>
          {task.autoReview?.recheck && <ReviewEvidence task={task} turns={turns} zh={zh} />}
          <p>{task.acceptance}</p>
          {task.note && <p>{task.note}</p>}
          <small>
            {task.id} · {verification(task, zh)}
            {task.owner && ` · ${zh ? '执行者' : 'Owner'} ${task.owner}`}
          </small>
          {task.autoReview && !task.autoReview.recheck && (
            <ReviewEvidence task={task} turns={turns} zh={zh} />
          )}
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

function ScopeHistory({ board, zh }: { board: TaskBoardView; zh: boolean }) {
  const changes = board.superseded;
  if (!changes?.length) return null;
  const groups = new Map<string, typeof changes>();
  for (const change of changes) {
    const { revision, userEventId, reason, replacementIds } = change;
    const key = JSON.stringify([revision, userEventId, reason, replacementIds]);
    const group = groups.get(key);
    if (group) group.push(change);
    else groups.set(key, [change]);
  }
  const names = new Map(
    [...changes.map((c) => c.task), ...board.tasks].map((t) => [t.id, t.title]),
  );
  const labels: Record<string, string> = {
    done: zh ? '已提交' : 'Reported done',
    running: zh ? '进行中' : 'Running',
    pending: zh ? '待开始' : 'Pending',
    blocked: zh ? '受阻' : 'Blocked',
  };
  return (
    <details className="task-board-changes">
      <summary>
        {zh ? '目标变更' : 'Scope changes'} · {scopeSummary(board, zh)}
      </summary>
      <small>
        {zh
          ? '移出的任务保留原记录，不计入当前进度。'
          : 'These records are kept outside the current progress totals.'}
      </small>
      {Array.from(groups, ([key, entries]) => {
        const { userEventId, reason, replacementIds, revision } = entries[0];
        return (
          <div key={key} className="task-board-change">
            <small>
              {zh ? '版本' : 'Revision'} {revision} · {zh ? '用户消息' : 'User message'} #
              {userEventId}
            </small>
            <p>{reason}</p>
            {!replacementIds.length ? (
              <small>{zh ? '已取消' : 'Cancelled'}</small>
            ) : (
              <small>
                {zh ? '改为' : 'Replaced by'} ·{' '}
                {replacementIds.map((id) => names.get(id) || id).join(zh ? '、' : ', ')}
              </small>
            )}
            {entries.map(({ task }) => (
              <details key={task.id}>
                <summary>{task.title}</summary>
                <small>
                  {task.id} · {zh ? '移出时' : 'At removal'} · {labels[task.status] || task.status}
                </small>
                <p>{task.acceptance}</p>
                {task.note && <p>{task.note}</p>}
                {!!task.evidence.length && (
                  <small>
                    {zh ? '证据事件' : 'Evidence events'} · {task.evidence.join(', ')}
                  </small>
                )}
                {task.verification && (
                  <small>
                    {zh ? '核验事件' : 'Verification event'} · {task.verification.eventId}
                  </small>
                )}
              </details>
            ))}
          </div>
        );
      }).reverse()}
    </details>
  );
}

function byteSize(bytes: number) {
  if (bytes < 1000) return bytes + ' B';
  const power = Math.min(3, Math.floor(Math.log10(bytes) / 3));
  return Number((bytes / 1000 ** power).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB'][power];
}

function ReviewEvidence({
  task,
  turns,
  zh,
}: {
  task: TaskBoardView['tasks'][number];
  turns: Map<string, number>;
  zh: boolean;
}) {
  const review = task.autoReview!;
  const { recheck } = review;
  const turn = review.laterRunId ? turns.get(review.laterRunId) : undefined;
  const label = reviewLabel(task, zh);
  return (
    <div
      className={
        automaticallyVerified(task) ? 'task-board-evidence task-board-pass' : 'task-board-evidence'
      }
    >
      {recheck && (
        <>
          {automaticallyVerified(task) ? (
            <strong className="task-board-verified">
              {zh
                ? '已核验当前版本，自动计入完成进度'
                : 'Current version verified and counted as complete'}
            </strong>
          ) : recheck.state === 'passed' && review.state === 'verified' ? (
            <strong>
              {zh ? '当前产物已核对，尚未计入完成进度' : 'Output checked, completion still pending'}
            </strong>
          ) : null}
          {recheck.reason && <p>{recheck.reason}</p>}
          <small>
            {zh ? `已读取 ${recheck.files} 个文件` : `Files read · ${recheck.files}`} ·{' '}
            {byteSize(recheck.bytes)}
            {recheck.segmented > 0 &&
              (zh
                ? ` · 分段读取 ${recheck.segmented} 个`
                : ` · Read in chunks · ${recheck.segmented}`)}
          </small>
          {!!recheck.receipts.length && (
            <small>
              {zh ? '核验回执' : 'Verification receipts'} · {recheck.receipts.join(', ')}
            </small>
          )}
          {!!recheck.checkedPaths?.length && (
            <details className="task-board-checked-paths">
              <summary>{zh ? '查看核验文件' : 'View checked files'}</summary>
              {recheck.checkedPaths.map((path) => (
                <code key={path}>{path}</code>
              ))}
            </details>
          )}
        </>
      )}
      <small>
        {zh ? '自动核对' : 'Automatic check'} ·{' '}
        {new Date(review.checkedAt).toLocaleString(zh ? 'zh-CN' : 'en')}
        {label !== verification(task, zh) && <> · {label}</>}
        {!recheck &&
          review.matched !== undefined &&
          review.total !== undefined &&
          (zh
            ? ` · 匹配 ${review.matched}/${review.total}`
            : ` · Matched ${review.matched}/${review.total}`)}
        {turn !== undefined && (zh ? ` · 第 ${turn + 1} 轮` : ` · Turn ${turn + 1}`)}
      </small>
      {!!review.evidence?.length && (
        <small>
          {zh ? '核对证据事件' : 'Evidence events'} · {review.evidence.join(', ')}
        </small>
      )}
      {!!review.references?.length && (
        <small>
          {zh ? '后续提及（仅线索）' : 'Later mentions (leads only)'} ·{' '}
          {review.references.join(', ')}
        </small>
      )}
      {review.model && (
        <small>
          {
            {
              supported: zh ? '模型建议复用' : 'Model suggests reuse',
              gap: zh ? '模型发现缺口' : 'Model found a gap',
              uncertain: zh ? '模型无法确认' : 'Model could not confirm',
            }[review.model.verdict]
          }{' '}
          · {review.model.reason}
        </small>
      )}
    </div>
  );
}
