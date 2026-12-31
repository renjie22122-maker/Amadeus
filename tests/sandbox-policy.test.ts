import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandPolicy, executionSettings } from '../shared/execution.js';
import type { Settings } from '../shared/types.js';
import { Configuration } from '../server/services/settings.js';
import { execute, prepareCommand } from '../server/services/process.js';
import { checkExecution } from '../server/services/execution-check.js';
import { policyDigest, validatePolicy } from '../server/services/sandbox-policy.js';
import { capabilityDecision } from '../server/services/capability-kernel.js';
import { dockerArguments, localEndpoint } from '../server/services/docker-command.js';
import { FileScope } from '../server/services/paths.js';
import { prepareCommandReview } from '../server/services/command-review-binding.js';

const defaults = { commandBackend: 'docker', dockerImage: 'node:24-bookworm-slim' } as Settings;
const target = {
  endpoint: 'unix:///var/run/docker.sock',
  imageId: 'sha256:' + 'a'.repeat(64),
  cli: 'docker',
};
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'command-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test('request policy describes effective network, workspace and command limits without host fallback', () => {
  const settings = {
    ...defaults,
    nativeNetwork: 'host' as const,
    hostCommandPolicy: 'deny' as const,
  };
  for (const [backend, network, workspace] of [
    ['approval-host', 'host', 'host'],
    ['native-windows', 'host', 'project'],
    ['docker', 'deny', 'project'],
    ['mxc', 'deny', 'scratch'],
  ] as const) {
    const active = executionSettings(settings, { execution: { backend, network: 'host' } });
    assert.deepEqual(commandPolicy(active).workspace, workspace);
    assert.equal(commandPolicy(active).network, network);
    assert.equal(commandPolicy(active).hostCommandPolicy, 'deny');
  }
  assert.equal(commandPolicy({ ...defaults, dockerUser: '1001' }).user, '1001:1001');
  assert.throws(() => validatePolicy({ ...settings, commandBackend: 'unknown' } as any), {
    code: 'UNKNOWN_BACKEND',
  });
  for (const patch of [
    { dockerUser: '0:1' },
    { dockerUser: '1:0' },
    { dockerImage: '--help' },
    { dockerImage: 'bad image' },
    { dockerLimits: { pids: 24, cpus: 1, memoryMiB: 1024 } },
    { dockerWorkspace: 'host' },
  ])
    assert.throws(() => validatePolicy({ ...defaults, ...patch } as Settings), {
      code: 'DOCKER_POLICY',
    });
});
test('old settings editors preserve active restrictions and invalid edits do not replace them', async (t) => {
  const cfg = new Configuration(join(await fixture(t), 'settings.json'));
  const controls = {
    dockerLimits: { memoryMiB: 512, pids: 80, cpus: 1 },
    dockerWorkspace: 'snapshot' as const,
    hostCommandPolicy: 'deny' as const,
  };
  cfg.save({ ...cfg.get(), ...controls, commandBackend: 'docker' });
  const request: any = cfg.get();
  for (const key of Object.keys(controls)) delete request[key];
  cfg.save(request);
  assert.equal(cfg.get().hostCommandPolicy, 'deny');
  assert.equal(cfg.get().dockerWorkspace, 'snapshot');
  assert.deepEqual(cfg.get().dockerLimits, controls.dockerLimits);
  assert.throws(() => cfg.save({ ...cfg.get(), dockerImage: '--bad' }));
  assert.throws(() =>
    cfg.save({ ...cfg.get(), dockerLimits: { ...controls.dockerLimits, cpus: 0 } }),
  );
  assert.deepEqual(cfg.get().dockerLimits, controls.dockerLimits);
});
test('host command prohibition blocks direct dispatch without changing independent file and document tools', async (t) => {
  const host = {
    ...defaults,
    commandBackend: 'approval-host' as const,
    hostCommandPolicy: 'deny' as const,
  };
  const ctx: any = {
    config: { get: () => host },
    conversation: { permission: 'trusted', projectId: 'p' },
    run: { depth: 0 },
  };
  assert.equal(capabilityDecision(ctx, 'run_command', 'execute').reason, 'host-disabled');
  assert.equal(capabilityDecision(ctx, 'read_document', 'execute').allowed, true);
  assert.equal(capabilityDecision(ctx, 'read_file', 'read').allowed, true);
  const dir = await fixture(t);
  const run = (settings: Settings) =>
    execute('echo fixture', dir, AbortSignal.timeout(5000), 2000, settings);
  await assert.rejects(run(host), { code: 'HOST_EXECUTION_DISABLED' });
  await assert.rejects(run({ ...host, hostCommandPolicy: 'manual' }), {
    code: 'HOST_APPROVAL_REQUIRED',
  });
  const result = await checkExecution(host);
  assert.equal(result.ready, false);
  assert.equal(result.checks[0].status, 'failed');
  assert.equal(result.checks[1].status, 'unverified');
});
test('snapshot admission excludes persistent artifacts but allows output-only computation', () => {
  const ctx: any = {
    config: { get: () => ({ ...defaults, dockerWorkspace: 'snapshot' }) },
    conversation: { permission: 'ask', projectId: 'p' },
    run: { depth: 0 },
  };
  for (const tool of ['prepare_skill_environment', 'extract_media_frames', 'extract_media_audio'])
    assert.equal(capabilityDecision(ctx, tool, 'execute').reason, 'durable-output-required');
  for (const tool of ['run_command', 'run_python'])
    assert.equal(capabilityDecision(ctx, tool, 'execute').allowed, true);
});
test('policy binds active runtime capabilities, Docker image identity and target, not unrelated settings', () => {
  const digest = policyDigest(defaults, target);
  assert.match(digest, /^[0-9a-f]{64}$/);
  for (const change of [
    { dockerWorkspace: 'snapshot' as const },
    { dockerUser: '1001' },
    { dockerLimits: { memoryMiB: 512, pids: 64, cpus: 1 } },
  ])
    assert.notEqual(policyDigest({ ...defaults, ...change }, target), digest);
  for (const change of [
    { endpoint: 'unix:///different.sock' },
    { imageId: 'sha256:' + 'b'.repeat(64) },
    { cli: 'other' },
  ])
    assert.notEqual(policyDigest(defaults, { ...target, ...change }), digest);
  assert.equal(policyDigest({ ...defaults, defaultProfileId: 'new' }, target), digest);
});
test('only local endpoints, fixed Docker options, read-only snapshot source and pinned image', async (t) => {
  assert.ok(localEndpoint('unix:///run/user/1000/docker.sock', 'linux'));
  assert.ok(localEndpoint('npipe:////./pipe/dockerDesktopLinuxEngine', 'win32'));
  for (const x of [
    'tcp://example.invalid:2375',
    'ssh://remote',
    'unix://remote/pipe',
    'npipe:////remote/pipe/api',
  ])
    for (const platform of ['win32', 'linux'] as const)
      assert.equal(localEndpoint(x, platform), false);
  const dir = await fixture(t);
  const args = await dockerArguments(
    target,
    validatePolicy({ ...defaults, dockerWorkspace: 'snapshot' }),
    dir,
    dir,
    'echo test',
  );
  for (const flag of [
    '--init',
    '--pull=never',
    '--network=none',
    '--cap-drop=ALL',
    '--read-only',
    '--security-opt=no-new-privileges',
    '--pids-limit=128',
    '--cpus=2',
    '--memory=1024m',
    '--memory-swap=1024m',
    'nofile=1024:4096',
    target.imageId,
  ])
    assert.ok(args.includes(flag), flag);
  assert.ok(
    args.some((a) => a.includes('target=/amadeus-source,readonly,bind-recursive=disabled')),
  );
  assert.equal(args.at(-1), 'echo test');
  assert.ok(!args.includes(defaults.dockerImage));
});
test('copied script is checked against the approved digest in its original folder index', async (t) => {
  const root = await fixture(t);
  const a = join(root, 'first'),
    b = join(root, 'other'),
    copy = join(root, 'snapshot');
  for (const folder of [a, b, copy]) await mkdir(folder);
  for (const folder of [b, copy]) await writeFile(join(folder, 'task.py'), 'print(1)');
  const review = await prepareCommandReview(new FileScope([a, b]), {
    command: 'python task.py',
    backend: 'docker',
    cwd: b,
  });
  assert.equal(review.binding?.complete, true);
  await review.revalidate(copy);
  await writeFile(join(copy, 'task.py'), 'print(2)');
  await assert.rejects(review.revalidate(copy), { code: 'REVIEW_SOURCE_CHANGED' });
});
const image = process.env.AMADEUS_TEST_SANDBOX_IMAGE;
const live = { skip: !image, timeout: 90000 };
test(
  'local Docker readiness measures temporary workspace, UID, metadata and visible interfaces independently',
  live,
  async () => {
    for (const dockerWorkspace of ['project', 'snapshot'] as const) {
      const check = await checkExecution({ ...defaults, dockerImage: image!, dockerWorkspace });
      assert.ok(check.ready, JSON.stringify(check));
      for (const item of check.checks)
        assert.equal(item.status, item.id === 'network' ? 'unverified' : 'passed', item.id);
    }
  },
);
test(
  'Docker can use a filtered Git worktree copy without changing the original, or silently reusing a different approval',
  live,
  async (t) => {
    const dir = await fixture(t);
    await writeFile(join(dir, '.git'), 'fixture');
    await writeFile(join(dir, '.env'), 'fixture');
    await writeFile(join(dir, 'example'), 'original');
    const settings = { ...defaults, dockerImage: image!, dockerWorkspace: 'snapshot' as const };
    const signal = AbortSignal.timeout(65000);
    const approved = await prepareCommand(settings, dir, signal);
    const cmd =
      'test ! -e .env && test ! -e .git && cat example && echo temporary >example && cat example';
    const result = await execute(cmd, dir, signal, 15000, settings, undefined, undefined, {
      policyDigest: approved.policyDigest,
      validate() {},
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'originaltemporary');
    assert.equal(result.execution?.policyDigest, approved.policyDigest);
    assert.equal(result.execution?.imageId, approved.target?.imageId);
    assert.equal(result.execution?.snapshot?.files, 1);
    assert.equal(await readFile(join(dir, 'example'), 'utf8'), 'original');
    await assert.rejects(
      execute(
        cmd,
        dir,
        signal,
        15000,
        { ...settings, dockerWorkspace: 'project' },
        undefined,
        undefined,
        { policyDigest: approved.policyDigest, validate() {} },
      ),
      { code: 'EXECUTION_CHANGED' },
    );
  },
);
test('a timed-out Docker job receives a cleanup receipt for its own container', live, async (t) => {
  const dir = await fixture(t);
  const result = await execute('echo ready && sleep 45', dir, AbortSignal.timeout(30000), 4000, {
    ...defaults,
    dockerImage: image!,
  });
  assert.match(result.stdout, /ready/);
  assert.equal(result.timedOut, true);
});
