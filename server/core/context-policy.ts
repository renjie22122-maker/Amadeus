import type { Profile, Run, Usage, ToolSpec } from '../../shared/types.js';
import { isLoopbackEndpoint } from '../providers/protocol.js';
import type { Store } from '../storage/store.js';
import { recentPrefill, rememberPrefill, warmMs } from '../services/local-inference.js';
import { profileKey } from './context-budget.js';
import { comparePrefix, prefixObservation, type PrefixObservation } from './cache-observation.js';

export function recordPrefill(
  store: Store,
  run: Run,
  p: Profile,
  usage: Usage,
  timing: {
    firstTextMs: number | null;
    firstThinkingMs: number | null;
    promptMs?: number;
    promptTokens?: number;
  },
) {
  if (!isLoopbackEndpoint(p.baseUrl) || !usage.measured || !(usage.input > 0)) return;
  const route = profileKey(p);
  const last = recentPrefill(store, p);
  let rate = last?.route === route ? last.tokensPerSecond : undefined;
  const first = Math.min(timing.firstTextMs ?? Infinity, timing.firstThinkingMs ?? Infinity);
  const tokens = timing.promptTokens ?? usage.input - usage.cached;
  const ms = timing.promptMs ?? first;
  // Exclude very short, cached-only, queued or implausible samples.
  const measured = (tokens * 1000) / ms;
  if (tokens >= 1024 && ms >= 100 && measured >= 10 && measured <= 100000)
    rate = rate ? 0.7 * rate + 0.3 * measured : measured;
  rememberPrefill(store, p, {
    route,
    at: Date.now(),
    conversationId: run.conversationId,
    tokensPerSecond: rate,
    input: usage.input,
    cached: usage.cached,
  });
}

export function workingBudget(
  store: Store,
  run: Run,
  p: Profile,
  tools: ToolSpec[],
  threshold: number,
  tokens: number,
  switched = false,
) {
  const local = isLoopbackEndpoint(p.baseUrl);
  const last = local ? recentPrefill(store, p) : undefined;
  const observation = last?.route === profileKey(p) ? last : undefined;
  const rate = observation?.tokensPerSecond;
  // Aim for roughly two minutes of cold prefill, leaving room for the agent's
  // system instructions and tool definitions. This is a target, never a rejection limit.
  const seconds = Math.max(1, Math.min(120, (p.timeoutMs * 0.5) / 1000 || 120));
  const softLimit = Math.min(
    threshold,
    local
      ? Math.max(49152, Math.min(131072, Math.floor((rate ?? 550) * seconds)))
      : switched
        ? 98304
        : threshold,
  );
  let warm = false;
  if (
    local &&
    tokens >= softLimit &&
    tokens < threshold &&
    !switched &&
    observation &&
    observation.conversationId === run.conversationId &&
    Date.now() - observation.at < warmMs &&
    observation.input >= tokens * 0.7
  ) {
    const previous = store.maybe<PrefixObservation>('prompt-prefix', run.conversationId);
    if (previous) {
      const current = prefixObservation(run.checkpoints, tools, p);
      const match = comparePrefix(previous, current, {
        input: observation.input,
        cached: observation.cached,
        measured: true,
        output: 0,
      });
      // A long exact prefix is valuable even on the second call, when the
      // first cold request necessarily reported no cache hits.
      const ratio = match.cacheRatio ?? 0;
      warm =
        match.reusablePrefixMessages >=
        Math.max(2, Math.floor(previous.messages.length * (ratio >= 0.7 ? 0.6 : 0.85)));
    }
  }
  return {
    softLimit,
    warm,
    estimatedColdMs: rate ? Math.round((tokens * 1000) / rate) : undefined,
  };
}
