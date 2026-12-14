import type { Profile, Run, Settings, Usage } from '../../shared/types.js';
import { modelPricing } from '../../shared/model-pricing.js';
import type { Store } from '../storage/store.js';
import { rootRun } from '../services/task-board.js';
import { assert, AppError } from '../foundation/errors.js';
import type { ModelRequest, ModelResult } from '../providers/protocol.js';
import { contextBudget, textUnits } from './context-budget.js';
import { usageCost } from './context-economics.js';
import { ModelPool } from './pool.js';

interface Budget {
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
}

export const timeLimitError = () =>
  new AppError('TASK_BUDGET_TIME', 'The wall-clock budget for this task tree expired.', 409);

/** A single host owns all providers, including retries, summaries, reviews and titles.
 * Charges are measured when possible. Input-token reservation is an estimate, so this
 * is an admission control, never a guaranteed provider-side spending ceiling.
 */
export class TaskBudget {
  private endpoints: ModelPool;
  constructor(
    private store: Store,
    private settings: () => Settings,
  ) {
    this.endpoints = new ModelPool(() => settings().maxEndpointRequests || 0);
  }
  initialize(run: Run) {
    if (run.parentRunId) return;
    const limits = this.settings().taskBudget;
    if (!limits || !Object.values(limits).some(Boolean)) return;
    this.store.put<Budget>('task-budget', {
      id: run.id,
      conversationId: run.conversationId,
      limits,
      deadline: limits.maxSeconds ? run.createdAt + limits.maxSeconds * 1000 : undefined,
      requests: 0,
      tokens: 0,
      usd: 0,
      reservedTokens: 0,
      reservedUsd: 0,
    });
  }
  private state(run: Run) {
    return this.store.maybe<Budget>('task-budget', rootRun(this.store, run));
  }
  deadline(run: Run) {
    return this.state(run)?.deadline;
  }
  // Avoid sleeping through a known budget stop. reserve() rechecks this at dispatch.
  canRetry(run: Run) {
    const state = this.state(run);
    if (!state) return true;
    const { limits, requests, unmeasured } = state;
    return (
      (!limits.maxRequests || requests < limits.maxRequests) &&
      !(unmeasured && (limits.maxTokens || limits.maxUsd))
    );
  }
  endpoint<T>(baseUrl: string, signal: AbortSignal, work: () => Promise<T>) {
    const key = new URL(baseUrl).href.replace(/\/+$/, '');
    return this.endpoints.run(signal, work, key);
  }
  private reserve(run: Run, profile: Profile, estimate: () => number) {
    const current = this.state(run);
    if (!current) return;
    const { limits, deadline } = current;
    if (deadline && Date.now() >= deadline) throw timeLimitError();
    assert(
      !limits.maxRequests || current.requests < limits.maxRequests,
      'TASK_BUDGET_REQUESTS',
      'The model request limit for this task tree was reached.',
      409,
    );
    assert(
      !current.unmeasured || (!limits.maxTokens && !limits.maxUsd),
      'TASK_BUDGET_UNMEASURED',
      'Usage is missing for a previous request. Further spending cannot be estimated.',
      409,
    );
    const prices = modelPricing(profile).prices;
    const input = limits.maxTokens || limits.maxUsd ? estimate() : 0;
    let output = profile.maxOutputTokens;
    if (limits.maxTokens) {
      output = Math.min(output, limits.maxTokens - current.tokens - current.reservedTokens - input);
      assert(
        output > 0,
        'TASK_BUDGET_TOKENS',
        'Insufficient remaining task tokens for the estimated input and a reply.',
        409,
      );
    }
    let usd = 0;
    if (limits.maxUsd) {
      assert(
        prices.input !== null && prices.output !== null && prices.cached !== null,
        'TASK_BUDGET_PRICE',
        'Configure complete model prices before using a task cost cap.',
        409,
      );
      const inputCost = input * Math.max(prices.input, prices.cached);
      const remaining = (limits.maxUsd - current.usd - current.reservedUsd) * 1e6 - inputCost;
      if (prices.output > 0) output = Math.min(output, Math.floor(remaining / prices.output));
      assert(
        remaining >= 0 && output > 0,
        'TASK_BUDGET_COST',
        'Insufficient remaining estimated cost budget for this request.',
        409,
      );
      usd = (inputCost + output * prices.output) / 1e6;
    }
    // Synchronous reservation precedes dispatch. Parallel descendants see this reservation.
    const tokens = input + output;
    current.requests++;
    current.reservedTokens += tokens;
    current.reservedUsd += usd;
    this.store.put('task-budget', current);
    let settled = false;
    return {
      maxOutputTokens: output,
      settle: (usage?: Usage) => {
        if (settled) return;
        settled = true;
        const latest = this.store.maybe<Budget>('task-budget', current.id);
        if (!latest) return;
        latest.reservedTokens -= tokens;
        latest.reservedUsd = Math.max(0, latest.reservedUsd - usd);
        if (!usage?.measured) latest.unmeasured = true;
        else {
          latest.tokens += usage.input + usage.output;
          latest.usd += usageCost(usage, prices) || 0;
        }
        this.store.put('task-budget', latest);
      },
    };
  }
  reserveSearch(run: Run, profile: Profile, query: string) {
    return this.reserve(run, { ...profile, maxOutputTokens: 4096 }, () => textUnits(query) + 64);
  }
  complete(
    run: Run,
    request: ModelRequest,
    perform: (input: ModelRequest) => Promise<ModelResult>,
  ) {
    return this.endpoint(request.profile.baseUrl, request.signal, async () => {
      const reservation = this.reserve(
        run,
        request.profile,
        () =>
          contextBudget(request.messages, request.tools, request.profile, 1, run.contextSample)
            .tokens,
      );
      if (!reservation) return perform(request);
      try {
        const result = await perform({
          ...request,
          retryTransientConnect: false,
          profile: { ...request.profile, maxOutputTokens: reservation.maxOutputTokens },
        });
        reservation.settle(result.usage);
        return result;
      } catch (error) {
        reservation.settle((error as { usage?: Usage })?.usage);
        throw error;
      }
    });
  }
}
