import { useEffect, useState } from 'react';
import { Network, ChevronDown } from 'lucide-react';
import { memberRuns, waitingOnUser, finished } from '../swarm';
import { SwarmRound, type SwarmProps } from './SwarmPanel';

export function TeamChat(props: SwarmProps) {
  const { state, detail, zh, runId } = props;
  const last = (detail.runs || state.runs)
    .filter((r) => r.conversationId === detail.conversation.id)
    .at(-1)?.id;
  const id = runId || last;
  const members = id ? memberRuns(state, detail, id).filter((m) => m.id !== id) : [];
  const attention = members
    .filter((m) => waitingOnUser(state, m))
    .map((m) => m.id + m.status)
    .sort()
    .join(',');
  const [open, setOpen] = useState(detail.teamSpace?.mode === 'creative' && id === last);
  useEffect(() => {
    if (attention) setOpen(true);
  }, [attention]);
  if (!members.length || !id) return null;
  const done = members.filter((m) => m.status === 'completed').length;
  const live = members.filter((m) => !finished(m.status)).length;
  return (
    <details
      className="team-round-relations swarm-round"
      open={open}
      onToggle={(e) => {
        if (e.currentTarget === e.target) setOpen(e.currentTarget.open);
      }}
    >
      <summary>
        <Network size={17} />
        <strong>{zh ? 'Swarm 协作' : 'Swarm'}</strong>
        <span>
          {zh ? '子任务结束' : 'Workers finished'} {done}/{members.length}
        </span>
        {!!live && (
          <span className="swarm-live">
            {zh ? '活跃' : 'Active'} {live}
          </span>
        )}
        {!!attention && <span className="swarm-warn">{zh ? '需要你处理' : 'Needs input'}</span>}
        <ChevronDown size={16} />
      </summary>
      {open && <SwarmRound key={id} {...props} runId={id} />}
    </details>
  );
}
