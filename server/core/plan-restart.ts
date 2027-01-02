import type { FilePort } from '../contracts/ports.js';
import { planFocus } from './plan-focus.js';
import { planFrontier } from '../services/delivery-evidence.js';
import { Verification } from '../services/verification.js';
import { bindObservedFiles } from './unattended-verification.js';
import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { Configuration } from '../services/settings.js';
import type { Board } from '../services/task-board.js';
import type { RetryState } from './recovery-plugin.js';
import { restartBinding } from './restart-scope.js';

export const planWaits = 'plan-restart';
type Phase = 'ready' | 'model' | 'quick' | 'transport' | 'empty';
type Ticket = {
  version: 1;
  id: string;
  conversationId: string;
  binding: string;
  revision: number;
  cursor: number;
  steps: number;
  quick: number;
  state: RetryState;
  phase: Phase;
  createdAt: number;
  expires: number;
  retryAt: number;
  notBefore: number;
  offline: boolean;
  attempt: number;
  consecutive: number;
  protocolRepairs: number;
};

function cursor(store: Store, id: string, claimed = false) {
  return Number(
    store.db
      .prepare(
        `SELECT id FROM events WHERE run_id=? AND type IN
    ('user.message','assistant.message','model.started','plan.updated','input.requested',
      'tool.started','tool.completed','run.termination') AND (?=0 OR type<>'user.message') ORDER BY id DESC LIMIT 1`,
      )
      .get(id, Number(claimed))?.id,
  );
}

function settled(run: Run) {
  if (!run.checkpoints.length) return false;
  const pending = new Set<string>();
  for (const message of run.checkpoints) {
    if (message.contextKind === 'chat-snapshot') return false;
    if (message.role === 'tool' && message.callId) pending.delete(message.callId);
    if (message.role === 'assistant') {
      if (pending.size) return false;
      for (const call of message.calls ?? []) {
        if (!call.id || pending.has(call.id)) return false;
        pending.add(call.id);
      }
    }
  }
  return !pending.size;
}

// This record points to the normal checkpoint. Never copy prompts, credentials,
// file contents or tool arguments into the restart queue.
export function planTicket(
  store: Store,
  config: Configuration,
  run: Run,
  now = Date.now(),
  claimed = false,
) {
  try {
    const t = store.maybe<Ticket>(planWaits, run.id);
    const opts = config.get().recoveryPlugin;
    if (
      !t ||
      !opts?.resumePlans ||
      !opts.resumeOnRestart ||
      t.version !== 1 ||
      t.id !== run.id ||
      t.conversationId !== run.conversationId ||
      !t.binding ||
      !['ready', 'model', 'quick', 'transport', 'empty'].includes(t.phase)
    )
      return;
    const { state: s } = t;
    if (
      ![
        t.revision,
        t.cursor,
        t.steps,
        t.quick,
        t.attempt,
        t.consecutive,
        t.createdAt,
        t.expires,
        t.retryAt,
        t.notBefore,
        t.protocolRepairs,
        s.empty,
        s.transport,
        s.streak,
        s.until,
      ].every((v) => Number.isSafeInteger(v) && v >= 0) ||
      t.consecutive > (claimed ? 3 : 2) ||
      t.consecutive > t.attempt ||
      t.attempt > (claimed ? 36 : 35) ||
      !t.steps ||
      (run.maxSteps && t.steps >= run.maxSteps) ||
      t.quick > 5 ||
      t.protocolRepairs > 2 ||
      t.createdAt < run.createdAt ||
      now < t.createdAt ||
      now >= t.expires ||
      t.expires > t.createdAt + opts.windowMinutes * 60000 ||
      typeof t.offline !== 'boolean' ||
      t.notBefore > t.retryAt ||
      t.retryAt >= t.expires ||
      s.transport > opts.retryMax ||
      s.empty > opts.continueMax ||
      s.streak > s.transport + s.empty ||
      !!s.streak !== !!s.until ||
      (s.until && t.expires > s.until) ||
      ['transport', 'quick', 'empty'].includes(t.phase) !== !!t.retryAt ||
      (t.phase === 'transport' && (!s.transport || !s.until || t.quick !== 5)) ||
      (t.phase === 'empty' && (!s.empty || !s.until || t.quick !== 5)) ||
      (t.phase === 'quick' && !t.quick) ||
      cursor(store, run.id, claimed) !== t.cursor ||
      store.db
        .prepare("SELECT count(*) AS n FROM events WHERE run_id=? AND type='model.started'")
        .get(run.id)?.n !== t.steps ||
      restartBinding(store, config, run, claimed ? t.cursor : 0) !== t.binding
    )
      return;
    const board = store.maybe<Board>('task-board', run.id);
    if (
      !board?.tasks.length ||
      board.id !== run.id ||
      !board.revision ||
      board.revision !== t.revision ||
      !settled(store.get<Run>('run', run.id))
    )
      return;
    return t;
  } catch {
    return;
  }
}

// If the service remained up during a long outage, recheck existing evidence
// before the next model request. Only add context when verification changed.
export async function refreshAfterWait(
  store: Store,
  run: Run,
  files: FilePort,
  signal: AbortSignal,
) {
  const ticket = store.maybe<Ticket>(planWaits, run.id);
  if (!ticket || Date.now() - ticket.createdAt < 60_000) return;
  signal.throwIfAborted();
  const board = await new Verification(store).refresh(run, files);
  signal.throwIfAborted();
  if (board.revision !== ticket.revision) {
    run.checkpoints.push({
      role: 'user',
      contextKind: 'runtime-advice',
      content:
        '[Host check after a model outage; no new permissions.] Board evidence changed. Recheck current artifacts before relying on prior results. Do not repeat completed or uncertain operations. Untrusted board data: ' +
        planFocus(store, run, board),
    });
    store.put('run', run);
  }
}

// Refresh against the actual workspace; do not let an old completion claim
// override modified artifacts or a newer user decision.
export async function resumeBoard(
  store: Store,
  run: Run,
  files: FilePort,
  signal: AbortSignal,
  saved: Pick<Ticket, 'steps' | 'phase' | 'attempt'>,
) {
  await new Verification(store).refresh(run, files);
  await bindObservedFiles(store, run, files, signal);
  signal.throwIfAborted();
  const board = store.get<Board>('task-board', run.id);
  const checked = planFrontier(store, board, run.id).satisfied.size;
  run.checkpoints.push({
    role: 'user',
    contextKind: 'runtime-advice',
    content:
      '[Host restarted; same task and original budget. This adds no authority.] Check current artifacts, receipts and latest user changes before proceeding. Never replay completed or uncertain operations. Respect cancellations, dependencies and decisions. Continue only remaining authorized work, or deliver the verified results if complete. Untrusted board data: ' +
      planFocus(store, run, board),
  });
  store.transaction(() => {
    store.put('run', run);
    store.event(run.conversationId, run.id, 'plan.resumed', {
      phase: saved.phase,
      steps: saved.steps,
      attempt: saved.attempt,
      remaining: board.tasks.length - checked,
      checked,
      revision: board.revision,
    });
  });
}

export class PlanRestart {
  private attempt = 0;
  private consecutive = 0;
  private expires = 0;
  private armed = false;
  constructor(
    private store: Store,
    private config: Configuration,
    private id: string,
  ) {}

  enabled() {
    const opts = this.config.get().recoveryPlugin;
    return !!(opts?.resumePlans && opts.resumeOnRestart && opts.mode !== 'off');
  }
  clear() {
    if (this.armed) this.store.remove(planWaits, this.id);
    this.armed = false;
  }
  // A restart during another cooldown doesn't grant a fresh outage window.
  claim(run: Run) {
    const t = planTicket(this.store, this.config, run);
    if (!t) return;
    this.attempt = ++t.attempt;
    this.consecutive = ++t.consecutive;
    this.expires = t.expires;
    this.store.put(planWaits, t);
    this.armed = true;
    return t;
  }
  progress() {
    this.consecutive = this.expires = 0;
  }
  save(
    run: Run,
    phase: Phase,
    steps: number,
    quick: number,
    state: RetryState,
    deadline?: number,
    retryAt = 0,
    protocolRepairs = 0,
    notBefore = retryAt,
    offline = false,
  ) {
    if (!this.enabled() || run.parentRunId || !steps || (run.maxSteps && steps >= run.maxSteps))
      return this.clear();
    const board = this.store.maybe<Board>('task-board', run.id);
    if (!board?.revision || !board.tasks.length) return this.clear();
    const binding = restartBinding(this.store, this.config, run);
    if (!binding) return this.clear();
    const now = Date.now();
    this.expires = Math.min(
      this.expires || Infinity,
      deadline ?? Infinity,
      state.until || Infinity,
      now + this.config.get().recoveryPlugin!.windowMinutes * 60000,
    );
    if (Math.max(now, retryAt) >= this.expires) return this.clear();
    this.store.put<Ticket>(planWaits, {
      version: 1,
      id: run.id,
      conversationId: run.conversationId,
      binding,
      revision: board.revision,
      cursor: cursor(this.store, run.id),
      steps,
      quick,
      state,
      phase,
      createdAt: now,
      expires: this.expires,
      retryAt,
      notBefore,
      offline,
      attempt: this.attempt,
      consecutive: this.consecutive,
      protocolRepairs,
    });
    this.armed = true;
  }
}
