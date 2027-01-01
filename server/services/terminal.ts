import type { Writable } from 'node:stream';
import type {
  CommandJob,
  TerminalCursor,
  TerminalLease,
  TerminalPage,
  TerminalPosition,
} from '../contracts/ports.js';
import { AppError, NotStartedError } from '../foundation/errors.js';

const tailLength = 64000;
const low = (s: string, n: number) =>
  n >= 0 && n < s.length && s.charCodeAt(n) >= 0xdc00 && s.charCodeAt(n) <= 0xdfff;
export function appendOutput(job: CommandJob, stream: 'stdout' | 'stderr', text: string) {
  job.outputEnd ??= { stdout: job.stdout.length, stderr: job.stderr.length };
  job.outputEnd[stream] += text.length;
  const value = (job[stream] + text).slice(-tailLength);
  job[stream] = low(value, 0) ? value.slice(1) : value;
}

// Absolute UTF-16 offsets are per stream and survive reconnects. Never claim
// that an evicted prefix was delivered, nor mix stdout and stderr order.
export function outputPage(job: CommandJob, cursor: TerminalCursor, limit: number): TerminalPage {
  const end = job.outputEnd ?? { stdout: job.stdout.length, stderr: job.stderr.length };
  if (!Number.isInteger(limit) || limit < 2 || limit > 16000)
    throw new NotStartedError('TERMINAL_LIMIT', 'Invalid log page size.');
  const next = { stdout: 0, stderr: 0 },
    dropped = { stdout: 0, stderr: 0 };
  function read(stream: 'stdout' | 'stderr') {
    const retained = job[stream],
      offset = cursor[stream],
      start = end[stream] - retained.length;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > end[stream] ||
      low(retained, offset - start)
    )
      throw new NotStartedError(
        'TERMINAL_CURSOR',
        'Invalid output position. Resume from the last returned cursor or restart reading at zero.',
      );
    const begin = Math.max(0, offset - start);
    dropped[stream] = Math.max(0, start - offset);
    let stop = Math.min(retained.length, begin + limit);
    if (low(retained, stop)) stop--;
    next[stream] = start + stop;
    return retained.slice(begin, stop);
  }
  const stdout = read('stdout'),
    stderr = read('stderr');
  const more = next.stdout !== end.stdout || next.stderr !== end.stderr;
  const inputOpen = job.status === 'running' && !!job.terminal?.inputOpen;
  return {
    id: job.id,
    runId: job.runId,
    status: job.status,
    stdout,
    stderr,
    dropped,
    next,
    more,
    inputOpen,
    ...(inputOpen &&
      !more &&
      job.terminal && { inputPosition: { ...next, revision: job.terminal.revision } }),
    exitCode: job.result?.code,
    timedOut: job.result?.timedOut,
    error: job.error?.slice(0, 1000),
  };
}

// A live pipe is a capability. Neither a recovered database row nor a PID can
// reopen it. The process timeout and cancellation remain owned by runChild.
export class TerminalChannel {
  private input?: Writable;
  private closed = new AbortController();
  private busy = false;
  constructor(
    private job: CommandJob,
    private save: () => void,
    private checkAccess: () => void,
  ) {}
  attach(stream: Writable) {
    this.input = stream;
    stream.on('error', this.close);
    stream.once('close', this.close);
    if (this.closed.signal.aborted || !stream.writable) this.close();
    else {
      this.job.terminal!.inputOpen = true;
      this.save();
    }
    return this.close;
  }
  close = () => {
    if (this.closed.signal.aborted) return;
    this.closed.abort();
    this.input?.destroy();
    this.input = undefined;
    if (this.job.terminal!.inputOpen) {
      this.job.terminal!.inputOpen = false;
      this.save();
    }
  };
  private check(expected: TerminalPosition) {
    this.checkAccess();
    const { terminal, outputEnd } = this.job;
    if (
      !terminal?.inputOpen ||
      !this.input?.writable ||
      this.closed.signal.aborted ||
      this.job.status !== 'running'
    )
      throw new NotStartedError(
        'TERMINAL_CLOSED',
        'No live input stream. Read terminal_output. Never replay an earlier command or input.',
      );
    if (
      expected.revision !== terminal.revision ||
      expected.stdout !== outputEnd?.stdout ||
      expected.stderr !== outputEnd?.stderr
    )
      throw new NotStartedError(
        'TERMINAL_CHANGED',
        'Output or input changed. Read terminal_output and review the current prompt before requesting fresh approval.',
      );
    return this.input;
  }
  reserve(expected: TerminalPosition): TerminalLease {
    this.check(expected);
    if (this.busy) throw new NotStartedError('TERMINAL_BUSY', 'Another input is already pending.');
    this.busy = true;
    let released = false,
      used = false;
    return {
      signal: this.closed.signal,
      release: () => {
        if (!released) {
          this.busy = false;
          released = true;
        }
      },
      commit: async (data, before) => {
        if (used || released)
          throw new NotStartedError('TERMINAL_STALE', 'This one-time approval expired.');
        const pipe = this.check(expected);
        used = true;
        before();
        // Advance once before writing. An I/O error afterwards is uncertain,
        // never equivalent to an unexecuted action eligible for replay.
        this.job.terminal!.revision++;
        this.save();
        await new Promise<void>((resolve, reject) => {
          let done = false;
          const finish = (err?: Error | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            pipe.off('close', interrupted);
            pipe.off('error', interrupted);
            if (err) {
              this.close();
              reject(
                new AppError(
                  'EXECUTION_OUTCOME_UNKNOWN',
                  'Terminal input delivery uncertain. Inspect existing output; do not retry.',
                ),
              );
            } else resolve();
          };
          const interrupted = () => finish(new Error('closed'));
          const timer = setTimeout(interrupted, 5000);
          pipe.once('close', interrupted);
          pipe.once('error', interrupted);
          try {
            if (data === null) pipe.end(() => finish());
            else pipe.write(data, 'utf8', finish);
          } catch {
            interrupted();
          }
        });
        if (data === null) this.close();
      },
    };
  }
}
