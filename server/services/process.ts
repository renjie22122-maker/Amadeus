import { executeMxc } from './mxc-process.js';
import type { ChildProcess } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { dockerMetadataMasks } from './protected-metadata.js';
import { executeNative } from './native-process.js';
import { spawnProcess as spawn } from './spawn-process.js';
import { randomUUID } from 'node:crypto';
import type { Settings } from '../../shared/types.js';
import { AppError, NotStartedError } from '../foundation/errors.js';
import type { CommandResult } from '../contracts/ports.js';
export type { CommandResult } from '../contracts/ports.js';
export function execute(
  command: string,
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  settings: Settings,
  onOutput?: (stream: string, text: string) => void,
  onHostSpawn?: (child: ChildProcess, before: number, after: number) => () => void,
): Promise<CommandResult> {
  if (signal.aborted) return Promise.reject(new AppError('CANCELLED', 'Cancelled'));
  if (settings.commandBackend === 'mxc')
    return executeMxc(command, cwd, signal, timeoutMs, settings);
  if (settings.commandBackend === 'native-windows')
    return executeNative(command, cwd, signal, timeoutMs, settings);
  if (!['approval-host', 'docker'].includes(settings.commandBackend))
    return Promise.reject(
      new NotStartedError('UNKNOWN_BACKEND', 'Unknown execution backend. No host fallback.'),
    );
  if (
    settings.commandBackend === 'docker' &&
    (!isAbsolute(cwd) ||
      /[,\r\n]/.test(cwd) ||
      !/^[1-9]\d*(?::\d+)?$/.test(settings.dockerUser || '1000:1000'))
  )
    return Promise.reject(
      new NotStartedError(
        'DOCKER_POLICY',
        'Docker requires an absolute mount path without commas and a non-root numeric user.',
      ),
    );
  const docker = settings.commandBackend === 'docker',
    container = 'agentdemo-' + randomUUID();
  const executable = docker
    ? 'docker'
    : process.platform === 'win32'
      ? 'C:\\Windows\\System32\\cmd.exe'
      : '/bin/sh';
  const args = docker
    ? [
        'run',
        '--pull=never',
        '--rm',
        '--name',
        container,
        '--network=none',
        '--user',
        settings.dockerUser || '1000:1000',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=128',
        '--memory=1g',
        '--cpus=2',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,size=128m',
        '--mount',
        'type=bind,source=' + cwd + ',target=/workspace',
        ...dockerMetadataMasks(cwd),
        '--workdir',
        '/workspace',
        settings.dockerImage,
        'sh',
        '-lc',
        command,
      ]
    : process.platform === 'win32'
      ? ['/d', '/s', '/c', '"' + command + '"']
      : ['-c', command];
  // Deliberately omit API keys and service secrets. This is environment hygiene, not host isolation.
  const env: NodeJS.ProcessEnv = {};
  for (const k of [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOME',
    'LOCALAPPDATA',
    'APPDATA',
    'LANG',
  ])
    if (process.env[k]) env[k] = process.env[k];
  return new Promise((resolve, reject) => {
    const before = Date.now();
    const child = spawn(executable, args, {
      cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: process.platform === 'win32' && !docker,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const after = Date.now();
    let spawned = false;
    let untrack: (() => void) | undefined;
    const release = () => {
      untrack?.();
      untrack = undefined;
    };
    child.once('spawn', () => {
      spawned = true;
      if (!docker && !signal.aborted && !settled && !deadline)
        untrack = onHostSpawn?.(child, before, after);
    });
    // An exited shell can leave pipes open in a detached descendant. Neither
    // the pipes nor its old PID confer ownership once the shell has exited.
    child.once('exit', release);
    let stdout = '',
      stderr = '',
      timedOut = false,
      truncated = false,
      settled = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const take = (s: string, v: string) => {
      if (s.length + v.length > 1000000) truncated = true;
      return (s + v).slice(0, 1000000);
    };
    child.stdout.on('data', (v) => {
      stdout = take(stdout, v);
      onOutput?.('stdout', v);
    });
    child.stderr.on('data', (v) => {
      stderr = take(stderr, v);
      onOutput?.('stderr', v);
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const forceReturn = () => {
      if (deadline || settled) return;
      // taskkill runs at the original deadline. Only wait longer for its close
      // receipt on a live Windows host process, never for an exited shell's pipes.
      let grace = 2000;
      if (process.platform === 'win32' && child.exitCode === null) {
        if (!timedOut) grace = 3500;
        else if (
          !docker &&
          timeoutMs >= 5000 &&
          spawned &&
          child.pid !== undefined &&
          child.pid > 0 &&
          child.signalCode === null
        )
          grace = 8000;
      }
      deadline = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        reject(
          new AppError(
            'EXECUTION_OUTCOME_UNKNOWN',
            'Command did not close after termination was requested. Execution outcome and descendant cleanup are unknown; inspect before retrying. Partial stdout: ' +
              stdout.slice(-8000) +
              '\nPartial stderr: ' +
              stderr.slice(-4000),
          ),
        );
      }, grace);
    };
    const kill = () => {
      if (deadline || settled) return;
      release();
      forceReturn();
      if (docker)
        spawn('docker', ['rm', '-f', container], { windowsHide: true, stdio: 'ignore' }).on(
          'error',
          () => {},
        );
      if (child.pid) {
        // An exited shell can leave a pipe open. Never target its recycled PID.
        if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))
          return;
        if (process.platform === 'win32')
          spawn('C:\\Windows\\System32\\taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          }).on('error', () => child.kill());
        else
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });
    if (signal.aborted) kill();
    const cleanup = () => {
      release();
      clearTimeout(timer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', kill);
    };
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        spawned
          ? new AppError('EXECUTION_OUTCOME_UNKNOWN', e.message)
          : new NotStartedError('EXECUTION_UNAVAILABLE', e.message),
      );
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        stdout,
        stderr,
        timedOut,
        aborted: signal.aborted,
        truncated,
        execution: {
          backend: settings.commandBackend,
          shell: docker ? 'sh' : process.platform === 'win32' ? 'cmd.exe' : 'sh',
          cwd: docker ? '/workspace' : cwd,
        },
      });
    });
  });
}
