import { Activity, FolderOpen, ChevronRight } from 'lucide-react';
import type { Project } from '../../shared/types';
import { useInspectionResource } from './InspectorPanels';
import { describeContext } from './context-reading';
export function ConversationStatus({
  id,
  contextKey,
  live,
  status,
  project,
  isolated,
  zh,
  open,
}: {
  id: string;
  contextKey: string;
  live: boolean;
  status: string;
  project?: Project;
  isolated: boolean;
  zh: boolean;
  open: (tab: 'context' | 'files') => void;
}) {
  const { data, error } = useInspectionResource(
    '/conversations/' + id + '/context-meter',
    live,
    contextKey,
  );
  const reading = describeContext(error ? undefined : data, zh);
  const labels: Record<string, string> = {
    running: '执行中',
    queued: '排队中',
    waiting_user: '等待回答',
    waiting_approval: '等待批准',
    waiting_children: '等待子任务',
    completed: '已完成',
    failed: '失败',
    interrupted: '已中断',
    ready: '就绪',
  };
  const title =
    error ||
    reading.detail +
      (data?.compactionCount
        ? zh
          ? ' · 已压缩 ' + data.compactionCount + ' 次'
          : ' · Compactions ' + data.compactionCount
        : '');
  return (
    <div className="conversation-status">
      <span
        role="status"
        aria-live="polite"
        data-status={status}
        className={'status-label ' + (live ? 'active' : '')}
      >
        <i />
        {zh
          ? labels[status] || status
          : status.replaceAll('_', ' ').replace(/^./, (s) => s.toUpperCase())}
      </span>
      <button
        className="context-chip"
        onClick={() => open('context')}
        title={title}
        aria-description={title}
        aria-label={zh ? '查看上下文' : 'View context'}
      >
        <Activity size={14} />
        <span>{zh ? '上下文' : 'Context'}</span>
        <b>{reading.status}</b>
        {reading.amount && <span className="context-amount">{reading.amount}</span>}
        {reading.percent != null && (
          <span className="context-mini-meter">
            <i style={{ width: reading.percent + '%' }} />
          </span>
        )}
        <ChevronRight size={12} />
      </button>
      <button
        className="workspace-chip"
        onClick={() => open('files')}
        title={
          project?.folders.join('\n') ||
          (zh ? '仅当前会话的产物，未绑定项目' : 'Conversation artifacts; no project')
        }
        aria-label={zh ? '查看工作区' : 'View workspace'}
      >
        <FolderOpen size={14} />
        <span>
          {isolated
            ? zh
              ? '子任务副本'
              : 'Child copy'
            : project
              ? (zh ? '工作区 ' : 'Workspace ') + project.name
              : zh
                ? '会话产物'
                : 'Chat files'}
        </span>
        <ChevronRight size={12} />
      </button>
    </div>
  );
}
