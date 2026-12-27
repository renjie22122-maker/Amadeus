import type { ConversationDetail } from '../types';
import { groupManagementRoles, managementMemberLabel } from '../team-management';

export function TeamManagement({
  team,
  members = [],
  zh,
  onTransfer,
}: {
  team: NonNullable<ConversationDetail['teamSpace']>;
  members?: ConversationDetail['teamMembers'];
  zh: boolean;
  onTransfer: (role: string, target: string) => void;
}) {
  const roleName = (role: string) =>
    zh
      ? (
          { coordinator: '协调', planner: '规划', reviewer: '复核', summarizer: '汇总' } as Record<
            string,
            string
          >
        )[role] || role
      : role;
  const label = (id: string) =>
    managementMemberLabel(id, team.id, members.find((m) => m.runId === id)?.name, zh);
  return (
    <section
      className="team-management"
      aria-label={zh ? '团队管理职责' : 'Team management responsibilities'}
    >
      <strong>{zh ? '团队管理职责' : 'Team management responsibilities'}</strong>
      <p className="muted">
        {zh
          ? '同一成员可以兼任多项职责。输入 /swarm 查看成员分工、进度和待处理事项。'
          : 'One agent can hold multiple roles. Use /swarm to view assignments, progress and pending decisions.'}
      </p>
      {groupManagementRoles(team.roles).map((group) => (
        <div className="team-management-owner" key={group.member}>
          <strong title={members.find((m) => m.runId === group.member)?.name || group.member}>
            {label(group.member)}
          </strong>
          <div className="team-management-badges">
            {group.roles.map((role) => (
              <span className="pill" key={role}>
                {roleName(role)}
              </span>
            ))}
          </div>
          {group.roles.length > 1 && (
            <small className="muted">{zh ? '同一成员兼任' : 'Held by the same member'}</small>
          )}
        </div>
      ))}
      <details className="team-management-transfer">
        <summary>{zh ? '调整管理分工（可选）' : 'Adjust responsibilities (optional)'}</summary>
        <p className="muted">
          {zh
            ? '仅可移交给现有活跃成员，权限保持不变。独立验证需要实际复核记录。'
            : 'Choose an active member. Permissions stay unchanged. Independent verification requires actual review records.'}
        </p>
        {Object.entries(team.roles).map(([role, owner]) => {
          const targets = members.filter(
            (m) =>
              m.runId !== owner &&
              !['completed', 'failed', 'interrupted'].includes(m.status) &&
              !team.closed[m.runId],
          );
          return (
            <label className="team-role-row" key={role}>
              <span>{roleName(role)}</span>
              <select
                aria-label={(zh ? '移交' : 'Transfer ') + roleName(role)}
                disabled={!targets.length}
                value=""
                onChange={(e) => {
                  if (e.target.value) onTransfer(role, e.target.value);
                }}
              >
                <option value="">
                  {!targets.length
                    ? zh
                      ? '暂无其他活跃成员'
                      : 'No other active member'
                    : zh
                      ? '选择接任成员…'
                      : 'Choose a member…'}
                </option>
                {targets.map((m) => (
                  <option key={m.runId} value={m.runId}>
                    {label(m.runId)}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      </details>
    </section>
  );
}
