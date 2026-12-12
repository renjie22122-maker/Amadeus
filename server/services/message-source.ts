import type { AgentEvent } from '../../shared/types.js';

/** Old clients stored no origin on genuine messages. Advisory events are never authority. */
export function humanInput(event: AgentEvent) {
  return (
    event.type === 'user.message' &&
    !event.data.scheduledTrigger &&
    (!event.data.origin || event.data.origin === 'user')
  );
}
