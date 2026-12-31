import { useEffect, useState } from 'react';
import { X, Network, History, PenLine } from 'lucide-react';
import { Modal } from './Modal';
import { SwarmWorkspace } from './SwarmWorkspace';
import type { ConversationDetail, UiState } from '../types';
import { memberRuns, finished } from '../swarm';
import { api } from '../api';

export interface SwarmProps {
  state: UiState;
  detail: ConversationDetail;
  runId?: string;
  zh: boolean;
  t: (key: string) => string;
  notify: (s: string) => void;
}

export function SwarmPanel(props: SwarmProps & { onClose: () => void; onCompose?: () => void }) {
  const { detail, state, zh, runId, onClose, onCompose } = props;
  const [selected, setSelected] = useState('');
  const rounds = (detail.runs || state.runs).filter(
    (r) => !r.parentRunId && r.conversationId === detail.conversation.id,
  );
  const latest = runId || rounds.at(-1)?.id;
  const parents = new Set(state.runs.map((r) => r.parentRunId));
  const active = selected && rounds.some((r) => r.id === selected) ? selected : latest;
  const options = rounds
    .map((run, i) => ({ run, n: i + 1 }))
    .filter(({ run }) => run.id === latest || parents.has(run.id));
  const hasMembers = active && memberRuns(state, detail, active).some((r) => r.id !== active);
  return (
    <Modal className="swarm-modal" labelledBy="swarm-modal-title" onDismiss={onClose}>
      <header className="swarm-title">
        <Network size={21} />
        <div>
          <h2 id="swarm-modal-title">{zh ? 'Swarm 协作中心' : 'Swarm manager'}</h2>
          <span>{detail.conversation.title}</span>
        </div>
        {options.length > 1 && (
          <label>
            <History size={15} />
            <select
              aria-label={zh ? '切换协作轮次' : 'Choose a round'}
              value={active}
              onChange={(e) => setSelected(e.target.value === latest ? '' : e.target.value)}
            >
              {options
                .slice()
                .reverse()
                .map(({ run, n }) => (
                  <option value={run.id} key={run.id}>
                    {zh ? '第 ' + n + ' 轮' : 'Turn ' + n}
                    {run.id === latest ? (zh ? ' · 当前' : ' · Current') : ''}
                  </option>
                ))}
            </select>
          </label>
        )}
        <button onClick={onClose} aria-label={zh ? '关闭协作中心' : 'Close Swarm manager'}>
          <X size={19} />
        </button>
      </header>
      {hasMembers ? (
        <SwarmRound {...props} runId={active} key={active} />
      ) : (
        <div className="swarm-empty">
          <Network size={32} />
          <strong>{zh ? '本轮尚未委派子任务' : 'No delegation this turn'}</strong>
          <p>
            {zh
              ? '在输入框键入 /swarm 和任务目标。适合分工的任务可同时推进，成员的进度、交接和审批会在这里更新。'
              : 'Type /swarm followed by your goal. Track delegated work, handoffs and approvals here.'}
          </p>
          {onCompose && (
            <button onClick={onCompose}>
              <PenLine size={16} />
              {zh ? '编写协作任务' : 'Draft a Swarm task'}
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}

export function SwarmRound(props: SwarmProps) {
  const { runId, state, detail, zh } = props;
  const conversationId = detail.conversation.id;
  const latest = (detail.runs || state.runs)
    .filter((r) => r.conversationId === conversationId)
    .at(-1)?.id;
  const current = latest === runId && (!detail.taskBoard || detail.taskBoard.id === runId);
  const [snapshot, setSnapshot] = useState<ConversationDetail>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const live = memberRuns(state, detail, runId || '').some((r) => !finished(r.status));
  useEffect(() => {
    if (!runId || current) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const response = await api<ConversationDetail>(
          '/conversations/' +
            encodeURIComponent(conversationId) +
            '?limit=1&inputFrom=0&runId=' +
            encodeURIComponent(runId),
          undefined,
          'GET',
          {},
          ctrl.signal,
        );
        if (ctrl.signal.aborted) return;
        if (
          response.conversation.id !== conversationId ||
          (response.taskBoard && response.taskBoard.id !== runId)
        )
          throw Error('Round changed');
        setSnapshot(response);
        setError(false);
        if (live) timer = setTimeout(read, 5000);
      } catch {
        if (!ctrl.signal.aborted) setError(true);
      }
    };
    void read();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [conversationId, runId, current, live, retry]);
  const chosen = current ? detail : snapshot;
  if (!runId) return null;
  if (!current && error)
    return (
      <button
        onClick={() => {
          setError(false);
          setRetry((n) => n + 1);
        }}
      >
        {zh ? '协作记录加载失败，重试' : 'Could not load this round. Retry'}
      </button>
    );
  if (!chosen) return <p role="status">{zh ? '正在加载本轮记录…' : 'Loading this round…'}</p>;
  return <SwarmWorkspace {...props} runId={runId} detail={chosen} current={current} />;
}
