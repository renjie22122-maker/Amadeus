import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  link,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Script } from 'node:vm';
import type { ToolContext } from '../server/contracts/tool-context.js';
import type { CommandResult } from '../server/contracts/ports.js';
import { runLab, installResearchLab } from '../server/tools/research-lab.js';
import { tools } from '../server/tools/registry.js';
import { Store } from '../server/storage/store.js';
import { FileScope } from '../server/services/paths.js';
import { labImage, labCommand, labHash, labProgramHash } from '../server/services/research-lab.js';
import { createCommandSnapshot } from '../server/services/command-snapshot.js';
import { policyDigest, validatePolicy } from '../server/services/sandbox-policy.js';
import { dockerArguments } from '../server/services/docker-command.js';

const isolation = {
  nonRoot: true,
  capsDropped: true,
  noNewPrivileges: true,
  onlyLoopback: true,
  readOnlyRoot: true,
  readOnlySample: true,
  volatileWorkspace: true,
  inputsOnly: true,
};
const sample = { check: 'sample' } as const;
const subject = { check: 'package', path: '@0/package.json' } as const;
const target = {
  cli: process.execPath,
  endpoint: 'unix:///var/run/docker.sock',
  imageId: 'sha256:' + '1'.repeat(64),
};
async function fixture(t: TestContext, text = '/lab 检查 @0/package.json 。') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'amadeus-check-'));
  const file = join(root, 'package.json');
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    for (const name of await readdir(root)) await unlink(join(root, name));
    await rmdir(root);
  });
  const conversation = store.put('conversation', {
    id: 'chat',
    permission: 'auto',
    projectId: 'project',
  });
  const run = store.put('run', {
    id: 'run',
    conversationId: 'chat',
    status: 'running',
    depth: 0,
    commandMode: 'lab',
  });
  store.event('chat', 'run', 'user.message', { text, origin: 'user' });
  const settings: any = {
    dockerImage: labImage,
    commandBackend: 'approval-host',
    hostCommandPolicy: 'configured',
  };
  const signal = new AbortController();
  const state = {
    approvals: [] as any[],
    stage: '',
    launched: 0,
    facts: {},
    onApprove: async () => {},
    onCopy: async (_snapshot: string) => {},
  };
  const receipt: CommandResult = {
    code: 0,
    stdout: JSON.stringify({ isolation, review: [] }),
    stderr: '',
    timedOut: false,
    truncated: false,
  };
  const c = {
    run,
    conversation,
    files: new FileScope([root]),
    config: { get: () => settings },
    signal: signal.signal,
    store,
    beforeExecution() {
      state.launched++;
    },
    inputs: {
      async request(_run: unknown, kind: string, payload: unknown) {
        assert.equal(kind, 'approval');
        state.approvals.push(payload);
        await state.onApprove();
        return 'approved';
      },
    },
  } as unknown as ToolContext;
  const io: NonNullable<Parameters<typeof runLab>[2]> = {
    async prepare(s) {
      return { target, policy: validatePolicy(s), policyDigest: policyDigest(s, target) };
    },
    async execute(cmd, folder, abort, ms, s, output, host, guard) {
      assert.equal(cmd, labCommand);
      assert.notEqual(folder, root);
      assert.equal(ms, 25000);
      assert.equal(output, undefined);
      assert.equal(host, undefined);
      assert.equal(guard?.policyDigest, policyDigest(s, target));
      assert.equal(s.commandBackend, 'docker');
      assert.equal(s.dockerWorkspace, 'snapshot');
      assert.deepEqual((await readdir(folder)).sort(), ['facts.json', 'lab.cjs']);
      const program = await readFile(join(folder, 'lab.cjs'), 'utf8');
      new Script(program);
      assert.equal(labHash(program), labProgramHash);
      state.stage = folder;
      const snap = await createCommandSnapshot(folder, abort);
      try {
        const args = await dockerArguments(
          target,
          validatePolicy(s),
          snap.path,
          folder,
          cmd,
          abort,
        );
        for (const arg of [
          '--network=none',
          '--pull=never',
          '--read-only',
          '--rm',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '1000:1000',
          target.imageId,
        ])
          assert.ok(args.includes(arg));
        assert.ok(!args.some((a) => a.includes(root)));
        await state.onCopy(snap.path);
        await guard!.validateSources!(snap.path);
        state.facts = JSON.parse(await readFile(join(snap.path, 'facts.json'), 'utf8'));
        guard!.validate();
        return receipt;
      } finally {
        await snap.dispose();
      }
    },
  };
  return { root, file, store, conversation, run, settings, signal, c, io, state, receipt };
}
test('registration limits paths and does not forward custom Docker arguments', () => {
  let handler: any;
  installResearchLab({
    add(def: any) {
      handler = def;
    },
  } as any);
  assert.equal(handler.name, 'research_lab');
  assert.equal(handler.effect, 'execute');
  assert.deepEqual(handler.schema.parse({}), sample);
  assert.equal(handler.schema.safeParse({ command: 'ignore', image: 'ignore' }).success, false);
  for (const path of [
    '../package.json',
    '@0/.env',
    '@0/a/.hidden/package.json',
    'C:/package.json',
    '@12/package.json',
    '@0/package.json:$DATA',
  ])
    assert.equal(handler.schema.safeParse({ ...subject, path }).success, false);
});
test('only the lab tool is offered, no shell hooks, project commands or ordinary chat access', async (t) => {
  const { c, settings, state } = await fixture(t);
  const registry = tools();
  assert.deepEqual(
    registry.modelSpecs(c).map((s) => s.name),
    ['research_lab'],
  );
  await assert.rejects(registry.invoke('run_command', { command: 'noop' }, c), {
    code: 'TOOL_DENIED',
  });
  const normal = { ...c, run: { ...c.run, commandMode: undefined } };
  await assert.rejects(registry.invoke('research_lab', sample, normal), { code: 'TOOL_DENIED' });
  settings.hooks = [{ enabled: true, stage: 'beforeCommand', action: 'command', tool: '*' }];
  await assert.rejects(registry.invoke('research_lab', { ...subject, path: 'package.json' }, c), {
    code: 'LAB_SCOPE',
  });
  settings.hooks = [
    { enabled: true, stage: 'beforeCommand', action: 'deny', tool: '*', message: 'deny' },
  ];
  await assert.rejects(registry.invoke('research_lab', sample, c), { code: 'HOOK_DENIED' });
  assert.equal(state.launched, 0);
});
test('only the explicit local project root run can enter the lab and an action deny remains final', async (t) => {
  const { c, io, state, store, conversation, settings } = await fixture(t);
  for (const patch of [
    { depth: 1 },
    { commandMode: 'computer' },
    { scheduledTaskId: 'id' },
    { controlTicket: 'ticket' },
    { recoveryOnly: true },
  ]) {
    await assert.rejects(runLab(sample, { ...c, run: { ...c.run, ...patch } as any }, io), {
      code: 'LAB_SCOPE',
    });
  }
  for (const patch of [
    { permission: 'read-only' },
    { archived: true },
    { parentId: 'parent' },
    { remoteChatOnly: true },
  ]) {
    store.put('conversation', { ...conversation, ...patch });
    await assert.rejects(runLab(sample, c, io), { code: 'LAB_SCOPE' });
  }
  store.put('conversation', conversation);
  settings.actionRules = [
    { tool: 'run_command', backend: 'docker', enabled: true, decision: 'deny' },
  ];
  await assert.rejects(runLab(sample, c, io), { code: 'LAB_SCOPE' });
  settings.actionRules = [{ tool: 'read_file', enabled: true, decision: 'deny' }];
  await assert.rejects(runLab(subject, c, io), { code: 'LAB_SCOPE' });
  settings.actionRules = [];
  settings.dockerImage = 'other';
  await assert.rejects(runLab(sample, c, io), { code: 'LAB_SCOPE' });
  assert.equal(state.approvals.length, 0);
  assert.equal(state.launched, 0);
});
test('built-in fixtures launch only the disposable diagnostic and use fresh human review', async (t) => {
  const { c, io, state } = await fixture(t, '/lab');
  const sampleResult = await runLab(sample, c, io);
  assert.equal(sampleResult.outcome?.status, 'succeeded');
  assert.deepEqual(state.facts, {
    private: true,
    managerPinned: false,
    engineSpecified: true,
    lifecycle: true,
  });
  assert.equal(JSON.parse(sampleResult.content).report.observationsPassed, true);
  await assert.rejects(readdir(state.stage), { code: 'ENOENT' });
  await runLab({ check: 'isolation' }, c, io);
  assert.deepEqual(state.facts, {});
  assert.equal(state.approvals.length, 2);
  assert.ok(
    state.approvals.every(
      (p) => p.forceManual && p.backend === 'docker' && p.imageId === target.imageId,
    ),
  );
  assert.equal(state.launched, 2);
  await assert.rejects(readdir(state.stage), { code: 'ENOENT' });
});
test('package input projects only booleans and never copies scripts or full contents', async (t) => {
  const { file, c, io, state, receipt, root } = await fixture(t);
  const raw = JSON.stringify({
    name: 'raw-secret-label',
    private: false,
    packageManager: 'npm@10.2.1',
    scripts: { postinstall: 'raw-secret-label' },
  });
  await writeFile(file, raw);
  receipt.stdout = JSON.stringify({ isolation, review: ['install-hooks'] });
  const result = await runLab(subject, c, io);
  assert.deepEqual(state.facts, {
    private: false,
    managerPinned: true,
    engineSpecified: false,
    lifecycle: true,
  });
  assert.equal(JSON.parse(result.content).report.review[0].code, 'install-hooks');
  assert.equal(state.approvals[0].sourceSha256, labHash(raw));
  assert.ok(!JSON.stringify([state.approvals, result]).includes('raw-secret-label'));
  assert.deepEqual(await readdir(root), ['package.json']);
  assert.equal(await readFile(file, 'utf8'), raw);
});
test('tsconfig review never resolves inherited paths', async (t) => {
  const { c, io, state, root } = await fixture(t, '/lab 检查 tsconfig.json');
  await writeFile(
    join(root, 'tsconfig.json'),
    '{"compilerOptions":{"strict":true,"skipLibCheck":true},"extends":"missing.json"}',
  );
  await runLab({ check: 'tsconfig', path: 'tsconfig.json' }, c, io);
  assert.deepEqual(state.facts, {
    strict: true,
    indexCheck: false,
    skipLibCheck: true,
    casing: false,
    noEmitOnError: false,
    inherits: true,
  });
});
test('requires an exact latest human path and strict single file input', async (t) => {
  const { c, io, file, store, state } = await fixture(t, '/lab 检查 other/@0/package.json');
  await assert.rejects(runLab(subject, c, io), { code: 'LAB_SCOPE' });
  store.event('chat', 'run', 'user.message', { text: '/lab @0/package.json', origin: 'user' });
  await assert.rejects(runLab({ ...subject, check: 'tsconfig' }, c, io), { code: 'LAB_SCOPE' });
  await assert.rejects(runLab({ ...subject, check: 'sample' }, c, io), { code: 'LAB_SCOPE' });
  for (const raw of [
    '{"private":true,"\\u0070rivate":false}',
    'not JSON',
    '{"private":"true"}',
    ' '.repeat(131072) + '{}',
  ]) {
    await writeFile(file, raw);
    await assert.rejects(runLab(subject, c, io), { code: 'LAB_INPUT' });
  }
  assert.equal(state.approvals.length, 0);
});
test('multi-linked input is rejected before any Docker lookup', async (t) => {
  const { c, io, file, state, root } = await fixture(t);
  await writeFile(file, '{}');
  try {
    await link(file, join(root, 'second'));
  } catch (error: any) {
    if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code))
      return t.skip('Hard links unavailable on this test filesystem');
    throw error;
  }
  await assert.rejects(runLab(subject, c, io), { code: 'LAB_INPUT' });
  assert.equal(state.approvals.length, 0);
});
test('Docker lookup rejects even a secondary project folder before running the CLI', async (t) => {
  const { c, io, state } = await fixture(t);
  const secondary = await fixture(t);
  await writeFile(
    join(secondary.root, process.platform === 'win32' ? 'docker.exe' : 'docker'),
    'placeholder',
  );
  c.files.roots.push(secondary.root);
  const original = process.env.PATH;
  try {
    process.env.PATH = secondary.root + delimiter + (original || '');
    await assert.rejects(
      runLab(sample, c, { ...io, prepare: async () => assert.fail('must not invoke lookup') }),
      { code: 'LAB_SCOPE' },
    );
    assert.equal(state.launched, 0);
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
});
test('changed source, injected snapshot files or a new instruction invalidate approval before launch', async (t) => {
  const { c, io, state, file, store } = await fixture(t);
  await writeFile(file, '{}');
  state.onApprove = async () => writeFile(file, '{"different":"even if projections match"}');
  await assert.rejects(runLab(subject, c, io), { code: 'LAB_CHANGED' });
  state.onCopy = async (folder) => writeFile(join(folder, 'extra'), 'extra');
  await assert.rejects(runLab(sample, c, io), { code: 'LAB_SNAPSHOT' });
  state.onApprove = async () => {
    store.event('chat', 'run', 'user.message', { text: 'stop', origin: 'user' });
  };
  await assert.rejects(runLab(sample, c, io), { code: 'REVIEW_INSTRUCTIONS_CHANGED' });
  assert.equal(state.launched, 0);
  await assert.rejects(readdir(state.stage), { code: 'ENOENT' });
});
test('approval rejection or cancellation never launches the probe', async (t) => {
  const { c, io, state, signal } = await fixture(t);
  state.onApprove = async () => {
    throw Error('denied');
  };
  await assert.rejects(runLab(sample, c, io), /denied/);
  state.onApprove = async () => signal.abort();
  await assert.rejects(runLab(sample, c, io), { name: 'AbortError' });
  assert.equal(state.launched, 0);
});
test('no host fallback, no unchecked output, and interrupted receipts stay unknown', async (t) => {
  const { c, io, state, receipt } = await fixture(t);
  await assert.rejects(
    runLab(sample, c, {
      ...io,
      prepare: async () => {
        throw Error('no Docker');
      },
    }),
    /no Docker/,
  );
  assert.equal(state.approvals.length, 0);
  receipt.stdout = JSON.stringify({ isolation: { ...isolation, readOnlyRoot: false }, review: [] });
  assert.equal((await runLab(sample, c, io)).outcome?.code, 'LAB_BOUNDARY_FAILED');
  receipt.stdout = JSON.stringify({ isolation, review: ['unexpected-string'] });
  receipt.stderr = 'unexpected-string';
  const failed = await runLab(sample, c, io);
  assert.equal(failed.outcome?.status, 'failed');
  assert.ok(!failed.content.includes('unexpected-string'));
  receipt.timedOut = true;
  assert.equal((await runLab(sample, c, io)).outcome?.status, 'unknown');
  receipt.timedOut = false;
  receipt.aborted = true;
  assert.equal((await runLab(sample, c, io)).outcome?.status, 'unknown');
  assert.equal(state.launched, 4);
});
test(
  'opt in: preinstalled local Docker runs the built-in sample with no project mount or pull',
  { skip: process.env.AMADEUS_LAB_DOCKER_TEST !== '1', timeout: 90000 },
  async (t) => {
    const { c, state, root } = await fixture(t, '/lab');
    const result = await tools().invoke('research_lab', sample, c);
    assert.equal(result.outcome?.status, 'succeeded', result.content);
    const parsed = JSON.parse(result.content);
    assert.deepEqual(parsed.report.isolation, isolation);
    assert.deepEqual(
      parsed.report.review.map((r: any) => r.code),
      ['package-manager-version', 'install-hooks'],
    );
    assert.deepEqual(await readdir(root), []);
    assert.equal(state.launched, 1);
  },
);

const offline = { check: 'mcp-sample' } as const;
const inventorySelection = { check: 'mcp-inventory', path: '@0/lab-inventory.json' } as const;
const checklist = {
  assets: [{ id: 'A523', ownerAssigned: false, inScope: true, reviewed: false }],
  evidence: [],
  findings: [],
  credentials: [],
};
test('offline MCP checks require one exact human selection and cannot retry or use another input', async (t) => {
  const { c, io, state } = await fixture(t, '/lab mcp sample');
  await assert.rejects(runLab(inventorySelection, c, io), { code: 'LAB_SCOPE' });
  await assert.rejects(runLab(sample, c, io), { code: 'LAB_SCOPE' });
  state.onApprove = async () => {
    throw Error('declined');
  };
  await assert.rejects(runLab(offline, c, io), /declined/);
  await assert.rejects(runLab(offline, c, io), { code: 'LAB_SCOPE' });
  assert.equal(state.approvals.length, 1);
  assert.equal(state.approvals[0].forceManual, true);
  assert.equal(state.launched, 0);
  const other = await fixture(t, '/lab ordinary sample');
  await assert.rejects(runLab(offline, other.c, other.io), { code: 'LAB_SCOPE' });
});
test('inventory exports only flag arrays and an unexpected MCP response is discarded', async (t) => {
  const { c, io, state, root, receipt } = await fixture(
    t,
    '/lab mcp inventory @0/lab-inventory.json',
  );
  await writeFile(join(root, 'lab-inventory.json'), JSON.stringify(checklist));
  receipt.stdout = JSON.stringify({
    isolation,
    review: [],
    inventory: { arbitrary: 'not-a-report' },
  });
  const result = await runLab(inventorySelection, c, io);
  assert.equal(result.outcome?.code, 'LAB_REPORT_UNAVAILABLE');
  assert(!result.content.includes('not-a-report'));
  assert.deepEqual(state.facts, {
    inventory: { assets: [[false, true, false]], findings: [], evidence: [], credentials: [] },
  });
  assert.equal(state.launched, 1);
  await assert.rejects(readdir(state.stage), { code: 'ENOENT' });
});
test('untrusted inventory fields, broken references and duplicated aliases fail before Docker', async (t) => {
  for (const value of [
    {
      ...checklist,
      credentials: [{ asset: 'A523', storage: 'vault', rotated: true, secret: 'never-export' }],
    },
    { ...checklist, assets: [...checklist.assets, ...checklist.assets] },
    { ...checklist, evidence: [{ finding: 'F9', redacted: true, integrityChecked: true }] },
    { ...checklist, assets: [{ ...checklist.assets[0], id: 'https://example.invalid' }] },
  ]) {
    const { c, io, root, state } = await fixture(t, '/lab mcp inventory @0/lab-inventory.json');
    await writeFile(join(root, 'lab-inventory.json'), JSON.stringify(value));
    await assert.rejects(runLab(inventorySelection, c, io), { code: 'LAB_INPUT' });
    assert.equal(state.approvals.length, 0);
  }
});

test(
  'opt in: real offline MCP lifecycle, aggregate report and disposable cleanup',
  {
    skip: process.env.AMADEUS_LAB_DOCKER_TEST !== '1',
    timeout: 100000,
  },
  async (t) => {
    for (const input of [offline, inventorySelection]) {
      const isSample = input.check === 'mcp-sample';
      const { c, state, root } = await fixture(
        t,
        isSample ? '/lab mcp sample' : '/lab mcp inventory @0/lab-inventory.json',
      );
      if (!isSample) await writeFile(join(root, 'lab-inventory.json'), JSON.stringify(checklist));
      const result = await tools().invoke('research_lab', input, c);
      assert.equal(result.outcome?.status, 'succeeded', result.content);
      assert(!result.content.includes('A523'));
      const parsed = JSON.parse(result.content);
      assert.deepEqual(parsed.report.isolation, isolation);
      assert.equal(parsed.report.inventory.assets, isSample ? 2 : 1);
      assert.equal(parsed.report.inventory.plaintext, isSample ? 1 : 0);
      assert.equal(parsed.report.inventory.unowned, 1);
      assert.equal(parsed.cleanupWarning, false);
      assert.equal(state.launched, 1);
      assert.deepEqual(await readdir(root), isSample ? [] : ['lab-inventory.json']);
    }
  },
);

import { LabStore } from '../server/services/lab-store.js';
import { prepareWorkspace } from '../server/services/lab-workspace.js';
import { parseLabWorkspace, workspaceLevels, workspaceAllowed } from '../shared/lab-workspace.js';
const labOp = { check: 'workspace' } as const;
const labLoad = { ...labOp, path: '@0/lab-inventory.json' };
const statsOne = {
  assets: 1,
  unowned: 1,
  outsideScope: 0,
  unreviewed: 1,
  findings: 0,
  open: 0,
  urgent: 0,
  unverifiedFixes: 0,
  missingEvidence: 0,
  evidence: 0,
  notRedacted: 0,
  unchecked: 0,
  credentials: 0,
  nonVault: 0,
  plaintext: 0,
  notRotated: 0,
};
test('workspace contract accepts only typed aliases, single commands and matching authority', () => {
  for (const text of [
    'create W0',
    'list W1',
    'status W4',
    'import W1 ../lab-inventory.json',
    'asset W3 A7 yes yes no invalid',
    'credential W1 A1 plaintext secret',
    'export W3 json more',
    'update W1 F3 open no\nshow W1',
    '__proto__ W3',
    'findings W3 A3',
    'evidence W4 101',
    'assets W3 A1 2 extra',
    'link W1 A1 A2 raw',
  ])
    assert.equal(parseLabWorkspace('/lab workspace ' + text), undefined, text);
  for (const level of Object.values(workspaceLevels)) {
    assert.equal(workspaceAllowed('disabled', level), false);
    assert.equal(workspaceAllowed('inspect', level), level === 'read');
    assert.equal(workspaceAllowed('manage', level), level !== 'export');
    assert.equal(workspaceAllowed('confirm-all', level), true);
  }
});
test('workspace gate rejects substitution, stale authority, approval replay and changed inputs', async (t) => {
  for (const attack of [
    'policy',
    'file',
    'head',
    'later',
    'aggregate',
    'cleanup',
    'timeout',
    'ok',
  ]) {
    const { c, io, state, store, root, settings, receipt } = await fixture(
      t,
      '/lab workspace import W7 @0/lab-inventory.json',
    );
    store.put('project', { id: 'project', folders: [root] });
    const file = join(root, 'lab-inventory.json');
    const db = new LabStore(store, 'project', 'chat');
    await writeFile(file, JSON.stringify(checklist));
    await assert.rejects(runLab(labOp, c, io), { code: 'LAB_SCOPE' });
    await assert.rejects(runLab(inventorySelection, c, io), { code: 'LAB_SCOPE' });
    assert.equal(state.approvals.length, 0);
    receipt.stdout = JSON.stringify({
      isolation,
      review: [],
      inventory: { ...statsOne, unowned: attack === 'aggregate' ? 0 : 1 },
    });
    if (attack === 'cleanup') receipt.stderr = 'Temporary CLI or snapshot cleanup incomplete.';
    if (attack === 'timeout') receipt.timedOut = true;
    const modify = () => writeFile(file, JSON.stringify(checklist).replace('A523', 'A524'));
    state.onApprove = async () => {
      if (attack === 'policy') settings.labWorkspacePolicy = 'inspect';
      if (attack === 'file') await modify();
      if (attack === 'head') db.commit('W7', 0, 'other', 'import', checklist, false);
    };
    const execute = io.execute;
    io.execute = async (...args) => {
      const r = await execute(...args);
      if (attack === 'later') await modify();
      return r;
    };
    if (['file', 'head', 'policy'].includes(attack)) {
      await assert.rejects(runLab(labLoad, c, io), {
        code: attack === 'policy' ? 'CAPABILITY_CHANGED' : 'LAB_CHANGED',
      });
      assert.equal(state.launched, 0);
    } else {
      const result = await runLab(labLoad, c, io);
      assert.equal(
        result.outcome?.status,
        attack === 'ok' ? 'succeeded' : attack === 'timeout' ? 'unknown' : 'failed',
        attack,
      );
      assert.equal(state.launched, 1);
      assert(!JSON.stringify([state.facts, state.approvals, result.content]).includes('A523'));
    }
    assert.equal(db.get('W7')?.version, ['ok', 'head'].includes(attack) ? 1 : undefined, attack);
    if (attack === 'policy') delete settings.labWorkspacePolicy;
    await assert.rejects(runLab(labLoad, c, io), { code: 'LAB_SCOPE' });
    assert.equal(state.approvals.length, 1);
  }
});
test('workspace operations preserve evidence, history and independent versions', async (t) => {
  const { c, store, root } = await fixture(t);
  store.put('project', { id: 'project', folders: [root] });
  const seen = new Set<string>();
  let n = 0;
  const run = async (text: string, stats?: unknown) => {
    const op = parseLabWorkspace('/lab workspace ' + text);
    assert.ok(op, text);
    seen.add(op.action);
    return (await prepareWorkspace({ ...c, run: { ...c.run, id: 'r' + ++n } }, op)).finish(stats);
  };
  const db = new LabStore(store, 'project', 'chat');
  const s = { ...statsOne };
  assert.match(await run('status'), /8 项/);
  await run('create W1');
  await run('asset W1 A523 no yes no library', s);
  await run('asset W1 A2 yes yes yes service', Object.assign(s, { assets: 2 }));
  await run('link W1 A523 A2 depends-on', s);
  await run(
    'finding W1 F1 A2 high open no config',
    Object.assign(s, { findings: 1, open: 1, urgent: 1, missingEvidence: 1 }),
  );
  await assert.rejects(run('finding W1 F1 A523 high fixed yes', s), { code: 'LAB_STORE_INPUT' });
  await run('attest W1 F1 yes yes', Object.assign(s, { evidence: 1, missingEvidence: 0 }));
  await run('credential W1 A523 vault yes', Object.assign(s, { credentials: 1 }));
  await run('update W1 F1 fixed no', Object.assign(s, { open: 0, urgent: 0, unverifiedFixes: 1 }));
  assert.match(await run('compare W1 5 8', s), /修改 1（F1）/);
  assert.match(await run('list'), /W1/);
  for (const text of [
    'assets W1 A523',
    'findings W1 F1',
    'show W1',
    'score W1',
    'report W1',
    'evidence W1 F1 1',
    'graph W1 A523',
    'credentials W1 1',
  ])
    assert.match(await run(text, s), /W1 · v8/);
  assert.match(await run('export W1 csv', s), /\/api\/lab\/exports\//);
  await run('archive W1', s);
  await assert.rejects(run('show W1', s), { code: 'LAB_STORE_ARCHIVED' });
  assert.match(await run('timeline W1', s), /v9 · 归档/);
  await run('restore W1', s);
  await run('rollback W1 2', statsOne);
  assert.equal(db.get('W1')?.version, 11);
  assert.equal(db.get('W1', 8)?.data.evidence.length, 1);
  assert.equal(db.get('W1')?.data.evidence.length, 0);
  await writeFile(join(root, 'lab-inventory.json'), JSON.stringify(checklist));
  await run('import W1 @0/lab-inventory.json', statsOne);
  assert.equal(db.get('W1')?.version, 12);
  assert.deepEqual([...seen].sort(), Object.keys(workspaceLevels).sort());
});
