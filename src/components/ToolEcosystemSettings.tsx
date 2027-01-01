import { SpecialistsPanel } from './SpecialistsPanel';
import type { Settings } from '../../shared/types';
import { isQuarantinedMcp } from '../../shared/lab-policy';
import { ActionRulesPanel } from './ActionRulesPanel';
export function ToolEcosystemSettings({ value, setValue, zh }: any) {
  return (
    <section className="panel">
      <h2>{zh ? '工具生态与自动规则' : 'Tool ecosystem and rules'}</h2>
      <p className="muted">
        {zh
          ? '桌面和浏览器工具可在 MCP 页配置。'
          : 'Configure desktop and browser adapters under MCP.'}
      </p>
      <SpecialistsPanel value={value} setValue={setValue} zh={zh} />
      <ActionRulesPanel value={value} setValue={setValue} zh={zh} />
      <details>
        <summary>{zh ? '技能与扩展来源目录' : 'Skill and extension source catalog'}</summary>
        <p>
          {zh
            ? '这是来源目录，不是安全认证市场。先审查并下载到本机，再通过技能页导入；不会自动执行远程安装脚本。'
            : 'This is a source catalog, not a security certification marketplace. Review and download locally, then import on the Skills page. No remote installation scripts run automatically.'}
        </p>
        <ul>
          <li>
            <a href="https://github.com/anthropics/skills" target="_blank" rel="noreferrer">
              Anthropic Skills
            </a>
          </li>
          <li>
            <a href="https://github.com/openai/skills" target="_blank" rel="noreferrer">
              OpenAI Skills
            </a>
          </li>
          <li>
            <a href="https://github.com/microsoft/playwright-mcp" target="_blank" rel="noreferrer">
              Playwright MCP
            </a>
          </li>
          <li>
            <a href="https://registry.modelcontextprotocol.io" target="_blank" rel="noreferrer">
              MCP Registry
            </a>
          </li>
        </ul>
      </details>
      <details>
        <summary>{zh ? '工具 Hooks · 确定性规则' : 'Tool hooks · deterministic rules'}</summary>
        <p className="muted">
          {zh
            ? '规则可拒绝、记录通知或运行命令。命令继续走现有审批与台账，每次外层工具最多触发 8 个命令。留空项目 ID 表示全局；工具名可填 *。'
            : 'Rules deny, notify or run a command through normal approvals and effects (at most eight hook commands per outer call). Empty project ID applies globally. Tool may be *.'}
        </p>
        {(value.hooks || []).map((h: any, i: number) => (
          <div className="form-grid" key={h.id}>
            <label>
              {zh ? '启用' : 'Enabled'}
              <input
                type="checkbox"
                checked={h.enabled}
                onChange={(e) =>
                  setValue({
                    ...value,
                    hooks: value.hooks.map((v: any, j: number) =>
                      j === i ? { ...v, enabled: e.target.checked } : v,
                    ),
                  })
                }
              />
            </label>
            {['tool', 'message', 'projectId', 'command'].map((k) => (
              <label key={k}>
                {k}
                <input
                  value={h[k] || ''}
                  onChange={(e) =>
                    setValue({
                      ...value,
                      hooks: value.hooks.map((v: any, j: number) =>
                        j === i ? { ...v, [k]: e.target.value } : v,
                      ),
                    })
                  }
                />
              </label>
            ))}
            <label>
              {zh ? '时机' : 'Stage'}
              <select
                value={h.stage}
                onChange={(e) =>
                  setValue({
                    ...value,
                    hooks: value.hooks.map((v: any, j: number) =>
                      j === i
                        ? {
                            ...v,
                            stage: e.target.value,
                            action:
                              e.target.value.startsWith('after') ||
                              (v.action === 'command' &&
                                ![
                                  'beforeTool',
                                  'afterTool',
                                  'beforeCommand',
                                  'afterCommand',
                                ].includes(e.target.value))
                                ? 'notify'
                                : v.action,
                          }
                        : v,
                    ),
                  })
                }
              >
                <option value="beforeTool">beforeTool</option>
                <option value="afterTool">afterTool</option>
                <option value="beforeCommand">beforeCommand</option>
                <option value="afterCommand">afterCommand</option>
                <option value="beforeCompaction">beforeCompaction</option>
                <option value="afterCompaction">afterCompaction</option>
                <option value="beforeTaskComplete">beforeTaskComplete</option>
                <option value="afterTaskComplete">afterTaskComplete</option>
                <option value="beforeMemoryWrite">beforeMemoryWrite</option>
                <option value="afterMemoryWrite">afterMemoryWrite</option>
              </select>
            </label>
            <label>
              {zh ? '动作' : 'Action'}
              <select
                value={h.action}
                onChange={(e) =>
                  setValue({
                    ...value,
                    hooks: value.hooks.map((v: any, j: number) =>
                      j === i ? { ...v, action: e.target.value } : v,
                    ),
                  })
                }
              >
                <option value="notify">notify</option>
                {['beforeTool', 'afterTool', 'beforeCommand', 'afterCommand'].includes(h.stage) && (
                  <option value="command">command (approval applies)</option>
                )}
                {h.stage.startsWith('before') && <option value="deny">deny</option>}
              </select>
            </label>
            <button
              onClick={() =>
                setValue({ ...value, hooks: value.hooks.filter((_: any, j: number) => i !== j) })
              }
            >
              {zh ? '删除' : 'Remove'}
            </button>
          </div>
        ))}
        <button
          onClick={() =>
            setValue({
              ...value,
              hooks: [
                ...(value.hooks || []),
                {
                  id: crypto.randomUUID(),
                  enabled: false,
                  stage: 'beforeTool',
                  tool: '*',
                  action: 'notify',
                  message: 'Policy observation',
                },
              ],
            })
          }
        >
          {zh ? '添加规则' : 'Add rule'}
        </button>
      </details>
    </section>
  );
}

export function BuiltinAdapters({ value, setValue, zh }: any) {
  const indexOf = (builtin: 'computer' | 'browser') =>
    (value.mcp as Settings['mcp']).findIndex((s) => !isQuarantinedMcp(s) && s.builtin === builtin);
  const select = (builtin: 'computer' | 'browser') => {
    const index = indexOf(builtin);
    const id = 'mcp-enabled-' + (index < 0 ? value.mcp.length : index);
    if (index < 0)
      setValue({
        ...value,
        mcp: [
          ...value.mcp,
          {
            id: crypto.randomUUID(),
            name: builtin === 'browser' ? 'Browser · isolated profile' : 'Computer · Windows host',
            command: '',
            args: [],
            enabled: false,
            builtin,
            capability: builtin,
          },
        ],
      });
    requestAnimationFrame(() => {
      const input = document.getElementById(id);
      input?.scrollIntoView({ block: 'center' });
      input?.focus({ preventScroll: true });
    });
  };
  return (
    <div className="panel">
      <strong>{zh ? '内置操作工具' : 'Built-in controls'}</strong>
      <p className="muted">
        {zh
          ? '桌面工具可操作真实 Windows 桌面。独立浏览器使用本机网络。新增工具默认关闭，核对后勾选启用并保存，操作仍需按当前权限审批。'
          : 'Computer controls the real Windows desktop. Browser uses a separate profile and the host network. New entries start disabled. Review, enable and save. Existing approval rules apply.'}
      </p>
      <div className="row">
        {(['computer', 'browser'] as const).map((builtin) => {
          const label =
            builtin === 'computer'
              ? zh
                ? 'Windows 桌面'
                : 'Windows desktop'
              : zh
                ? '内置浏览器'
                : 'Browser';
          const exists = indexOf(builtin) >= 0;
          return (
            <button type="button" key={builtin} onClick={() => select(builtin)}>
              {(exists ? (zh ? '配置' : 'Configure') : zh ? '添加' : 'Add') + ' ' + label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
