import { useEffect, useState } from 'react';
import '../styles/terminal-reconnect.css';
import { api, bootstrap } from '../api';
import type { TerminalPage, TerminalPosition } from '../../server/contracts/ports';

interface Job {
  id: string;
  conversationId: string;
  status: string;
  interactive?: boolean;
  updatedAt: number;
}

type LogPage = TerminalPage & { reconnectedAt?: number };
type Preview = {
  token: string;
  expiresAt: number;
  command: string;
  backend: string;
  cwd: string;
  notices: string[];
  input: { line: string | null; inputPosition: TerminalPosition };
};
const base = (j: Job) =>
  '/conversations/' +
  encodeURIComponent(j.conversationId) +
  '/commands/' +
  encodeURIComponent(j.id);
const printable = (s: string) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s);
const display = (s: string) =>
  JSON.stringify(s).replace(
    /[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => '\\u{' + c.codePointAt(0)!.toString(16) + '}',
  );
function ReconnectedInput({
  job,
  position,
  zh,
}: {
  job: Job;
  position: TerminalPosition;
  zh: boolean;
}) {
  const [line, setLine] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [sent, setSent] = useState<number>();
  const locked = busy || (sent !== undefined && sent >= position.revision);
  const fresh =
    preview &&
    preview.input.inputPosition.revision === position.revision &&
    preview.input.inputPosition.stdout === position.stdout &&
    preview.input.inputPosition.stderr === position.stderr;
  useEffect(() => {
    if (!preview) return;
    function invalidate() {
      setPreview(undefined);
      setNotice(
        zh
          ? '预览已过期或终端有新输出。看过最新日志后请重新预览。'
          : 'Preview expired or output changed. Review the log before previewing again.',
      );
    }
    if (!fresh) {
      invalidate();
      return;
    }
    const timer = setTimeout(invalidate, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, fresh, zh]);
  async function prepare(text: string | null) {
    if (locked) return;
    setBusy(true);
    setNotice('');
    const input = { line: text, inputPosition: position };
    try {
      const p = await api<Omit<Preview, 'input'>>(base(job) + '/input-preview', input);
      setPreview({ ...p, input });
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    if (!preview || !fresh || locked) return;
    setBusy(true);
    setPreview(undefined);
    setLine('');
    try {
      const receipt = await api<{ revision: number }>(base(job) + '/input-confirm', {
        ...preview.input,
        token: preview.token,
        confirmed: true,
      });
      setSent(receipt.revision - 1);
      setNotice(
        zh
          ? '已交给输入管道，执行结果请看日志。'
          : 'Delivered to stdin. Check the log for the result.',
      );
    } catch (e) {
      setNotice(
        (e as Error).message +
          (zh ? ' 请先核对日志，不要重复发送。' : ' Check the log before sending anything else.'),
      );
    } finally {
      setBusy(false);
    }
  }
  const eof = preview?.input.line === null;
  return (
    <section
      className="terminal-resume"
      aria-label={zh ? '已重连终端输入' : 'Reconnected terminal input'}
    >
      <strong>{zh ? '向原进程发送输入' : 'Send input to the original process'}</strong>
      <p>
        {zh
          ? '仅限本机。输入可能直接执行代码，日志也可能回显内容，请勿输入密码或密钥。'
          : 'Local only. Input can execute code and may be echoed in logs. Do not enter passwords or keys.'}
      </p>
      {preview && fresh ? (
        <div className="terminal-confirm">
          <p>
            {zh
              ? '核对工作目录、原命令和本次操作。预览 60 秒内有效。'
              : 'Review the folder, original command and action. Preview expires in 60 seconds.'}
          </p>
          <pre dir="ltr">
            {preview.backend +
              ' · ' +
              job.id +
              '\n' +
              display(preview.cwd) +
              '\n' +
              display(preview.command)}
          </pre>
          {preview.backend === 'approval-host' && (
            <b>{zh ? '宿主执行，未启用系统沙箱。' : 'Host execution without OS sandboxing.'}</b>
          )}
          {preview.notices.map((n, i) => (
            <p key={i}>{n}</p>
          ))}
          {eof ? (
            <p>
              {zh
                ? '发送 EOF 会关闭输入，程序可能继续运行。'
                : 'EOF closes input. The process may keep running.'}
            </p>
          ) : (
            <pre dir="ltr">{display(preview.input.line!)} + LF</pre>
          )}
          <div className="terminal-buttons">
            <button type="button" disabled={busy} onClick={() => setPreview(undefined)}>
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              className="primary"
              type="button"
              disabled={locked}
              onClick={() => void confirm()}
            >
              {eof
                ? zh
                  ? '确认关闭输入'
                  : 'Confirm EOF'
                : zh
                  ? '确认发送一次'
                  : 'Confirm send once'}
            </button>
          </div>
        </div>
      ) : (
        <>
          <input
            aria-label={zh ? '终端单行输入' : 'One line of terminal input'}
            placeholder={zh ? '输入一行，留空可单独发送回车' : 'One line, or leave blank for Enter'}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={line}
            disabled={locked}
            maxLength={2048}
            onChange={(e) => {
              setLine(e.target.value);
              setNotice('');
            }}
            onPaste={(e) => {
              const value = e.clipboardData.getData('text/plain');
              if (!printable(value) || value.length > 2048) {
                e.preventDefault();
                setNotice(
                  zh
                    ? '只接受不超过 2048 字符的可见单行文本。'
                    : 'Paste a single printable line of at most 2048 characters.',
                );
              }
            }}
          />
          <div className="terminal-buttons">
            <button
              type="button"
              disabled={locked || !printable(line)}
              onClick={() => void prepare(line)}
            >
              {line ? (zh ? '预览发送' : 'Preview line') : zh ? '预览回车' : 'Preview Enter'}
            </button>
            <button type="button" disabled={locked} onClick={() => void prepare(null)}>
              {zh ? '预览关闭输入 (EOF)' : 'Preview EOF'}
            </button>
          </div>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
function TerminalLog({ job, zh }: { job: Job; zh: boolean }) {
  const [log, setLog] = useState({
    stdout: '',
    stderr: '',
    gap: false,
    input: false,
    position: undefined as TerminalPosition | undefined,
    restored: undefined as number | undefined,
    status: job.status,
    error: '',
  });
  useEffect(() => {
    const controller = new AbortController();
    let cursor = { stdout: 0, stderr: 0 };
    let resetting = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      try {
        const page = await api<LogPage>(
          base(job) + '/log?stdout=' + cursor.stdout + '&stderr=' + cursor.stderr,
          undefined,
          undefined,
          {},
          controller.signal,
        );
        if (controller.signal.aborted) return;
        cursor = page.next;
        resetting = false;
        setLog((prev) => ({
          gap:
            prev.gap ||
            !!(page.dropped.stdout || page.dropped.stderr) ||
            prev.stdout.length + page.stdout.length > 64000 ||
            prev.stderr.length + page.stderr.length > 64000,
          stdout: (prev.stdout + page.stdout).slice(-64000),
          stderr: (prev.stderr + page.stderr).slice(-64000),
          input: page.inputOpen,
          position: page.inputPosition,
          restored: page.reconnectedAt,
          status: page.status,
          error: page.error ?? '',
        }));
        if (page.more || page.status === 'running' || page.status === 'waiting_approval')
          timer = setTimeout(pull, page.more ? 150 : 2000);
      } catch (e) {
        if (controller.signal.aborted) return;
        const status = (e as { status?: number }).status;
        setLog((prev) => ({
          ...prev,
          error: (e as Error).message,
          input: false,
          position: undefined,
        }));
        if (status === 401) {
          // Only retry the log GET after bootstrap. Never retry a confirmation.
          await bootstrap().catch(() => {});
          if (!controller.signal.aborted) timer = setTimeout(pull, 1500);
        } else if (status === 400 && !resetting && (cursor.stdout || cursor.stderr)) {
          resetting = true;
          cursor = { stdout: 0, stderr: 0 };
          setLog((prev) => ({ ...prev, stdout: '', stderr: '', gap: true }));
          timer = setTimeout(pull, 150);
        } else if (![400, 403, 404].includes(status ?? 0)) timer = setTimeout(pull, 5000);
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
        {log.status} {log.restored && (zh ? '· 已重连原进程' : '· Original process reconnected')}
        {log.input &&
          !log.restored &&
          (zh
            ? '· 输入已开启，回到原对话提出输入要求，每次发送都要单独确认。请勿提供密码。'
            : '· Input open. Request a line in the original conversation and confirm each send. Do not enter secrets.')}
      </p>
      {log.restored && log.status === 'running' && (
        <p className="muted">
          {zh
            ? '要停止原进程，请回到对话，使用 /stop 选中命令并确认。'
            : 'To stop the original process, open its chat, choose /stop, select the command and confirm.'}
        </p>
      )}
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
      {log.input && log.restored && log.position && (
        <ReconnectedInput key={log.restored} job={job} position={log.position} zh={zh} />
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
    .sort(
      (a, b) =>
        Number(b.status === 'running') - Number(a.status === 'running') ||
        b.updatedAt - a.updatedAt,
    )
    .slice(0, 30);
  if (!jobs.length) return null;
  return (
    <section className="panel">
      <h3>{zh ? '交互终端' : 'Interactive terminals'}</h3>
      <p className="muted">
        {zh
          ? '后台重启后会尝试重连仍存活的终端。已重连时可在日志下方手动输入，无法确认原进程时只保留记录。不会重放命令。'
          : 'After restart, verified live terminals accept manual input below the log. Unverified sessions retain saved records only. Commands are never replayed.'}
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
