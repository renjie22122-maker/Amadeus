import type { AgentEvent } from '../shared/types';
const steps = new Set([
  'command.background',
  'command.progress',
  'command.yielded',
  'tool.started',
  'tool.completed',
  'model.started',
  'context.compacting',
  'context.compacted',
  'cognitive.intervention',
  'plan.autocontinue',
  'plan.resumed',
  'unattended.wait',
  'unattended.wake',
  'deferred.checked',
  'model.protocol-repair',
  'model.output_continuation',
  'model.reconnecting',
  'child.started',
]);

export function isProcessStep(event: AgentEvent) {
  return steps.has(event.type);
}

/** An explicit choice survives interruptions, new events and the final delivery. */
export function processIsOpen(choice: boolean | undefined, delivered: boolean) {
  return choice ?? !delivered;
}

/** Fold activity independently of lifecycle. Never hide a live decision or an incomplete reply. */
export function collapsibleProcess(
  events: AgentEvent[],
  runs: { id: string; status: string }[],
  inputs: { id: string; kind: string; status?: string }[] = [],
) {
  const requests = new Map(inputs.map((input) => [input.id, input]));
  const statuses = new Map(runs.map((r) => [r.id, r.status]));
  const finals = new Map<string, number>();
  for (const e of events)
    if (
      e.runId &&
      statuses.get(e.runId) === 'completed' &&
      e.type === 'assistant.message' &&
      e.data.final === true &&
      !e.data.incomplete
    )
      finals.set(e.runId, Math.max(e.id, finals.get(e.runId) ?? e.id));
  return new Set(
    events
      .filter((e) => {
        if (!e.runId || !statuses.has(e.runId)) return false;
        if (isProcessStep(e)) return true;
        const final = finals.get(e.runId);
        if (e.type === 'assistant.message')
          return !e.data.incomplete && (!e.data.final || (final !== undefined && e.id < final));
        if (e.type !== 'input.requested') return false;
        const input = requests.get(e.data.id);
        if ((input?.kind ?? e.data.kind) !== 'approval') return false;
        // Delivered runs show historical approvals in the disclosure with a pending count.
        if (final !== undefined && e.id < final) return true;
        return ['answered', 'denied', 'cancelled'].includes(input?.status ?? e.data.status);
      })
      .map((e) => e.id),
  );
}
