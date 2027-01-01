import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { commandPolicy } from '../../shared/execution.js';
import type { Settings } from '../../shared/types.js';
import { NotStartedError } from '../foundation/errors.js';

// Tool requirements describe outputs, not permission. Nested workflows
// still pass through the same command gate.
const commandTools: Record<string, { container?: boolean; persists?: boolean }> = {
  run_command: {},
  terminal_input: {},
  debug_project: {},
  python_intelligence: {},
  bash: {},
  run_python: { container: true },
  prepare_skill_environment: { persists: true },
  extract_media_frames: { container: true, persists: true },
  extract_media_audio: { container: true, persists: true },
};
export const commandRequirement = (name: string) =>
  Object.hasOwn(commandTools, name) ? commandTools[name] : undefined;

export function validDockerSettings(image: string, user: string) {
  // An image is a positional argument, never a Docker option. Permit local
  // names, registry ports and sha256-pinned images without parsing a shell.
  return (
    typeof image === 'string' &&
    image.length <= 320 &&
    /^[a-z0-9][a-z0-9._:/-]*(?:\:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/.test(
      image,
    ) &&
    typeof user === 'string' &&
    /^[1-9]\d{0,9}(?::[1-9]\d{0,9})?$/.test(user) &&
    user.split(':').every((id) => Number(id) <= 2147483647)
  );
}

export function validateMountPath(path: string) {
  if (!isAbsolute(path) || /[,"\p{Cc}]/u.test(path))
    throw new NotStartedError(
      'DOCKER_POLICY',
      'Select an absolute local folder without commas, quotes or control characters.',
    );
}
const between = (x: number, min: number, max: number) =>
  Number.isInteger(x) && x >= min && x <= max;
export function validatePolicy(settings: Settings) {
  const policy = commandPolicy(settings);
  if (!policy)
    throw new NotStartedError('UNKNOWN_BACKEND', 'Unknown execution backend. No host fallback.');
  if (
    policy.backend === 'approval-host' &&
    !['configured', 'manual'].includes(policy.hostCommandPolicy)
  )
    throw new NotStartedError(
      'HOST_EXECUTION_DISABLED',
      'Host commands are disabled. No command started.',
    );
  if (policy.backend === 'native-windows' && !['deny', 'host'].includes(policy.network))
    throw new NotStartedError('NATIVE_POLICY', 'Invalid native network policy.');
  if (policy.backend === 'docker') {
    const limits = policy.limits!;
    if (
      !validDockerSettings(policy.image!, policy.user!) ||
      !['project', 'snapshot'].includes(policy.workspace) ||
      !between(limits.memoryMiB, 256, 8192) ||
      !between(limits.pids, 32, 512) ||
      !between(limits.cpus, 1, 8)
    )
      throw new NotStartedError(
        'DOCKER_POLICY',
        'Docker requires a valid local image, non-root UID and GID, supported workspace and bounded resource limits.',
      );
  }
  return policy;
}

// A scope change must invalidate approval reuse and previous backend failures.
// Include only active backend settings. Never hash the full configuration (secrets).
export function policyDigest(
  settings: Settings,
  docker?: { endpoint: string; imageId: string; cli: string },
) {
  const native = settings.commandBackend === 'native-windows' || settings.commandBackend === 'mxc';
  return createHash('sha256')
    .update(
      JSON.stringify([
        'sandbox-v1',
        process.platform,
        commandPolicy(settings),
        native ? settings.nativePython : undefined,
        settings.commandBackend === 'mxc'
          ? [
              process.env.AMADEUS_MXC_NODE,
              process.env.AMADEUS_MXC_SDK,
              process.env.AMADEUS_MXC_PYTHON,
            ]
          : undefined,
        docker && [docker.endpoint, docker.imageId, docker.cli],
      ]),
    )
    .digest('hex');
}
