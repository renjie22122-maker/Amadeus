import { useState } from 'react';
import {
  parseLabWorkspace,
  workspaceAllowed,
  workspaceLevels,
  type LabWorkspacePolicy,
  type WorkspaceAction,
} from '../../shared/lab-workspace';

// Keep this builder declarative. Only the shared parser decides whether a draft is complete.
const yesNo = ['yes', 'no'];
const fields: Record<string, [string, string, string | string[]]> = {
  key: ['工作区编号', 'Workspace ID', 'W1'],
  path: ['脱敏清单', 'Redacted inventory', '@0/lab-inventory.json'],
  asset: ['资产编号', 'Asset ID', 'A1'],
  to: ['目标资产', 'Target', 'A2'],
  finding: ['发现编号', 'Finding ID', 'F1'],
  page: ['页码（可选）', 'Page (optional)', '1–100'],
  version: ['版本号', 'Revision', '1'],
  next: ['对照版本', 'Compare with', '2'],
  owner: ['有负责人', 'Has owner', yesNo],
  scope: ['授权范围内', 'In scope', yesNo],
  reviewed: ['已复核', 'Reviewed', yesNo],
  category: [
    '类别（可选）',
    'Type (optional)',
    ['service', 'library', 'device', 'application', 'other'],
  ],
  severity: ['严重性', 'Severity', ['low', 'medium', 'high', 'critical']],
  state: ['状态', 'Status', ['open', 'fixed', 'accepted']],
  verified: ['已复验', 'Verified', yesNo],
  issue: [
    '类别（可选）',
    'Type (optional)',
    ['config', 'dependency', 'identity', 'data', 'process', 'other'],
  ],
  relation: ['关系', 'Relation', ['depends-on', 'related', 'contains']],
  redacted: ['已脱敏', 'Redacted', yesNo],
  integrity: ['已验完整性', 'Integrity checked', yesNo],
  storage: ['存储方式', 'Storage', ['vault', 'plaintext', 'unknown']],
  rotated: ['已轮换', 'Rotated', yesNo],
  format: ['导出格式', 'Format', ['json', 'md', 'csv']],
};
const choices: Record<string, string> = {
  yes: '是',
  no: '否',
  service: '服务',
  library: '库',
  device: '设备',
  application: '应用',
  other: '其他',
  low: '低',
  medium: '中',
  high: '高',
  critical: '严重',
  open: '未解决',
  fixed: '已修复',
  accepted: '已接受',
  config: '配置',
  dependency: '依赖',
  identity: '身份',
  data: '数据',
  process: '流程',
  'depends-on': '依赖',
  related: '关联',
  contains: '包含',
  vault: '凭据库',
  plaintext: '明文',
  unknown: '未知',
  json: 'JSON',
  md: 'Markdown',
  csv: 'CSV',
};
const actions: Record<WorkspaceAction, [string, string, ...string[]]> = {
  list: ['工作区列表', 'Workspaces'],
  status: ['环境核对', 'Environment check'],
  show: ['工作区概览', 'Overview'],
  assets: ['资产清单', 'Assets', 'asset', 'page'],
  findings: ['发现清单', 'Findings', 'finding', 'page'],
  graph: ['资产关系', 'Relationships', 'asset', 'page'],
  evidence: ['证据登记', 'Evidence', 'finding', 'page'],
  credentials: ['凭据状态', 'Credential status', 'asset', 'page'],
  score: ['评估结果', 'Score'],
  report: ['研究报告', 'Report'],
  timeline: ['版本历史', 'History'],
  compare: ['比较版本', 'Compare', 'version', 'next'],
  create: ['新建工作区', 'Create workspace'],
  import: ['导入清单', 'Import inventory', 'path'],
  asset: ['登记资产', 'Record asset', 'asset', 'owner', 'scope', 'reviewed', 'category'],
  finding: [
    '登记发现',
    'Record finding',
    'finding',
    'asset',
    'severity',
    'state',
    'verified',
    'issue',
  ],
  update: ['更新发现', 'Update finding', 'finding', 'state', 'verified'],
  link: ['关联资产', 'Link assets', 'asset', 'to', 'relation'],
  attest: ['登记证据状态', 'Record evidence status', 'finding', 'redacted', 'integrity'],
  credential: ['登记凭据状态', 'Record credential status', 'asset', 'storage', 'rotated'],
  rollback: ['回退版本', 'Roll back', 'version'],
  archive: ['归档工作区', 'Archive workspace'],
  restore: ['恢复工作区', 'Restore workspace'],
  export: ['导出结果', 'Export results', 'format'],
};
const verbs = Object.keys(actions) as WorkspaceAction[];
type Props = {
  zh: boolean;
  draft: string;
  policy?: LabWorkspacePolicy;
  disabled: boolean;
  fill: (value: string) => void;
};

export function LabWorkspace({ zh, draft, policy, disabled, fill }: Props) {
  const [verb, select] = useState<WorkspaceAction>('list');
  const [values, setValues] = useState<Record<string, string>>({});
  const command = parseLabWorkspace(draft);
  const action = command?.action ?? verb;
  const level = workspaceLevels[action];
  const allowed = workspaceAllowed(policy, level);
  const levels = zh
    ? { read: '查看', write: '修改', export: '导出' }
    : { read: 'Read', write: 'Modify', export: 'Export' };
  const parameters =
    action === 'list' || action === 'status' ? [] : ['key', ...actions[action].slice(2)];
  const paged = parameters.includes('page');
  const required = (id: string) =>
    !['issue', 'category', 'page'].includes(id) && !(paged && ['asset', 'finding'].includes(id));
  const proposed = [
    '/lab workspace',
    action,
    ...parameters.map((id) => values[id]).filter(Boolean),
  ].join(' ');
  // The parser allows a single filter OR page. Prevent a mistyped ID from turning
  // into an unfiltered page request, and reject stray whitespace between fields.
  const valid =
    parameters.every((id) => {
      const value = values[id];
      if (!value) return !required(id);
      if (/\s/.test(value)) return false;
      if (paged) return id === 'page' ? /^\d+$/.test(value) : !/^\d+$/.test(value);
      return true;
    }) && !!parseLabWorkspace(proposed);
  const language = zh ? 0 : 1;
  const denied = zh
    ? '超出授权上限，可在设置 → MCP 中调整。'
    : 'Exceeds the limit in Settings → MCP.';
  const help = zh
    ? '只填编号与状态，勿填真实凭据。'
    : 'Use IDs and status only. Never enter secrets.';
  return (
    <div className="lab-command lab-workspace">
      <div className="lab-choices">
        <strong>
          {zh ? '研究工作区' : 'Lab workspace'} · {levels[level]}
        </strong>
        {command ? (
          <span>
            {actions[action][language]} {command.key}
          </span>
        ) : (
          <select
            disabled={disabled}
            aria-label={zh ? '工作区操作' : 'Workspace action'}
            value={action}
            onChange={(e) => {
              select(e.target.value as WorkspaceAction);
              setValues({ key: values.key || '' });
            }}
          >
            {(['read', 'write', 'export'] as const).map((scope) => (
              <optgroup key={scope} label={levels[scope]}>
                {verbs
                  .filter((v) => workspaceLevels[v] === scope)
                  .map((v) => (
                    <option key={v} value={v} disabled={!workspaceAllowed(policy, scope)}>
                      {actions[v][language]}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        )}
        {!command &&
          parameters.map((id) => {
            const [cn, en, options] = fields[id];
            const label =
              (zh ? cn : en) +
              (paged && ['asset', 'finding'].includes(id) ? (zh ? '（可选）' : ' (optional)') : '');
            const change = (value: string) => setValues({ ...values, [id]: value });
            return (
              <label key={id} className={id === 'path' ? 'lab-path' : ''}>
                {label}
                {Array.isArray(options) ? (
                  <select
                    disabled={disabled}
                    value={values[id] || ''}
                    onChange={(e) => change(e.target.value)}
                  >
                    <option value="">—</option>
                    {options.map((x) => (
                      <option key={x} value={x}>
                        {zh ? choices[x] : x}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={disabled}
                    maxLength={id === 'path' ? 300 : 18}
                    placeholder={options}
                    value={values[id] || ''}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault();
                    }}
                    onChange={(e) => {
                      const token = e.target.value.trim();
                      change(
                        ['asset', 'to', 'finding', 'key'].includes(id)
                          ? token.toUpperCase()
                          : token,
                      );
                    }}
                  />
                )}
              </label>
            );
          })}
        {command ? (
          <button type="button" disabled={disabled} onClick={() => fill('/lab workspace ')}>
            {zh ? '重新选择' : 'Change action'}
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled || !allowed || !valid}
            onClick={() => fill(proposed)}
          >
            {zh ? '填入草稿' : 'Insert draft'}
          </button>
        )}
      </div>
      <span role="status">
        {!allowed
          ? denied
          : !command && !/^\/lab workspace\s*$/.test(draft)
            ? zh
              ? '指令无效，请检查参数或重新填入草稿。'
              : 'Invalid command. Review the arguments or replace the draft.'
            : (zh ? '提交后需本人单次确认。' : 'Each submission requires your confirmation. ') +
              (level === 'export'
                ? zh
                  ? '5 分钟内仅可在本机下载一次。'
                  : 'One local download within 5 minutes.'
                : action === 'create'
                  ? zh
                    ? '编号 W1 至 W9999，数据保存在本机当前项目的本对话中。'
                    : 'Use W1–W9999. Data stays in this local project chat.'
                  : help)}
      </span>
    </div>
  );
}
