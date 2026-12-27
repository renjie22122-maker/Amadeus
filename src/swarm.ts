import { relatedRuns } from './team-relations';
import type { RunView, ConversationDetail, UiState, TaskBoardView } from './types';

type Task = TaskBoardView['tasks'][number];
export const finished = (s: string) => ['completed', 'interrupted', 'failed'].includes(s);
export const checkedTask = (t: Task) => t.status === 'done' && !t.gap;
export const needsInput = (s: string) => s === 'waiting_approval' || s === 'waiting_user';
// Background approvals coexist with other work, so a running agent can
// have a pending decision without entering a wait state.
export function waitingOnUser(state: UiState, run: RunView) {
  const pending = (state as UiState & { pendingInputs?: ConversationDetail['inputs'] })
    .pendingInputs;
  const decision = pending?.find(
    (q) => q.conversationId === run.conversationId && q.runId === run.id && q.status === 'pending',
  );
  return decision
    ? decision.kind === 'approval'
      ? 'waiting_approval'
      : 'waiting_user'
    : needsInput(run.status)
      ? run.status
      : undefined;
}
export type MemberFilter = 'all' | 'attention' | 'active' | 'completed';

export function statusLabel(status: string, zh: boolean) {
  const labels: Record<string, string> = {
    running: '执行中',
    completed: '已结束',
    interrupted: '已中断',
    failed: '失败',
    queued: '排队中',
    waiting_user: '等待回复',
    waiting_approval: '等待审批',
    waiting_children: '等待子任务',
    pending: '待开始',
    blocked: '受阻',
    done: '已完成',
    review: '待核验',
  };
  return zh ? labels[status] || status : status.replaceAll('_', ' ');
}

export function memberRuns(state: UiState, detail: ConversationDetail, root: string) {
  // The state snapshot omits older root turns. Never seed this tree with
  // members from the latest turn when inspecting a different one.
  const byId = new Map([...(detail.runs || []), ...state.runs].map((r) => [r.id, r]));
  if (byId.has(root) && byId.get(root)!.conversationId !== detail.conversation.id) return [];
  return relatedRuns([...byId.values()], [root]);
}

export function swarmRoster(
  runs: RunView[],
  state: UiState,
  detail: ConversationDetail,
  root: string,
  zh: boolean,
) {
  const metadata = new Map(detail.teamMembers?.map((m) => [m.runId, m]));
  const labels = new Map(state.conversations.map((c) => [c.id, c.title]));
  const loads = new Map(detail.teamScheduling?.loads?.map((l) => [l.runId, l.load]));
  const assignments = new Map<string, Task[]>();
  if (detail.taskBoard?.id === root)
    for (const task of detail.taskBoard.tasks) {
      if (task.owner) assignments.set(task.owner, [...(assignments.get(task.owner) || []), task]);
    }
  const roles = Object.entries(detail.teamSpace?.roles || {});
  const roleNames: Record<string, string> = {
    coordinator: '协调',
    planner: '规划',
    reviewer: '复核',
    summarizer: '汇总',
  };
  return runs
    .map((run) => {
      const meta = metadata.get(run.id);
      const tasks = assignments.get(run.id) || [];
      const done = tasks.filter(checkedTask).length;
      const focus =
        tasks.find((t) => t.status === 'blocked') ||
        tasks.find((t) => t.status === 'running') ||
        tasks.find((t) => !checkedTask(t)) ||
        tasks.at(-1);
      const active = !finished(run.status);
      const decision = waitingOnUser(state, run);
      const waiting = !!decision;
      const attention =
        waiting ||
        !!meta?.unresolvedEffects ||
        tasks.some((t) => t.status === 'blocked') ||
        (!active && run.status !== 'completed');
      const rank = waiting ? 0 : attention ? 1 : active ? 2 : 3;
      const role =
        roles
          .filter(([, owner]) => owner === run.id)
          .map(([key]) => (zh ? roleNames[key] || key : key))
          .join(' · ') || (run.id === root ? (zh ? '主 Agent' : 'Lead') : zh ? '成员' : 'Worker');
      const name = meta?.name || labels.get(run.conversationId) || run.conversationId.slice(0, 8);
      return {
        run,
        role,
        name,
        tasks,
        focus,
        done,
        attention,
        decision,
        active,
        rank,
        load: loads.get(run.id),
        unresolved: meta?.unresolvedEffects || 0,
      };
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(a.run.id === root) - Number(b.run.id === root) ||
        b.run.updatedAt - a.run.updatedAt ||
        a.run.id.localeCompare(b.run.id),
    );
}
export type SwarmMember = ReturnType<typeof swarmRoster>[number];

export function filterRoster(rows: SwarmMember[], filter: MemberFilter, query: string) {
  const q = query.trim().toLowerCase();
  return rows.filter(
    (m) =>
      (filter === 'all' || (filter === 'completed' ? m.run.status === 'completed' : m[filter])) &&
      (!q ||
        [m.name, m.role, m.run.id, ...m.tasks.flatMap((t) => [t.id, t.title])].some((s) =>
          s.toLowerCase().includes(q),
        )),
  );
}
export function memberEvents(view: ConversationDetail | undefined, run: RunView) {
  return (view?.events || []).filter(
    (e) => e.runId === run.id && e.conversationId === run.conversationId,
  );
}
