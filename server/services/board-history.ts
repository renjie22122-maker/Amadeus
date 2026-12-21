import type { Store } from '../storage/store.js';
import type { Conversation } from '../../shared/types.js';
import { boardScope } from './board-recheck.js';
import type { Board } from './task-board.js';
import { taskGap } from './delivery-evidence.js';

export function matchesBoardWorkspace(store: Store, conversation: Conversation, boardId: string) {
  // Older boards did not always register a workspace at creation.
  const binding = store.maybe<{ key: string; conversationId: string }>('board-workspace', boardId);
  const report = binding
    ? undefined
    : store.maybe<{ workspace: string; conversationId: string }>('board-recheck', boardId);
  if (!binding && !report) return true;
  const scope = boardScope(store, conversation);
  return (
    !!scope &&
    (binding ?? report)?.conversationId === conversation.id &&
    (binding?.key ?? report?.workspace) === scope.key
  );
}

// Share the same conversation, ordering and supersession rules between the
// transcript, read-only inspection and explicit continuation by board.
export function* previousPlans(
  store: Store,
  conversationId: string,
  beforeRunId: string,
): Generator<Board> {
  const rows = store.db
    .prepare(
      `SELECT b.id FROM run_metadata AS prior CROSS JOIN records AS b
       WHERE prior.conversation_id=? AND (prior.created_at,prior.rowid)<(
         SELECT created_at,rowid FROM run_metadata WHERE id=? AND conversation_id=?
       ) AND b.kind='task-board' AND b.id=prior.id
       AND json_extract(prior.data,'$.parentRunId') IS NULL
       AND json_extract(prior.data,'$.status') IN ('completed','interrupted','failed')
       AND NOT EXISTS (
         SELECT 1 FROM records AS link CROSS JOIN run_metadata AS successor
         WHERE link.kind='board-successor' AND link.id=b.id
           AND successor.id=json_extract(link.data,'$.runId')
           AND successor.conversation_id=prior.conversation_id
       ) ORDER BY prior.created_at DESC,prior.rowid DESC`,
    )
    .iterate(conversationId, beforeRunId, conversationId);
  for (const row of rows) {
    const board = store.get<Board>('task-board', String(row.id));
    if (board.id !== row.id) continue;
    if (!board.tasks.some((t) => taskGap(store, board.id, t))) continue;
    yield board;
  }
}

// Match the UI: number top-level turns, including those without a board.
export function planTurn(store: Store, conversationId: string, runId: string): number | undefined {
  const row = store.db
    .prepare(
      `SELECT count(*) AS turn FROM run_metadata AS r
     WHERE r.conversation_id=? AND json_extract(r.data,'$.parentRunId') IS NULL
       AND (r.created_at,r.rowid)<=(SELECT created_at,rowid FROM run_metadata
       WHERE id=? AND conversation_id=? AND json_extract(data,'$.parentRunId') IS NULL)`,
    )
    .get(conversationId, runId, conversationId);
  return Number(row?.turn) || undefined;
}
