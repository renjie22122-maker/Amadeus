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
