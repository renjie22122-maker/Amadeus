import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { Board, BoardTask } from '../services/task-board.js';

// A later branch is a focus hint, never proof that prior requirements were withdrawn.
// Only the user's messages can change the scope. Never replay operations from a plan.
export function planFocus(store: Store, run: Run, board: Board, ready: BoardTask[]) {
  const events = store.eventsForRun(run.id, ['user.message', 'plan.updated']);
  const change = events.findLast(
    (e) =>
      e.type === 'user.message' && e.data.steering && (!e.data.origin || e.data.origin === 'user'),
  );
  const recent = new Set<string>(
    change
      ? events.flatMap((e) =>
          e.id > change.id && e.type === 'plan.updated' && Array.isArray(e.data.added)
            ? e.data.added
            : [],
        )
      : [],
  );
  const priority = (t: BoardTask) => (recent.has(t.id) ? 2 : 0) + (t.status === 'running' ? 1 : 0);
  const order = (a: BoardTask, b: BoardTask) => priority(b) - priority(a);
  const choices = [...ready].sort(order).slice(0, 4);
  const remaining = board.tasks
    .filter(
      (t) =>
        (t.status === 'pending' || t.status === 'running') &&
        !choices.includes(t) &&
        (!t.owner || t.owner === run.id),
    )
    .sort(order)
    .slice(0, 6);
  return JSON.stringify({
    revision: board.revision,
    ...(recent.size ? { addedAfterUserChange: [...recent].slice(-12) } : {}),
    ready: choices.map((t) => ({
      id: t.id,
      title: t.title?.slice(0, 120),
      acceptance: t.acceptance?.slice(0, 320),
      artifacts: t.artifacts?.slice(0, 3).map((p) => p.slice(0, 135)),
    })),
    otherOpen: remaining.map((t) => ({ id: t.id, title: t.title?.slice(0, 90) })),
  });
}

export function readyTasks(board: Board, run: Run) {
  const done = new Set(
    board.tasks
      .filter((t) => t.status === 'done' && t.verification?.status !== 'stale')
      .map((t) => t.id),
  );
  const ready = board.tasks.filter(
    (t) =>
      (t.status === 'pending' || t.status === 'running') &&
      (!t.owner ? board.id === run.id : t.owner === run.id) &&
      t.dependsOn.every((d) => done.has(d)),
  );
  return { done, ready };
}
