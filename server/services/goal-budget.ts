import type { Settings } from '../../shared/types.js';
import type { Store } from '../storage/store.js';

export interface Budget {
  id: string;
  conversationId: string;
  limits: NonNullable<Settings['taskBudget']>;
  deadline?: number;
  requests: number;
  tokens: number;
  usd: number;
  reservedTokens: number;
  reservedUsd: number;
  unmeasured?: boolean;
  unpriced?: boolean;
  startedAt?: number;
}

// Only expose measured amounts and the remaining admission envelope. An
// unpriced request is not free, and unknown usage must never be shown as zero.
export function goalBudgetSummary(store: Store, scheduleId: string, conversationId: string) {
  const current = store.maybe<Budget>('goal-budget', scheduleId);
  if (!current || current.id !== scheduleId || current.conversationId !== conversationId) return;
  const {
    limits,
    requests,
    unmeasured,
    unpriced,
    tokens,
    usd,
    reservedTokens,
    reservedUsd,
    startedAt,
    deadline,
  } = current;
  return {
    startedAt,
    deadline,
    limits,
    requests,
    tokens: unmeasured ? null : tokens,
    usd: unmeasured || unpriced ? null : usd,
    remainingRequests: limits.maxRequests ? Math.max(0, limits.maxRequests - requests) : undefined,
    remainingTokens: limits.maxTokens
      ? unmeasured
        ? null
        : Math.max(0, limits.maxTokens - tokens - reservedTokens)
      : undefined,
    remainingUsd: limits.maxUsd
      ? unmeasured || unpriced
        ? null
        : Math.max(0, limits.maxUsd - usd - reservedUsd)
      : undefined,
  };
}
