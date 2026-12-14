import type { EventEmitter } from 'node:events';
import type { AgentEvent, Conversation, Run, ToolCall } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { liveKey } from './live-settings.js';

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
const delays = [5000, 20000, 60000, 120000, 120000, 900000];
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

  constructor(
    private store: Store,
    private bus: EventEmitter,
  ) {}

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
    const targets = eligible ? observations(calls, outputs, run) : undefined;
    const key = targets?.length ? JSON.stringify(targets) : '';
    if (!targets?.length || key !== this.last) {
      this.last = key;
      this.repeats = 0;
      return;
    }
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
    // If one receipt has shown no change for roughly eight hours, restore
    // the normal loop guard. Run/step and cost limits still apply throughout.
    if (this.repeats >= 37) return;
    const delayMs = delays[Math.min(this.repeats++, delays.length - 1)];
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
          (!live(job.status) ||
            job.readyObserved ||
            targets.some(
              (t) => t.id === job.id && (t.status !== job.status || t.error !== !!job.error),
            ))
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
          ' Continue independent work or wait for the original job. Do not resubmit it or claim success from scheduling.',
      });
    return true;
  }
}
