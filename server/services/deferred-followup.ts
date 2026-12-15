import type { PendingInput, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { reviewHash } from './review-cache.js';
import { rootRun } from './task-board.js';

// A continuation can only restrict the ordinary approval policy. Its record
// has no execution payload, remembered grant, or answer to a historical card.
export interface FollowupScope {
  id: string;
  sourceRunId: string;
  conversationId: string;
  manual: boolean;
  skipped: string[];
}

export function followupScope(store: Store, run: Run) {
  return store.maybe<FollowupScope>('deferred-followup', rootRun(store, run));
}

export function operationIdentity(kind: PendingInput['kind'], p: PendingInput['payload']) {
  const files = Array.isArray(p.fileChanges)
    ? p.fileChanges.map((f: any) => [f?.path, f?.operation]).sort()
    : [];
  return reviewHash(
    JSON.stringify(
      kind === 'question'
        ? [kind, p.question]
        : [kind, p.action, p.tool, p.backend, p.cwd, p.command, p.path, p.effectId, files],
    ),
  );
}
