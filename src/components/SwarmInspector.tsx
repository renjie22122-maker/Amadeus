import { useState } from 'react';
import { ArrowUpRight, ChevronsUp, Square } from 'lucide-react';
import { api } from '../api';
import { memberEvents, statusLabel, type SwarmMember } from '../swarm';
import type { useSwarmViews } from '../hooks/useSwarmViews';
import { Activity, InputCard } from './Message';
import { Markdown } from './LazyMarkdown';
import type { SwarmProps } from './SwarmPanel';

export function SwarmInspector({
  member: m,
  rows,
  select,
  feed,
  detail,
  runId,
  current,
  zh,
  t,
  notify,
}: SwarmProps & {
  current: boolean;
  member: SwarmMember;
  rows: SwarmMember[];
  select: (id: string) => void;
  feed: ReturnType<typeof useSwarmViews>;
}) {
  const { run } = m;
  const [stopping, setStopping] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState('');
  const label = (cn: string, en: string) => (zh ? cn : en);
  const view = feed.views[run.id];
  const events = memberEvents(view, run);
  const responses = events.filter((e) => e.type === 'assistant.message' && e.data.text);
  const activity = events.filter((e) => !['assistant.message', 'user.message'].includes(e.type));
  const streams = (view?.streams || []).filter(
    (s) => s.runId === run.id && s.conversationId === run.conversationId,
  );
  const inputs = (view?.inputs || []).filter(
    (i) => i.runId === run.id && i.conversationId === run.conversationId && i.status === 'pending',
  );
  const parent = rows.find((row) => row.run.id === run.parentRunId);
  const handoffs =
    detail.teamSpace?.messages?.filter(
      (msg) => msg.sender === run.id || msg.recipients?.includes(run.id),
    ) || [];
  const stop = async () => {
    if (stopping || stopped || !current || !parent || !m.active || run.id === runId) return;
    if (
      !confirm(label('停止此成员的当前工作？', 'Stop this member’s current work?') + '\n' + m.name)
    )
      return;
    try {
      setError('');
      setStopping(true);
      await api('/runs/' + encodeURIComponent(run.id) + '/stop-member', {});
      setStopped(true);
      feed.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStopping(false);
    }
  };
  return (
    <section className="swarm-inspector" aria-label={label('成员详情', 'Agent detail')}>
      <header className="swarm-section-head">
        <strong>{m.name}</strong>
        {current && parent && m.active && run.id !== runId && (
          <button disabled={stopping || stopped} onClick={() => void stop()}>
            <Square size={12} />
            {stopped ? label('已请求停止', 'Stop requested') : label('停止此成员', 'Stop member')}
          </button>
        )}
      </header>
      <div className="swarm-meta">
        <span className={m.attention ? 'swarm-warn' : m.active ? 'swarm-live' : 'swarm-complete'}>
          {statusLabel(run.status, zh)}
        </span>
        <span>{m.role}</span>
        {parent && (
          <button onClick={() => select(parent.run.id)}>
            {label('上级', 'Parent')} · {parent.name}
            <ArrowUpRight size={13} />
          </button>
        )}
        {detail.teamScheduling?.enabled && m.load != null && (
          <span>
            {label('负载', 'Load')} {m.load}/{detail.teamScheduling.maxLoad}
          </span>
        )}
        {Number.isFinite(run.modelCalls) && (
          <span>
            {label('模型调用', 'Model calls')} {run.modelCalls}
          </span>
        )}
        <time>
          {label('更新', 'Updated')} {new Date(run.updatedAt).toLocaleTimeString()}
        </time>
      </div>
      {error && <p role="alert">{error}</p>}
      {m.unresolved > 0 && (
        <p className="swarm-warn">
          {label('成员会话待核对操作', 'Unresolved in member chat')} · {m.unresolved}
        </p>
      )}
      {!!run.error && <p className="swarm-warn">{run.error}</p>}
      {inputs.map((input) => (
        <InputCard
          key={input.id}
          input={input}
          zh={zh}
          t={t}
          notify={notify}
          refresh={feed.refresh}
        />
      ))}
      {m.tasks.length > 0 && (
        <>
          <h3>
            {label('负责的任务', 'Assignments')} · {m.done}/{m.tasks.length}
          </h3>
          {m.tasks.map((task) => {
            const block = detail.teamScheduling?.blocked?.find((b) => b.taskId === task.id);
            return (
              <details key={task.id} className="swarm-assignment">
                <summary>
                  <strong>{task.title}</strong>
                  <span>
                    {statusLabel(task.status === 'done' && task.gap ? 'review' : task.status, zh)}
                  </span>
                </summary>
                <p>{task.acceptance}</p>
                {task.note && <p className="muted">{task.note}</p>}
                {!!block?.reason && <p className="swarm-warn">{block.reason}</p>}
                {!!task.evidence.length && (
                  <small>
                    {label('证据记录', 'Evidence')} · {task.evidence.join(', ')}
                  </small>
                )}
                {task.dependsOn.map((id) => {
                  const prior = detail.taskBoard?.tasks.find((t) => t.id === id);
                  const owner = rows.find((row) => row.run.id === prior?.owner);
                  return (
                    <div key={id}>
                      {label('依赖', 'Depends on')} · {prior?.title || id}
                      {owner && owner.run.id !== run.id && (
                        <button onClick={() => select(owner.run.id)}>
                          {owner.name}
                          <ArrowUpRight size={13} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </details>
            );
          })}
        </>
      )}
      {handoffs.length > 0 && (
        <details className="swarm-assignment">
          <summary>
            <strong>{label('参与的讨论', 'Discussion')}</strong>
            <span>{handoffs.length}</span>
          </summary>
          {handoffs.map((msg) => (
            <p key={msg.id}>
              <b>{rows.find((row) => row.run.id === msg.sender)?.name || msg.sender.slice(0, 8)}</b>{' '}
              · {msg.text}
            </p>
          ))}
        </details>
      )}
      <h3>{label('工作记录', 'Activity')}</h3>
      {!view && !feed.error && <span role="status">{label('加载中…', 'Loading…')}</span>}
      {view?.hasOlderEvents && (
        <button disabled={feed.paging} onClick={() => void feed.earlier(run)}>
          <ChevronsUp size={14} />
          {label('加载更早的记录', 'Load earlier records')}
        </button>
      )}
      {view && !events.length && !streams.length && (
        <p className="muted">{label('暂无本轮工作记录。', 'No activity loaded for this run.')}</p>
      )}
      {activity.length > 0 && <Activity zh={zh} events={activity} t={t} />}
      {responses.map((e) => (
        <article className="swarm-response" key={e.id}>
          <time>{new Date(e.createdAt).toLocaleTimeString()}</time>
          <Markdown text={e.data.text} />
        </article>
      ))}
      {streams.map((s) => (
        <article className="swarm-response" key={s.messageId}>
          <span className="working-dot" />
          <Markdown text={s.text} live />
        </article>
      ))}
    </section>
  );
}
