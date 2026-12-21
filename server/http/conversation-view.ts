import type { FastifyInstance } from 'fastify';
import { stateRun } from './state-response.js';
import { waitingForEffect } from '../services/recovery.js';
import { pendingReview } from '../services/outcome-review.js';
import type { MediaJob } from '../../shared/media.js';
import type { Conversation, Run } from '../../shared/types.js';
import type { Runtime } from '../core/runtime.js';
import { canContinueBoard } from '../core/board-continuation.js';
import { assert } from '../foundation/errors.js';
import { Teams } from '../services/team-space.js';
import { rootRun, TaskBoard, type Board } from '../services/task-board.js';
import { planFrontier, taskGap } from '../services/delivery-evidence.js';
import { terminal } from '../foundation/lifecycle.js';
import type { Store } from '../storage/store.js';

function withTaskGaps(store: Store, board: Board) {
  const { satisfied } = planFrontier(store, board, board.id);
  const link = board.tasks.length
    ? store.maybe<{ sourceRunId: string; reportedDone?: number }>('board-continuation', board.id)
    : undefined;
  return {
    ...board,
    continuation: link && { sourceRunId: link.sourceRunId, reportedDone: link.reportedDone },
    tasks: board.tasks.map((task) => ({
      ...task,
      gap: satisfied.has(task.id) ? undefined : (taskGap(store, board.id, task) ?? 'dependency'),
    })),
  };
}

// A previous plan is a read-only snapshot, never the current team's board.
// Probe only this conversation's root IDs by primary key, newest first. Ignore
// a superseded snapshot even when its successor has since finished all work.
function previousBoards(store: Store, conversation: Conversation, history: Run[], latest: Run) {
  const roots = history.filter((r) => !r.parentRunId);
  const candidates = new Map(
    roots
      .filter((r) => r.id !== latest.id && terminal(r.status))
      .reverse()
      .map((r) => [r.id, r]),
  );
  if (!candidates.size) return [];
  const rows = store.db
    .prepare(
      `SELECT b.id FROM json_each(?) AS earlier CROSS JOIN records AS b
       WHERE b.kind='task-board' AND b.id=earlier.value AND NOT EXISTS (
         SELECT 1 FROM records AS link CROSS JOIN run_metadata AS successor
         WHERE link.kind='board-successor' AND link.id=b.id
           AND successor.id=json_extract(link.data,'$.runId') AND successor.conversation_id=?
       )`,
    )
    .iterate(JSON.stringify([...candidates.keys()]), conversation.id);
  const snapshots = [];
  for (const row of rows) {
    const board = store.get<Board>('task-board', String(row.id));
    if (board.id !== row.id) continue;
    const { id, revision, tasks, continuation } = withTaskGaps(store, board);
    if (!tasks.some((t) => t.gap)) continue;
    // Avoid copying large artifact stamps and execution contracts into every response.
    snapshots.push({
      id,
      revision,
      continuation,
      canContinue: canContinueBoard(store, conversation, candidates.get(id)!),
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        acceptance: t.acceptance,
        priority: t.priority,
        status: t.status,
        gap: t.gap,
        owner: t.owner,
        dependsOn: t.dependsOn,
        evidence: t.evidence,
        note: t.note,
        verification: t.verification && {
          status: t.verification.status,
          independent: t.verification.independent,
          eventId: t.verification.eventId,
          checkedBy: t.verification.checkedBy,
        },
      })),
    });
    if (snapshots.length === 3) break;
  }
  return snapshots;
}
export function conversationViewRoutes(app: FastifyInstance, runtime: Runtime) {
  const store = runtime.store;
  app.get<{
    Params: { id: string };
    Querystring: {
      runId?: string;
      after?: string;
      before?: string;
      limit?: string;
      inputFrom?: string;
    };
  }>('/api/conversations/:id', async (req) => {
    const after = Number(req.query.after || 0);
    assert(Number.isSafeInteger(after) && after >= 0, 'EVENT_CURSOR', 'Invalid event cursor.', 400);
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    const before =
      req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
    assert(
      limit === undefined || (Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000),
      'EVENT_LIMIT',
      'Invalid event limit.',
      400,
    );
    assert(
      Number.isSafeInteger(before) && before > 0 && !(after && req.query.before),
      'EVENT_CURSOR',
      'Invalid history cursor.',
      400,
    );
    const c = store.get<Conversation>('conversation', req.params.id);
    const history = store.runMetadata(c.id);
    const latest = req.query.runId ? history.find((r) => r.id === req.query.runId) : history.at(-1);
    assert(!req.query.runId || latest, 'RUN_SCOPE', 'Run does not belong to this conversation.');
    const deliveries = new Map(
      store.forConversation<any>('user-inbox', c.id).map((m) => [Number(m.id), m.state]),
    );
    const boardService = new TaskBoard(store);
    const taskBoard = latest ? boardService.get(latest) : null;
    const members = latest ? boardService.members(latest) : [];
    const page = limit && !after ? store.eventPage(c.id, limit, before) : null;
    // The UI needs current decisions for the loaded timeline and every outstanding request.
    // Older clients and deep links retain the full input history.
    const floor = req.query.inputFrom === undefined ? undefined : Number(req.query.inputFrom);
    assert(
      floor === undefined || (Number.isSafeInteger(floor) && floor >= 0),
      'EVENT_CURSOR',
      'Invalid input history cursor.',
      400,
    );
    const inputs =
      floor === undefined
        ? store.forConversation('input', c.id)
        : store.db
            .prepare(
              `SELECT data FROM records WHERE kind='input' AND id IN (
        SELECT json_extract(data,'$.id') FROM events WHERE conversation_id=? AND type='input.requested' AND id>=? AND id<?
        UNION SELECT id FROM records WHERE kind='input' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=?
          AND (json_extract(data,'$.status')='pending' OR
               (json_extract(data,'$.runId')=? AND json_extract(data,'$.status')='deferred'
                AND json_extract(data,'$.payload.deferredResolution') IS NULL))
      ) AND json_extract(data,'$.conversationId')=?`,
            )
            .all(
              c.id,
              floor || (page ? (page.events[0]?.id ?? before) : 0),
              before,
              c.id,
              latest?.status === 'interrupted' ? latest.id : null,
              c.id,
            )
            .map((row) => JSON.parse(String(row.data)));
    const mediaPurpose = new Map<string, string | undefined>();
    return {
      ...(page ? { hasOlderEvents: page.hasOlderEvents } : {}),
      conversation: c,
      runs: history.map((r) => stateRun(r, true)),
      deliveries: Object.fromEntries(deliveries),
      events: (page?.events || store.events(c.id, after)).map((e) => {
        // Historical receipts predate purpose metadata; enrich only presentation, never rewrite events.
        if (e.type === 'media.updated' && e.data.job?.id && !e.data.job.purpose) {
          const key = e.data.job.id;
          if (!mediaPurpose.has(key)) {
            const job = store.maybe<MediaJob>('media-job', key);
            mediaPurpose.set(
              key,
              job?.conversationId === c.id &&
                job.kind === 'speech' &&
                job.operationKey?.startsWith('ui:read-aloud:')
                ? 'read-aloud'
                : undefined,
            );
          }
          if (mediaPurpose.get(key))
            return {
              ...e,
              data: { ...e.data, job: { ...e.data.job, purpose: mediaPurpose.get(key) } },
            };
        }
        return e.type === 'user.message' && deliveries.has(e.id)
          ? { ...e, data: { ...e.data, delivery: deliveries.get(e.id) } }
          : e;
      }),
      inputs,
      attachments: store
        .attachmentMetadata(c.id)
        .filter((a) => !a.remoteInboxId || a.messageEventId),
      teamAutomation:
        (latest ? store.maybe('team-automation', rootRun(store, latest!)) : null) ||
        store.maybe('team-automation-default', c.id),
      teamRecovery: latest
        ? (new Teams(store).get(latest!)?.members || []).map((key) =>
            runtime.teamAutomation.plan(store.runHeader(key)),
          )
        : [],
      teamControlEvents: latest
        ? store
            .list<any>('team-control-event')
            .filter((e) => e.root === rootRun(store, latest!))
            .slice(-20)
        : [],
      teamSpace: latest ? new Teams(store).project(latest!) : null,
      teamMembers: members,
      teamScheduling: latest
        ? {
            ...(store.maybe<any>('team-scheduling', rootRun(store, latest!)) || {}),
            blocked:
              store.maybe<any>('team-scheduler-diagnostics', rootRun(store, latest!))?.blocked ||
              [],
            loads: members.map((m) => ({
              runId: m.runId,
              load: taskBoard!.tasks
                .filter((t) => t.owner === m.runId && ['running', 'blocked'].includes(t.status))
                .reduce((n, t) => n + (t.weight || 1), 0),
            })),
          }
        : null,
      taskBoard:
        latest && taskBoard
          ? {
              ...withTaskGaps(store, taskBoard),
              canContinue:
                !req.query.runId && !!taskBoard.tasks.length && canContinueBoard(store, c, latest),
            }
          : null,
      previousTaskBoards:
        latest && !latest.parentRunId && !req.query.runId
          ? previousBoards(store, c, history, latest)
          : [],
      unknownEffects: store.unknownEffects(c.id).map((effect) => ({
        ...effect,
        waitingFor: waitingForEffect(store, effect, c.id),
        reviewEvidence: pendingReview(store, c.id, effect.id)?.evidence,
      })),
      streams: [...runtime.streams.entries()]
        .filter(([, v]) => v.conversationId === c.id)
        .map(([runId, v]) => ({ runId, ...v })),
    };
  });
}
