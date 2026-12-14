import { execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Run } from '../../shared/types.js';
import type { CommandJob } from '../contracts/ports.js';
import { NotStartedError } from '../foundation/errors.js';
import type { Store } from '../storage/store.js';

type Scope = Pick<Run, 'id' | 'conversationId'>;
type ProcessRow = { pid: number; parent: number; born: string };
type Active = {
  job: CommandJob;
  child: ChildProcess;
  before: number;
  after: number;
  rootBorn?: string;
};
export type OwnedProcess = {
  jobId: string;
  runId: string;
  conversationId: string;
  rootPid: number;
  targetPid: number;
  fingerprint: string;
};

// A journal or restored run alone can never establish a live process identity.
const handles = new WeakMap<Store, Map<string, Active>>();
export function trackHostProcess(
  store: Store,
  job: CommandJob,
  child: ChildProcess,
  before: number,
  after: number,
) {
  const entries = handles.get(store) ?? new Map<string, Active>();
  handles.set(store, entries);
  const entry = { job, child, before, after };
  entries.set(job.id, entry);
  return () => {
    if (entries.get(job.id) === entry) entries.delete(job.id);
  };
}

const maxDepth = 12;
const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 1 && pid <= 0xffffffff;
const runFile = promisify(execFile);

/** Only query individual ancestors. No command lines, environment or process list. */
async function ancestry(target: number, signal?: AbortSignal): Promise<ProcessRow[]> {
  if (process.platform === 'win32') {
    const shell = join(
      process.env.SystemRoot || 'C:/Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe',
    );
    // target is a validated integer. Restrict module loading to the built-in
    // modules and avoid startup profiles or shell command interpolation.
    const script = String.raw`
      $ErrorActionPreference='Stop'
      $env:PSModulePath="$PSHOME\Modules"
      $current=${target}
      for ($i=0; $i -lt ${maxDepth} -and $current -gt 1 -and $current -ne ${process.pid}; $i++) {
        $row = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=" + $current) -Property ProcessId,ParentProcessId,CreationDate
        if (!$row -or !$row.CreationDate) { exit 1 }
        [Console]::WriteLine(('{0} {1} {2}' -f $row.ProcessId,$row.ParentProcessId,$row.CreationDate.ToUniversalTime().Ticks))
        $current=$row.ParentProcessId
      }
    `;
    const { stdout } = await runFile(
      shell,
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script],
      { windowsHide: true, timeout: 5000, signal, maxBuffer: 4096, encoding: 'utf8' },
    );
    return stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const [pid, parent, born] = line.split(' ');
        return { pid: Number(pid), parent: Number(parent), born };
      });
  }
  const rows: ProcessRow[] = [];
  if (process.platform !== 'linux') return rows;
  for (let pid = target; validPid(pid) && pid !== process.pid && rows.length < maxDepth;) {
    const stat = await readFile(`/proc/${pid}/stat`, { encoding: 'utf8', signal });
    // comm is parenthesized and can itself contain spaces and ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(stat.split(' ', 1)[0]) !== pid || ['Z', 'X'].includes(fields[0])) return [];
    rows.push({ pid, parent: Number(fields[1]), born: fields[19] });
    pid = Number(fields[1]);
  }
  return rows;
}

// Windows retains a numeric parent PID after exit. A reused parent PID is
// newer than its alleged child. Linux procfs rounds starts to kernel ticks.
export function validProcessChain(rows: ProcessRow[], target: number, windows: boolean) {
  if (!rows.length || rows.length > maxDepth || rows[0].pid !== target) return false;
  const seen = new Set<number>();
  for (const [i, row] of rows.entries()) {
    if (
      !validPid(row.pid) ||
      row.pid === process.pid ||
      seen.has(row.pid) ||
      !/^[1-9]\d{0,19}$/.test(row.born) ||
      row.parent !== (rows[i + 1]?.pid ?? process.pid)
    )
      return false;
    seen.add(row.pid);
    if (i) {
      const delta = BigInt(rows[i - 1].born) - BigInt(row.born);
      if (delta < 0n || (windows && delta === 0n)) return false;
    }
  }
  return true;
}

export async function inspectOwnedProcess(
  store: Store,
  run: Scope,
  targetPid: number,
  signal?: AbortSignal,
): Promise<OwnedProcess | undefined> {
  signal?.throwIfAborted();
  const entries = handles.get(store);
  if (!entries?.size || !validPid(targetPid) || targetPid === process.pid) return;
  const candidates = [...entries.values()].filter(
    ({ job }) =>
      job.conversationId === run.conversationId && job.runId === run.id && job.status === 'running',
  );
  if (!candidates.length) return;
  try {
    const rows = await ancestry(targetPid, signal);
    signal?.throwIfAborted();
    const windows = process.platform === 'win32';
    if (!validProcessChain(rows, targetPid, windows)) return;
    const root = rows.at(-1)!;
    const owner = candidates.find(({ child }) => child.pid === root.pid);
    if (!owner) return;
    const { job, child } = owner;
    if (
      entries.get(job.id) !== owner ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      child.killed ||
      (owner.rootBorn && owner.rootBorn !== root.born)
    )
      return;
    if (windows) {
      const launch = Number((BigInt(root.born) - 621355968000000000n) / 10000n);
      // The genuine root must have been created inside our spawn interval.
      if (launch < owner.before - 1 || launch > owner.after + 1) return;
    }
    const current = store.maybe<CommandJob>('command-job', job.id);
    const header = store.runHeader(run.id);
    if (
      header.conversationId !== run.conversationId ||
      !['running', 'waiting_approval', 'waiting_user', 'waiting_children'].includes(
        header.status,
      ) ||
      !current ||
      current.status !== 'running' ||
      current.runId !== run.id ||
      current.conversationId !== run.conversationId ||
      !current.effectId ||
      current.effectId !== job.effectId
    )
      return;
    owner.rootBorn = root.born;
    return {
      jobId: job.id,
      runId: run.id,
      conversationId: run.conversationId,
      rootPid: root.pid,
      targetPid,
      fingerprint: createHash('sha256')
        .update(JSON.stringify([job.id, job.effectId, rows]))
        .digest('hex'),
    };
  } catch {
    signal?.throwIfAborted();
    return;
  }
}

export async function revalidateOwnedProcess(
  store: Store,
  run: Scope,
  binding: OwnedProcess,
  signal?: AbortSignal,
): Promise<void> {
  const current = await inspectOwnedProcess(store, run, binding.targetPid, signal);
  if (
    !current ||
    current.runId !== binding.runId ||
    current.conversationId !== binding.conversationId ||
    current.jobId !== binding.jobId ||
    current.rootPid !== binding.rootPid ||
    current.targetPid !== binding.targetPid ||
    current.fingerprint !== binding.fingerprint
  )
    throw new NotStartedError(
      'PROCESS_IDENTITY_CHANGED',
      'The task-owned process could not be reverified. Nothing started. Inspect the original job instead of reusing its PID.',
    );
}
