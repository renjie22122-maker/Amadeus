import type { EventEmitter } from 'node:events';
import type { AgentEvent, Conversation, Run, ToolCall } from '../../shared/types.js';
import type { CommandJob } from '../contracts/ports.js';
import type { Store } from '../storage/store.js';
import { canAdjustRun, liveKey } from './live-settings.js';
import { watchWindowMs } from '../foundation/job-receipt.js';

type JobKind = 'media-job' | 'command-job' | 'mcp-job';
type Receipt = {
  id: string;
  conversationId: string;
  runId?: string;
  status: string;
  readyObserved?: boolean;
  error?: string;
};
type Target = { kind: JobKind; id: string; status: string; error: boolean };
// After five identical observations, wait quietly for the event instead of
// asking the model for the same status every two minutes overnight.
const delays = [5000, 20000, 60000, 120000, 120000, 900000, 1800000, 3600000, 10800000];
const live = (status: string) => ['waiting_approval', 'running', 'queued'].includes(status);

// Only pure status reads qualify. Honor explicit tool waits, mixed batches,
// resumptions, and inspection of earlier runs without inserting extra sleep.
function observations(calls: ToolCall[], outputs: string[], run: Run) {
  if (!calls.length || calls.length !== outputs.length) return;
  const targets = new Map<string, Target>();
  for (const [index, { name, arguments: args }] of calls.entries()) {
    let kind: JobKind;
    let key: unknown;
    let list = false;
    if (name === 'media_status') {
      kind = 'media-job';
      key = args.jobId;
    } else if (name === 'background_commands') {
      kind = 'command-job';
      key = args.id;
      list = !args.id;
    } else if (name === 'mcp_job' && ['list', 'status'].includes(String(args.operation))) {
      kind = 'mcp-job';
      key = args.jobId;
      list = args.operation === 'list';
    } else return;
    let output: unknown;
    try {
      output = JSON.parse(outputs[index]);
    } catch {
      return;
    }
    const rows = list ? output : [output];
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || (!list && row.id !== key)) return;
      if (
        row.runId !== run.id ||
        row.conversationId !== run.conversationId ||
        !live(row.status) ||
        row.readyObserved
      ) {
        if (!list) return;
        continue;
      }
      targets.set(kind + ':' + row.id, {
        kind,
        id: row.id,
        status: row.status,
        error: !!row.error,
      });
      if (targets.size > 32) return;
    }
  }
  return [...targets.values()].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
  );
}

type WakeReason = 'input' | 'changed' | 'timeout' | 'settings';

// One instance per running task. Never reissue an action or call a provider.
// Local heartbeats, timestamps and log churn do not indicate job completion.
export class UnattendedWait {
  private last = '';
  private repeats = 0;
  private since = 0;
  private logs = new Map<string, string>();

  constructor(
    private store: Store,
    private bus: EventEmitter,
  ) {}

  // A foreground log tail is frequently rewritten (timestamps, last-N, quoting)
  // while the actual job stays the same. This heuristic ONLY delays another
  // model call. It never classifies a command as safe or treats a log as proof.
  private logObservation(calls: ToolCall[], outputs: string[], run: Run): Target[] | undefined {
    if (outputs.length !== calls.length) return;
    let probe: string | undefined, cwd: string | undefined;
    for (const [i, call] of calls.entries()) {
      if (call.name !== 'run_command') continue;
      let result;
      try {
        result = JSON.parse(outputs[i]);
      } catch {
        continue;
      }
      if (
        result?.explicitlyBackground &&
        result.runId === run.id &&
        result.conversationId === run.conversationId &&
        typeof result.id === 'string'
      ) {
        const job = this.store.maybe<CommandJob>('command-job', result.id);
        if (
          !job?.explicitlyBackground ||
          job.runId !== run.id ||
          job.conversationId !== run.conversationId
        )
          continue;
        const path =
          /(?:^|\s)>{1,2}\s*(?:"([^"]+\.log)"|'([^']+\.log)'|([^\s"'<>|&]+\.log))(?=\s|$)/i.exec(
            job.command,
          );
        if (path) {
          if (this.logs.size >= 16) this.logs.delete(this.logs.keys().next().value!);
          this.logs.set(job.id, (path[1] || path[2] || path[3]).replaceAll('\\', '/'));
        }
        continue;
      }
      if (
        calls.length !== 1 ||
        !this.logs.size ||
        result?.code !== 0 ||
        result.timedOut ||
        result.aborted ||
        result.truncated ||
        !result.execution?.cwd ||
        call.arguments.background
      )
        continue;
      probe = String(call.arguments.command ?? '').replaceAll('\\', '/');
      cwd = result.execution.cwd;
    }
    if (
      !probe ||
      !/(?:\bGet-Content\b|\btype\s|\btail\s|\bread(?:_text|lines)?\s*\()/i.test(probe) ||
      /[><]|\b(?:write|unlink|remove|rename|mkdir|rmtree|start-process|set-content|add-content)\b/i.test(
        probe,
      )
    )
      return;
    const targets: Target[] = [];
    for (const [id, log] of this.logs) {
      const job = this.store.maybe<CommandJob>('command-job', id);
      if (!job || !live(job.status) || job.readyObserved) {
        this.logs.delete(id);
        continue;
      }
      if (
        job.status !== 'running' ||
        job.runId !== run.id ||
        job.conversationId !== run.conversationId ||
        !job.explicitlyBackground ||
        job.cwd !== cwd
      )
        continue;
      // Also recognize join(root, 'subdir', 'name.log') with the same path components.
      const parts = log.split('/').filter(Boolean);
      if (
        !probe.includes(log) &&
        !(
          parts.length > 1 &&
          parts.every((part) => probe!.includes(part)) &&
          (probe.includes("'" + parts.at(-1) + "'") || probe.includes('"' + parts.at(-1) + '"'))
        )
      )
        continue;
      targets.push({ kind: 'command-job', id, status: job.status, error: !!job.error });
    }
    if (targets.length === 1) return targets;
  }

  // A final draft cannot substitute for a still-running generation belonging
  // to an unfinished plan. Ignore foreign jobs and mere status lookups.
  async beforeFinal(run: Run, conversation: Conversation, signal: AbortSignal) {
    if (
      !conversation.continuousReview ||
      conversation.permission !== 'auto' ||
      !canAdjustRun(conversation, run)
    )
      return;
    const board = this.store.maybe<{ tasks: { status: string }[] }>('task-board', run.id);
    if (!board?.tasks.some((t) => ['pending', 'running'].includes(t.status))) return;
    const rows = this.store.db
      .prepare(
        "SELECT json_extract(data,'$.jobId') AS id FROM records WHERE kind='effect-reference' AND json_extract(data,'$.protocol')='media-job' AND json_extract(data,'$.runId')=?",
      )
      .all(run.id);
    const targets: Target[] = [];
    let remaining = watchWindowMs;
    for (const row of rows) {
      const job = this.store.maybe<Receipt & { createdAt: number }>('media-job', String(row.id));
      if (
        !job ||
        job.runId !== run.id ||
        job.conversationId !== conversation.id ||
        !live(job.status) ||
        !Number.isFinite(job.createdAt)
      )
        continue;
      const ms = job.createdAt + watchWindowMs - Date.now();
      if (ms <= 0) continue;
      remaining = Math.min(ms, remaining);
      targets.push({ kind: 'media-job', id: job.id, status: job.status, error: !!job.error });
      if (targets.length >= 32) break;
    }
    if (targets.length) return this.wait(run, conversation, signal, targets, remaining);
  }

  async afterBatch(
    run: Run,
    conversation: Conversation,
    calls: ToolCall[],
    outputs: string[],
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const eligible =
      conversation.permission === 'auto' &&
      conversation.continuousReview &&
      !run.scheduledTaskId &&
      !run.recoveryOnly;
    const logs = eligible ? this.logObservation(calls, outputs, run) : undefined;
    const targets = logs ?? (eligible ? observations(calls, outputs, run) : undefined);
    const key = targets?.length ? JSON.stringify([!!logs, targets]) : '';
    if (!targets?.length || key !== this.last) {
      this.last = key;
      this.repeats = 0;
      this.since = Date.now();
      return;
    }
    const remaining = watchWindowMs - (Date.now() - this.since);
    if (remaining <= 0) return;
    const delayMs = Math.min(
      remaining,
      logs ? 120000 : Infinity,
      delays[Math.min(this.repeats++, delays.length - 1)],
    );
    return this.wait(run, conversation, signal, targets, delayMs);
  }

  private async wait(
    run: Run,
    conversation: Conversation,
    signal: AbortSignal,
    targets: Target[],
    delayMs: number,
  ) {
    const { conversationId, id: runId } = run;
    const inspect = (): WakeReason | undefined => {
      if (
        this.store.hasPendingInbox('user-inbox', runId) ||
        this.store.hasPendingInbox('runtime-inbox', runId)
      )
        return 'input';
      const current = this.store.maybe<Conversation>('conversation', conversationId);
      if (
        !current?.continuousReview ||
        current.permission !== 'auto' ||
        liveKey(current) !== liveKey(conversation)
      )
        return 'settings';
      for (const target of targets) {
        const job = this.store.maybe<Receipt>(target.kind, target.id);
        if (
          !job ||
          job.conversationId !== conversationId ||
          job.runId !== runId ||
          job.status !== target.status ||
          job.readyObserved ||
          !!job.error !== target.error
        )
          return 'changed';
      }
    };
    if (inspect()) {
      this.last = '';
      return;
    }
    const start = this.store.event(conversationId, runId, 'unattended.wait', {
      delayMs,
      targets: targets.map(({ id, kind }) => ({ id, kind })),
    });
    const reason = await new Promise<WakeReason>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let remaining = delayMs;
      const cleanup = () => {
        clearTimeout(timer);
        this.bus.off('event', onEvent);
        signal.removeEventListener('abort', abort);
      };
      const finish = (cause: WakeReason) => {
        cleanup();
        resolve(cause);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const check = () => {
        try {
          const cause = inspect();
          if (cause) return finish(cause);
          if (!remaining) return finish('timeout');
          const ms = Math.min(remaining, 5000);
          remaining -= ms;
          timer = setTimeout(check, ms);
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      const onEvent = (e: AgentEvent) => {
        if (e.conversationId !== conversationId || e.runId !== runId) return;
        if (
          ['user.message', 'team.message.received', 'input.answered', 'input.deferred'].includes(
            e.type,
          )
        )
          return finish('input');
        if (!['command.background', 'media.updated', 'mcp.background'].includes(e.type)) return;
        const job = e.type === 'media.updated' ? e.data.job : e.data;
        if (
          job &&
          targets.some(
            (t) =>
              t.id === job.id &&
              (job.readyObserved || t.status !== job.status || t.error !== !!job.error),
          )
        )
          finish('changed');
      };
      this.bus.on('event', onEvent);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else check(); // Close the gap between reading the receipt and subscribing.
    });
    signal.throwIfAborted();
    if (reason !== 'timeout') this.last = '';
    this.store.event(conversationId, runId, 'unattended.wake', { waitEventId: start.id, reason });
    if (
      (reason === 'timeout' || reason === 'changed') &&
      !this.store.hasPendingInbox('runtime-inbox', runId)
    )
      this.store.put('runtime-inbox', {
        id: 'unattended:' + start.id,
        runId,
        conversationId,
        state: 'pending',
        content:
          (reason === 'timeout'
            ? 'The host waited for unchanged job status. No completion was observed.'
            : 'A job changed while the host was waiting. Check the latest receipt before using its output.') +
          ' Continue independent work or wait for the original job. Do not resubmit it or claim success from scheduling.' +
          (targets.length === 1 && targets[0].kind === 'command-job'
            ? ' Use wait_background_command with the existing id ' +
              JSON.stringify(targets[0].id) +
              ' instead of launching more log checks.'
            : ''),
      });
    return true;
  }
}
