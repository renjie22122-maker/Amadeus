import type { Run, ToolCall } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { rootRun, type Board } from '../services/task-board.js';
import type { Ticket } from './plan-restart.js';

export const waitTools = ['wait_agents', 'await_team_message', 'await_team_task'] as const;
export type WaitKind = (typeof waitTools)[number] | 'children' | 'owners';

export function delegated(store: Store, run: Run) {
  return (
    !!run.parentRunId ||
    !!store.db
      .prepare("SELECT 1 FROM run_metadata WHERE json_extract(data,'$.parentRunId')=? LIMIT 1")
      .get(run.id)
  );
}

// Only the single trailing, already started observation may lack a result.
// A stop between other calls in the same batch is not a coordination wait.
export function openObservation(store: Store, run: Run, kind: WaitKind): ToolCall | undefined {
  const message = run.checkpoints.findLast((m) => m.role === 'assistant');
  const call = message?.calls?.at(-1);
  if (!call || call.name !== kind || !waitTools.some((name) => name === kind)) return;
  const row = store.db
    .prepare(
      "SELECT id,data FROM events WHERE run_id=? AND type='tool.started' ORDER BY id DESC LIMIT 1",
    )
    .get(run.id);
  if (!row) return;
  const started = JSON.parse(String(row.data));
  if (
    started.callId !== call.id ||
    started.name !== call.name ||
    JSON.stringify(started.arguments) !== JSON.stringify(call.arguments)
  )
    return;
  if (
    store.db
      .prepare("SELECT 1 FROM events WHERE run_id=? AND type='tool.completed' AND id>?")
      .get(run.id, row.id)
  )
    return;
  if (kind === 'wait_agents') {
    const ids = call.arguments.runIds;
    const root = rootRun(store, run);
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 16 ||
      ids.some(
        (id) =>
          typeof id !== 'string' || id === run.id || rootRun(store, store.runHeader(id)) !== root,
      )
    )
      return;
  }
  return call;
}

// A later task update by a sibling may advance the shared board. Never
// accept rollback, a superseded task, or reassignment of unfinished work.
export function memberWork(board: Board | undefined, id: string) {
  return (board?.tasks ?? []).filter((t) => t.owner === id && t.status !== 'done').map((t) => t.id);
}
export function samePlan(store: Store, board: Board | undefined, t: Ticket) {
  if (!t.group || !Array.isArray(t.owned)) return false;
  if (!board) return t.revision === 0 && !t.owned.length;
  if (
    board.id !== t.group ||
    board.revision < t.revision ||
    !Number.isSafeInteger(board.revision) ||
    board.superseded?.some((s) => s.revision > t.revision)
  )
    return false;
  if (!t.owned.every((id) => board.tasks.some((task) => task.id === id && task.owner === t.id)))
    return false;
  if (board.revision === t.revision) return true;
  // Require a durable host transition rather than trusting a newer number.
  return !!store.db
    .prepare(
      `SELECT 1 FROM events WHERE run_id=? AND type IN
    ('plan.updated','unattended.observed','plan.resumed') AND json_extract(data,'$.revision')=?
    ORDER BY id DESC LIMIT 1`,
    )
    .get(t.group, board.revision);
}
