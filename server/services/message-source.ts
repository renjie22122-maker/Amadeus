import type { AgentEvent } from '../../shared/types.js';
import { NotStartedError } from '../foundation/errors.js';
import type { Store } from '../storage/store.js';

/** Old clients stored no origin on genuine messages. Advisory events are never authority. */
export function humanInput(event: AgentEvent) {
  return (
    event.type === 'user.message' &&
    !event.data.scheduledTrigger &&
    (!event.data.origin || event.data.origin === 'user')
  );
}

// An answer only covers the instructions in force when it was received.
// Directory checks, snapshots and command hashing can still yield before launch.
export function guardApprovedInstructions(store: Store, conversationId: string) {
  const after = store.selectedEvents(conversationId, ['user.message'], 1)[0]?.id ?? 0;
  return () => {
    if (store.events(conversationId, after, 'user.message').some(humanInput))
      throw new NotStartedError(
        'REVIEW_INSTRUCTIONS_CHANGED',
        'New user input arrived after approval and before launch. Nothing started. Read the update, respect any stop or restriction, and seek a fresh review only if still requested.',
      );
  };
}
