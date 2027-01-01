import type { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import type {
  AgentEvent,
  Conversation,
  Profile,
  Project,
  Run,
  Settings,
} from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { Configuration } from '../services/settings.js';
import { AppError } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';
import { canAdjustRun, liveKey } from './live-settings.js';
import { transientModelFailure } from './model-recovery.js';
import { uncertainEffects } from '../services/outcome-review.js';
import { providerFailureDiagnostic } from '../providers/failure.js';

type Options = NonNullable<Settings['recoveryPlugin']>;
type Phase = 'model' | 'compaction';
type Kind = 'transport' | 'empty';
export type RetryState = { transport: number; empty: number; streak: number; until: number };
type Plan = {
  plugin: true;
  phase: Phase;
  recoveryKind: Kind;
  attempt: number;
  maxAttempts: number;
  retryAt: number;
  notBefore: number;
  delayMs: number;
  remainingMs: number;
  extended: true;
};
const backoff = [15, 45, 120, 300, 600, 900, 1200, 1800];
const waits = 'model-retry-wait';

export function pluginScope(options: Settings['recoveryPlugin'], run: Run, c: Conversation) {
  if (!options || options.mode === 'off' || run.recoveryOnly || c.archived) return;
  const unattended =
    !!run.scheduledTaskId ||
    (c.permission === 'auto' && !!c.continuousReview && !c.remoteChatOnly && !c.remoteMemoryOnly);
  if (!unattended && options.mode !== 'all') return;
  return unattended
    ? options
    : {
        ...options,
        retryMax: Math.min(options.retryMax, 2),
        continueMax: Math.min(options.continueMax, 1),
        windowMinutes: Math.min(options.windowMinutes, 5),
        resumeOnRestart: false,
      };
}

// A typed runtime extension, not a second task scheduler. Only failed provider requests reach it.
// Bound the whole run as well as a single outage. No message text or tool arguments are inspected.
export class RecoveryPolicy {
  state: RetryState = { transport: 0, empty: 0, streak: 0, until: 0 };
  progress() {
    this.state.streak = this.state.until = 0;
  }
  plan(
    error: unknown,
    options: Options,
    phase: Phase,
    kind: Kind,
    deadline?: number,
    now = Date.now(),
  ): Plan | undefined {
    if (options.mode === 'off' || (error as { pendingToolCalls?: number } | null)?.pendingToolCalls)
      return;
    if (kind === 'empty') {
      if (
        phase !== 'model' ||
        !(error instanceof AppError) ||
        !['EMPTY_RESPONSE', 'EMPTY_ANSWER'].includes(error.code)
      )
        return;
    } else if (
      !transientModelFailure(error) ||
      (error instanceof AppError && error.code === 'INVALID_STREAM')
    )
      return;
    const s = this.state;
    const maxAttempts = kind === 'transport' ? options.retryMax : options.continueMax;
    if (s[kind] >= maxAttempts) return;
    const hint = (error as { retryAfterMs?: number }).retryAfterMs;
    const after =
      typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? Math.ceil(hint) : 0;
    const until = Math.min(
      s.until || Infinity,
      now + options.windowMinutes * 60000,
      deadline ?? Infinity,
    );
    const seconds =
      phase === 'compaction'
        ? 3
        : kind === 'empty'
          ? 5
          : backoff[Math.min(s.streak, backoff.length - 1)];
    const delayMs = Math.max(seconds * 1000, after);
    // Don't strand context management behind a long throttle. It has a durable spill fallback.
    if (now + delayMs >= until || (phase === 'compaction' && delayMs > 10000)) return;
    s.until = until;
    s.streak++;
    return {
      plugin: true,
      phase,
      recoveryKind: kind,
      attempt: ++s[kind],
      maxAttempts,
      retryAt: now + delayMs,
      notBefore: now + after,
      delayMs,
      remainingMs: until - now,
      extended: true,
    };
  }
}

function fingerprint(c: Conversation, profile: Profile) {
  // Only a digest is persisted. A changed connection, policy, or workspace invalidates a restart.
  return createHash('sha256')
    .update(
      JSON.stringify([
        liveKey(c),
        c.projectId,
        c.permission,
        c.skillIds,
        profile.id,
        profile.transport,
        profile.baseUrl,
        profile.model,
      ]),
    )
    .digest('hex');
}
type Ticket = {
  id: string;
  conversationId: string;
  version: 1;
  steps: number;
  binding: string;
  plan: Plan;
  state: RetryState;
  code: string;
  createdAt: number;
};
export function restartTicket(store: Store, config: Configuration, header: Run, now = Date.now()) {
  const ticket = store.maybe<Ticket>(waits, header.id);
  if (!ticket) return;
  try {
    const c = store.get<Conversation>('conversation', header.conversationId);
    const opts = pluginScope(config.get().recoveryPlugin, header, c);
    const { state, plan } = ticket;
    if (
      !opts?.resumeOnRestart ||
      ticket.version !== 1 ||
      header.status !== 'running' ||
      header.commandMode ||
      header.termination ||
      header.executionBlock ||
      !canAdjustRun(c, header) ||
      c.permission !== 'auto' ||
      !c.continuousReview ||
      header.profileId !== c.profileId ||
      header.reasoning !== c.reasoning ||
      ticket.id !== header.id ||
      ticket.conversationId !== c.id ||
      ticket.binding !== fingerprint(c, config.profile(c.profileId)) ||
      plan.phase !== 'model' ||
      plan.recoveryKind !== 'transport' ||
      !plan.plugin ||
      ![
        ticket.steps,
        state.streak,
        state.transport,
        state.empty,
        state.until,
        plan.retryAt,
        plan.notBefore,
        ticket.createdAt,
      ].every((v) => Number.isSafeInteger(v) && v >= 0) ||
      ticket.createdAt < header.createdAt ||
      ticket.createdAt > now ||
      plan.notBefore > plan.retryAt ||
      plan.retryAt >= state.until ||
      now >= state.until ||
      state.until > ticket.createdAt + opts.windowMinutes * 60000 ||
      plan.attempt !== state.transport ||
      state.transport < 1 ||
      state.transport > opts.retryMax ||
      state.empty > opts.continueMax ||
      state.streak > state.transport + state.empty ||
      !transientModelFailure(new AppError(ticket.code, '')) ||
      ticket.code === 'INVALID_STREAM' ||
      ticket.steps < 1 ||
      (header.maxSteps && ticket.steps >= header.maxSteps) ||
      (c.projectId && store.get<Project>('project', c.projectId).removedAt) ||
      store.maybe('team-member-held', header.id) ||
      store.maybe('output-draft', header.id) ||
      store.unknownEffects(c.id).length ||
      store.pendingInputs().some((x) => x.conversationId === c.id) ||
      store.pendingUserInbox(c.id).length ||
      store.pendingRuntimeInbox(header.id).length ||
      store.childRuns(header.id).some((x) => !terminal(x.status)) ||
      store.eventsForRun(header.id, ['input.deferred']).length ||
      store.runMetadata(c.id).filter((r) => !terminal(r.status)).length !== 1
    )
      return;
    const current = store.get<Run>('run', header.id);
    if (
      !current.checkpoints.length ||
      current.checkpoints.some((m) => m.contextKind === 'chat-snapshot')
    )
      return;
    return ticket;
  } catch {
    return;
  }
}

// Called only for live runs at service bootstrap, never for historical interrupted turns.
export function recoverModelWaits(store: Store, config: Configuration) {
  const retained: string[] = [];
  store.recover((run) => {
    if (!restartTicket(store, config, run)) return false;
    retained.push(run.id);
    return true;
  });
  const active = new Set(retained);
  for (const row of store.list<{ id: string }>(waits))
    if (!active.has(row.id)) store.remove(waits, row.id);
  return retained;
}

export async function waitForModel(
  bus: EventEmitter,
  run: Run,
  signal: AbortSignal,
  plan: Pick<Plan, 'retryAt' | 'notBefore'>,
  change: () => 'profile' | 'input' | undefined,
) {
  return new Promise<'profile' | 'input' | 'due'>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      bus.off('event', onEvent);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const poll = () => {
      clearTimeout(timer);
      try {
        if (signal.aborted) return abort();
        const reason = change();
        const at = reason === 'profile' ? 0 : reason === 'input' ? plan.notBefore : plan.retryAt;
        const remaining = at - Date.now();
        if (remaining <= 0) {
          cleanup();
          resolve(reason ?? 'due');
          return;
        }
        timer = setTimeout(poll, Math.min(remaining, 3000));
      } catch (e) {
        cleanup();
        reject(e);
      }
    };
    const onEvent = (e: AgentEvent) => {
      if (
        e.conversationId === run.conversationId &&
        e.runId === run.id &&
        ['user.message', 'team.message.received', 'run.settings_changed'].includes(e.type)
      )
        poll();
    };
    bus.on('event', onEvent);
    signal.addEventListener('abort', abort, { once: true });
    poll();
  });
}

export class RecoveryPlugin {
  readonly policy = new RecoveryPolicy();
  private waiting = false;
  constructor(
    private store: Store,
    private config: Configuration,
    private bus: EventEmitter,
    private run: Run,
    private signal: AbortSignal,
    private deadline: number | undefined,
    private canSpend: () => boolean,
    private closing: () => boolean,
  ) {}
  private current() {
    return this.store.get<Conversation>('conversation', this.run.conversationId);
  }
  scope() {
    return pluginScope(this.config.get().recoveryPlugin, this.run, this.current());
  }
  private blocked() {
    const { id, conversationId } = this.run;
    return (
      this.run.recoveryOnly ||
      !this.canSpend() ||
      this.store.maybe('team-member-held', id) ||
      this.store.pendingInputs().some((x) => x.runId === id) ||
      uncertainEffects(this.store, conversationId).length > 0
    );
  }
  reserve(error: unknown, phase: Phase, kind: Kind) {
    const options = this.scope();
    if (!options || this.signal.aborted || this.blocked()) return;
    return this.policy.plan(error, options, phase, kind, this.deadline);
  }
  private changed = () => {
    const c = this.current(),
      r = this.run;
    if (canAdjustRun(c, r) && c.profileId !== r.profileId) return 'profile' as const;
    if (
      this.store.hasPendingInbox('user-inbox', r.id) ||
      this.store.hasPendingInbox('runtime-inbox', r.id) ||
      (canAdjustRun(c, r) && c.reasoning !== r.reasoning)
    )
      return 'input' as const;
  };
  canPark() {
    return this.waiting && !!restartTicket(this.store, this.config, this.run);
  }
  async quick(delayMs: number, error: unknown) {
    const now = Date.now();
    const hint = (error as { retryAfterMs?: number } | null)?.retryAfterMs;
    const floor =
      typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? Math.ceil(hint) : 0;
    await waitForModel(
      this.bus,
      this.run,
      this.signal,
      {
        retryAt: now + delayMs,
        notBefore: now + floor,
      },
      this.changed,
    );
    this.signal.throwIfAborted();
  }
  private async wait(plan: Plan) {
    const reason = await waitForModel(this.bus, this.run, this.signal, plan, this.changed);
    this.signal.throwIfAborted();
    if (this.blocked() || Date.now() >= this.policy.state.until)
      throw new AppError(
        'MODEL_TIMEOUT',
        'Recovery stopped at the task budget, pending decision or recovery deadline.',
      );
    return reason;
  }
  async pause(plan: Plan, error: unknown, steps: number, canPersist: boolean) {
    const { id, conversationId } = this.run,
      current = this.current();
    const failure = providerFailureDiagnostic(error);
    const persist =
      canPersist &&
      plan.phase === 'model' &&
      plan.recoveryKind === 'transport' &&
      this.scope()?.resumeOnRestart &&
      current.permission === 'auto' &&
      current.continuousReview &&
      canAdjustRun(current, this.run) &&
      !this.run.commandMode &&
      !this.changed();
    this.store.transaction(() => {
      if (persist) {
        this.store.put<Ticket>(waits, {
          id,
          conversationId,
          version: 1,
          plan,
          state: this.policy.state,
          steps,
          binding: fingerprint(current, this.config.profile(current.profileId)),
          code: failure.code || 'MODEL_NETWORK',
          createdAt: Date.now(),
        });
        this.waiting = true;
      }
      this.store.event(conversationId, id, 'model.reconnecting', {
        failure,
        ...plan,
        toolsExecuted: false,
      });
    });
    try {
      return await this.wait(plan);
    } finally {
      if (!this.closing() || !this.canPark()) this.clear();
    }
  }
  async restore() {
    const saved = restartTicket(this.store, this.config, this.run);
    if (!saved || this.blocked())
      throw new AppError('MODEL_TIMEOUT', 'Saved model wait no longer matches this task.');
    this.policy.state = saved.state;
    this.waiting = true;
    this.store.event(this.run.conversationId, this.run.id, 'model.reconnecting', {
      ...saved.plan,
      failure: { code: saved.code },
      toolsExecuted: false,
      resumed: true,
    });
    try {
      await this.wait(saved.plan);
      return saved.steps;
    } finally {
      if (!this.closing() || !this.canPark()) this.clear();
    }
  }
  clear() {
    if (this.waiting) {
      this.store.remove(waits, this.run.id);
      this.waiting = false;
    }
  }
}
