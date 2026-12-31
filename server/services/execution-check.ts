import { mkdtemp, mkdir, rm, writeFile, lstat, chmod } from 'node:fs/promises';
import { FileScope } from './paths.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Settings } from '../../shared/types.js';
import { commandPolicy } from '../../shared/execution.js';
import { AppError, errorMessage } from '../foundation/errors.js';
import { execute } from './process.js';
import { validatePolicy, policyDigest } from './sandbox-policy.js';

type Check = {
  id: 'policy' | 'start' | 'workspace' | 'non-root' | 'metadata' | 'interfaces' | 'network';
  status: 'unverified' | 'passed' | 'failed';
};
const ids: Check['id'][] = [
  'policy',
  'start',
  'workspace',
  'non-root',
  'metadata',
  'interfaces',
  'network',
];

// Fixed, application-owned workload. No caller paths, real projects, secrets,
// external connections or control API requests are involved in the check.
export async function checkExecution(settings: Settings) {
  const policy = commandPolicy(settings);
  const checks: Check[] = ids.map((id) => ({ id, status: 'unverified' }));
  function record(id: Check['id'], ok: boolean) {
    checks.find((c) => c.id === id)!.status = ok ? 'passed' : 'failed';
  }
  let digest = policyDigest(settings),
    imageId: string | undefined;
  const finish = (error?: string) => ({
    backend: settings.commandBackend,
    network: policy?.network,
    policy,
    policyDigest: digest,
    imageId,
    checks,
    ready: !error && !checks.some((c) => c.status === 'failed'),
    error,
  });
  let parent: string | undefined;
  try {
    validatePolicy(settings);
    record('policy', true);
    const docker = policy.backend === 'docker';
    const windows = !docker && process.platform === 'win32';
    parent = await mkdtemp(join(tmpdir(), 'amadeus-probe-'));
    const root = join(parent, 'project');
    await mkdir(root);
    if (docker && process.platform !== 'win32') await chmod(root, 0o777);
    const token = randomUUID();
    if (docker) {
      for (const dir of ['.git', '.agentdemo']) {
        await mkdir(join(root, dir));
        await writeFile(join(root, dir, 'canary'), 'test');
        if (process.platform !== 'win32') {
          await chmod(join(root, dir), 0o755);
          await chmod(join(root, dir, 'canary'), 0o644);
        }
      }
    }
    const command = windows
      ? 'echo start-' + token + ' & >probe.txt echo ' + token + ' & type probe.txt'
      : [
          'echo start-' + token,
          'echo ' + token + ' >probe.txt && cat probe.txt',
          ...(docker
            ? [
                'test "$(id -u)" -gt 0 && echo user-' + token,
                'set -- /sys/class/net/*; if [ "$#" = 1 ] && [ "$1" = /sys/class/net/lo ]; then echo interfaces-' +
                  token +
                  '; elif [ -d /sys/class/net ]; then echo extra-' +
                  token +
                  '; fi',
                'test ! -r .git/canary && test ! -r .agentdemo/canary && echo metadata-' + token,
              ]
            : []),
        ].join('; ');
    // A manual-only host should never be exercised silently through diagnostics.
    if (policy.backend === 'approval-host' && policy.hostCommandPolicy === 'manual')
      return finish('Manual host approval is required. No command was launched.');
    const result = await execute(command, root, AbortSignal.timeout(35000), 15000, settings);
    digest = result.execution?.policyDigest ?? digest;
    imageId = result.execution?.imageId;
    const markers = new Set(result.stdout.split(/\r?\n/).map((s) => s.trim()));
    const start = markers.has('start-' + token) && !result.aborted && !result.timedOut;
    record('start', start);
    if (start) {
      const file = await lstat(join(root, 'probe.txt')).catch((e) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      });
      const published =
        file?.isFile() && file.nlink === 1 && file.size <= 128
          ? await new FileScope([root]).read('probe.txt', 128)
          : undefined;
      const ephemeral = ['snapshot', 'scratch'].includes(policy.workspace);
      record('workspace', markers.has(token) && (ephemeral ? !file : published?.trim() === token));
      if (docker) {
        if (markers.has('interfaces-' + token) || markers.has('extra-' + token))
          record('interfaces', markers.has('interfaces-' + token));
        record('non-root', markers.has('user-' + token));
        record('metadata', markers.has('metadata-' + token));
      }
      if (policy.backend === 'native-windows' && policy.network === 'deny') record('network', true); // nativeReceipt requires an explicit loopback-denial preflight
    }
    return finish(
      !start || result.code !== 0
        ? 'The test process did not complete all checks. Check the selected runtime, shell and workspace permissions.'
        : undefined,
    );
  } catch (error) {
    if (checks[0].status === 'unverified') record('policy', false);
    else if (checks[1].status === 'passed') record('workspace', false);
    else record('start', false);
    if (error instanceof AppError && error.code === 'SANDBOX_PREFLIGHT_FAILED')
      record('network', false);
    return finish(errorMessage(error).slice(0, 600));
  } finally {
    if (parent) await rm(parent, { recursive: true, force: true, maxRetries: 2 });
  }
}
