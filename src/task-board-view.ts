import type { ConversationDetail, TaskBoardView, RunView } from './types';

type Task = TaskBoardView['tasks'][number];
export const ended = (run: RunView) => ['completed', 'interrupted', 'failed'].includes(run.status);
export type PlanTarget = { boardId: string; taskId?: string };

// The composer and transcript must agree on which plan an explicit shortcut targets.
export function primaryPlan(detail: ConversationDetail) {
  const current = detail.taskBoard;
  if (current?.tasks.length || current?.superseded?.length) return current;
  return detail.previousTaskBoards?.find((board) => board.tasks.length || board.superseded?.length);
}

export function scopeSummary(board: TaskBoardView, zh: boolean) {
  const history = board.superseded;
  if (!history?.length) return;
  const cancelled = history.filter((change) => !change.replacementIds.length).length;
  const replaced = history.length - cancelled;
  if (!cancelled) return zh ? `已移出 ${replaced} 项` : `${replaced} removed`;
  const summary = zh ? `已取消 ${cancelled} 项` : `${cancelled} cancelled`;
  if (!replaced) return summary;
  return summary + (zh ? ` · 已替换 ${replaced} 项` : ` · ${replaced} replaced`);
}

export const complete = (task: Task) =>
  task.status === 'done' &&
  !task.gap &&
  (task.autoReview
    ? task.autoReview.state === 'verified' &&
      (!task.autoReview.recheck || task.autoReview.recheck.state === 'passed')
    : task.verification?.status !== 'stale');

export const automaticallyVerified = (task: Task) =>
  task.autoReview?.state === 'verified' && complete(task);

export function previousCheck(board: TaskBoardView, zh: boolean) {
  if (!board.tasks.length || !board.previousVerified) return;
  const count = board.previousVerified + '/' + board.tasks.length;
  return zh
    ? `上次产物核验通过 ${count} · 当前版本和依赖待复核`
    : `Last artifact check passed ${count} · Current version and dependencies need review`;
}

export function reviewLabel(task: Task, zh: boolean) {
  if (!task.autoReview) return '';
  const { recheck } = task.autoReview;
  if (recheck?.state === 'blocked') return zh ? '核验受阻' : 'Verification blocked';
  if (recheck?.state === 'incomplete') return zh ? '证据不足' : 'Insufficient evidence';
  switch (task.autoReview.state) {
    case 'verified':
      if (recheck?.state === 'passed') {
        if (complete(task)) return zh ? '新版核验通过' : 'Current version verified';
        if (task.gap === 'dependency') return zh ? '等待上游核验' : 'Awaiting prerequisites';
        return zh ? '产物已核对' : 'Output checked';
      }
      if (!complete(task)) return zh ? '已有证据匹配' : 'Existing evidence matched';
      return zh ? '自动核验通过' : 'Automatically verified';
    case 'changed':
      return zh ? '产物已变化，需重新核验' : 'Output changed. Check again.';
    case 'missing':
      return zh ? '未找到所需产物' : 'Required output missing';
    case 'candidate':
      return zh ? '已有产物，缺少匹配的验收证据' : 'Output found without matching evidence';
    case 'oversize':
      return zh
        ? '产物超出本次读取上限，核验未完成'
        : 'Output exceeds the read limit. Verification is incomplete.';
    case 'review-required':
      return zh ? '仍需复核' : 'Further review needed';
    case 'unavailable':
      return zh ? '暂时无法自动核对' : 'Automatic check unavailable';
  }
}

export function historicalTitle(board: TaskBoardView, zh: boolean) {
  if (!board.tasks.length) return zh ? '此前计划变更' : 'Earlier plan changes';
  if (board.tasks.every(complete)) return zh ? '此前计划' : 'Earlier plan';
  return zh ? '此前未完成计划' : 'Earlier unfinished plan';
}

export function nextTask(tasks: Task[]) {
  // An apparently finished dependency may itself depend on an expired check.
  const satisfied = new Set<string>();
  let previous: number;
  do {
    previous = satisfied.size;
    for (const task of tasks)
      if (complete(task) && task.dependsOn.every((id) => satisfied.has(id))) satisfied.add(task.id);
  } while (previous !== satisfied.size);
  return tasks
    .filter(
      (task) =>
        !complete(task) &&
        task.status !== 'blocked' &&
        task.dependsOn.every((id) => satisfied.has(id)),
    )
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
}

export function verification(task: Task, zh: boolean) {
  const labels: Record<string, string> = {
    dependency: zh ? '等待上游任务通过核验' : 'Waiting for prerequisite checks',
    stale: zh ? '证据已过期，需要复查' : 'Evidence stale, recheck needed',
    'artifact-check': zh ? '待核对产物' : 'Artifact check needed',
    'independent-required': zh ? '待独立复核' : 'Independent review needed',
    'semantic-required': zh ? '待语义验收' : 'Semantic review needed',
    'semantic-rejected': zh ? '语义验收未通过' : 'Semantic review failed',
  };
  if (
    task.autoReview?.recheck &&
    (!task.gap || ['stale', 'artifact-check', 'unfinished'].includes(task.gap))
  )
    return reviewLabel(task, zh);
  if (task.gap && labels[task.gap]) return labels[task.gap];
  if (task.autoReview) return reviewLabel(task, zh);
  if (task.verification?.status === 'stale') return labels.stale;
  if (task.verification?.status === 'checked')
    return task.verification.independent
      ? zh
        ? '已绑定独立检查证据'
        : 'Independent check recorded'
      : zh
        ? '已绑定版本证据'
        : 'Version-bound evidence';
  return zh ? '未绑定版本证据' : 'No version-bound evidence';
}
