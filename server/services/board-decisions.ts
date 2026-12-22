import type { PendingInput, Run } from '../../shared/types.js';
import { terminal } from '../foundation/lifecycle.js';
import type { Store } from '../storage/store.js';
import { restrictionKeys, type FollowupScope } from './deferred-followup.js';
import { outstanding } from './deferred-work.js';

type Response = { id: string; conversationId: string; runId: string; fingerprint: string };

// The original deferred cards remain unanswered forever. Only a complete host
// submission can bridge them for a plan. It never proves execution or success.
function submitted(store: Store, from: Run, to: Run, scope: FollowupScope) {
  const receipt = store.maybe<Response>('deferred-response', from.id);
  if (
    from.id === to.id ||
    from.status !== 'interrupted' ||
    from.conversationId !== to.conversationId ||
    from.parentRunId ||
    to.parentRunId ||
    receipt?.id !== from.id ||
    receipt.runId !== to.id ||
    receipt.conversationId !== from.conversationId ||
    !receipt.fingerprint ||
    scope.id !== to.id ||
    scope.sourceRunId !== from.id ||
    scope.conversationId !== from.conversationId ||
    !Array.isArray(scope.skipped) ||
    !Array.isArray(scope.review)
  )
    return false;
  const events = store.eventsForRun(to.id, ['input.followup']);
  const data = events[0]?.data;
  const held = outstanding(store, from);
  if (
    events.length !== 1 ||
    events[0].conversationId !== from.conversationId ||
    data.sourceRunId !== from.id ||
    data.approved !== false ||
    data.executionStarted !== false ||
    !held.length ||
    !Array.isArray(data.decisions) ||
    data.decisions.length !== held.length
  )
    return false;
  const choices = new Map(data.decisions.map((d: any) => [d?.inputId, d?.action]));
  return (
    choices.size === held.length &&
    new Set(held.map(({ item }) => item.id)).size === held.length &&
    held.every(({ item }) => {
      const original = store.maybe<PendingInput>('input', item.id);
      const action = choices.get(item.id);
      if (
        original?.id !== item.id ||
        original.runId !== from.id ||
        original.conversationId !== from.conversationId ||
        original.status !== 'deferred' ||
        original.answer !== null ||
        !original.payload ||
        original.payload.deferredResolution
      )
        return false;
      if (action === 'answer') return original.kind === 'question';
      if (action !== 'skip' && !(action === 'review' && original.kind === 'approval')) return false;
      const target = action === 'skip' ? scope.skipped : scope.review;
      return restrictionKeys(original.kind, original.payload).every((key) => target.includes(key));
    })
  );
}

// Traverse only linked local submissions, never ordinary chat messages. Older
// clients could create several boardless response turns in succession.
export function boardDecisions(store: Store, prior: Run, submitting?: string) {
  const skipped = new Set<string>();
  const review = new Set<string>();
  const include = (scope: FollowupScope) => {
    for (const key of scope.skipped) skipped.add(key);
    for (const key of scope.review) review.add(key);
  };
  const inherited = store.maybe<FollowupScope>('board-restrictions', prior.id);
  if (inherited) {
    if (
      inherited.id !== prior.id ||
      inherited.conversationId !== prior.conversationId ||
      !Array.isArray(inherited.skipped) ||
      !Array.isArray(inherited.review)
    )
      return;
    include(inherited);
  }
  const incoming = store.maybe<FollowupScope>('deferred-followup', prior.id);
  if (incoming) {
    const source = incoming.sourceRunId && store.maybeRunHeader(incoming.sourceRunId);
    if (!source || !submitted(store, source, prior, incoming)) return;
    include(incoming);
  }
  const visited = new Set<string>();
  let run = prior;
  while (!visited.has(run.id) && visited.size < 64) {
    visited.add(run.id);
    const reply = store.maybe<Response>('deferred-response', run.id);
    if (!reply) {
      if (outstanding(store, run).length || (submitting && submitting !== run.id)) return;
      return { skipped: [...skipped], review: [...review] };
    }
    const next = reply.runId && store.maybeRunHeader(reply.runId);
    const scope = next && store.maybe<FollowupScope>('deferred-followup', next.id);
    if (
      !next ||
      !scope ||
      !submitted(store, run, next, scope) ||
      (next.id === submitting ? next.status !== 'queued' : !terminal(next.status)) ||
      next.controlTicket ||
      next.scheduledTaskId ||
      next.recoveredFrom ||
      next.recoveryOnly ||
      store.maybe('team-space', next.id) ||
      store.maybe('task-board', next.id) ||
      store
        .descendantRuns([next.id])
        .some((r) => !terminal(r.status) || store.unknownEffects(r.conversationId).length)
    )
      return;
    include(scope);
    run = next;
  }
}
