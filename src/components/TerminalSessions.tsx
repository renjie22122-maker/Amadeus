import { useEffect, useState } from 'react';
import { api } from '../api';
import type { TerminalPage } from '../../server/contracts/ports';

interface Job {
  id: string;
  conversationId: string;
  status: string;
  interactive?: boolean;
  updatedAt: number;
}
function TerminalLog({ job, zh }: { job: Job; zh: boolean }) {
  const [log, setLog] = useState({
    stdout: '',
    stderr: '',
    gap: false,
    input: false,
    status: job.status,
    error: '',
  });
  useEffect(() => {
    const controller = new AbortController();
    let cursor = { stdout: 0, stderr: 0 };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      try {
        const page = await api<TerminalPage>(
          '/conversations/' +
            encodeURIComponent(job.conversationId) +
            '/commands/' +
            encodeURIComponent(job.id) +
            '/log?stdout=' +
            cursor.stdout +
            '&stderr=' +
            cursor.stderr,
          undefined,
          undefined,
          {},
          controller.signal,
        );
        if (controller.signal.aborted) return;
        cursor = page.next;
        setLog((prev) => ({
          gap:
            prev.gap ||
            !!(page.dropped.stdout || page.dropped.stderr) ||
            prev.stdout.length + page.stdout.length > 64000 ||
            prev.stderr.length + page.stderr.length > 64000,
          stdout: (prev.stdout + page.stdout).slice(-64000),
          stderr: (prev.stderr + page.stderr).slice(-64000),
          input: page.inputOpen,
          status: page.status,
          error: page.error ?? '',
        }));
        if (page.more || page.status === 'running' || page.status === 'waiting_approval')
          timer = setTimeout(pull, page.more ? 150 : 2000);
      } catch (e) {
        if (controller.signal.aborted) return;
        setLog((prev) => ({ ...prev, error: (e as Error).message, input: false }));
        if (![400, 401, 403, 404].includes((e as { status?: number }).status ?? 0))
          timer = setTimeout(pull, 5000);
      }
    };
    void pull();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [job.id, job.conversationId]);
  return (
    <div>
      <p role="status">
        {log.status}{' '}
        {log.input &&
          (zh
            ? '· 输入已开启，回到原对话提出输入要求，每次发送都要单独确认。请勿提供密码。'
            : '· Input open. Request a line in the original conversation and confirm each send. Do not enter secrets.')}
      </p>
      {log.gap && (
        <p>{zh ? '日志较长，仅显示保留的末尾部分。' : 'Only retained log tails are shown.'}</p>
      )}
      {(['stdout', 'stderr'] as const).map(
        (key) =>
          log[key] && (
            <div key={key}>
              <small>{key}</small>
              <pre
                dir="ltr"
                style={{
                  maxHeight: '18rem',
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                }}
              >
                {log[key]}
              </pre>
            </div>
          ),
      )}
      {log.error && <p role="alert">{log.error}</p>}
    </div>
  );
}

export function TerminalSessions({
  commands,
  zh,
  openConversation,
}: {
  commands: Job[];
  zh: boolean;
  openConversation?: (id: string) => void;
}) {
  const [selected, setSelected] = useState('');
  const jobs = commands
    .filter((j) => j.interactive)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 30);
  if (!jobs.length) return null;
  return (
    <section className="panel">
      <h3>{zh ? '交互终端' : 'Interactive terminals'}</h3>
      <p className="muted">
        {zh
          ? '查看同一进程的日志。刷新页面不会重启命令，服务重启后仅保留已保存记录。'
          : 'Reconnect to the same job without relaunching. Only saved records survive a service restart.'}
      </p>
      {jobs.map((job) => (
        <div key={job.id}>
          <button
            aria-expanded={selected === job.id}
            onClick={() => setSelected(selected === job.id ? '' : job.id)}
          >
            {selected === job.id ? (zh ? '收起日志' : 'Hide logs') : zh ? '查看日志' : 'Read logs'}{' '}
            · {job.status} · {job.id.slice(0, 8)}
          </button>{' '}
          {openConversation && (
            <button onClick={() => openConversation(job.conversationId)}>
              {zh ? '回到对话' : 'Open chat'}
            </button>
          )}
          {selected === job.id && <TerminalLog job={job} zh={zh} />}
        </div>
      ))}
    </section>
  );
}
