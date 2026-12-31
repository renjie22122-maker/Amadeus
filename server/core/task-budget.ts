import type { Budget } from '../services/goal-budget.js';
import type { ScheduledWork } from '../services/scheduled-work.js';
import type { Profile, Run, Settings, Usage } from '../../shared/types.js';
import { modelPricing } from '../../shared/model-pricing.js';
import type { Store } from '../storage/store.js';
import { rootRun } from '../services/task-board.js';
import { assert, AppError } from '../foundation/errors.js';
import type { ModelRequest, ModelResult } from '../providers/protocol.js';
import { contextBudget, textUnits } from './context-budget.js';
import { usageCost } from './context-economics.js';
import { ModelPool } from './pool.js';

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
    const settings = this.settings();
    const limits = settings.taskBudget;
    const initial = (id: string, caps: Budget['limits'], start: number): Budget => ({
      id,
      conversationId: run.conversationId,
      limits: caps,
      startedAt: start,
      deadline: caps.maxSeconds ? start + caps.maxSeconds * 1000 : undefined,
      requests: 0,
      tokens: 0,
      usd: 0,
      reservedTokens: 0,
      reservedUsd: 0,
    });
    if (limits && Object.values(limits).some(Boolean) && !this.store.maybe('task-budget', run.id))
      this.store.put('task-budget', initial(run.id, limits, run.createdAt));

    // Only a host-dispatched, local same-chat schedule binds the cumulative
    // ledger. A model-provided label or an unrelated chat cannot attach it.
    const caps = settings.goalBudget;
    if (!run.scheduledTaskId || !caps || !Object.values(caps).some(Boolean)) return;
    const schedule = this.store.maybe<ScheduledWork>('scheduled-work', run.scheduledTaskId);
    if (
      !schedule ||
      schedule.id !== run.scheduledTaskId ||
      schedule.runId !== run.id ||
      schedule.conversationId !== run.conversationId ||
      schedule.remoteDelivery ||
      schedule.destination === 'new-chat' ||
      (schedule.runConversationId && schedule.runConversationId !== run.conversationId)
    )
      return;
    const prior = this.store.maybe<Budget>('goal-budget', schedule.id);
    assert(
      !prior || prior.conversationId === run.conversationId,
      'TASK_BUDGET_SCOPE',
      'The scheduled goal changed conversations.',
      409,
    );
    const start = prior?.startedAt ?? run.createdAt;
    this.store.put('goal-budget', {
      ...(prior ?? initial(schedule.id, caps, start)),
      limits: caps,
      deadline: caps.maxSeconds ? start + caps.maxSeconds * 1000 : undefined,
    });
    // Retain the binding even if the timer is later paused or edited.
    this.store.put('goal-budget-link', {
      id: run.id,
      conversationId: run.conversationId,
      scheduleId: schedule.id,
    });
  }
  private states(run: Run) {
    const root = rootRun(this.store, run);
    const states: Array<{ kind: 'task-budget' | 'goal-budget'; budget: Budget }> = [];
    const local = this.store.maybe<Budget>('task-budget', root);
    if (local) states.push({ kind: 'task-budget', budget: local });
    const link = this.store.maybe<{ scheduleId: string; conversationId: string }>(
      'goal-budget-link',
      root,
    );
    if (link) {
      const budget = this.store.maybe<Budget>('goal-budget', link.scheduleId);
      assert(
        budget && budget.id === link.scheduleId && budget.conversationId === link.conversationId,
        'TASK_BUDGET_SCOPE',
        'The cumulative budget is unavailable.',
        409,
      );
      states.push({ kind: 'goal-budget', budget });
    }
    return states;
  }
  deadline(run: Run) {
    const deadlines = this.states(run).flatMap(({ budget }) =>
      budget.deadline ? [budget.deadline] : [],
    );
    return deadlines.length ? Math.min(...deadlines) : undefined;
  }
  // Avoid sleeping through a known budget stop. reserve() rechecks this at dispatch.
  canRetry(run: Run) {
    return this.states(run).every(
      ({ budget: { limits, requests, unmeasured, unpriced, deadline } }) =>
        (!deadline || Date.now() < deadline) &&
        (!limits.maxRequests || requests < limits.maxRequests) &&
        !(unmeasured && (limits.maxTokens || limits.maxUsd)) &&
        !(unpriced && limits.maxUsd),
    );
  }
  endpoint<T>(baseUrl: string, signal: AbortSignal, work: () => Promise<T>, onQueued?: () => void) {
    const key = new URL(baseUrl).href.replace(/\/+$/, '');
    return this.endpoints.run(signal, work, key, onQueued);
  }
  private reserve(run: Run, profile: Profile, estimate: () => number) {
    const states = this.states(run);
    if (!states.length) return;
    const prices = modelPricing(profile).prices;
    const input = states.some(({ budget: { limits } }) => limits.maxTokens || limits.maxUsd)
      ? estimate()
      : 0;
    let output = profile.maxOutputTokens;
    // Calculate the smallest legal output before charging either ledger.
    // In particular a rejected cumulative request must not spend a local slot.
    for (const { kind, budget: current } of states) {
      const { limits, deadline } = current;
      const scope = kind === 'task-budget' ? 'task tree' : 'scheduled goal across wakes';
      if (deadline && Date.now() >= deadline) throw timeLimitError();
      assert(
        !limits.maxRequests || current.requests < limits.maxRequests,
        'TASK_BUDGET_REQUESTS',
        'The model request limit for this ' + scope + ' was reached.',
        409,
      );
      assert(
        !(current.unmeasured && (limits.maxTokens || limits.maxUsd)) &&
          !(current.unpriced && limits.maxUsd),
        'TASK_BUDGET_UNMEASURED',
        'Usage or cost is missing for a previous request. Further spending cannot be estimated.',
        409,
      );
      if (limits.maxTokens) {
        output = Math.min(
          output,
          limits.maxTokens - current.tokens - current.reservedTokens - input,
        );
        assert(
          output > 0,
          'TASK_BUDGET_TOKENS',
          'Insufficient remaining tokens for this ' + scope + '.',
          409,
        );
      }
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
          'Insufficient remaining estimated cost budget for this ' + scope + '.',
          409,
        );
      }
    }
    const tokens = input + output;
    const usd =
      (input * Math.max(prices.input ?? 0, prices.cached ?? 0) + output * (prices.output ?? 0)) /
      1e6;
    this.store.transaction(() => {
      for (const { kind, budget } of states) {
        budget.requests++;
        budget.reservedTokens += tokens;
        if (budget.limits.maxUsd) budget.reservedUsd += usd;
        this.store.put(kind, budget);
      }
    });
    let settled = false;
    return {
      maxOutputTokens: output,
      settle: (usage?: Usage) => {
        if (settled) return;
        this.store.transaction(() => {
          for (const { kind, budget } of states) {
            const latest = this.store.maybe<Budget>(kind, budget.id);
            if (!latest) continue;
            latest.reservedTokens -= tokens;
            if (budget.limits.maxUsd) latest.reservedUsd = Math.max(0, latest.reservedUsd - usd);
            if (!usage?.measured) latest.unmeasured = true;
            else {
              latest.tokens += usage.input + usage.output;
              const cost = usageCost(usage, prices);
              if (cost == null) latest.unpriced = true;
              else latest.usd += cost;
            }
            this.store.put(kind, latest);
          }
        });
        settled = true;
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
    return this.endpoint(request.profile.baseUrl, request.signal, () =>
      this.dispatch(run, request, perform),
    );
  }
  // Caller already owns the endpoint slot. Never wait for a second slot.
  async dispatch(
    run: Run,
    request: ModelRequest,
    perform: (input: ModelRequest) => Promise<ModelResult>,
  ) {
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
  }
}
