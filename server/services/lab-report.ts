import {
  inventoryReport,
  parseInventory,
  type InventoryReport,
  type LabInventory,
} from './lab-inventory.js';

type View =
  'show' | 'assets' | 'findings' | 'evidence' | 'credentials' | 'graph' | 'score' | 'report';
type Detail = Exclude<View, 'show' | 'score' | 'report'>;
type Grid = { title: string; columns: string[]; rows: string[][] };
type Finding = LabInventory['findings'][number];
const detailViews: Detail[] = ['assets', 'graph', 'findings', 'evidence', 'credentials'];
const pageSize = 20;

const kinds = {
  service: '服务',
  library: '库',
  device: '设备',
  application: '应用',
  other: '其他',
};
const categories = {
  config: '配置',
  dependency: '依赖',
  identity: '身份',
  data: '数据',
  process: '流程',
  other: '其他',
};
const storage = { vault: '凭据库', plaintext: '明文', unknown: '未知' };
const relationships = { 'depends-on': '依赖', related: '关联', contains: '包含' };
const states = { open: '未关闭', fixed: '已修复', accepted: '已接受风险' };
const severity = { critical: '严重', high: '高', medium: '中', low: '低' };
const weights = { critical: 20, high: 12, medium: 5, low: 2 };
const yes = (value: boolean) => (value ? '是' : '否');
const boundary =
  '仅根据匿名清单中的声明进行核对。未连接资产、读取凭据值或独立验证整改。范围外资产须另行确认授权。';

/** Compare every returned aggregate with the exact checklist that was authorized. */
export function assertInventoryReport(data: LabInventory, stats: InventoryReport) {
  const receipt = inventoryReport.safeParse(stats);
  if (!receipt.success) throw Error('Invalid inventory receipt');
  const { assets, findings, evidence, credentials } = data;
  const backed = new Set(evidence.map((e) => e.finding));
  const open = findings.filter((f) => f.state === 'open');
  const expected: InventoryReport = {
    assets: assets.length,
    unowned: assets.filter((a) => !a.ownerAssigned).length,
    outsideScope: assets.filter((a) => !a.inScope).length,
    unreviewed: assets.filter((a) => !a.reviewed).length,
    findings: findings.length,
    open: open.length,
    urgent: open.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
    unverifiedFixes: findings.filter((f) => f.state === 'fixed' && !f.verified).length,
    missingEvidence: findings.filter((f) => !backed.has(f.id)).length,
    evidence: evidence.length,
    notRedacted: evidence.filter((e) => !e.redacted).length,
    unchecked: evidence.filter((e) => !e.integrityChecked).length,
    credentials: credentials.length,
    nonVault: credentials.filter((c) => c.storage !== 'vault').length,
    plaintext: credentials.filter((c) => c.storage === 'plaintext').length,
    notRotated: credentials.filter((c) => !c.rotated).length,
  };
  for (const k of Object.keys(expected) as (keyof InventoryReport)[])
    if (receipt.data[k] !== expected[k]) throw Error('Inventory receipt mismatch');
}

function details(d: LabInventory, view: Detail, filter?: string): Grid {
  const scope = new Set(d.assets.filter((a) => a.inScope).map((a) => a.id));
  const match = (id: string) => filter === undefined || filter === id;
  switch (view) {
    case 'assets':
      return {
        title: '资产登记',
        columns: ['资产', '类型', '有负责人', '范围内', '已复核', '未关闭项', '关联数'],
        rows: d.assets
          .filter((a) => match(a.id))
          .map((a) => [
            a.id,
            a.kind ? kinds[a.kind] : '未分类',
            yes(a.ownerAssigned),
            yes(a.inScope),
            yes(a.reviewed),
            String(d.findings.filter((f) => f.asset === a.id && f.state === 'open').length),
            String(d.links?.filter((l) => l.from === a.id || l.to === a.id).length ?? 0),
          ]),
      };
    case 'findings': {
      const attached = new Set(d.evidence.map((e) => e.finding));
      const priority = (f: Finding) =>
        f.state === 'open' ? 2 : f.state === 'fixed' && !f.verified ? 1 : 0;
      return {
        title: '发现与复验',
        columns: ['发现', '资产', '分类', '严重性', '状态', '已复验', '有证据', '下一步'],
        rows: d.findings
          .filter((f) => match(f.id))
          .sort(
            (a, b) =>
              priority(b) - priority(a) ||
              weights[b.severity] - weights[a.severity] ||
              Number(a.id.slice(1)) - Number(b.id.slice(1)),
          )
          .map((f) => [
            f.id,
            f.asset,
            f.category ? categories[f.category] : '未分类',
            severity[f.severity],
            states[f.state],
            yes(f.verified),
            yes(attached.has(f.id)),
            !scope.has(f.asset)
              ? '先确认范围'
              : f.state === 'open'
                ? '安排整改'
                : f.state === 'fixed' && !f.verified
                  ? '独立复验'
                  : !attached.has(f.id)
                    ? '补证据'
                    : f.state === 'accepted'
                      ? '复查接受依据'
                      : '保留复验记录',
          ]),
      };
    }
    case 'evidence':
      return {
        title: '证据登记',
        columns: ['记录', '发现', '已脱敏', '完整性已校验'],
        rows: d.evidence
          .map((e, i) => ['E' + (i + 1), e.finding, yes(e.redacted), yes(e.integrityChecked)])
          .filter((row) => match(row[1])),
      };
    case 'credentials':
      return {
        title: '凭据管理声明',
        columns: ['记录', '资产', '存储方式', '已轮换'],
        rows: d.credentials
          .map((c, i) => ['C' + (i + 1), c.asset, storage[c.storage], yes(c.rotated)])
          .filter((row) => match(row[1])),
      };
    case 'graph':
      return {
        title: '资产关系',
        columns: ['来源', '关系', '目标', '两端均在范围内'],
        rows: (d.links ?? [])
          .filter((l) => match(l.from) || match(l.to))
          .map((l) => [
            l.from,
            relationships[l.kind],
            l.to,
            yes(scope.has(l.from) && scope.has(l.to)),
          ]),
      };
  }
}

function summary(d: LabInventory, s: InventoryReport): Grid {
  return {
    title: '清单概览',
    columns: ['指标', '数量'],
    rows: [
      ['资产', s.assets],
      ['范围内', s.assets - s.outsideScope],
      ['范围外', s.outsideScope],
      ['缺负责人', s.unowned],
      ['未复核', s.unreviewed],
      ['关系', d.links?.length ?? 0],
      ['发现', s.findings],
      ['未关闭', s.open],
      ['严重或高风险未关闭', s.urgent],
      ['修复后未复验', s.unverifiedFixes],
      ['缺证据', s.missingEvidence],
      ['证据', s.evidence],
      ['未脱敏', s.notRedacted],
      ['未校验完整性', s.unchecked],
      ['凭据管理记录', s.credentials],
      ['未确认入库保护', s.nonVault],
      ['明文', s.plaintext],
      ['未轮换', s.notRotated],
    ].map(([name, count]) => [String(name), String(count)]),
  };
}

function score(d: LabInventory, s: InventoryReport) {
  const open = d.findings.filter((f) => f.state === 'open');
  const findings = open.reduce((n, f) => n + weights[f.severity], 0);
  const credentials = s.plaintext * 15 + (s.nonVault - s.plaintext) * 5 + s.notRotated * 2;
  const evidence = s.notRedacted * 5 + s.unchecked + s.missingEvidence * 2;
  const followup = s.unverifiedFixes * 3 + s.unowned + s.outsideScope + s.unreviewed;
  const total = Math.min(100, findings + credentials + evidence + followup);
  return {
    title: '整改优先分 ' + total + '/100',
    columns: ['项目', '计分依据', '分值'],
    rows: [
      ['未关闭发现', '严重、高、中、低每项分别加 20、12、5、2', String(findings)],
      ['凭据管理', '明文加 15，未知加 5，未轮换另加 2', String(credentials)],
      ['证据', '未脱敏加 5，完整性未校验加 1，发现缺证据加 2', String(evidence)],
      ['复核与范围', '修复后未复验加 3，缺负责人、超范围、未复核各加 1', String(followup)],
    ],
  };
}

function actions(s: InventoryReport) {
  const items: string[] = [];
  if (s.outsideScope) items.push('先暂停对范围外资产的操作，核清归属与授权。');
  if (s.plaintext || s.notRedacted)
    items.push('限制未脱敏资料的访问，移除明文副本，轮换相关凭据并登记脱敏证据。');
  if (s.urgent) items.push('先为范围内严重和高风险未关闭项安排负责人、修复期限和独立复验人。');
  if (s.nonVault > s.plaintext || s.notRotated)
    items.push('核查未知的存储方式和轮换状态，补齐凭据库记录。');
  if (s.unverifiedFixes) items.push('对已修复但未复验的发现逐项复查，记录复验结论与适用版本。');
  if (s.missingEvidence || s.unchecked)
    items.push('按发现编号补齐证据引用，校验完整性后再提交复核。');
  if (s.unowned || s.unreviewed) items.push('指定资产负责人，完成范围内的资产清单复核。');
  if (s.open > s.urgent) items.push('按严重性安排其余未关闭项的整改与回归检查。');
  if (!items.length) items.push('本批登记未触发整改提示。保留复核记录并定期复查风险接受依据。');
  return '### 建议顺序\n\n' + items.map((item, i) => i + 1 + '. ' + item).join('\n');
}

const scoreNote =
  '按清单逐项相加，上限 100 分。分值用于安排本批整改顺序，受清单规模影响，不能作为安全评级或通过证明。';

function markdown(grid: Grid, page?: number, diagram = false) {
  const { columns, rows, title } = grid;
  const selected = page === undefined ? rows : rows.slice((page - 1) * pageSize, page * pageSize);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const head = '### ' + title + ' · ' + rows.length + ' 条';
  if (page !== undefined && page > pages) return head + '\n\n页码超出范围，共 ' + pages + ' 页。';
  if (!selected.length) return head + '\n\n没有符合条件的登记。';
  const line = (row: string[]) => '| ' + row.join(' | ') + ' |';
  const lines = [head, '', line(columns), line(columns.map(() => '---')), ...selected.map(line)];
  if (diagram) {
    lines.push('', '```mermaid', 'flowchart LR');
    for (const [from, kind, to] of selected) {
      lines.push('  ' + from + (kind === '关联' ? ' ---' : ' -->') + '|' + kind + '| ' + to);
    }
    lines.push('```');
  }
  if (page !== undefined && pages > 1)
    lines.push('', '第 ' + page + ' / ' + pages + ' 页 · 每页 ' + pageSize + ' 条');
  return lines.join('\n');
}

function overview(d: LabInventory, s: InventoryReport, view: 'show' | 'score' | 'report') {
  const blocks = [];
  if (view !== 'score') blocks.push(markdown(summary(d, s)));
  if (view !== 'show') blocks.push(markdown(score(d, s)), scoreNote);
  blocks.push(actions(s));
  return blocks;
}

export function renderLabReport(
  data: LabInventory,
  stats: InventoryReport,
  view: View,
  filter?: string,
  page = 1,
): string {
  const d = parseInventory(data);
  assertInventoryReport(d, stats);
  if (!Number.isSafeInteger(page) || page < 1) throw Error('Invalid page');
  if (filter !== undefined && !/^[AF][1-9]\d{0,5}$/.test(filter)) throw Error('Invalid alias');
  const blocks: string[] = [];
  if (view === 'show' || view === 'report' || view === 'score') {
    blocks.push(...overview(d, stats, view));
    if (view === 'report') blocks.push(markdown(details(d, 'findings'), page));
  } else {
    blocks.push(markdown(details(d, view, filter), page, view === 'graph'));
  }
  return [...blocks, boundary].join('\n\n');
}

export function exportLabReport(
  data: LabInventory,
  stats: InventoryReport,
  format: 'json' | 'md' | 'csv',
): string {
  const d = parseInventory(data);
  assertInventoryReport(d, stats);
  if (format === 'json') return JSON.stringify(d);
  const grids = detailViews.map((view) => details(d, view));
  if (format === 'md')
    return (
      [
        '# 离线研究报告',
        boundary,
        ...overview(d, stats, 'report'),
        ...grids.map((g) => markdown(g)),
      ].join('\n\n') + '\n'
    );
  if (format !== 'csv') throw Error('Unknown report format');
  // One rectangular UTF-8 table with a stable header. All cells are generated
  // from fixed labels, counts, booleans, valid aliases and closed enumerations.
  const tables = [summary(d, stats), score(d, stats), ...grids];
  const header = [...new Set(tables.flatMap((table) => table.columns))];
  const line = (fields: string[]) =>
    fields.map((field) => '"' + field.replaceAll('"', '""') + '"').join(',');
  const lines = [line(['表', ...header])];
  for (const table of tables) {
    const indexes = header.map((key) => table.columns.indexOf(key));
    for (const row of table.rows)
      lines.push(line([table.title, ...indexes.map((i) => row[i] ?? '')]));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
