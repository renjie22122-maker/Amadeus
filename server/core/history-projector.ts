import type { AgentEvent, Run } from '../../shared/types.js';

import { humanInput } from '../services/message-source.js';

/** Rebuild a portable turn history, excluding partial streams and undelivered inbox rows. */
export function projectHistory(
  events: AgentEvent[],
  runs: Pick<Run, 'id' | 'status' | 'commandMode'>[],
  throughEventId = Infinity,
  pending: { id: string }[] = [],
) {
  const labs = new Set(runs.filter((r) => r.commandMode === 'lab').map((r) => r.id));
  const queued = new Set(pending.map((m) => Number(m.id)));
  const completed = new Set(runs.filter((r) => r.status === 'completed').map((r) => r.id));
  const accepted = new Map<string, number>();
  for (const event of events) {
    if (
      event.runId &&
      completed.has(event.runId) &&
      event.type === 'assistant.message' &&
      event.data.final === true &&
      !event.data.incomplete
    )
      accepted.set(event.runId, event.id);
  }
  return events.filter(
    (e) =>
      (!e.runId || !labs.has(e.runId)) &&
      e.id <= throughEventId &&
      (humanInput(e)
        ? !queued.has(e.id)
        : e.type === 'assistant.message' &&
          (e.runId === null
            ? e.data.final === true && !e.data.incomplete
            : accepted.get(e.runId) === e.id)),
  );
}
