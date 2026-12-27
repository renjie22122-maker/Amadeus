import { createHash } from 'node:crypto';
import type { ModelMessage, Profile, Run } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';
import { chatHistory } from '../services/chat-delivery-text.js';
import type { Store } from '../storage/store.js';
import { contextBudget, messageUnits } from './context-budget.js';
import { isContextSnapshot, latestContextSnapshots } from './context-snapshots.js';
import { reduceHistory } from './portable-history.js';
import { assertSourceRetention } from './source-ledger.js';

// Stage exactly one shorter prefix for the next turn. Never rewrite the run
// used by receipts, explicit resume, recovery, or historical context inspection.
const kind = 'manual-compaction';
type Projection = {
  conversationId: string;
  runId: string;
  fingerprint: string;
  checkpoints: ModelMessage[];
};
const fingerprint = (run: Run) =>
  createHash('sha256').update(JSON.stringify(run.checkpoints)).digest('hex');

export function takeCompactedHistory(store: Store, previous?: Run) {
  if (!previous) return;
  const pending = store.maybe<Projection>(kind, previous.conversationId);
  if (!pending) return previous;
  // Runs are created in a transaction. Failed submissions roll this back.
  store.remove(kind, previous.conversationId);
  if (
    pending.conversationId !== previous.conversationId ||
    pending.runId !== previous.id ||
    pending.fingerprint !== fingerprint(previous)
  )
    return previous;
  return { ...previous, checkpoints: pending.checkpoints, contextSample: undefined };
}

const unchanged = (tokens: number) => ({
  compacted: false,
  beforeTokens: tokens,
  afterTokens: tokens,
  summaryRequests: 0,
});

export function compactHistory(store: Store, run: Run, profile: Profile, ratio: number) {
  const { conversationId, checkpoints } = run;
  if (!checkpoints.length) return unchanged(0);
  const pending = store.maybe<Projection>(kind, conversationId);
  const digest = fingerprint(run);
  if (pending?.runId === run.id && pending.fingerprint === digest)
    return unchanged(messageUnits(pending.checkpoints));

  const beforeTokens = messageUnits(checkpoints);
  const { threshold } = contextBudget([], [], profile, ratio);
  const allowance = Math.min(8192, Math.floor(threshold / 2), Math.floor(beforeTokens / 2));
  // Suppress private delivery notes before they could be copied into excerpts.
  const prior = checkpoints.some((m) => m.contextKind === 'chat-snapshot')
    ? chatHistory(checkpoints)
    : checkpoints;
  const latest = new Set(latestContextSnapshots(prior));
  const messages = prior.filter((m) => !isContextSnapshot(m) || latest.has(m));
  const synthetic = messages[0]?.role !== 'system';
  if (synthetic) messages.unshift({ role: 'system', content: '' });
  const stagedSpills = new Map<string, string>();
  const resolve = (key: string) => {
    const spill = store.get<{ conversationId: string; text: string }>('spill', key);
    assert(spill.conversationId === conversationId, 'SOURCE_SCOPE', 'Invalid history scope.', 403);
    return spill.text;
  };
  const result = reduceHistory(
    store,
    { ...run, checkpoints: messages },
    messages.length,
    allowance,
    resolve,
    false,
    { preserveHandoffs: true, stagedSpills },
  );
  const next = (result ?? messages).slice(synthetic ? 1 : 0);
  const afterTokens = messageUnits(next);
  if (!next.length || afterTokens >= beforeTokens) return unchanged(beforeTokens);
  assertSourceRetention(checkpoints, next, (id) => stagedSpills.get(id) ?? resolve(id));
  for (const [id, text] of stagedSpills) store.put('spill', { id, conversationId, text });
  store.put(kind, {
    id: conversationId,
    conversationId,
    runId: run.id,
    fingerprint: digest,
    checkpoints: next,
  });
  const receipt = { compacted: true, beforeTokens, afterTokens, summaryRequests: 0 };
  store.event(conversationId, run.id, 'context.compacted', {
    ...receipt,
    beforeCharacters: JSON.stringify(checkpoints).length,
    afterCharacters: JSON.stringify(next).length,
    thresholdTokens: threshold,
    strategy: 'manual-local',
    degraded: false,
  });
  return receipt;
}
