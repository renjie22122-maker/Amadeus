import type { ConversationDetail } from '../types';
import { Markdown } from './LazyMarkdown';
import { memberEvents, type SwarmMember } from '../swarm';
export function SwarmDiscussion({
  detail,
  zh,
  members,
  views,
  onSelect,
  all,
  onExpand,
}: {
  detail: ConversationDetail;
  zh: boolean;
  members: SwarmMember[];
  views: Record<string, ConversationDetail>;
  onSelect: (id: string) => void;
  all: boolean;
  onExpand: () => void;
}) {
  const name = (id: string) => members.find((m) => m.run.id === id)?.name || id.slice(0, 8);
  const discussion = detail.teamSpace?.messages || [];
  const replies = (all ? members : []).flatMap(({ run }) =>
    memberEvents(views[run.id], run)
      .filter((e) => e.type === 'assistant.message' && e.data.text)
      .map((e) => ({
        id: 'e' + e.id,
        at: e.createdAt,
        sender: run.id,
        text: e.data.text as string,
        recipients: undefined,
      })),
  );
  const timeline = [...discussion, ...replies].sort((a, b) => (a.at || 0) - (b.at || 0));
  return (
    <div className="swarm-discussion">
      <div className="swarm-section-head">
        <strong>{zh ? '共享讨论' : 'Shared discussion'}</strong>
        <button aria-pressed={all} onClick={onExpand}>
          {all ? (zh ? '仅讨论' : 'Discussion only') : zh ? '加载全体回复' : 'Load member replies'}
        </button>
      </div>
      {detail.teamSpace?.selection?.reason && (
        <p className="muted">{detail.teamSpace.selection.reason}</p>
      )}
      {!!detail.teamSpace?.groups?.length && (
        <div className="team-chat-members" aria-label={zh ? '议题分组' : 'Topic groups'}>
          {detail.teamSpace.groups.map((group) => (
            <details key={group.id}>
              <summary>
                {group.title} · {group.members.length} {zh ? '位成员' : 'members'}
              </summary>
              <p>{group.purpose}</p>
              <p>{group.members.map((id) => name(id)).join(' · ')}</p>
              <small>
                {zh
                  ? '共享团队预算与权限；通讯按指定成员投递'
                  : 'Shared team budget and permissions; messages go to addressed members'}
              </small>
            </details>
          ))}
        </div>
      )}
      {detail.teamSpace?.collaboration &&
        (detail.teamSpace.collaboration.required ||
          detail.teamSpace.collaboration.items.length > 0) && (
          <section
            className="team-management"
            aria-label={zh ? '方案协作进度' : 'Proposal collaboration'}
          >
            <strong>{zh ? '方案协作进度' : 'Proposal collaboration'}</strong>
            <p>
              {zh ? '待处理' : 'Open'} {detail.teamSpace.collaboration.open} ·{' '}
              {zh ? '保留分歧' : 'Retained concerns'} {detail.teamSpace.collaboration.retained} ·{' '}
              {zh ? '已撤回' : 'Withdrawn'} {detail.teamSpace.collaboration.withdrawn}
            </p>
            {detail.teamSpace.collaboration.missing && (
              <p>
                {zh
                  ? '已要求交叉评审，但尚未提交具体方案。'
                  : 'Peer review requested; no concrete proposal submitted yet.'}
              </p>
            )}
            {detail.teamSpace.collaboration.items.map((p) => (
              <details key={p.id}>
                <summary>
                  {p.title} · v{p.version} ·{' '}
                  {zh
                    ? (
                        {
                          'awaiting-review': '等待评审',
                          'needs-response': '异议待处理',
                          'awaiting-recheck': '已回应，等待复核',
                          reviewed: '当前版本已评审',
                          retained: '保留未解决分歧',
                          withdrawn: '方案已撤回',
                        } as Record<string, string>
                      )[p.state] || p.state
                    : p.state}
                </summary>
                <p>
                  {zh ? '作者' : 'Author'} · {name(p.author)}
                </p>
                <p>
                  {zh ? '评审成员' : 'Reviewers'} · {p.reviewers.map(name).join(' · ')}
                </p>
                {p.reason && <p>{p.reason}</p>}
              </details>
            ))}
            <small className="muted">
              {zh
                ? '评审记录不等于事实或可行性证明；修改版本后需重新评审。不按消息数量计算完成。'
                : 'Reviews are not truth or feasibility proofs. New versions require fresh review; message count is not completion.'}
            </small>
          </section>
        )}

      {all && (
        <p className="muted">
          {zh
            ? '包含各成员最近的已加载回复，更早记录可在成员详情中查看。'
            : 'Includes recent loaded replies. Open a member for older activity.'}
        </p>
      )}
      {!timeline.length && (
        <p className="muted">
          {zh
            ? '本轮暂无共享消息，可切换到成员查看分工和执行记录。'
            : 'No shared messages yet. Open a member to see assignments and activity.'}
        </p>
      )}
      {timeline.map((m) => (
        <article key={m.id} className="team-chat-message">
          <header>
            <button
              disabled={!members.some((r) => r.run.id === m.sender)}
              onClick={() => onSelect(m.sender)}
            >
              {name(m.sender)}
            </button>
            {m.recipients?.length ? <small>→ {m.recipients.map(name).join(' · ')}</small> : null}
            {!!m.at && <time>{new Date(m.at).toLocaleTimeString()}</time>}
          </header>
          <Markdown text={m.text} />
        </article>
      ))}
    </div>
  );
}
