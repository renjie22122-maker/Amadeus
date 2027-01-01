import { executeMxc } from './mxc-process.js';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { policyDigest, validateMountPath, validatePolicy } from './sandbox-policy.js';
import {
  dockerArguments,
  dockerOptions,
  resolveDocker,
  stopContainer,
  type DockerTarget,
} from './docker-command.js';
import { createCommandSnapshot } from './command-snapshot.js';

import { executeNative } from './native-process.js';
import { spawnProcess as spawn } from './spawn-process.js';

import type { Settings } from '../../shared/types.js';
import { AppError, NotStartedError } from '../foundation/errors.js';
import type { CommandResult, CommandGuard } from '../contracts/ports.js';
export type { CommandResult } from '../contracts/ports.js';
export async function prepareCommand(settings: Settings, cwd: string, signal: AbortSignal) {
  const policy = validatePolicy(settings);
  if (signal.aborted) throw new NotStartedError('CANCELLED', 'Cancelled before command launch.');
  let target: DockerTarget | undefined;
  if (policy.backend === 'docker') {
    validateMountPath(cwd);
    target = await resolveDocker(cwd, policy.image!, signal);
  }
  return { policy, target, policyDigest: policyDigest(settings, target) };
}

type AttachInput = (stream: import('node:stream').Writable) => () => void;
export async function execute(
  command: string,
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  settings: Settings,
  onOutput?: (stream: string, text: string) => void,
  onHostSpawn?: (child: ChildProcess, before: number, after: number) => () => void,
  guard?: CommandGuard,
  direct?: { executable: string; args: string[]; snapshot?: string },
  attachInput?: AttachInput,
): Promise<CommandResult> {
  // Host launch and listener registration must remain synchronous. Only
  // Docker needs asynchronous target discovery before spawning a child.
  const {
    policy,
    target,
    policyDigest: digest,
  } = settings.commandBackend === 'docker'
    ? await prepareCommand(settings, cwd, signal)
    : { policy: validatePolicy(settings), target: undefined, policyDigest: policyDigest(settings) };
  if (attachInput && (!guard || direct || !['approval-host', 'docker'].includes(policy.backend)))
    throw new NotStartedError(
      'TERMINAL_BACKEND',
      'This backend cannot open an interactive command. No host fallback.',
    );
  if (
    direct &&
    (!guard ||
      policy.backend !== 'approval-host' ||
      target ||
      command !== JSON.stringify([direct.executable, ...direct.args]))
  )
    throw new NotStartedError(
      'BACKEND_MISMATCH',
      'A direct host launch requires an approved host command.',
    );
  // A one-shot diagnostic snapshot is immutable. The approved argv binds its
  // digest. Never pass it to a shell, Docker, or an interactive terminal.
  const snapshotInput = direct?.snapshot;
  if (
    snapshotInput !== undefined &&
    (Buffer.byteLength(snapshotInput) > 1_600_000 ||
      direct?.args.at(-1) !== createHash('sha256').update(snapshotInput).digest('hex'))
  )
    throw new NotStartedError(
      'DIAGNOSTIC_INPUT',
      'The approved snapshot does not match the input.',
    );
  if (guard && guard.policyDigest !== digest)
    throw new NotStartedError(
      'EXECUTION_CHANGED',
      'Execution policy, Docker endpoint or image changed. Request approval again.',
    );
  if (policy.backend === 'approval-host' && policy.hostCommandPolicy === 'manual' && !guard)
    throw new NotStartedError(
      'HOST_APPROVAL_REQUIRED',
      'A fresh manual host command approval is required.',
    );
  const launch = () => {
    if (signal.aborted) throw new NotStartedError('CANCELLED', 'Cancelled before command launch.');
    guard?.validate();
  };
  const receipt = async (task: Promise<CommandResult>): Promise<CommandResult> => {
    const result = await task;
    if (result.execution) Object.assign(result.execution, { policy, policyDigest: digest });
    return result;
  };
  if (!target) {
    launch();
    if (direct)
      return receipt(
        runChild(
          direct.executable,
          direct.args,
          cwd,
          signal,
          timeoutMs,
          onOutput,
          onHostSpawn,
          undefined,
          true,
          snapshotInput === undefined
            ? undefined
            : (input) => {
                input.on('error', () => {}); // A helper may reject input before reading it all.
                input.end(snapshotInput, 'utf8');
                return () => input.destroy();
              },
        ),
      );
    if (policy.backend === 'mxc')
      return receipt(executeMxc(command, cwd, signal, timeoutMs, settings));
    if (policy.backend === 'native-windows')
      return receipt(executeNative(command, cwd, signal, timeoutMs, settings));
    if (policy.backend !== 'approval-host')
      throw new NotStartedError('UNKNOWN_BACKEND', 'No host fallback.');
    const executable = process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh';
    const args =
      process.platform === 'win32' ? ['/d', '/s', '/c', '"' + command + '"'] : ['-c', command];
    return receipt(
      runChild(
        executable,
        args,
        cwd,
        signal,
        timeoutMs,
        onOutput,
        onHostSpawn,
        undefined,
        false,
        attachInput,
      ),
    );
  }
  let control: string | undefined,
    snapshot: Awaited<ReturnType<typeof createCommandSnapshot>> | undefined;
  let started = false;
  let completed: CommandResult | undefined;
  let problem: Error | undefined;
  try {
    control = await mkdtemp(join(tmpdir(), 'amadeus-cli-'));
    if (policy.workspace === 'snapshot') snapshot = await createCommandSnapshot(cwd, signal);
    const args = await dockerArguments(
      target,
      policy,
      snapshot?.path ?? cwd,
      control,
      command,
      signal,
      !!attachInput,
    );
    await guard?.validateSources?.(snapshot?.path);
    launch();
    started = true;
    const result = await receipt(
      runChild(
        target.cli,
        args,
        cwd,
        signal,
        timeoutMs,
        onOutput,
        undefined,
        { target, control },
        false,
        attachInput,
      ),
    );
    if (result.execution) {
      result.execution.imageId = target.imageId;
      if (snapshot) {
        const { files, bytes, excluded } = snapshot;
        result.execution.snapshot = { files, bytes, excluded, discarded: true };
      }
    }
    completed = result;
    return result;
  } catch (e) {
    problem =
      !started && !(e instanceof NotStartedError)
        ? new NotStartedError('DOCKER_PREFLIGHT', String(e))
        : e instanceof Error
          ? e
          : new Error(String(e));
    throw problem;
  } finally {
    // The CLI directory is never mounted. Snapshot source is mounted read-only,
    // the writable copy lives in container tmpfs and dies with the container.
    const cleanup = await Promise.allSettled([
      control && rm(control, { recursive: true, force: true, maxRetries: 2 }),
      snapshot?.dispose(),
    ]);
    if (cleanup.some((c) => c.status === 'rejected')) {
      const warning =
        'Temporary CLI or snapshot cleanup incomplete. Inspect host temporary storage.';
      if (problem) problem.message += ' ' + warning;
      if (completed) completed.stderr += '\n' + warning;
    }
  }
}

function runChild(
  executable: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  onOutput?: (stream: string, text: string) => void,
  onHostSpawn?: (child: ChildProcess, before: number, after: number) => () => void,
  docker?: { target: DockerTarget; control: string },
  direct = false,
  attachInput?: AttachInput,
): Promise<CommandResult> {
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
      cwd: docker ? dockerOptions(executable).cwd : cwd,
      env: docker ? dockerOptions(executable).env : env,
      windowsHide: true,
      windowsVerbatimArguments: process.platform === 'win32' && !docker && !direct,
      detached: process.platform !== 'win32',
      stdio: [attachInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const after = Date.now();
    let spawned = false;
    let untrack: (() => void) | undefined;
    let closeInput: (() => void) | undefined;
    const release = () => {
      closeInput?.();
      closeInput = undefined;
      untrack?.();
      untrack = undefined;
    };
    child.once('spawn', () => {
      spawned = true;
      if (attachInput && child.stdin && !signal.aborted && !settled && !deadline)
        closeInput = attachInput(child.stdin);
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
    // stdout and stderr are always pipes, only stdin varies.
    const outPipe = child.stdout!,
      errPipe = child.stderr!;
    outPipe.setEncoding('utf8');
    errPipe.setEncoding('utf8');
    const take = (s: string, v: string) => {
      if (s.length + v.length > 1000000) truncated = true;
      return (s + v).slice(0, 1000000);
    };
    outPipe.on('data', (v) => {
      stdout = take(stdout, v);
      onOutput?.('stdout', v);
    });
    errPipe.on('data', (v) => {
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
        outPipe.destroy();
        errPipe.destroy();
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
    let removal: Promise<boolean> | undefined;
    const kill = () => {
      if (deadline || settled) return;
      release();
      forceReturn();
      if (docker) {
        removal = stopContainer(docker.target, docker.control);
        child.kill();
        return;
      }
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
    child.on('close', async (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (docker) {
        const uncertain = !removal && (code === null || code === 125);
        if (uncertain) await stopContainer(docker.target, docker.control);
        if (uncertain || (removal && !(await removal))) {
          reject(
            new AppError(
              'EXECUTION_OUTCOME_UNKNOWN',
              'Docker did not return a reliable command receipt. Inspect container ' +
                basename(docker.control) +
                ' and existing results before any retry. ' +
                stderr.slice(-1000),
            ),
          );
          return;
        }
      }
      resolve({
        code,
        stdout,
        stderr,
        timedOut,
        aborted: signal.aborted,
        truncated,
        execution: {
          backend: docker ? 'docker' : 'approval-host',
          shell: direct
            ? basename(executable)
            : docker
              ? 'sh'
              : process.platform === 'win32'
                ? 'cmd.exe'
                : 'sh',
          cwd: docker ? '/workspace' : cwd,
        },
      });
    });
  });
}
