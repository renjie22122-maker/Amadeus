import { setTimeout as delay } from 'node:timers/promises';
import type { Run, Conversation } from '../../shared/types.js';
import type { CommandJob } from '../contracts/ports.js';
import type { Store } from '../storage/store.js';
import { pendingReceipt, watchWindowMs } from '../foundation/job-receipt.js';
import { observeQueue } from '../services/queue-observation.js';
import { canAdjustRun, liveKey } from './live-settings.js';

function enabled(c: Conversation, run: Run) {
  return (
    canAdjustRun(c, run) &&
    c.projectId &&
    c.permission === 'auto' &&
    c.continuousReview &&
    (!c.execution || (c.execution.backend === 'approval-host' && c.execution.network === 'host'))
  );
}

async function pause(ms: number, signal: AbortSignal, changed: () => boolean) {
  const end = Date.now() + ms;
  while (Date.now() < end && !changed())
    await delay(Math.min(3000, end - Date.now()), undefined, { signal });
}

// The command is over, the external work may still be in flight. Only observe
// a receipt bound to this run's own completed host command. Never replay it.
export class ReceiptWait {
  constructor(
    private store: Store,
    private hostAllowed: (c: Conversation) => boolean,
    private inspect = observeQueue,
    private sleep = pause,
  ) {}

  async pending(run: Run, chat: Conversation, signal: AbortSignal, feedback: string[] = []) {
    if (!enabled(chat, run)) return false;
    const { id: runId, conversationId } = run;
    const events = this.store.eventsForRun(runId, ['unattended.receipt', 'unattended.settled']);
    const seen = new Set(
      events.filter((e) => e.type === 'unattended.settled').map((e) => e.data.prompt),
    );
    const changed = () => {
      signal.throwIfAborted();
      const current = this.store.maybe<Conversation>('conversation', conversationId);
      return (
        !current ||
        !enabled(current, run) ||
        !this.hostAllowed(current) ||
        current.projectId !== chat.projectId ||
        liveKey(current) !== liveKey(chat) ||
        this.store.hasPendingInbox('user-inbox', runId) ||
        this.store.hasPendingInbox('runtime-inbox', runId)
      );
    };
    if (!events.length || changed()) return false;
    const targets: {
      eventId: number;
      prompt: string;
      jobId: string;
      deadline: number;
      misses: number;
      observed: boolean;
    }[] = [];
    for (const event of events) {
      const { prompt, jobId } = event.data;
      if (
        event.type !== 'unattended.receipt' ||
        event.conversationId !== conversationId ||
        !prompt ||
        seen.has(prompt)
      )
        continue;
      const job = this.store.maybe<CommandJob>('command-job', jobId);
      if (
        !job?.effectId ||
        job.runId !== runId ||
        job.conversationId !== conversationId ||
        job.status !== 'completed' ||
        job.result?.code !== 0 ||
        job.result.timedOut ||
        job.result.truncated ||
        job.result.aborted ||
        job.result.execution?.backend !== 'approval-host' ||
        pendingReceipt(job.result.stdout) !== prompt
      )
        continue;
      const ref = this.store.maybe<{ protocol: string; runId: string; jobId: string }>(
        'effect-reference',
        job.effectId,
      );
      if (ref?.protocol !== 'command-job' || ref.runId !== runId || ref.jobId !== job.id) continue;
      seen.add(prompt);
      targets.push({
        eventId: event.id,
        prompt,
        jobId,
        deadline: event.createdAt + watchWindowMs,
        misses: 0,
        observed: false,
      });
    }
    // Dispatch steering, team input and other completions before going idle.
    if (!targets.length || feedback.some((id) => !targets.some((t) => t.jobId === id)))
      return false;
    let waiting: number | undefined;
    let recorded = false;
    let checks = 0;
    try {
      while (true) {
        // A slow first job must not hide another job's completed receipt.
        for (const target of targets) {
          const { prompt, jobId, deadline, eventId } = target;
          if (changed()) return true;
          const status = Date.now() >= deadline ? 'expired' : await this.inspect(prompt, signal);
          if (changed()) return true;
          if (status === 'queued' || status === 'running') target.observed = true;
          // Untrusted stdout alone cannot tie up a run for three days.
          // Give an unseen ID a short grace period to appear first.
          target.misses =
            status === 'missing' || (!target.observed && status === 'unavailable')
              ? target.misses + 1
              : 0;
          if (!['expired', 'finished', 'failed'].includes(status) && target.misses < 6) continue;
          const state = status;
          this.store.transaction(() => {
            this.store.event(conversationId, runId, 'unattended.settled', { jobId, prompt, state });
            this.store.put('runtime-inbox', {
              id: 'receipt:' + eventId,
              runId,
              conversationId,
              state: 'pending',
              content:
                '[Read-only queue observation, no new permission] Original local ComfyUI prompt ' +
                prompt +
                ' status: ' +
                state +
                '. ' +
                (state === 'finished'
                  ? 'Harvest that exact receipt. Verify its output files and inspect actual content before acceptance. Continue the next missing unit only.'
                  : 'Inspect this ID and existing files. Preserve any uncertain outcome, checkpoint it and advance independent work.') +
                ' Never infer success from an exit code, replay a submission, change take to skip a pending item, interrupt or restart a shared service.',
            });
          });
          recorded = true;
          return true;
        }
        const remaining = Math.max(0, Math.min(...targets.map((t) => t.deadline)) - Date.now());
        if (!waiting)
          waiting = this.store.event(conversationId, runId, 'unattended.wait', {
            delayMs: remaining,
            external: 'comfyui',
            prompt: targets[0].prompt,
            jobId: targets[0].jobId,
            count: targets.length,
          }).id;
        const ms = [5000, 15000, 30000, 60000, 120000, 300000][Math.min(5, checks++)];
        await this.sleep(Math.min(ms, remaining), signal, changed);
      }
    } finally {
      if (waiting)
        this.store.event(conversationId, runId, 'unattended.wake', {
          waitEventId: waiting,
          reason: signal.aborted ? 'cancelled' : recorded ? 'changed' : 'input',
        });
    }
  }
}
