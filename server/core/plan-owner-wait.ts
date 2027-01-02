import type { EventEmitter } from 'node:events';
import type { AgentEvent, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { rootRun, type Board } from '../services/task-board.js';
import type { TeamSpace } from '../services/team-space.js';
import { taskGap } from '../services/delivery-evidence.js';

// A draft is not a reason to poll the model while an assigned peer is working.
// One deadline per assignment in this execution, including interruptions by inbox
// messages. A note, a board revision or an idle heartbeat cannot renew it.
const waitMs = 10 * 60_000;
type Owner = { id: string; taskId: string; key: string };
type Wake = 'input' | 'changed' | 'timeout';

export class PlanOwnerWait {
  private deadlines = new Map<string, number>();
  constructor(
    private store: Store,
    private bus: Pick<EventEmitter, 'on' | 'off'>,
    private pump: () => void,
  ) {}

  private working(run: Run) {
    const team = this.store.maybe<TeamSpace>('team-space', run.id);
    if (!team || team.roles.coordinator !== run.id || team.closed[run.id]) return [];
    const owners: Owner[] = [];
    const active = new Map<string, boolean>();
    const board = this.store.maybe<Board>('task-board', run.id);
    if (!board || board.id !== run.id) return [];
    for (const task of board.tasks) {
      const id = task.owner;
      if (!id || id === run.id || !team.members.includes(id) || team.closed[id]) continue;
      // An unclaimed task, a blocked task or an independent reviewer requirement
      // cannot be fixed by waiting for this author.
      if (
        task.status !== 'running' &&
        !(
          task.status === 'done' &&
          !task.requireIndependent &&
          !task.requireSemantic &&
          taskGap(this.store, board.id, task) === 'artifact-check'
        )
      )
        continue;
      if (!active.has(id)) {
        const peer = this.store.maybeRunHeader(id);
        active.set(
          id,
          !!peer &&
            peer.status === 'running' &&
            !peer.recoveryOnly &&
            !this.store.maybe('team-worker-idle', id) &&
            !this.store.maybe('team-worker-ready', id) &&
            rootRun(this.store, peer) === run.id,
        );
      }
      if (active.get(id)) owners.push({ id, taskId: task.id, key: JSON.stringify([id, task.id]) });
    }
    return owners;
  }

  // True means the draft predates a meaningful change. False leaves the
  // original draft and all delivery checks intact, including on timeout.
  async beforeFinal(run: Run, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (
      run.parentRunId ||
      run.scheduledTaskId ||
      run.recoveryOnly ||
      run.controlTicket ||
      run.commandMode === 'lab'
    )
      return false;
    const now = Date.now();
    const owners = this.working(run).filter((o) => (this.deadlines.get(o.key) ?? Infinity) > now);
    if (!owners.length || this.store.runHeader(run.id).status !== 'running') return false;
    const pending = () =>
      this.store.hasPendingInbox('user-inbox', run.id) ||
      this.store.hasPendingInbox('runtime-inbox', run.id);
    if (pending()) return true;
    for (const o of owners) if (!this.deadlines.has(o.key)) this.deadlines.set(o.key, now + waitMs);
    const until = Math.min(...owners.map((o) => this.deadlines.get(o.key)!));
    this.store.transition(run.id, 'waiting_children');
    try {
      this.pump();
      const start = this.store.event(run.conversationId, run.id, 'plan.owner-wait', {
        tasks: owners.map((o) => o.taskId),
        until,
      });
      const reason = await new Promise<Wake>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          clearTimeout(timer);
          this.bus.off('event', onEvent);
          signal.removeEventListener('abort', abort);
        };
        const finish = (reason: Wake) => {
          cleanup();
          resolve(reason);
        };
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const check = () => {
          try {
            clearTimeout(timer);
            if (pending()) return finish('input');
            const current = new Set(this.working(run).map((o) => o.key));
            if (owners.some((o) => !current.has(o.key))) return finish('changed');
            const remaining = until - Date.now();
            if (remaining <= 0) return finish('timeout');
            timer = setTimeout(check, Math.min(remaining, 5000));
          } catch (error) {
            cleanup();
            reject(error);
          }
        };
        const onEvent = (event: AgentEvent) => {
          if (
            event.runId === run.id &&
            ['user.message', 'team.message.received'].includes(event.type)
          )
            return finish('input');
          if (
            (event.runId === run.id && event.type === 'plan.updated') ||
            ((event.type === 'team.lifecycle' || event.type === 'run.status') &&
              (event.runId === run.id || owners.some((o) => o.id === event.runId)))
          )
            check();
        };
        this.bus.on('event', onEvent);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        else check();
      });
      signal.throwIfAborted();
      this.store.event(run.conversationId, run.id, 'plan.owner-wake', { waitId: start.id, reason });
      return reason !== 'timeout';
    } finally {
      if (this.store.maybeRunHeader(run.id)?.status === 'waiting_children')
        this.store.transition(run.id, 'running');
    }
  }
}
