import { workspaceIntent, type LabWorkspacePolicy } from '../../shared/lab-workspace';
import { localLabOrigin } from '../api';
import { LabWorkspace } from './LabWorkspace';
import type { Settings } from '../../shared/types';
import { labMcpIntent, parseLabMcp } from '../../shared/lab-policy';

const sample = '/lab mcp sample';
const inventory = '/lab mcp inventory @0/lab-inventory.json';
const inventoryExample = JSON.stringify(
  {
    assets: [{ id: 'A1', ownerAssigned: true, inScope: true, reviewed: false }],
    findings: [{ id: 'F1', asset: 'A1', severity: 'medium', state: 'fixed', verified: false }],
    evidence: [{ finding: 'F1', redacted: true, integrityChecked: true }],
    credentials: [{ asset: 'A1', storage: 'vault', rotated: true }],
  },
  null,
  2,
);

export function LabHint({
  zh,
  task,
  draft,
  policy,
  running,
  project,
  attachments,
  disabled,
  fill,
}: {
  zh: boolean;
  task: string;
  draft: string;
  policy?: LabWorkspacePolicy;
  project: boolean;
  running: boolean;
  attachments: boolean;
  disabled: boolean;
  fill: (value: string) => void;
}) {
  if (running)
    return (
      <span>
        {zh ? '请等当前轮结束后再启动安全研究。' : 'Wait for the current turn to finish.'}
      </span>
    );
  if (attachments)
    return (
      <span>
        {zh ? '安全研究不接收附件，请先移除。' : 'Remove attachments before using the lab.'}
      </span>
    );
  const workspace = project && localLabOrigin();
  if (workspaceIntent(draft)) {
    if (!workspace)
      return (
        <span role="status">
          {zh
            ? '工作区仅在本机有执行权限的项目对话中可用。'
            : 'Use a local project chat with execution permission.'}
        </span>
      );
    if (policy === 'disabled')
      return (
        <span role="status">
          {zh
            ? '研究工作区已停用，可在设置 → MCP 中调整。'
            : 'Lab workspaces are disabled in Settings → MCP.'}
        </span>
      );
    return <LabWorkspace key={draft} {...{ zh, draft, fill, policy, disabled }} />;
  }
  const mcp = parseLabMcp(draft);
  const choose = !task || /^mcp$/i.test(task);
  const selection =
    mcp?.check === 'mcp-sample'
      ? zh
        ? '仅使用合成样例'
        : 'Synthetic sample only'
      : zh
        ? '检查脱敏清单中的资产、凭据存储与证据登记'
        : 'Check asset, credential storage and evidence records in a redacted inventory';
  return (
    <div className="lab-command">
      <span role="status">
        {!project
          ? zh
            ? '请在有执行权限的本机项目对话中使用安全研究。'
            : 'Use a local project chat with execution permission.'
          : mcp
            ? selection +
              (zh
                ? '。本人确认后在断网 Docker 中运行一次，不调用对话模型。'
                : '. One offline Docker run after approval. No chat model call.')
            : choose
              ? zh
                ? '输入自检或配置检查要求，或选择内置 MCP 填入草稿。每次需本人确认。'
                : 'Describe an offline check or draft a built-in MCP request. Each run needs your approval.'
              : labMcpIntent(draft)
                ? zh
                  ? '请检查指令格式，仅支持 ' + sample + ' 或 ' + inventory
                  : 'Use ' + sample + ' or ' + inventory
                : zh
                  ? '仅运行离线自检、内置样例或指定的 package.json / tsconfig.json 检查。'
                  : 'Offline checks, a built-in sample or a named package.json / tsconfig.json only.'}
      </span>
      {choose && (
        <div className="lab-choices">
          <button
            type="button"
            disabled={disabled || !workspace || policy === 'disabled'}
            onClick={() => fill('/lab workspace ')}
            title="/lab workspace"
          >
            {zh ? '研究工作区' : 'Lab workspace'}
          </button>
          <button
            type="button"
            disabled={disabled || !project}
            onClick={() => fill(sample)}
            title={sample}
          >
            {zh ? 'MCP 合成样例' : 'MCP sample'}
          </button>
          <button
            type="button"
            disabled={disabled || !project}
            onClick={() => fill(inventory)}
            title={inventory}
          >
            {zh ? 'MCP 脱敏清单' : 'MCP redacted inventory'}
          </button>
        </div>
      )}
    </div>
  );
}

export function LabMcpSettings({
  servers,
  policy,
  onPolicy,
  remove,
  zh,
}: {
  servers: Settings['mcp'];
  policy?: LabWorkspacePolicy;
  onPolicy?: (policy: LabWorkspacePolicy) => void;
  remove: (id: string) => void;
  zh: boolean;
}) {
  return (
    <div className="panel">
      <strong>{zh ? '安全研究 · 内置 MCP' : 'Defensive lab · Built-in MCP'}</strong>
      <p className="muted">
        {zh
          ? '在本机项目对话中输入 /lab 并按空格，选择研究工作区、样例或脱敏清单。每次需本人确认，在断网 Docker 中运行一次后退出，不会启动外部脚本或后台任务。'
          : 'Type /lab followed by a space in a local project chat and choose a workspace, sample or redacted inventory. Each check needs your confirmation and runs once in offline Docker without external scripts or background jobs.'}
      </p>
      {onPolicy && (
        <>
          <label>
            {zh ? '研究工作区授权上限' : 'Lab workspace permission limit'}
            <select
              value={policy ?? 'confirm-all'}
              onChange={(e) => onPolicy(e.target.value as LabWorkspacePolicy)}
            >
              <option value="disabled">{zh ? '停用工作区' : 'Disable workspaces'}</option>
              <option value="inspect">{zh ? '仅查看' : 'Read only'}</option>
              <option value="manage">
                {zh ? '查看和修改，禁止导出' : 'Read and modify, no exports'}
              </option>
              <option value="confirm-all">
                {zh ? '查看、修改及导出' : 'Read, modify and export'}
              </option>
            </select>
          </label>
          <p className="muted">
            {zh
              ? '所有操作均需本机本人逐次确认。此项仅限制 /lab workspace，不影响样例、脱敏清单、其他 MCP 或持续值守。工作区数据按项目和对话分开保存在本机。导出结果需手动下载，5 分钟内仅可下载一次。'
              : 'Every operation requires your local approval. This limit affects only /lab workspace. Samples, inventory checks, other MCP servers and unattended runs are unaffected. Records persist locally per project and conversation. Each export permits one manual download within 5 minutes.'}
          </p>
        </>
      )}
      <details>
        <summary>{zh ? '查看单次指令和清单格式' : 'Show commands and inventory format'}</summary>
        <p>
          <code>/lab workspace status</code>
          <br />
          <code>/lab workspace create W1</code>
          <br />
          <code>/lab workspace import W1 @0/lab-inventory.json</code>
          <br />
          <code>/lab workspace report W1</code>
        </p>
        <p>
          <code>{sample}</code>
        </p>
        <p>
          <code>{inventory}</code>
        </p>
        <p className="muted">
          {zh
            ? '只用脱敏清单。不要在请求或文件中填写真实凭据。'
            : 'Use a redacted inventory. Keep real credentials out of the request and file.'}
        </p>
        <p>
          {zh
            ? '在项目中准备 UTF-8 格式的 lab-inventory.json，最大 128 KiB。资产与发现只填编号。'
            : 'Save lab-inventory.json as UTF-8 in the project, up to 128 KiB. Use numbered aliases for assets and findings.'}
        </p>
        <pre>
          <code>{inventoryExample}</code>
        </pre>
      </details>
      {servers.map((server) => (
        <div key={server.id} className="row lab-quarantine">
          <strong>{zh ? '已隔离' : 'Quarantined'}</strong>
          <span>{server.name}</span>
          <button type="button" onClick={() => remove(server.id)}>
            {zh ? '仅移除配置' : 'Remove configuration only'}
          </button>
        </div>
      ))}
      {!!servers.length && (
        <p className="muted">
          {zh
            ? '旧研究服务已禁用，无法在普通 MCP 中编辑或启动。移除配置不会删除源码。'
            : 'Legacy lab services cannot be edited or started as regular MCP servers. Removing a configuration keeps its source files.'}
        </p>
      )}
    </div>
  );
}
