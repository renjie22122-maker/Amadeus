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
export function mobileWindow(store: Store, conversation: string, raw: unknown) {
  const { before, known } = windowQuery.parse(raw);
  const types = "type IN ('user.message','assistant.message')";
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
        "SELECT substr(json_extract(data,'$.text'),?,8193) AS txt FROM events WHERE conversation_id=? AND id=? AND type IN ('user.message','assistant.message')",
      )
      .get(offset + 1, c.id, id);
    assert(row, 'NOT_FOUND', 'Message unavailable.', 404);
    const data = Array.from(String(row.txt || ''));
    return { text: data.slice(0, 8192).join(''), next: data.length > 8192 ? offset + 8192 : 0 };
  });
  app.get('/v1/pending', async (req) => {
    const { c } = context(req, ['approve']);
    const { id } = z.object({ id: z.string().min(1).max(128) }).parse(req.query);
    const pending = store.maybe<import('../../shared/types.js').PendingInput>('input', id);
    assert(
      pending?.conversationId === c.id && pending.status === 'pending',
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
        "SELECT id FROM run_metadata WHERE conversation_id=? AND json_extract(data,'$.parentRunId') IS NULL ORDER BY created_at DESC,rowid DESC LIMIT 1",
      )
      .get(c.id);
    const run = last && store.runHeader(String(last.id));
    // Use the same primary plan and evidence projection as the transcript.
    // Expired checks remain pending even when the raw row says "done".
    const current = run && store.maybe<Board>('task-board', run.id);
    const board = current?.tasks.length
      ? current
      : run
        ? previousPlans(store, c.id, run.id).next().value
        : undefined;
    const tasks = board
      ? reviewedTasks(service.runtime, c, store.runHeader(board.id), board).tasks
      : [];
    const available =
      run?.status === 'interrupted' &&
      d.scopes.includes('approve') &&
      !store.maybe('deferred-response', run.id);
    const deferred = available
      ? outstanding(store, run).map(({ item }) => ({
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
    return continueDeferred(service.runtime, c.id, req.body);
  });
}
