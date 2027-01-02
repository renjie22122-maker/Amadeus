import { Shield, ShieldAlert } from 'lucide-react';
import { executionLabels, boundaryText, hostGuardText } from './ExecutionBoundary';
import { ControlPopover } from './ControlPopover';
import type { Conversation, Settings } from '../../shared/types';
import { commandPolicy, executionSettings } from '../../shared/execution';
export function SecurityControl({
  conversation,
  settings,
  disabled,
  running = false,
  zh,
  onChange,
}: {
  conversation: Conversation;
  settings: Settings;
  disabled: boolean;
  running?: boolean;
  zh: boolean;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const effective = executionSettings(settings, conversation),
    readonly = conversation.permission === 'read-only';
  const continuous = conversation.permission === 'auto' && conversation.continuousReview === true;
  const continuousLabel = zh ? '持续值守' : 'Continuous review';
  const recovery = settings.recoveryPlugin;
  const resumeBoards =
    recovery?.mode !== 'off' && recovery?.resumeOnRestart && recovery?.resumePlans;
  const mode =
    effective.commandBackend === 'native-windows'
      ? 'native-' + (effective.nativeNetwork || 'deny')
      : effective.commandBackend;
  const names: Record<string, string> = {
    'read-only': zh ? '只读' : 'Read only',
    ask: zh ? '执行前询问' : 'Ask before execution',
    auto: zh ? '帮我审批' : 'Approve for me',
    trusted: zh ? '无需逐次审批' : 'No per-command approval',
  };
  const choices = Object.entries(executionLabels(zh, effective.dockerWorkspace));
  const host = mode === 'approval-host';
  const guard = effective.hostCommandPolicy;
  const policy = commandPolicy(effective);
  const noSandbox = host && !readonly && guard !== 'deny';
  const constrained = host && !readonly && (guard === 'manual' || guard === 'deny');
  const label = constrained
    ? guard === 'deny'
      ? zh
        ? '宿主命令已禁用'
        : 'Host commands blocked'
      : zh
        ? '宿主逐条确认'
        : 'Manual host approval'
    : continuous
      ? continuousLabel
      : names[conversation.permission];
  return (
    <ControlPopover
      command="permissions"
      prefix={zh ? '权限与安全' : 'Access'}
      compactLabel={
        constrained
          ? label
          : zh
            ? noSandbox
              ? label
              : undefined
            : continuous
              ? 'Continuous'
              : {
                  'read-only': 'Read only',
                  ask: 'Ask first',
                  auto: 'Auto-review',
                  trusted: 'Trusted',
                }[conversation.permission]
      }
      label={label + (noSandbox ? (zh ? ' · 无沙箱' : ' · No sandbox') : '')}
      icon={noSandbox ? <ShieldAlert size={15} className="host-notice" /> : <Shield size={15} />}
      disabled={false}
    >
      <div className="security-control">
        <strong>{zh ? '当前对话的权限与安全' : 'Access and security for this chat'}</strong>
        {host && !readonly && (
          <div className="execution-guard" role="note">
            <strong>{zh ? '宿主执行 · 无沙箱' : 'Host execution · No sandbox'}</strong>
            <p>{hostGuardText(guard, zh)}</p>
          </div>
        )}
        {running && (
          <p className="muted">
            {zh
              ? '运行中审批方式和执行环境保持不变。'
              : 'Approval mode and execution environment stay fixed during this run.'}
          </p>
        )}
        <label>
          {zh ? '审批方式' : 'Approval'}
          <select
            disabled={disabled || running}
            value={conversation.permission}
            onChange={(e) => {
              const permission = e.target.value;
              if (
                permission === 'trusted' &&
                !confirm(
                  zh
                    ? '取消对话中的逐次命令审批？隔离和全局宿主命令限制仍然生效。'
                    : 'Disable individual approvals for this chat? Isolation and global host restrictions still apply.',
                )
              )
                return;
              onChange({ permission });
            }}
          >
            {Object.entries(names).map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
        </label>
        {conversation.permission === 'auto' && (
          <div>
            <label className="checkbox">
              <input
                type="checkbox"
                role="switch"
                aria-label={continuousLabel}
                checked={continuous}
                disabled={disabled}
                onChange={(event) => onChange({ continuousReview: event.target.checked })}
              />
              <strong>{continuousLabel}</strong>
              <span className="control-value" aria-hidden="true">
                {continuous ? (zh ? '已开启' : 'On') : zh ? '未开启' : 'Off'}
              </span>
            </label>
            {running && (
              <p className="muted">
                {zh
                  ? '更改从下一项请求生效，正在审核或等待你处理的请求保持原样。'
                  : 'Changes apply to the next request. Reviews in progress and pending requests stay unchanged.'}
              </p>
            )}
            <p className="muted">
              {zh
                ? '开启后，助手会在本轮权限和预算内核验已有产物，自动接续可执行的任务。不会唤醒历史任务或恢复手动停止的工作。需要你决定的步骤会暂缓，不自动重试。接续可能产生模型费用。支持的任务可按回执等待最多 72 小时，请保持电脑唤醒和后台运行。'
                : 'When enabled, the assistant checks existing outputs and continues available tasks within this run’s permissions and budget. Older runs and manually stopped work stay stopped. Steps needing your decision are deferred without automatic retries. Continuing may use model credits. Supported jobs can wait up to 72 hours per receipt. Keep the computer awake and the backend running.'}
            </p>
            {continuous &&
              !conversation.parentId &&
              !conversation.remoteChatOnly &&
              !conversation.remoteMemoryOnly &&
              !conversation.remoteSharedKnowledge && (
                <p className="muted">
                  {resumeBoards
                    ? zh
                      ? '重启接续已开启。Swarm 仅在主任务和所有在途子任务通过检查后接续。'
                      : 'Restart recovery is on. Swarm resumes only if the lead and all active subtasks pass the checks.'
                    : zh
                      ? '重启接续未开启。可在「设置 → 执行与权限 → 自动恢复插件」开启任务板和 Swarm 接续。'
                      : 'Restart recovery is off. Enable it for boards and Swarm in Settings → Execution and permissions → Automatic recovery plugin.'}
                </p>
              )}
          </div>
        )}
        <label>
          {zh ? '执行环境' : 'Execution environment'}
          <select
            disabled={disabled || running || readonly}
            value={mode}
            onChange={(e) => {
              const v = e.target.value;
              if (
                v === 'approval-host' &&
                !confirm(
                  zh
                    ? '改为无沙箱的宿主执行？命令可使用你的账号权限访问项目外文件和网络。'
                    : 'Switch to host execution without a sandbox? Commands can access files outside the project and use your network.',
                )
              )
                return;
              onChange({
                execution: {
                  backend: v.startsWith('native-') ? 'native-windows' : v,
                  network: v === 'native-host' || v === 'approval-host' ? 'host' : 'deny',
                },
              });
            }}
          >
            {choices.map(([v, n]) => (
              <option key={v} value={v} disabled={v === 'approval-host' && guard === 'deny'}>
                {n}
              </option>
            ))}
          </select>
        </label>
        {(!host || guard !== 'deny' || readonly) && (
          <p className="muted">
            {readonly
              ? zh
                ? '只读模式不能修改文件或执行命令。'
                : 'Read-only mode blocks file changes and commands.'
              : policy && boundaryText(policy, zh)}
          </p>
        )}
        {conversation.permission === 'auto' && (!host || !guard || guard === 'configured') && (
          <p className="muted">
            {zh
              ? '独立模型会审核操作，但无法保证识别所有风险。遇到风险、依据不足或审核失败时，可能需要你确认。'
              : 'An independent model reviews actions but may miss risks. Risk, incomplete evidence or review failures may require your confirmation.'}
          </p>
        )}
        {!conversation.projectId && (
          <p className="muted">
            {zh
              ? '普通对话仍不能执行项目命令；先绑定项目。'
              : 'Project commands also require a linked project.'}
          </p>
        )}
        <small>
          {zh
            ? '审批方式与环境仅影响本对话。宿主命令限制、解释器与 Docker 工作区在全局设置中配置。'
            : 'Approval and execution choices apply to this chat. Host restrictions, interpreters and Docker workspaces are configured globally.'}
        </small>
        {conversation.execution && (
          <button
            disabled={disabled || running}
            onClick={() => {
              if (
                confirm(
                  zh
                    ? '使用全局默认环境？默认设置可能具有更宽的文件或网络权限。'
                    : 'Use the global default? It may allow wider file or network access.',
                )
              )
                onChange({ execution: null });
            }}
          >
            {zh ? '恢复全局默认环境' : 'Use global default environment'}
          </button>
        )}
      </div>
    </ControlPopover>
  );
}
