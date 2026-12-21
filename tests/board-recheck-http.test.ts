import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import type { Runtime } from '../server/core/runtime.js';
import { AppError } from '../server/foundation/errors.js';
import { conversationViewRoutes } from '../server/http/conversation-view.js';
import { messageRoutes } from '../server/http/message-routes.js';
import { Store } from '../server/storage/store.js';
import type { ConversationDetail, TaskBoardView } from '../src/types.js';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'amadeus-board-recheck-')));
  const directory = join(root, 'private'),
    project = join(root, 'workspace');
  const store = new Store(':memory:'),
    app = Fastify();
  t.after(async () => {
    await app.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(directory);
  await mkdir(project);
  const output = join(project, 'result.txt');
  await writeFile(output, 'local fixture contents');
  app.setErrorHandler((error, _request, reply) => {
    const code = error instanceof AppError ? error.status : error instanceof ZodError ? 400 : 500;
    reply.code(code).send({ error: String(error) });
  });
  const runtime = { store, directory, streams: new Map() } as unknown as Runtime;
  conversationViewRoutes(app, runtime);
  messageRoutes(app, runtime);
  const workspace = { id: 'project', name: 'Workspace', createdAt: 1, folders: [project] };
  store.put('project', workspace);
  const conversation = {
    id: 'chat',
    title: 'Local project',
    projectId: workspace.id,
    archived: false,
    permission: 'auto',
    continuousReview: true,
    parentId: null,
  };
  store.put('conversation', conversation);
  store.put('conversation', { ...conversation, id: 'other' });
  let now = 0;
  function add(id: string, options: { chat?: string; status?: string; parent?: string } = {}) {
    store.put('run', {
      id,
      conversationId: options.chat ?? conversation.id,
      parentRunId: options.parent ?? null,
      depth: options.parent ? 1 : 0,
      status: options.status ?? 'interrupted',
      createdAt: ++now,
      updatedAt: now,
      checkpoints: [],
    });
    store.put('task-board', {
      id,
      revision: 7,
      tasks: [
        {
          id: 'report',
          title: 'Produce report',
          acceptance: 'Check output',
          artifacts: ['@0/result.txt'],
          status: 'done',
          owner: id,
          dependsOn: [],
          evidence: [],
          note: '',
        },
      ],
    });
  }
  const base = '/api/conversations/chat';
  const check = (runId: string, revision = 7, automatic = false) =>
    app.inject({
      method: 'POST',
      url: base + '/recheck-board',
      payload: { runId, revision, automatic },
    });
  const view = async (cursor?: string) => {
    const response = await app.inject({
      url: base + (cursor ? '/task-boards?beforeRunId=' + encodeURIComponent(cursor) : ''),
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<ConversationDetail>();
  };
  return { add, check, view, workspace, conversation, store, output };
}

function unavailable(board: TaskBoardView) {
  assert.equal(board.tasks[0].status, 'done');
  assert.equal(board.tasks[0].autoReview?.state, 'unavailable');
  assert.ok(board.tasks[0].autoReview.checkedAt > 0);
  assert.ok(board.tasks[0].gap);
  assert.notEqual(board.tasks[0].verification?.status, 'checked');
  assert.doesNotMatch(JSON.stringify(board.tasks[0].autoReview), /local fixture contents/);
}

test('board recheck records missing scope without granting verification and deduplicates automatic checks', async (t) => {
  const { add, check, view, store, output, workspace } = await fixture(t);
  add('old');
  const before = (await view()).taskBoard!;
  assert.equal(before.canRecheck, true);
  assert.equal(before.tasks[0].autoReview, undefined);
  const first = await check('old', before.revision, true);
  assert.equal(first.statusCode, 200, first.body);
  const { board, changed } = first.json<{ board: TaskBoardView; changed: boolean }>();
  assert.equal(board.id, 'old');
  assert.equal(changed, true);
  unavailable(board);
  const repeated = await check('old', board.revision, true);
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.equal(repeated.json().changed, false);
  assert.deepEqual(repeated.json().board.tasks[0].autoReview, board.tasks[0].autoReview);
  const current = (await view()).taskBoard!;
  unavailable(current);
  assert.equal(current.revision, board.revision);
  assert.equal(await readFile(output, 'utf8'), 'local fixture contents');
  assert.equal(store.runHeader('old').status, 'interrupted');
  assert.equal(store.runMetadata('chat').length, 1);
  assert.equal(store.unknownEffects('chat').length, 0);
  const otherRoot = join(workspace.folders[0], 'replacement');
  await mkdir(otherRoot);
  store.put('project', { ...workspace, folders: [otherRoot] });
  assert.equal((await view()).taskBoard!.tasks[0].autoReview, undefined);
});

test('manual rechecks stay attached to the selected run on both history pages', async (t) => {
  const { add, check, view } = await fixture(t);
  add('old');
  add('next');
  let detail = await view();
  const old = detail.previousTaskBoards![0];
  assert.equal(old.id, 'old');
  assert.equal(old.canRecheck, true);
  const result = await check(old.id, old.revision);
  assert.equal(result.statusCode, 200, result.body);
  unavailable((await view()).previousTaskBoards![0]);
  for (const id of ['third', 'fourth', 'latest']) add(id);
  detail = await view();
  assert.equal(detail.taskBoard!.tasks[0].autoReview, undefined);
  assert.ok(detail.previousTaskBoards!.every((b) => !b.tasks[0].autoReview));
  assert.equal(detail.nextTaskBoardCursor, 'next');
  const page = await view('next');
  const archived = page.previousTaskBoards![0];
  assert.equal(archived.id, old.id);
  assert.equal(archived.canRecheck, true);
  // A newer turn may have changed the output. Do not advertise a stale check.
  assert.equal(archived.tasks[0].autoReview, undefined);
  const refreshed = await check(archived.id, archived.revision);
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const after = (await view('next')).previousTaskBoards![0];
  unavailable(after);
  assert.deepEqual(after.tasks[0].autoReview, refreshed.json().board.tasks[0].autoReview);
});

test('recheck rejects foreign, nested, stale and busy runs before inspecting or updating any board', async (t) => {
  const { add, check, view, store } = await fixture(t);
  add('foreign', { chat: 'other' });
  add('own');
  add('child', { parent: 'own' });
  const reject = async (id: string, revision = 7) => {
    const response = await check(id, revision);
    assert.ok([400, 403, 404, 409].includes(response.statusCode), response.body);
    assert.doesNotMatch(response.body, /local fixture contents/);
    const board = store.get<TaskBoardView>('task-board', id);
    assert.equal(board.revision, 7);
    assert.equal(board.tasks[0].autoReview, undefined);
    assert.equal(store.maybe('board-recheck', id), undefined);
  };
  await reject('foreign');
  await reject('child');
  await reject('own', 6);
  assert.equal((await check('own', 6, true)).statusCode, 409);
  add('busy', { status: 'running' });
  await reject('busy');
  await reject('own');
  const detail = await view();
  assert.equal(detail.taskBoard!.canRecheck, false);
  assert.equal(detail.previousTaskBoards![0].canRecheck, false);
});

test('recheck cannot resolve unknown operations or bypass pending messages and disabled project access', async (t) => {
  const { add, check, view, store, workspace, conversation } = await fixture(t);
  add('own');
  const rejected = async () => {
    const response = await check('own');
    assert.ok([400, 403, 409].includes(response.statusCode), response.body);
    assert.equal(store.get<TaskBoardView>('task-board', 'own').tasks[0].autoReview, undefined);
    assert.equal(store.maybe('board-recheck', 'own'), undefined);
  };
  const effectId = store.beginEffect('own', 'write_file', { path: '@0/result.txt' });
  await rejected();
  assert.deepEqual(
    store.unknownEffects('chat').map((r) => r.id),
    [effectId],
  );
  store.endEffect(effectId, 'resolved');
  store.put('user-inbox', { id: '1', runId: 'own', conversationId: 'chat', state: 'pending' });
  await rejected();
  store.remove('user-inbox', '1');
  store.put('input', {
    id: 'approval',
    runId: 'own',
    conversationId: 'chat',
    kind: 'approval',
    payload: {},
    status: 'pending',
    answer: null,
    createdAt: 1,
  });
  await rejected();
  assert.deepEqual(
    store.pendingInputs().map((i) => i.id),
    ['approval'],
  );
  store.remove('input', 'approval');
  for (const change of [
    { remoteChatOnly: true },
    { archived: true },
    { projectId: null },
    { allowedTools: ['list_files'] },
  ]) {
    store.put('conversation', { ...conversation, ...change });
    await rejected();
  }
  store.put('conversation', conversation);
  store.put('project', { ...workspace, removedAt: 10 });
  await rejected();
  assert.equal((await view()).taskBoard!.canRecheck, false);
});
