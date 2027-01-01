import type { WorkspaceCommand } from '../../shared/lab-workspace.js';
import { workspaceAllowed } from '../../shared/lab-workspace.js';
import type { ToolContext } from '../contracts/tool-context.js';
import type { Project } from '../../shared/types.js';
import { NotStartedError } from '../foundation/errors.js';
import {
  inventoryProjection,
  parseInventory,
  inventoryReport,
  type LabInventory,
} from './lab-inventory.js';
import { assertInventoryReport, exportLabReport, renderLabReport } from './lab-report.js';
import { LabStore, type LabEntry } from './lab-store.js';
import { issueLabExport } from './lab-export.js';
import { isQuarantinedMcp } from '../../shared/lab-policy.js';
import { labHash, readLabDocument, labWorkerAvailable } from './research-lab.js';

function reject(code = 'LAB_STORE_INPUT'): never {
  throw new NotStartedError(code, 'Check the selected anonymous workspace, operation and version.');
}
function clean(input: unknown): LabInventory {
  try {
    return parseInventory(input);
  } catch {
    return reject();
  }
}
function upsert<T extends { id: string }>(rows: T[], row: T) {
  const i = rows.findIndex((x) => x.id === row.id);
  if (i < 0) rows.push(row);
  else rows[i] = { ...rows[i], ...row };
}
function change(cmd: WorkspaceCommand, previous: LabInventory) {
  const { action, args } = cmd;
  const [id, b, c, d, e, f] = args;
  const data = structuredClone(previous);
  switch (action) {
    case 'asset':
      upsert(data.assets, {
        id,
        ownerAssigned: b === 'yes',
        inScope: c === 'yes',
        reviewed: d === 'yes',
        ...(e ? { kind: e as LabInventory['assets'][number]['kind'] } : {}),
      });
      break;
    case 'finding':
      // Keep existing evidence attached only to its original asset.
      if (data.findings.some((row) => row.id === id && row.asset !== b)) reject();
      upsert(data.findings, {
        id,
        asset: b,
        severity: c as LabInventory['findings'][number]['severity'],
        state: d as LabInventory['findings'][number]['state'],
        verified: e === 'yes',
        ...(f ? { category: f as LabInventory['findings'][number]['category'] } : {}),
      });
      break;
    case 'update': {
      const row = data.findings.find((x) => x.id === id);
      if (!row) reject();
      Object.assign(row, { state: b, verified: c === 'yes' });
      break;
    }
    case 'attest':
      data.evidence.push({ finding: id, redacted: b === 'yes', integrityChecked: c === 'yes' });
      break;
    case 'credential': {
      const existing = data.credentials.filter((x) => x.asset === id);
      if (existing.length > 1) reject();
      const row = {
        asset: id,
        storage: b as LabInventory['credentials'][number]['storage'],
        rotated: c === 'yes',
      };
      if (existing.length) Object.assign(existing[0], row);
      else data.credentials.push(row);
      break;
    }
    case 'link':
      (data.links ??= []).push({
        from: id,
        to: b,
        kind: c as NonNullable<LabInventory['links']>[number]['kind'],
      });
      break;
    default:
      reject();
  }
  return clean(data);
}
function size(d: LabInventory) {
  return (
    '资产 ' +
    d.assets.length +
    ' · 发现 ' +
    d.findings.length +
    ' · 证据 ' +
    d.evidence.length +
    ' · 存储状态 ' +
    d.credentials.length +
    ' · 关系 ' +
    (d.links?.length ?? 0)
  );
}
function diff(a: LabEntry, b: LabEntry) {
  const lines = [
    '版本 ' +
      a.version +
      ' → ' +
      b.version +
      '。新增和移除按条目统计，证据、存储状态与关系的修改按移除再新增计算。',
  ];
  if (a.archived !== b.archived) lines.push(b.archived ? '工作区已归档。' : '工作区已恢复。');
  for (const [key, title] of [
    ['assets', '资产'],
    ['findings', '发现'],
    ['links', '关系'],
    ['evidence', '证据'],
    ['credentials', '存储状态'],
  ] as const) {
    const before = a.data[key] ?? [],
      after = b.data[key] ?? [];
    const counts = new Map<string, number>();
    const old = new Map<string, string>();
    const changed: string[] = [];
    function identity(row: (typeof before)[number]) {
      if ('id' in row) return row.id;
      if ('from' in row && row.kind === 'related') return [row.from, row.to].sort().join('/');
      return JSON.stringify(row);
    }
    for (const row of before) {
      const id = identity(row);
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if ('id' in row) old.set(id, JSON.stringify(row));
    }
    let added = 0;
    for (const row of after) {
      const id = identity(row),
        count = counts.get(id) ?? 0;
      if (!count) added++;
      else counts.set(id, count - 1);
      if ('id' in row && old.has(id) && old.get(id) !== JSON.stringify(row)) changed.push(id);
    }
    const removed = Array.from(counts.values()).reduce((n, v) => n + v, 0);
    lines.push(
      '- ' +
        title +
        ' · 新增 ' +
        added +
        ' · 移除 ' +
        removed +
        (changed.length
          ? ' · 修改 ' +
            changed.length +
            '（' +
            changed.slice(0, 16).join('、') +
            (changed.length > 16 ? '…' : '') +
            '）'
          : ''),
    );
  }
  return lines.join('\n');
}
const actions = {
  create: '新建',
  import: '导入清单',
  asset: '登记资产',
  finding: '登记发现',
  update: '更新状态',
  link: '添加关系',
  attest: '补充证据标记',
  credential: '登记存储状态',
  archive: '归档',
  restore: '恢复',
  rollback: '回滚',
  status: '环境核对',
  list: '列出工作区',
  show: '概览',
  timeline: '时间线',
  compare: '比较版本',
  score: '整改优先级',
  assets: '资产',
  findings: '发现',
  evidence: '证据状态',
  credentials: '凭据管理状态',
  graph: '关系图',
  report: '报告',
  export: '导出',
};
export function workspaceGate(c: ToolContext, cmd: WorkspaceCommand) {
  const project = c.store.maybe<Project>('project', c.conversation.projectId!);
  if (
    !project ||
    project.removedAt ||
    !workspaceAllowed(c.config.get().labWorkspacePolicy, cmd.level)
  )
    reject('LAB_WORKSPACE_POLICY');
}

// No untrusted code is loaded by this broker. It validates the proposed version
// locally, sends only flags to the single-use worker and publishes after cleanup.
export async function prepareWorkspace(c: ToolContext, cmd: WorkspaceCommand) {
  workspaceGate(c, cmd);
  const { action, args, level, key = '' } = cmd;
  const projectId = c.conversation.projectId!,
    conversationId = c.conversation.id,
    runId = c.run.id;
  const db = new LabStore(c.store, projectId, conversationId);
  const file = action === 'import' ? await readLabDocument(args[0], c.files) : undefined;
  const head = key ? db.get(key) : undefined;
  const version = head?.version ?? 0;
  const historic = (n: string) => db.get(key, Number(n)) ?? reject('LAB_STORE_MISSING');
  if (action === 'create' && head) reject('LAB_STORE_CONFLICT');
  if (key && !head && action !== 'create' && action !== 'import') reject('LAB_STORE_MISSING');
  if (
    (head?.archived && action !== 'restore' && action !== 'timeline') ||
    (!head?.archived && action === 'restore')
  )
    reject('LAB_STORE_ARCHIVED');
  let data: LabInventory = head?.data ?? {
    assets: [],
    findings: [],
    evidence: [],
    credentials: [],
  };
  let localText: string | undefined;
  if (action === 'status') {
    const settings = c.config.get();
    const quarantine = (settings.mcp ?? []).filter(isQuarantinedMcp);
    const policy = settings.labWorkspacePolicy ?? 'confirm-all';
    localText = [
      '- 本轮已通过 8 项容器环境检查。断网、非 root、只读根目录且未挂载项目。',
      '- 内置离线 MCP 组件' +
        (labWorkerAvailable ? '已加载。' : '缺失，请修复安装。') +
        '未启动外部脚本。',
      '- 已隔离的研究连接 ' + quarantine.length + ' 个，不经普通 MCP 启动。',
      '- 工作区权限上限 · ' +
        {
          inspect: '仅查看',
          manage: '查看和修改',
          disabled: '停用',
          'confirm-all': '查看、修改和导出',
        }[policy] +
        '。每项均需本人确认。',
      '- 本机项目当前对话内已建 ' +
        db.list().length +
        ' / 32 个工作区。版本保存在本机，导出链接单次有效。',
      '只核对 Amadeus 当前配置与本次容器状态。未读取外部工具、真实凭据或检查其他宿主应用。',
    ].join('\n');
  } else if (action === 'list') {
    const items = db.list();
    localText = items.length
      ? items
          .map(
            (r) =>
              '- ' +
              r.key +
              ' · v' +
              r.version +
              ' · ' +
              (r.archived ? '已归档' : '使用中') +
              ' · ' +
              size(r.data),
          )
          .join('\n')
      : '当前项目的这个对话还没有研究工作区。可先用 `/lab workspace create W1` 新建。';
  } else if (action === 'timeline') {
    const rows = db.history(key);
    localText = rows
      .map(
        (r) => '- v' + r.version + ' · ' + actions[r.action] + ' · ' + new Date(r.at).toISOString(),
      )
      .join('\n');
  } else if (action === 'compare') {
    localText = diff(historic(args[0]), historic(args[1]));
  } else if (action === 'rollback') {
    if (Number(args[0]) >= version) reject('LAB_STORE_CONFLICT');
    data = historic(args[0]).data;
  } else if (file) {
    data = clean(file.document);
  } else if (
    level === 'write' &&
    action !== 'archive' &&
    action !== 'restore' &&
    action !== 'create'
  ) {
    data = change(cmd, data);
  }
  if (action === 'export' && !data.assets.length) reject();
  if (Buffer.byteLength(JSON.stringify(data)) > 131072) reject('LAB_STORE_LIMIT');
  const usesMcp = data.assets.length > 0;
  if (usesMcp && !labWorkerAvailable) reject('LAB_UNAVAILABLE');
  const projected = JSON.stringify(usesMcp ? inventoryProjection(data, false) : {});
  const digest = labHash(
    JSON.stringify({
      cmd,
      projectId,
      conversationId,
      version,
      data,
      source: file?.digest,
      localText,
    }),
  );
  const heading = actions[action] + (key ? ' · ' + key : '');
  const reason =
    '安全研究 · ' +
    { read: '查看', write: '修改', export: '导出' }[level] +
    ' · ' +
    heading +
    (version ? ' · 当前版本 v' + version : '') +
    (args.length ? ' · ' + args.join(' ') : '') +
    (file ? ' · 文件 SHA-256 ' + file.digest : '') +
    '。' +
    (key ? size(data) + '。' : '') +
    (level === 'write'
      ? '通过后追加本机版本，保留旧版。'
      : level === 'export'
        ? '生成包含匿名明细的一次性本机下载，5 分钟有效。'
        : '仅读取当前项目和对话的研究记录。') +
    '断网临时容器不挂载项目，不启动外部插件，不调用对话模型。仅本次有效。';
  return {
    projected,
    digest,
    reason,
    usesMcp,
    finish(raw: unknown) {
      workspaceGate(c, cmd);
      c.signal.throwIfAborted();
      const stats = usesMcp ? inventoryReport.parse(raw) : undefined;
      if (stats) assertInventoryReport(data, stats);
      const title = '### 研究工作区 · ' + heading;
      if (level === 'write') {
        const saved = db.commit(key, version, runId, action, data, action === 'archive');
        return (
          title +
          ' · v' +
          saved.version +
          '\n\n' +
          size(data) +
          '。已保存本机版本。' +
          (saved.archived
            ? '归档期间只能查看时间线或恢复。'
            : !data.assets.length
              ? '下一步可登记匿名资产，例如 `/lab workspace asset ' +
                key +
                ' A1 yes yes no service`。'
              : '检查仅核对声明与引用，未验证实际资产或修复效果。')
        );
      }
      const start = title + (version ? ' · v' + version : '') + '\n\n';
      if (localText !== undefined) return start + localText;
      if (!stats) return start + '清单为空。可先登记匿名资产或导入清单。';
      if (action === 'export') {
        const format = args[0] as 'json' | 'md' | 'csv';
        const body = exportLabReport(data, stats, format);
        const token = issueLabExport(c.store, {
          projectId,
          conversationId,
          runId,
          key,
          version,
          format,
          body,
        });
        return (
          start +
          '[下载 ' +
          key +
          ' 研究报告（' +
          format.toUpperCase() +
          '）](/api/lab/exports/' +
          token +
          ')\n\n仅限本机原对话，5 分钟内一次有效。工作区变更或后台重启后失效。'
        );
      }
      const filter = args.find((v) => /^[AF]/.test(v));
      const page = Number(args.find((v) => /^\d/.test(v)) ?? 1);
      return (
        start +
        renderLabReport(data, stats, action as Parameters<typeof renderLabReport>[2], filter, page)
      );
    },
  };
}
