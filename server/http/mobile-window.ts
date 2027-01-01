import type { AgentEvent, PendingInput } from '../../shared/types.js';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../storage/store.js';
import type { PersonalAgent, PairedDevice } from '../services/personal-agent.js';
import type { Board } from '../services/task-board.js';
import { previousPlans } from '../services/board-history.js';
import { reviewedTasks } from '../core/board-review.js';
import { outstanding } from '../services/deferred-work.js';
import { continueDeferred } from '../core/deferred-continuation.js';
import { assert } from '../foundation/errors.js';

const cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const scope = z.object({ conversationId: z.string().min(1).max(128).optional() });
const windowQuery = scope.extend({ before: cursor.optional(), known: cursor.optional() });
const maxBytes = 1500 * 1024;
function intact<T>(data: T) {
  assert(
    Buffer.byteLength(JSON.stringify(data)) <= maxBytes,
    'MOBILE_REVIEW_SIZE',
    'Open the full request on the computer. Nothing was approved.',
    413,
  );
  return data;
}
// Apply the same visibility checks before LIMIT, pagination and cursor
// calculation. A local-only report must not push the last visible row off a page.
const mobileEvent = `NOT EXISTS (
  SELECT 1 FROM run_metadata AS r
  WHERE r.id=events.run_id AND json_extract(r.data,'$.commandMode')='lab'
)`;
const mobileMessage = "type IN ('user.message','assistant.message') AND " + mobileEvent;

export function mobileInputs(store: Store, conversationId: string) {
  return store.db
    .prepare(
      `SELECT id,json_extract(data,'$.kind') AS kind FROM records
    WHERE kind='input' AND json_extract(data,'$.status')='pending'
    AND json_extract(data,'$.conversationId')=?
    AND coalesce(json_extract(data,'$.payload.localLab'),0)=0
    AND NOT EXISTS (
      SELECT 1 FROM run_metadata AS r
      WHERE r.id=json_extract(records.data,'$.runId') AND json_extract(r.data,'$.commandMode')='lab'
    )
    ORDER BY rowid LIMIT 100`,
    )
    .all(conversationId);
}

export function mobileInputVisible(store: Store, input: PendingInput) {
  return (
    !input.payload?.localLab &&
    (!input.runId || store.maybeRunHeader(input.runId)?.commandMode !== 'lab')
  );
}

export function mobileEvents(store: Store, conversationId: string): AgentEvent[] {
  const rows = store.db
    .prepare(
      `SELECT id,conversation_id AS conversationId,run_id AS runId,type,data,created_at AS createdAt
    FROM events WHERE conversation_id=? AND type IN ('user.message','assistant.message','run.status')
    AND ${mobileEvent} ORDER BY id DESC LIMIT 80`,
    )
    .all(conversationId) as unknown as (Omit<AgentEvent, 'data'> & { data: string })[];
  return rows.reverse().map((row) => ({ ...row, data: JSON.parse(row.data) }));
}

export function mobileLastReply(store: Store, conversationId: string) {
  return (
    store.db
      .prepare(
        "SELECT id FROM events WHERE conversation_id=? AND type='assistant.message' AND " +
          mobileEvent +
          ' ORDER BY id DESC LIMIT 1',
      )
      .get(conversationId)?.id ?? null
  );
}

export function mobileWindow(store: Store, conversation: string, raw: unknown) {
  const { before, known } = windowQuery.parse(raw);
  const types = mobileMessage;
  const newest = Number(
    store.db
      .prepare(
        'SELECT id FROM events WHERE conversation_id=? AND ' + types + ' ORDER BY id DESC LIMIT 1',
      )
      .get(conversation)?.id || 0,
  );
  if (known !== undefined && known === newest && !before)
    return { cursor: newest, unchanged: true };
  const rows = store.db
    .prepare(
      "SELECT id,type,substr(json_extract(data,'$.text'),1,4097) AS txt,json_extract(data,'$.incomplete') AS incomplete FROM events WHERE conversation_id=? AND " +
        types +
        ' AND id<? ORDER BY id DESC LIMIT 25',
    )
    .all(conversation, before || Number.MAX_SAFE_INTEGER);
  const events = rows
    .slice(0, 24)
    .reverse()
    .map((row) => {
      const chars = Array.from(String(row.txt || ''));
      return {
        id: row.id,
        type: row.type,
        data: {
          text: chars.slice(0, 4096).join('') + (chars.length > 4096 ? ' …〔分段阅读〕' : ''),
          incomplete: !!row.incomplete,
          truncated: chars.length > 4096,
        },
      };
    });
  return { cursor: newest, events, before: rows.length > 24 ? events[0].id : 0 };
}

export function mobileRoutes(
  app: FastifyInstance,
  service: PersonalAgent,
  device: (req: any) => PairedDevice,
) {
  const store = service.store;
  function context(req: any, permissions: string[] = []) {
    const d = device(req);
    service.require(d, 'read');
    for (const p of permissions) service.require(d, p);
    const c = service.conversation(d, scope.parse(req.query).conversationId);
    return { d, c };
  }
  app.get('/v1/history', async (req) => {
    const { c } = context(req);
    return mobileWindow(store, c.id, req.query);
  });
  app.get('/v1/history/text', async (req) => {
    const { c } = context(req);
    const { id, offset } = z.object({ id: cursor, offset: cursor.default(0) }).parse(req.query);
    const row = store.db
      .prepare(
        "SELECT substr(json_extract(data,'$.text'),?,8193) AS txt FROM events WHERE conversation_id=? AND id=? AND " +
          mobileMessage,
      )
      .get(offset + 1, c.id, id);
    assert(row, 'NOT_FOUND', 'Message unavailable.', 404);
    const data = Array.from(String(row.txt || ''));
    return { text: data.slice(0, 8192).join(''), next: data.length > 8192 ? offset + 8192 : 0 };
  });
  app.get('/v1/pending', async (req) => {
    const { c } = context(req, ['approve']);
    const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.query);
    const pending = store.maybe<PendingInput>('input', id);
    assert(
      pending?.conversationId === c.id &&
        pending.status === 'pending' &&
        mobileInputVisible(store, pending),
      'SCOPE',
      'Refresh pending items.',
      409,
    );
    return intact({ inputs: [pending] });
  });
  app.get('/v1/progress', async (req) => {
    const { c, d } = context(req);
    const last = store.db
      .prepare(
        `SELECT id,(SELECT id FROM run_metadata WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1) AS latest
         FROM run_metadata WHERE conversation_id=? AND json_extract(data,'$.parentRunId') IS NULL
         AND json_extract(data,'$.commandMode') IS NOT 'lab' ORDER BY created_at DESC,rowid DESC LIMIT 1`,
      )
      .get(c.id, c.id);
    const run = last && store.runHeader(String(last.id));
    // Use the same primary plan and evidence projection as the transcript.
    // Expired checks remain pending even when the raw row says "done".
    const current = run && store.maybe<Board>('task-board', run.id);
    let board = current?.tasks.length ? current : undefined;
    if (!board && run) {
      for (const prior of previousPlans(store, c.id, run.id)) {
        if (store.runHeader(prior.id).commandMode !== 'lab') {
          board = prior;
          break;
        }
      }
    }
    const tasks = board
      ? reviewedTasks(service.runtime, c, store.runHeader(board.id), board).tasks
      : [];
    const available =
      run?.status === 'interrupted' &&
      d.scopes.includes('approve') &&
      last?.latest === run.id &&
      !store.maybe('deferred-response', run.id);
    const deferred = available
      ? outstanding(store, run)
          .filter(({ item }) => mobileInputVisible(store, item))
          .map(({ item }) => ({
            id: item.id,
            kind: item.kind,
            label: String(
              item.payload.reason || item.payload.question || item.payload.action || item.kind,
            ).slice(0, 240),
          }))
      : [];
    return intact({
      source: board?.id,
      revision: board?.revision,
      historical: !!board && board.id !== run?.id,
      runId: run?.id,
      status: run?.status,
      termination: run?.termination?.code,
      tasks: tasks.map((t) => ({
        title: t.title.slice(0, 220),
        status: t.status,
        recheck: t.status === 'done' && !!t.gap,
        checked:
          !t.gap && (t.autoReview?.state === 'verified' || t.verification?.status === 'checked'),
      })),
      deferred,
      canContinue:
        available && d.scopes.includes('message') && !c.remoteChatOnly && !c.remoteMemoryOnly,
    });
  });
  app.post('/v1/deferred', async (req) => {
    const { c } = context(req, ['approve', 'message']);
    const { runId } = z.object({ runId: z.string().min(1).max(128) }).parse(req.body);
    const run = store.maybeRunHeader(runId);
    assert(
      run && run.conversationId === c.id && run.commandMode !== 'lab',
      'SCOPE',
      'Unavailable on this device.',
      403,
    );
    return continueDeferred(service.runtime, c.id, req.body);
  });
}
