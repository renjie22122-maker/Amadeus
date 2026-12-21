import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import type { Runtime } from '../server/core/runtime.js';
import { AppError } from '../server/foundation/errors.js';
import { conversationViewRoutes } from '../server/http/conversation-view.js';
import { Store } from '../server/storage/store.js';

interface Page {
  previousTaskBoards: { id: string; canContinue: boolean; tasks: { gap?: string }[] }[];
  nextTaskBoardCursor: string | null;
}

function fixture(t: TestContext) {
  const app = Fastify();
  const store = new Store(':memory:');
  t.after(async () => {
    await app.close();
    store.close();
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ code: error.code });
    return reply.code(500).send({ code: String(error) });
  });
  conversationViewRoutes(app, { store, streams: new Map() } as unknown as Runtime);
  for (const id of ['chat', 'other'])
    store.put('conversation', { id, title: id, projectId: null, permission: 'ask' });
  const add = (
    id: string,
    options: {
      chat?: string;
      at?: number;
      parent?: string;
      status?: string;
      source?: string;
      task?: 'pending' | 'none' | 'done' | 'unchecked';
    } = {},
  ) => {
    const {
      chat = 'chat',
      at = 1,
      parent,
      status = 'interrupted',
      source,
      task = 'pending',
    } = options;
    store.put('run', {
      id,
      conversationId: chat,
      depth: parent ? 1 : 0,
      parentRunId: parent || null,
      status,
      createdAt: at,
      updatedAt: at,
      checkpoints: [],
    });
    if (task !== 'none')
      store.put('task-board', {
        id,
        revision: 1,
        tasks: [
          {
            id: 'step',
            title: id,
            acceptance: 'Check result',
            dependsOn: [],
            note: '',
            readPaths: ['not-for-projection'],
            owner: null,
            evidence: [],
            status: task === 'pending' ? 'pending' : 'done',
            requireIndependent: task === 'unchecked',
          },
        ],
      });
    if (source) {
      store.put('board-continuation', {
        id,
        sourceRunId: source,
        conversationId: chat,
        revision: 1,
      });
      store.put('board-successor', { id: source, runId: id });
    }
  };
  const root = '/api/conversations/chat';
  const get = async (cursor?: string) => {
    const url = cursor ? root + '/task-boards?beforeRunId=' + encodeURIComponent(cursor) : root;
    const response = await app.inject({ url });
    assert.equal(response.statusCode, 200, response.body);
    const page = response.json<Page>();
    if (cursor) {
      assert.deepEqual(Object.keys(page).sort(), ['nextTaskBoardCursor', 'previousTaskBoards']);
      assert.doesNotMatch(response.body, /not-for-projection/);
    }
    return { ...page, ids: page.previousTaskBoards.map((board) => board.id) };
  };
  return { add, app, store, root, get };
}

test('unfinished boards page across timestamp ties, inserts and newly continued source cursors', async (t) => {
  const { add, get } = fixture(t);
  for (let i = 1; i <= 9; i++) add('r' + i, { at: i <= 5 ? 1 : 2 });
  add('latest', { at: 2, task: 'none', status: 'completed' });
  const first = await get();
  assert.deepEqual(first.ids, ['r9', 'r8', 'r7']);
  assert.equal(first.nextTaskBoardCursor, 'r7');
  add('new', { source: 'r7', at: 3 });
  const second = await get(first.nextTaskBoardCursor);
  assert.deepEqual(second.ids, ['r6', 'r5', 'r4']);
  assert.equal(second.nextTaskBoardCursor, 'r4');
  const third = await get(second.nextTaskBoardCursor);
  assert.deepEqual(third.ids, ['r3', 'r2', 'r1']);
  assert.equal(third.nextTaskBoardCursor, null);
  assert.deepEqual((await get('r1')).ids, []);
});

test('lookahead skips complete boards and earlier links in both finished and unfinished chains', async (t) => {
  const { add, get } = fixture(t);
  add('first');
  add('replacement', { source: 'first' });
  add('final', { source: 'replacement', status: 'completed', task: 'done' });
  add('source');
  add('middle', { source: 'source' });
  add('needs-check', { source: 'middle', task: 'unchecked' });
  add('other-child', { parent: 'source' });
  add('newer');
  add('no-task', { task: 'none' });
  add('failed', { status: 'failed' });
  add('current', { status: 'running' });
  const page = await get();
  assert.deepEqual(page.ids, ['failed', 'newer', 'needs-check']);
  assert.equal(page.previousTaskBoards[2].tasks[0].gap, 'independent-required');
  assert.equal(page.nextTaskBoardCursor, null);
});

test('board cursors reject unrelated runs, children, unfinished runs and malformed input', async (t) => {
  const { add, app, root } = fixture(t);
  add('foreign', { chat: 'other' });
  add('old');
  add('child', { parent: 'old' });
  add('no-board', { task: 'none' });
  add('current', { status: 'running' });
  for (const cursor of [
    '',
    'foreign',
    'child',
    'no-board',
    'current',
    'unknown',
    'x'.repeat(129),
    'old&beforeRunId=old',
    undefined,
  ]) {
    const response = await app.inject({
      url: root + '/task-boards' + (cursor === undefined ? '' : '?beforeRunId=' + cursor),
    });
    assert.equal(response.statusCode, 400, response.body);
    assert.deepEqual(response.json(), { code: 'TASK_BOARD_CURSOR' });
  }
  const snapshot = await app.inject({ url: root + '?runId=old' });
  assert.equal(snapshot.statusCode, 200);
  assert.deepEqual(snapshot.json().previousTaskBoards, []);
  assert.equal(snapshot.json().nextTaskBoardCursor, null);
});

test('later pages are read-only, bounded and independent of checkpoints and full conversation responses', async (t) => {
  const { add, get, store } = fixture(t);
  add('beyond-lookahead');
  for (let i = 1; i <= 4; i++) add('r' + i);
  add('foreign', { chat: 'other' });
  add('cursor');
  add('newer');
  store.db.exec(`
    UPDATE records SET data='do not deserialize' WHERE kind='task-board' AND id IN ('beyond-lookahead','foreign','newer');
    UPDATE run_checkpoints SET data='do not deserialize';
  `);
  store.runMetadata = () => assert.fail('history endpoint should not hydrate entire run history');
  store.events = () => assert.fail('history endpoint should not fetch all events');
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get()!.n;
  const before = changes();
  const page = await get('cursor');
  assert.deepEqual(page.ids, ['r4', 'r3', 'r2']);
  assert.ok(page.previousTaskBoards.every((board) => board.canContinue));
  assert.equal(page.nextTaskBoardCursor, 'r2');
  assert.equal(changes(), before);
});
