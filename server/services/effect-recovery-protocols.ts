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
  // The legacy Windows helper reported this exact refusal via stderr, before
  // there was a structured failure. Bind all three host events. A window may
  // have been restored, so this is neither a successful operation nor a retry grant.
  if (effect.tool === 'computer_action') {
    let args;
    try {
      args = JSON.parse(effect.args);
    } catch {
      return;
    }
    if (
      args?.action !== 'activate' ||
      typeof args.windowId !== 'string' ||
      !/^\d+$/.test(args.windowId)
    )
      return;
    const refusal =
      'Tool error: ACTIVATION_DENIED: Windows did not grant foreground; no input sent';
    const events = store.eventsForRun(effect.run_id, [
      'tool.started',
      'effect.unknown',
      'tool.completed',
    ]);
    const failed = events.filter(
      (e) => e.type === 'effect.unknown' && e.data.effectId === effect.id,
    );
    const results = events.filter(
      (e) => e.type === 'tool.completed' && e.data.outcome?.effectId === effect.id,
    );
    const result = results[0],
      error = failed[0];
    if (
      failed.length !== 1 ||
      results.length !== 1 ||
      error.data.tool !== effect.tool ||
      error.data.reason !== refusal ||
      !result.data.callId ||
      result.data.name !== effect.tool ||
      result.data.output !== refusal ||
      result.data.outcome?.status !== 'unknown' ||
      result.data.outcome?.code !== 'TOOL_FAILED'
    )
      return;
    const starts = events.filter(
      (e) => e.type === 'tool.started' && e.data.callId === result.data.callId,
    );
    const start = starts[0];
    if (
      starts.length !== 1 ||
      start.data.name !== effect.tool ||
      JSON.stringify(start.data.arguments) !== effect.args ||
      ![start, error, result].every(
        (e) => e.conversationId === conversationId && e.runId === effect.run_id,
      ) ||
      !(start.id < error.id && error.id < result.id)
    )
      return;
    return {
      protocol: 'desktop-activation',
      sourceEventId: result.id,
      tool: effect.tool,
      outcome: 'activation-denied',
      inputDispatched: false,
      note: 'Windows did not confirm foreground activation. No keyboard or mouse input was dispatched. A window restore may have occurred.',
    };
  }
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
