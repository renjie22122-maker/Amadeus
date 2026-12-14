import type { Store } from '../storage/store.js';
import type { CommandJob } from '../contracts/ports.js';
import type { MediaJob } from '../../shared/media.js';
import type { Job as McpJob } from './mcp-jobs.js';

export type PendingEffect = { id: string; run_id: string; tool: string; args: string };
type Reference = { id: string; runId: string; protocol: string; jobId: string };

function reference(store: Store, effect: PendingEffect, protocol: string) {
  const ref = store.maybe<Reference>('effect-reference', effect.id);
  if (
    ref?.id === effect.id &&
    ref.runId === effect.run_id &&
    ref.protocol === protocol &&
    typeof ref.jobId === 'string' &&
    ref.jobId
  )
    return ref.jobId;
}

function boundCommand(store: Store, effect: PendingEffect, conversationId: string) {
  if (effect.tool !== 'background_command') return;
  const id = reference(store, effect, 'command-job');
  if (!id) return;
  const job = store.maybe<CommandJob>('command-job', id);
  if (
    job?.id === id &&
    job.effectId === effect.id &&
    job.runId === effect.run_id &&
    job.conversationId === conversationId
  )
    return job;
}

/** Only the host job that owns this effect can be followed. Never resubmit it. */
export function waitingForEffect(
  store: Store,
  effect: PendingEffect,
  conversationId: string,
): { jobId: string; tool: string } | undefined {
  const command = boundCommand(store, effect, conversationId);
  if (command?.status === 'running' && !command.notStarted && !command.result)
    return { jobId: command.id, tool: 'wait_background_command' };
  if (effect.tool !== 'mcp_background') return;
  const args = JSON.parse(effect.args);
  if (typeof args?.jobId !== 'string' || !args.jobId) return;
  const job = store.maybe<McpJob>('mcp-job', args.jobId);
  if (
    job &&
    job.id === args.jobId &&
    job.effectId === effect.id &&
    job.runId === effect.run_id &&
    job.conversationId === conversationId &&
    job.serverId &&
    job.serverId === args.serverId &&
    job.tool &&
    job.tool === args.tool &&
    job.status === 'running' &&
    !job.cancellationRequested
  )
    return { jobId: job.id, tool: 'mcp_job' };
}

/** Host-owned references only. Model text and exit-code guesses cannot settle an effect. */
export function inspectReceipt(store: Store, effect: PendingEffect, conversationId: string) {
  if (effect.tool === 'generate_media' || effect.tool === 'transcribe_media') {
    const id = reference(store, effect, 'media-job');
    if (!id) return;
    const job = store.maybe<MediaJob>('media-job', id);
    if (job?.id !== id || job.runId !== effect.run_id || job.conversationId !== conversationId)
      return undefined;
    if (
      job.status === 'completed' ||
      (typeof job.remoteId === 'string' &&
        job.remoteId.trim() &&
        ['queued', 'running', 'failed', 'cancelled'].includes(job.status))
    )
      return {
        protocol: 'media-job',
        jobId: job.id,
        outcome: 'submission-observed',
        note: 'Durable media receipt identifies the original submission. Continue polling the same job; this is not an acceptance verdict.',
      };
  }
  const job = boundCommand(store, effect, conversationId);
  if (job && (job.status === 'completed' || job.status === 'failed')) {
    if (job.status === 'failed' && job.notStarted === true && !job.result)
      return {
        protocol: 'command-job',
        jobId: job.id,
        outcome: 'not-started',
        note: 'Adapter recorded that execution never started.',
      };
    if (
      !job.notStarted &&
      job.result &&
      Number.isInteger(job.result.code) &&
      (job.result.code === 0) === (job.status === 'completed') &&
      job.result.timedOut === false &&
      !job.result.aborted
    )
      return {
        protocol: 'command-job',
        jobId: job.id,
        outcome: 'execution-observed',
        note: 'Durable command receipt records termination, not business success or descendant cleanup.',
      };
  }
  return undefined;
}
