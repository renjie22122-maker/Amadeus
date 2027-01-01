import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inventoryProjection,
  parseInventory,
  type InventoryReport,
} from '../server/services/lab-inventory.js';
import {
  assertInventoryReport,
  renderLabReport,
  exportLabReport,
} from '../server/services/lab-report.js';

const asset = { id: 'A1', ownerAssigned: true, inScope: true, reviewed: true };
const link = { from: 'A1', to: 'A2', kind: 'related' } as const;
const data = parseInventory({
  assets: [
    asset,
    { id: 'A2', kind: 'device', ownerAssigned: false, inScope: false, reviewed: false },
  ],
  links: [link],
  findings: [
    { id: 'F1', asset: 'A2', severity: 'low', state: 'fixed', verified: false },
    {
      id: 'F2',
      asset: 'A1',
      category: 'config',
      severity: 'critical',
      state: 'open',
      verified: false,
    },
  ],
  evidence: [{ finding: 'F2', redacted: false, integrityChecked: false }],
  credentials: [{ asset: 'A1', storage: 'plaintext', rotated: false }],
});
const stats: InventoryReport = {
  assets: 2,
  unowned: 1,
  outsideScope: 1,
  unreviewed: 1,
  findings: 2,
  open: 1,
  urgent: 1,
  unverifiedFixes: 1,
  missingEvidence: 1,
  evidence: 1,
  notRedacted: 1,
  unchecked: 1,
  credentials: 1,
  nonVault: 1,
  plaintext: 1,
  notRotated: 1,
};

test('optional classifications and links stay on the host and legacy checklists still round-trip', () => {
  const basic = { assets: [asset], findings: [], evidence: [], credentials: [] };
  assert.deepEqual(parseInventory(basic), basic);
  assert.deepEqual(inventoryProjection(data, false), {
    inventory: {
      assets: [
        [true, true, true],
        [false, false, false],
      ],
      findings: [
        [false, false, true, false, false],
        [true, true, false, false, true],
      ],
      evidence: [[false, false]],
      credentials: [[false, true, false]],
    },
  });
});

test('links must use valid distinct endpoints and a unique relationship', () => {
  const bad = { ...link, to: 'A3' };
  for (const links of [
    [bad],
    [{ ...link, to: 'A1' }],
    [link, link],
    [link, { ...link, from: 'A2', to: 'A1' }],
    [{ ...link, kind: 'unknown' }],
    [{ ...link, name: 'private' }],
  ])
    assert.throws(() => parseInventory({ ...data, links }));
  const directed = [
    { ...link, kind: 'depends-on' },
    { ...link, from: 'A2', to: 'A1', kind: 'depends-on' },
  ];
  assert.deepEqual(parseInventory({ ...data, links: directed }).links, directed);
  const assets = Array.from({ length: 500 }, (_, i) => ({ ...asset, id: 'A' + (i + 1) }));
  const links = assets.map((a, i) => ({
    from: a.id,
    to: assets[(i + 1) % assets.length].id,
    kind: 'depends-on',
  }));
  assert.equal(parseInventory({ ...data, assets, links }).links?.length, 500);
  assert.throws(() => parseInventory({ ...data, assets, links: [...links, link] }));
});

test('reports reject unknown fields, free text, inconsistent receipts and untrusted filters', () => {
  for (const bad of [
    { ...data, assets: [{ ...asset, kind: 'private text' }] },
    { ...data, findings: [{ ...data.findings[0], category: 'private text' }] },
    { ...data, credentials: [{ ...data.credentials[0], secret: 'private text' }] },
    { ...data, 'private text': 'bad' },
    { ...data, assets: [{ ...asset, id: '=A1' }] },
  ]) {
    assert.throws(
      () => exportLabReport(bad as typeof data, stats, 'json'),
      (e: Error) => !e.message.includes('private text'),
    );
  }
  assert.doesNotThrow(() => assertInventoryReport(data, stats));
  for (const field of Object.keys(stats))
    assert.throws(() => assertInventoryReport(data, { ...stats, [field]: 0 }));
  assert.throws(() => renderLabReport(data, stats, 'assets', 'private text'));
  assert.throws(() => renderLabReport(data, stats, 'show', undefined, 0));
  assert.throws(() =>
    exportLabReport(data, { ...stats, secret: 'private text' } as InventoryReport, 'csv'),
  );
});

test('asset and finding filters, evidence, credential declarations and relationship diagram', () => {
  const assets = renderLabReport(data, stats, 'assets', 'A2');
  assert.match(assets, /A2.*设备/);
  assert.doesNotMatch(assets, /A1/);
  assert.match(renderLabReport(data, stats, 'findings', 'F1'), /F1.*先确认范围/);
  assert.match(renderLabReport(data, stats, 'evidence', 'F2'), /E1.*F2/);
  assert.match(renderLabReport(data, stats, 'credentials', 'A1'), /C1.*A1.*明文/);
  assert.match(renderLabReport(data, stats, 'graph', 'A2'), /A1 ---\|关联\| A2/);
  assert.match(renderLabReport(data, stats, 'graph', 'A8'), /没有符合条件/);
  const report = renderLabReport(data, stats, 'report');
  assert.ok(report.indexOf('F2') < report.indexOf('F1'));
  assert.match(report, /整改优先分 51\/100/);
  assert.match(report, /独立复验/);
});

test('list pagination does not truncate Markdown, JSON or CSV exports', () => {
  const d = {
    ...data,
    assets: [
      ...data.assets,
      ...Array.from({ length: 19 }, (_, i) => ({ ...asset, id: 'A' + (i + 3) })),
    ],
  };
  const s = { ...stats, assets: 21 };
  assert.doesNotMatch(renderLabReport(d, s, 'assets'), /A21/);
  assert.match(renderLabReport(d, s, 'assets', undefined, 2), /A21/);
  assert.match(renderLabReport(d, s, 'assets', undefined, 3), /页码超出/);
  assert.deepEqual(parseInventory(JSON.parse(exportLabReport(d, s, 'json'))), d);
  const md = exportLabReport(d, s, 'md');
  for (const text of ['A21', '凭据管理声明', '资产关系', '证据登记', '已修复', 'F2'])
    assert.ok(md.includes(text));
  const csv = exportLabReport(d, s, 'csv').trim().split('\r\n');
  assert.ok(csv.some((row) => row.includes('"A21"')));
  assert.ok(csv.every((row) => row.split(',').length === csv[0].split(',').length));
  assert.equal(csv.filter((row) => row.startsWith('"资产登记"')).length, 21);
});
