import type { Settings } from '../../shared/types';
import { defaultDockerLimits as defaults, commandPolicy } from '../../shared/execution';
import { executionLabels, hostGuardText, boundaryText } from './ExecutionBoundary';

const resources = [
  ['memoryMiB', '内存 (MiB)', 'Memory (MiB)', 256, 8192],
  ['pids', '进程上限', 'Process limit', 32, 512],
  ['cpus', 'CPU 核数', 'CPU cores', 1, 8],
] as const;

export function invalidDockerLimits(settings: Settings) {
  const values = settings.dockerLimits ?? defaults;
  return resources.some(
    ([k, , , min, max]) => !Number.isInteger(values[k]) || values[k] < min || values[k] > max,
  );
}

export function ExecutionSettings({
  value,
  onChange,
  zh,
}: {
  value: Settings;
  onChange: (next: Settings) => void;
  zh: boolean;
}) {
  const labels = executionLabels(zh, value.dockerWorkspace);
  const limits = value.dockerLimits ?? defaults;
  const choices = [
    ['docker', 'docker'],
    ['native-deny', 'native-windows', 'deny'],
    ['native-host', 'native-windows', 'host'],
    ['mxc', 'mxc'],
    ['approval-host', 'approval-host'],
  ] as const;
  return (
    <>
      <fieldset className="execution-modes">
        <legend>{zh ? '默认命令环境' : 'Default command environment'}</legend>
        {choices.map(([key, backend, network]) => (
          <label key={key} className="execution-mode" data-host={backend === 'approval-host'}>
            <input
              type="radio"
              name="execution-mode"
              checked={
                value.commandBackend === backend &&
                (backend !== 'native-windows' || (value.nativeNetwork ?? 'deny') === network)
              }
              onChange={() =>
                onChange({
                  ...value,
                  commandBackend: backend,
                  ...(backend === 'native-windows' ? { nativeNetwork: network } : {}),
                })
              }
            />
            <span>
              <strong>{labels[key]}</strong>
              <small>
                {boundaryText(
                  commandPolicy({ ...value, commandBackend: backend, nativeNetwork: network }),
                  zh,
                )}
              </small>
            </span>
          </label>
        ))}
        <small>
          {zh
            ? '保存后用于后续命令。对话可另选环境，隔离启动失败不会切换到宿主。文件工具、浏览器、MCP 和电脑操作另有权限。'
            : 'Saved changes apply to new commands. Chats can override the environment. Isolated commands never fall back to the host. File tools, browser, MCP and computer controls use separate permissions.'}
        </small>
      </fieldset>
      <div className="execution-guard">
        <label>
          {zh ? '宿主命令限制（所有对话）' : 'Host command policy (all chats)'}
          <select
            value={value.hostCommandPolicy ?? 'configured'}
            onChange={(e) =>
              onChange({
                ...value,
                hostCommandPolicy: e.target.value as Settings['hostCommandPolicy'],
                ...(e.target.value !== 'configured' && value.memberWorkspace === 'git'
                  ? { memberWorkspace: 'copy' as const }
                  : {}),
              })
            }
          >
            <option value="deny">{zh ? '禁止宿主命令' : 'Block host commands'}</option>
            <option value="manual">{zh ? '每次人工批准' : 'Always require manual approval'}</option>
            <option value="configured">{zh ? '按对话权限执行' : 'Use chat permissions'}</option>
          </select>
        </label>
        <small>{hostGuardText(value.hostCommandPolicy, zh)}</small>
        <label>
          {zh ? '协作成员的可写工作区' : 'Writable member workspace'}
          <select
            value={value.memberWorkspace ?? 'copy'}
            onChange={(e) =>
              onChange({ ...value, memberWorkspace: e.target.value as Settings['memberWorkspace'] })
            }
          >
            <option value="copy">{zh ? '过滤副本（默认）' : 'Filtered copy (default)'}</option>
            <option
              value="git"
              disabled={(value.hostCommandPolicy ?? 'configured') !== 'configured'}
            >
              {zh ? '独立 Git 工作树' : 'Private Git worktree'}
            </option>
          </select>
        </label>
        <small>
          {zh
            ? '独立工作树会用本机 Git 保存过滤后的初始版本，包含未提交文件，不读取原分支历史。仅在宿主命令按对话权限执行时可用。合并仍需核对。'
            : 'Private worktrees use system Git to record a filtered baseline including uncommitted files, without original branch history. Requires the default host policy. Merges remain subject to review.'}
        </small>
      </div>
      <div className="form-grid execution-runtime">
        <label>
          {zh ? 'Windows 隔离运行时 Python 路径' : 'Python path for Windows isolation'}
          <input
            placeholder="C:\Python311\python.exe"
            value={value.nativePython || ''}
            onChange={(e) => onChange({ ...value, nativePython: e.target.value })}
          />
        </label>
        <label>
          {zh ? 'Docker 工作区（所有对话）' : 'Docker workspace (all chats)'}
          <select
            value={value.dockerWorkspace ?? 'project'}
            onChange={(e) =>
              onChange({ ...value, dockerWorkspace: e.target.value as Settings['dockerWorkspace'] })
            }
          >
            <option value="snapshot">
              {zh ? '一次性副本 · 不写回' : 'Disposable copy · discard changes'}
            </option>
            <option value="project">
              {zh ? '直接读写项目目录' : 'Read and write project files'}
            </option>
          </select>
        </label>
      </div>
      <p className="muted">
        {value.dockerWorkspace === 'snapshot'
          ? zh
            ? '副本会过滤部分敏感文件、依赖和构建目录，无法保证排除全部秘密。适合只查看输出的测试。需要保存产物时，先确认命令可信再选择直接读写。'
            : 'Snapshots exclude some sensitive files, dependencies and build folders. They may still contain secrets. Use them for output-only tests. To keep artifacts, review commands before allowing direct writes.'
          : zh
            ? 'Docker 需要本机服务和预装镜像。直接读写时，容器可以读取项目中的敏感文件并修改原件。'
            : 'Docker needs a running service and a local image. Direct access lets commands read sensitive project files and change originals.'}
      </p>
      <div className="form-grid execution-runtime">
        <label>
          {zh ? 'Docker 镜像' : 'Docker image'}
          <input
            value={value.dockerImage ?? ''}
            onChange={(e) => onChange({ ...value, dockerImage: e.target.value })}
          />
        </label>
        <label>
          {zh ? 'Docker 非 root 用户 UID:GID' : 'Docker non-root UID:GID'}
          <input
            value={value.dockerUser ?? '1000:1000'}
            onChange={(e) => onChange({ ...value, dockerUser: e.target.value })}
          />
        </label>
      </div>
      <fieldset className="docker-limits">
        <legend>{zh ? '每条 Docker 命令的资源上限' : 'Limits per Docker command'}</legend>
        {resources.map(([key, cn, en, min, max]) => (
          <label key={key}>
            {zh ? cn : en}
            <input
              type="number"
              min={min}
              max={max}
              step={1}
              required
              value={Number.isFinite(limits[key]) ? limits[key] : ''}
              aria-invalid={
                !Number.isInteger(limits[key]) || limits[key] < min || limits[key] > max
              }
              onChange={(e) =>
                onChange({ ...value, dockerLimits: { ...limits, [key]: e.target.valueAsNumber } })
              }
            />
            <small>
              {min}–{max}
            </small>
          </label>
        ))}
        <button type="button" onClick={() => onChange({ ...value, dockerLimits: { ...defaults } })}>
          {zh ? '恢复资源默认值' : 'Reset limits'}
        </button>
      </fieldset>
    </>
  );
}
