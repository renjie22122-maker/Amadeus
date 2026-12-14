import type { Conversation, Run } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';
import type { Store } from '../storage/store.js';
import { waitingForEffect, type PendingEffect } from './effect-recovery-protocols.js';

// This policy only controls whether to wait for a person. It never grants permission.
export function deferOutcomeReview(run: Run, conversation: Conversation) {
  return !!run.scheduledTaskId || ['auto', 'trusted'].includes(conversation.permission);
}

export function uncertainEffects(store: Store, conversationId: string): PendingEffect[] {
  return store
    .unknownEffects(conversationId)
    .filter((effect) => !waitingForEffect(store, effect, conversationId));
}

export function requireStoppedEffect(store: Store, effect: PendingEffect, conversationId: string) {
  assert(
    !waitingForEffect(store, effect, conversationId),
    'EFFECT_RUNNING',
    'The original job is still running. Wait for its receipt before recording a decision.',
    409,
  );
}

export function attestEffect(
  store: Store,
  effect: PendingEffect,
  conversationId: string,
  note: string,
) {
  requireStoppedEffect(store, effect, conversationId);
  store.transaction(() => {
    store.resolveEffect(effect.id, note);
    store.event(conversationId, effect.run_id, 'effect.user-attested', {
      effectId: effect.id,
      note,
      replayed: false,
      verifiedByHost: false,
    });
  });
}

type Review = { id: string; conversationId: string; runId: string; evidence: string };
export function pendingReview(store: Store, conversationId: string, effectId: string) {
  const review = store.maybe<Review>('effect-review', effectId);
  if (review?.conversationId === conversationId) return review;
}

export function holdForReview(store: Store, run: Run, effect: PendingEffect, evidence: string) {
  const { conversationId } = run;
  const existing = pendingReview(store, conversationId, effect.id);
  // Repeated proposals must not generate a new prompt or replace evidence in the same turn.
  store.transaction(() => {
    if (existing?.runId !== run.id) {
      store.put('effect-review', { id: effect.id, conversationId, runId: run.id, evidence });
      store.event(conversationId, run.id, 'effect.review-deferred', {
        effectId: effect.id,
        tool: effect.tool,
        replayed: false,
        verifiedByHost: false,
      });
    }
    if (!run.recoveryOnly) {
      run.recoveryOnly = true;
      store.put('run', run);
    }
  });
}
