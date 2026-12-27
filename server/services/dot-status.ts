import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';

type DotRun = Pick<Run, 'id' | 'status' | 'commandMode'> & { startedAt: number; step: number };

// The folded surface polls this projection. Keep conversations, prompts, approval
// payloads, screenshots and board text out of the response and the polling path.
export function dotStatusReader(store: Store) {
  const latest = store.db.prepare(`
    SELECT id,created_at AS startedAt,json_extract(data,'$.status') AS status,
      json_extract(data,'$.commandMode') AS commandMode,
      COALESCE(json_extract(data,'$.modelCalls'),0) AS step
    FROM run_metadata WHERE id=COALESCE(
      (SELECT id FROM run_metadata INDEXED BY run_metadata_active
        WHERE conversation_id=? AND json_extract(data,'$.parentRunId') IS NULL
        AND json_extract(data,'$.status') NOT IN ('completed','failed','interrupted','cancelled')
        ORDER BY created_at DESC,rowid DESC LIMIT 1),
      (SELECT id FROM run_metadata WHERE conversation_id=?
        AND json_extract(data,'$.parentRunId') IS NULL
        ORDER BY created_at DESC,rowid DESC LIMIT 1)
    )
  `);
  const awaiting = store.db.prepare(`
    SELECT count(*) AS pending,
      count(*) FILTER (WHERE json_extract(data,'$.kind')='approval') AS approvals
    FROM records INDEXED BY records_pending_inputs
    WHERE kind='input' AND json_extract(data,'$.status')='pending'
      AND json_extract(data,'$.conversationId')=? AND json_extract(data,'$.runId')=?
  `);
  const tasks = store.db.prepare(`
    SELECT count(*) AS total,
      count(*) FILTER (WHERE json_extract(task.value,'$.status')='done'
        AND json_extract(task.value,'$.verification.status') IS NOT 'stale') AS done,
      count(*) FILTER (WHERE json_extract(task.value,'$.status')='blocked') AS blocked
    FROM records AS b,json_each(b.data,'$.tasks') AS task
    WHERE b.kind='task-board' AND b.id=?
  `);
  const takeover = store.db.prepare(
    "SELECT 1 FROM events WHERE conversation_id=? AND run_id=? AND type='interaction.takeover' LIMIT 1",
  );
  return (conversationId?: string) => {
    const current = conversationId ? latest.get(conversationId, conversationId) : null;
    const run = current
      ? ({
          id: current.id,
          status: current.status,
          startedAt: current.startedAt,
          step: current.step,
          ...(current.commandMode ? { commandMode: current.commandMode } : {}),
        } as DotRun)
      : null;
    const active =
      !!run &&
      ['queued', 'running', 'waiting_approval', 'waiting_user', 'waiting_children'].includes(
        run.status,
      );
    const inputs = active && conversationId ? awaiting.get(conversationId, run.id) : null;
    const board = run ? tasks.get(run.id) : null;
    return {
      bound: !!conversationId,
      active,
      run,
      pending: Number(inputs?.pending || 0),
      approvals: Number(inputs?.approvals || 0),
      takeover: !!(run && conversationId && takeover.get(conversationId, run.id)),
      board: board?.total
        ? { total: Number(board.total), done: Number(board.done), blocked: Number(board.blocked) }
        : null,
    };
  };
}
