import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ShieldCheck,
  ShieldAlert,
  RefreshCw,
  FileCheck,
  Monitor,
  Plug,
  KeyRound,
} from 'lucide-react';
import { api } from '../api';
import { reportSummary } from '../security-report';
import { ExecutionReport, executionLabels, type ExecutionCheck } from './ExecutionBoundary';
import './SecurityCenter.css';

type Overview = {
  checkedAt: number;
  backend: string;
  network: string;
  liveApprovals: number;
  trusted: number;
  auto: number;
  commandHooks: number;
  devices: number;
  control: number;
  remoteApprovals: number;
  channels: number;
  external: number;
  http: number;
  native: boolean;
  legacyDesktop: boolean;
  grantCount: number;
  grants: Array<{ id: string; conversationId: string; expiresAt: number; remaining: number }>;
};
type Protection = {
  status: string;
  checkedAt: number;
  AntivirusEnabled?: boolean;
  RealTimeProtectionEnabled?: boolean;
  DefenderSignaturesOutOfDate?: boolean | null;
  AntivirusSignatureAge?: number | null;
};
export function SecurityCenter({
  zh,
  navigate,
  titles,
}: {
  zh: boolean;
  navigate: (page: string) => void;
  titles: Map<string, string>;
}) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const [revision, refresh] = useState(0);
  const [data, update] = useState<Overview>();
  const [protection, setProtection] = useState<Protection>();
  const [fault, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, select] = useState<string>();
  const [check, setCheck] = useState<ExecutionCheck>();
  const [report, setReport] = useState<ReturnType<typeof reportSummary>>();
  const [invalid, setInvalid] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    const c = new AbortController();
    fail('');
    update(undefined);
    setProtection(undefined);
    select(undefined);
    api<Overview>('/security/overview', undefined, 'GET', {}, c.signal)
      .then((v) => {
        if (!c.signal.aborted) update(v);
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    api<Protection>('/security/protection', undefined, 'GET', {}, c.signal)
      .then((v) => {
        if (!c.signal.aborted) setProtection(v);
      })
      .catch(() => {
        if (!c.signal.aborted) setProtection({ status: 'unavailable', checkedAt: 0 });
      });
    return () => c.abort();
  }, [revision]);
  const perform = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      await fn();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const state = (v: boolean | null | undefined) =>
    v == null ? tr('未知', 'Unknown') : v ? tr('已启用', 'On') : tr('已关闭', 'Off');
  return (
    <div className="security-center">
      <header>
        <span>
          {data
            ? tr('已启用本机检查', 'Local checks enabled') +
              ' · ' +
              new Date(data.checkedAt).toLocaleTimeString()
            : tr('正在核对…', 'Checking…')}
        </span>
        <button
          disabled={busy}
          onClick={() => {
            setCheck(undefined);
            refresh((x) => x + 1);
          }}
        >
          <RefreshCw size={15} />
          {tr('刷新', 'Refresh')}
        </button>
      </header>
      {fault && <p role="alert">{fault}</p>}
      <div className="protection-grid">
        <section className="panel">
          <h2>
            <ShieldCheck size={18} /> Microsoft Defender
          </h2>
          {!protection ? (
            <p role="status">{tr('读取本机防护状态…', 'Checking local protection…')}</p>
          ) : protection.status === 'available' ? (
            <>
              <dl>
                <dt>{tr('防病毒', 'Antivirus')}</dt>
                <dd>{state(protection.AntivirusEnabled)}</dd>
                <dt>{tr('实时防护', 'Real-time protection')}</dt>
                <dd>{state(protection.RealTimeProtectionEnabled)}</dd>
                <dt>{tr('病毒库更新距今', 'Signature age')}</dt>
                <dd>
                  {protection.AntivirusSignatureAge == null
                    ? '—'
                    : protection.AntivirusSignatureAge + tr(' 天', ' days')}
                </dd>
              </dl>
              {(!protection.RealTimeProtectionEnabled ||
                protection.DefenderSignaturesOutOfDate) && (
                <p>
                  <ShieldAlert size={15} />{' '}
                  {tr(
                    '请在 Windows 安全中心确认当前防护提供方和更新状态。',
                    'Check active providers and updates in Windows Security.',
                  )}
                </p>
              )}
              <small>
                {new Date(protection.checkedAt).toLocaleTimeString()} ·{' '}
                {tr('仅读取状态，缓存 60 秒', 'Read only · cached 60 s')}
              </small>
            </>
          ) : (
            <p>
              {tr(
                '无法读取此设备的 Defender 状态。请在系统防护设置中核对。',
                'Defender status unavailable. Check your system protection settings.',
              )}
            </p>
          )}
        </section>
        {data && (
          <>
            <section className="panel">
              <h2>
                <Monitor size={18} />
                {tr('默认执行环境', 'Default execution')}
              </h2>
              <dl>
                <dt>{tr('命令后端', 'Backend')}</dt>
                <dd>
                  {data.backend === 'approval-host'
                    ? executionLabels(zh, undefined)['approval-host']
                    : data.backend}
                </dd>
                <dt>{tr('网络策略', 'Network policy')}</dt>
                <dd>
                  {data.network === 'deny'
                    ? tr('禁止', 'Denied')
                    : data.network === 'host'
                      ? tr('允许', 'Allowed')
                      : tr('未知', 'Unknown')}
                </dd>
                <dt>{tr('原生电脑助手', 'Native desktop')}</dt>
                <dd>{state(data.native)}</dd>
              </dl>
              <p>
                {tr(
                  '在临时目录检查已保存的默认环境。对话可另选环境。',
                  'Checks the saved default in a temporary directory. Chats may override it.',
                )}
              </p>
              <button
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    setCheck(undefined);
                    setCheck(await api('/execution/check', {}));
                  })
                }
              >
                {tr('测试执行环境', 'Check readiness')}
              </button>
              {check && <ExecutionReport check={check} zh={zh} />}
            </section>
            <section className="panel">
              <h2>
                <Plug size={18} />
                {tr('外部连接', 'Connections')}
              </h2>
              <dl>
                <dt>{tr('配对设备 / 可控制', 'Paired / control')}</dt>
                <dd>
                  {data.devices} / {data.control}
                </dd>
                <dt>{tr('聊天渠道 / 远程审批', 'Channels / remote approvals')}</dt>
                <dd>
                  {data.channels} / {data.remoteApprovals}
                </dd>
                <dt>{tr('外部工具 / HTTP', 'External tools / HTTP')}</dt>
                <dd>
                  {data.external} / {data.http}
                </dd>
                <dt>{tr('命令钩子', 'Command hooks')}</dt>
                <dd>{data.commandHooks}</dd>
              </dl>
              {data.legacyDesktop && (
                <p>{tr('旧版电脑操作连接仍启用。', 'Legacy desktop adapter also enabled.')}</p>
              )}
              <button onClick={() => navigate('personal')}>{tr('管理设备', 'Devices')}</button>
              <button onClick={() => navigate('chatConnections')}>
                {tr('聊天渠道', 'Channels')}
              </button>
              <button onClick={() => navigate('plugins')}>{tr('插件', 'Plugins')}</button>
            </section>
            <section className="panel">
              <h2>
                <KeyRound size={18} />
                {tr('权限与审批', 'Permissions')}
              </h2>
              <dl>
                <dt>{tr('待审批', 'Pending approvals')}</dt>
                <dd>{data.liveApprovals}</dd>
                <dt>{tr('信任模式对话', 'Trusted conversations')}</dt>
                <dd>{data.trusted}</dd>
                <dt>{tr('自动审核对话', 'Auto-review chats')}</dt>
                <dd>{data.auto}</dd>
                <dt>{tr('未过期授权', 'Unexpired grants')}</dt>
                <dd>{data.grantCount}</dd>
              </dl>
              <p>
                {tr(
                  '只统计未归档主对话的权限。撤销授权会让后续匹配操作重新申请。',
                  'Permissions count unarchived root chats. Revoking a grant requires a new review next time.',
                )}
              </p>
              <button onClick={() => navigate('settings')}>
                {tr('检查执行和审核设置', 'Review settings')}
              </button>
            </section>
          </>
        )}
      </div>
      {!!data?.grantCount && (
        <section className="panel">
          <h2>
            {tr(
              '已记住的范围 · 按到期时间显示前 100 项',
              'Remembered scopes · first 100 by expiration',
            )}
          </h2>
          {data.grants.map((g) => (
            <div key={g.id} className="security-grant">
              <span>
                {titles.get(g.conversationId) || g.conversationId} · {g.id.slice(0, 8)} ·{' '}
                {new Date(g.expiresAt).toLocaleString()} · {tr('剩余', 'Remaining')} {g.remaining}
              </span>
              {g.id === selected ? (
                <>
                  <button disabled={busy} onClick={() => select(undefined)}>
                    {tr('取消', 'Cancel')}
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        await api(
                          '/approval-grants/' + encodeURIComponent(g.id),
                          undefined,
                          'DELETE',
                        );
                        refresh((x) => x + 1);
                      })
                    }
                  >
                    <Check size={14} />
                    {tr('确认撤销', 'Confirm revocation')}
                  </button>
                </>
              ) : (
                <button disabled={busy} onClick={() => select(g.id)}>
                  {tr('撤销', 'Revoke')}
                </button>
              )}
            </div>
          ))}
        </section>
      )}
      <section className="panel">
        <h2>
          <FileCheck size={18} />
          {tr('外部安全报告', 'External reports')}
        </h2>
        <p>
          {tr(
            '读取 SARIF 2.1.0 报告摘要（最多 5 MiB）。只在此窗口处理，不上传或执行报告内容。未连接 Daybreak 云端。',
            'Read a SARIF 2.1.0 summary (up to 5 MiB) in this window. No upload or execution. Daybreak cloud is not connected.',
          )}
        </p>
        <input
          type="file"
          accept=".sarif,.json,application/json"
          aria-label="SARIF"
          onChange={async (e) => {
            const n = ++generation.current;
            setReport(undefined);
            setInvalid(false);
            const file = e.target.files?.[0];
            if (!file) return;
            try {
              if (file.size > 5 * 1024 * 1024) throw Error();
              const value = reportSummary(JSON.parse(await file.text()));
              if (n === generation.current) setReport(value);
            } catch {
              if (n === generation.current) setInvalid(true);
            }
          }}
        />
        {invalid && (
          <p role="alert">
            {tr('报告过大、格式不支持或无法读取。', 'File too large, unsupported or unreadable.')}
          </p>
        )}
        {report && (
          <div aria-live="polite">
            <p>
              {report.tools.join(' · ')} · {report.runs} {tr('轮', 'runs')} · {report.total}{' '}
              {tr('条记录', 'results')}
            </p>
            <p>
              {Object.entries(report.counts)
                .map(([k, v]) => k + ' ' + v)
                .join(' · ')}
            </p>
            {(report.failed > 0 || report.missing > 0 || report.runs === 0) && (
              <p>{tr('存在执行失败或无结果的记录。', 'Incomplete, missing or failed runs.')}</p>
            )}
            <small>
              {tr(
                '仅按报告显式级别计数，未去重，不代表当前版本通过检查。',
                'Explicit levels only. Counts include duplicates and do not verify the current version.',
              )}
            </small>
          </div>
        )}
      </section>
    </div>
  );
}
