import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { CommandPolicy } from '../../shared/execution.js';
import { NotStartedError } from '../foundation/errors.js';
import { inside } from './paths.js';
import { dockerMetadataMasks } from './protected-metadata.js';
import { validateMountPath } from './sandbox-policy.js';

export type DockerTarget = { cli: string; endpoint: string; imageId: string };
const exec = promisify(execFile);
export function localEndpoint(value: string, platform = process.platform) {
  return (
    !/[\p{Cc}?#]/u.test(value) &&
    (platform === 'win32'
      ? /^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/i.test(value)
      : /^unix:\/\/\/[^/].*/u.test(value))
  );
}
function resolveCli(root: string) {
  // On Windows, spawning a bare program name can search the working directory.
  // Never resolve Docker itself or any Docker helper from the mounted workspace.
  for (const part of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(part)) continue;
    const path = join(part, process.platform === 'win32' ? 'docker.exe' : 'docker');
    if (!existsSync(path)) continue;
    const cli = realpathSync(path);
    if (!inside(root, cli)) return cli;
  }
  throw new NotStartedError(
    'DOCKER_UNAVAILABLE',
    'Install Docker CLI outside the project and add it to the service PATH. No host fallback.',
  );
}

export function dockerOptions(cli: string) {
  const env: NodeJS.ProcessEnv = { PATH: dirname(cli) };
  for (const k of [
    'SystemRoot',
    'WINDIR',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
    'XDG_RUNTIME_DIR',
    'LOCALAPPDATA',
    'APPDATA',
  ])
    if (process.env[k]) env[k] = process.env[k];
  return { env, cwd: dirname(cli), windowsHide: true, maxBuffer: 65536, timeout: 10000 };
}

// Lookup only. Image inspection and execution always use the pinned local endpoint,
// an empty CLI config (no automatic proxy injection) and an immutable image ID.
export async function resolveDocker(
  root: string,
  image: string,
  signal: AbortSignal,
): Promise<DockerTarget> {
  let stage = 'context';
  try {
    const canonical = realpathSync(root);
    if (inside(canonical, realpathSync(tmpdir())))
      throw new NotStartedError(
        'DOCKER_POLICY',
        'Choose a narrower project outside the parent of the service temporary directory.',
      );
    const cli = resolveCli(canonical);
    const options = dockerOptions(cli);
    const endpoint =
      process.env.DOCKER_HOST ||
      (
        await exec(cli, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
          ...options,
          signal,
          env: {
            ...options.env,
            DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
            DOCKER_CONFIG: process.env.DOCKER_CONFIG,
          },
        })
      ).stdout.trim();
    if (!localEndpoint(endpoint) || (process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST))
      throw new NotStartedError(
        'DOCKER_ENDPOINT',
        'Select a local Docker socket or named pipe. Remote or ambiguous targets are disabled.',
      );
    stage = 'image';
    const { stdout } = await exec(
      cli,
      [
        '--host',
        endpoint,
        '--config',
        join(tmpdir(), 'amadeus-empty-' + randomUUID()),
        'image',
        'inspect',
        '--format',
        '{{.Id}} {{.Os}} {{if index .Config "Volumes"}}1{{else}}0{{end}}',
        image,
      ],
      { ...options, signal },
    );
    const [imageId, os, volumes] = stdout.trim().split(/\s+/);
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId) || os !== 'linux' || volumes !== '0')
      throw new NotStartedError(
        'DOCKER_IMAGE',
        'Use a Linux image without declared writable volumes.',
      );
    return { cli, endpoint, imageId };
  } catch (e: any) {
    if (e instanceof NotStartedError) throw e;
    if (signal.aborted) throw new NotStartedError('CANCELLED', 'Cancelled before launch.');
    const missing = stage === 'image' && /no such (?:object|image)/i.test(e?.stderr || '');
    throw new NotStartedError(
      missing ? 'DOCKER_IMAGE_MISSING' : 'DOCKER_UNAVAILABLE',
      missing
        ? 'Image is not installed. Select an installed Linux image or prepare it locally first. Nothing was pulled.'
        : 'Check Docker Desktop or the local daemon, CLI and image. No host fallback.',
    );
  }
}

export async function dockerArguments(
  target: DockerTarget,
  policy: CommandPolicy,
  source: string,
  control: string,
  command: string,
  signal?: AbortSignal,
  interactive = false,
) {
  validateMountPath(source);
  const limits = policy.limits!;
  const snapshot = policy.workspace === 'snapshot';
  const mounts = snapshot
    ? [
        '--mount',
        'type=bind,source=' + source + ',target=/amadeus-source,readonly,bind-recursive=disabled',
        '--tmpfs',
        '/workspace:rw,nosuid,nodev,mode=1777,size=' + Math.min(1024, limits.memoryMiB) + 'm',
      ]
    : [
        '--mount',
        'type=bind,source=' + source + ',target=/workspace,bind-recursive=disabled',
        ...(await dockerMetadataMasks(source, signal)),
      ];
  return [
    '--host',
    target.endpoint,
    '--config',
    control,
    'run',
    ...(interactive ? ['--interactive'] : []),
    '--pull=never',
    '--rm',
    '--init',
    '--no-healthcheck',
    '--name',
    basename(control),
    '--cidfile',
    join(control, 'cid'),
    '--network=none',
    '--user',
    policy.user!,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--ulimit',
    'nofile=1024:4096',
    '--pids-limit=' + limits.pids,
    '--memory=' + limits.memoryMiB + 'm',
    '--memory-swap=' + limits.memoryMiB + 'm',
    '--cpus=' + limits.cpus,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,mode=1777,size=128m',
    '--env',
    'HOME=/tmp',
    ...mounts,
    '--workdir',
    '/workspace',
    '--entrypoint',
    '/bin/sh',
    target.imageId,
    ...(snapshot
      ? [
          '-c',
          'cp -R /amadeus-source/. /workspace/ || { echo "Cannot prepare temporary workspace. Check cp and free space." >&2; exit 125; }; exec /bin/sh -c "$1"',
          'amadeus',
          command,
        ]
      : ['-c', command]),
  ];
}

// Only the Docker CLI can write this CID file outside the mount. A missing
// receipt is not authority to remove some other container by label or name.
export async function stopContainer(target: DockerTarget, control: string) {
  try {
    const cid = (await readFile(join(control, 'cid'), 'utf8')).trim();
    if (!/^[0-9a-f]{64}$/.test(cid)) return false;
    const { stdout } = await exec(
      target.cli,
      ['--host', target.endpoint, '--config', control, 'rm', '-f', cid],
      { ...dockerOptions(target.cli), timeout: 5000 },
    );
    return stdout.trim() === cid;
  } catch {
    return false;
  }
}
