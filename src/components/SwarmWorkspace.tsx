import { useState, useRef, useEffect } from 'react';
import {
  Users,
  MessagesSquare,
  GitBranch,
  Search,
  CheckCircle2,
  AlertCircle,
  Circle,
  LoaderCircle,
} from 'lucide-react';
import {
  checkedTask,
  filterRoster,
  memberRuns,
  swarmRoster,
  statusLabel,
  type MemberFilter,
} from '../swarm';
import { useSwarmViews } from '../hooks/useSwarmViews';
import { SwarmDiscussion } from './SwarmDiscussion';
import { SwarmInspector } from './SwarmInspector';
import { TeamRelations } from './TeamRelations';
import type { SwarmProps } from './SwarmPanel';

export function SwarmWorkspace(props: SwarmProps & { runId: string; current: boolean }) {
  const { state, detail, runId, zh } = props;
  const [filter, setFilter] = useState<MemberFilter>('all');
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<'members' | 'discussion' | 'graph'>('members');
  const [all, setAll] = useState(false);
  const [chosen, setChosen] = useState('');
  const focus = useRef<HTMLDivElement>(null);
  const label = (cn: string, en: string) => (zh ? cn : en);
  const runs = memberRuns(state, detail, runId);
  const rows = swarmRoster(runs, state, detail, runId, zh);
  const filtered = filterRoster(rows, filter, q);
  const selected = filtered.find((m) => m.run.id === chosen) || filtered[0];
  // Preserve focus when a live event changes the sort order or a filter.
  const selectedId = selected?.run.id;
  const rail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selectedId) return;
    setChosen(selectedId);
    const list = rail.current;
    const node = list?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!list || !node) return;
    const viewport = list.getBoundingClientRect(),
      row = node.getBoundingClientRect();
    if (row.right > viewport.right || row.left < viewport.left)
      list.scrollLeft += row.left - viewport.left;
    if (row.bottom > viewport.bottom || row.top < viewport.top)
      list.scrollTop += row.top - viewport.top;
  }, [selectedId]);
  const tasks = detail.taskBoard?.id === runId ? detail.taskBoard.tasks : [];
  const checked = tasks.filter(checkedTask).length;
  const discussion = detail.teamSpace?.messages || [];
  const loaders = tab === 'members' ? (selected ? [selected.run] : []) : all ? runs : [];
  const feed = useSwarmViews(loaders, zh);
  const select = (id: string) => {
    setChosen(id);
    if (tab !== 'members' || !filtered.some((m) => m.run.id === id)) {
      setQ('');
      setFilter('all');
      setTab('members');
    }
    requestAnimationFrame(() => {
      if (focus.current) focus.current.scrollTop = 0;
    });
  };
  const filters = [
    ['all', label('全部', 'All')],
    ['attention', label('需关注', 'Attention')],
    ['active', label('活跃', 'Active')],
    ['completed', label('已结束', 'Finished')],
  ] as const;
  return (
    <div className="swarm-workspace">
      <div className="swarm-top">
        <div role="group" aria-label={label('协作视图', 'Swarm views')}>
          {(
            [
              ['members', Users, label('成员', 'Agents'), rows.length],
              ['discussion', MessagesSquare, label('讨论', 'Discussion'), discussion.length],
              ['graph', GitBranch, label('关系与依赖', 'Relations'), null],
            ] as const
          ).map(([id, Icon, title, n]) => (
            <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>
              <Icon size={15} />
              {title}
              {n != null && <small>{n}</small>}
            </button>
          ))}
        </div>
        {!!tasks.length && (
          <span
            className="swarm-count"
            title={label(
              '按任务板记录统计，待核验项计入剩余。',
              'Counts board items. Pending checks remain open.',
            )}
          >
            {label('任务完成', 'Tasks done')}{' '}
            <strong>
              {checked}/{tasks.length}
            </strong>
            <progress value={checked} max={tasks.length} />
          </span>
        )}
      </div>
      {feed.error && (
        <div role="status" className="swarm-warn">
          {feed.error}
          <button onClick={feed.refresh}>{label('重试', 'Retry')}</button>
        </div>
      )}
      {tab === 'members' ? (
        <div className="swarm-split">
          <aside className="swarm-side">
            <div className="swarm-search">
              <Search size={15} />
              <input
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={label('搜索成员、职责或任务', 'Find agent, role or task')}
                aria-label={label('搜索成员、职责或任务', 'Find agent, role or task')}
              />
            </div>
            <div
              role="group"
              className="swarm-filters"
              aria-label={label('筛选成员', 'Filter agents')}
            >
              {filters.map(([id, name]) => (
                <button aria-pressed={filter === id} key={id} onClick={() => setFilter(id)}>
                  {name}
                  <span>{filterRoster(rows, id, '').length}</span>
                </button>
              ))}
            </div>
            <div
              ref={rail}
              className="swarm-members"
              aria-label={label('协作成员', 'Swarm members')}
            >
              {filtered.map((m) => {
                const Icon = m.attention
                  ? AlertCircle
                  : m.active
                    ? m.run.status === 'queued'
                      ? Circle
                      : LoaderCircle
                    : CheckCircle2;
                return (
                  <button
                    key={m.run.id}
                    className="swarm-member"
                    aria-pressed={selected?.run.id === m.run.id}
                    title={m.name}
                    onClick={() => select(m.run.id)}
                  >
                    <Icon
                      size={15}
                      className={
                        m.attention ? 'swarm-warn' : m.active ? 'swarm-live' : 'swarm-complete'
                      }
                    />
                    <strong>{m.name}</strong>
                    <small className={m.attention ? 'swarm-warn' : ''}>
                      {statusLabel(m.decision ?? m.run.status, zh)}
                    </small>
                    <span>{m.focus?.title || m.role}</span>
                    <small>{m.tasks.length ? m.done + '/' + m.tasks.length : ''}</small>
                  </button>
                );
              })}
            </div>
          </aside>
          <div ref={focus} className="swarm-focus" key={selected?.run.id}>
            {selected ? (
              <SwarmInspector
                {...props}
                member={selected}
                rows={rows}
                feed={feed}
                select={select}
              />
            ) : (
              <div className="swarm-empty">
                <strong>{label('没有匹配的成员', 'No matching agents')}</strong>
                <button
                  onClick={() => {
                    setQ('');
                    setFilter('all');
                  }}
                >
                  {label('清除筛选', 'Clear filters')}
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="swarm-wide">
          {tab === 'discussion' ? (
            <SwarmDiscussion
              detail={detail}
              zh={zh}
              members={rows}
              onSelect={select}
              views={feed.views}
              all={all}
              onExpand={() => setAll(!all)}
            />
          ) : (
            <>
              <button aria-pressed={all} onClick={() => setAll(!all)}>
                {all
                  ? label('停止同步全体记录', 'Stop syncing all histories')
                  : label('加载全体通信记录', 'Load all agents’ activity')}
              </button>
              <TeamRelations
                runs={runs}
                state={state}
                detail={detail}
                views={feed.views}
                zh={zh}
                onMember={select}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
