import { Shield } from 'lucide-react';
import { ControlPopover } from './ControlPopover';
import type { Conversation, Settings } from '../../shared/types';
import { executionSettings } from '../../shared/execution';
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
  const choices = [
    ['approval-host', zh ? '宿主执行' : 'Host execution'],
    ['native-host', zh ? 'AppContainer · 文件隔离' : 'AppContainer · Files'],
    ['native-deny', zh ? 'AppContainer · 严格离线' : 'AppContainer · Offline'],
    ['mxc', zh ? 'Windows MXC · 临时工作区' : 'Windows MXC · Scratch workspace'],
    ['docker', zh ? 'Docker · 离线容器' : 'Docker · Offline'],
  ];
  return (
    <ControlPopover
      command="permissions"
      prefix={zh ? '权限与安全' : 'Access'}
      compactLabel={
        zh
          ? undefined
          : continuous
            ? 'Continuous'
            : {
                'read-only': 'Read only',
                ask: 'Ask first',
                auto: 'Auto-review',
                trusted: 'Trusted',
              }[conversation.permission]
      }
      label={continuous ? continuousLabel : names[conversation.permission]}
      icon={<Shield size={15} />}
      disabled={false}
    >
      <div className="security-control">
        <strong>{zh ? '当前对话的权限与安全' : 'Access and security for this chat'}</strong>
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
                    ? '取消逐次命令审批？所选隔离仍生效；宿主模式下命令拥有你的账号权限。'
                    : 'Disable per-command approval? Isolation remains enforced; host commands have your account permissions.',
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
                ? '需要你决定的步骤会暂缓，不会自动重试。助手会继续独立工作，必要时仍会中断。复核可能产生模型费用。支持的任务可按回执等待最多 72 小时，仍受任务预算限制。请保持电脑唤醒和后台运行。'
                : 'Decisions are deferred while independent work continues. Unresolved decisions can still interrupt a run. Review may use model credits. Deferred actions are never retried automatically. Supported jobs can wait up to 72 hours per receipt within task limits. Keep the computer awake and the backend running.'}
            </p>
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
                    ? '改为宿主执行？命令将不受 OS 文件隔离，使用你的账号权限。'
                    : 'Use host execution without OS file isolation, with your account permissions?',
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
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <p className="muted">
          {readonly
            ? zh
              ? '只读：不能修改文件或执行命令。恢复执行权限后使用下方环境。'
              : 'Read only: file writes and command execution are disabled. The selected environment applies when execution is enabled.'
            : mode === 'approval-host'
              ? zh
                ? '无 OS 文件隔离。批准后的命令使用宿主账号权限。'
                : 'No OS file isolation. Approved commands run with host account permissions.'
              : mode === 'native-host'
                ? zh
                  ? '文件访问由 AppContainer 限制；允许网络。审批不会解除隔离。'
                  : 'AppContainer restricts file access; networking is allowed. Approval does not remove isolation.'
                : mode === 'docker'
                  ? zh
                    ? '需 Docker 和本地镜像；离线运行，仅挂载执行目录。不可用时拒绝执行。'
                    : 'Requires Docker and a local image; runs offline with the execution directory mounted. Unavailable backends reject execution.'
                  : zh
                    ? '文件隔离并预检断网。预检失败会拒绝执行，不退回宿主。'
                    : 'File isolation with offline preflight. Failed checks reject execution; no host fallback.'}
        </p>
        {conversation.permission === 'auto' && (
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
            ? '仅影响本对话。解释器与镜像在设置中配置。'
            : 'Applies to this chat only. Configure interpreters and images in Settings.'}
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
