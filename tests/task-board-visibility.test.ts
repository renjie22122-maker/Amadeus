import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Runtime } from '../server/core/runtime.js';
import { conversationViewRoutes } from '../server/http/conversation-view.js';
import { Store } from '../server/storage/store.js';
import { TaskBoard } from '../server/services/task-board.js';
import type { ConversationDetail } from '../src/types.js';
import { TaskBoardPanel } from '../src/components/TaskBoardPanel.js';
import { TaskProgress } from '../src/components/TaskProgress.js';

function fixture(t: TestContext) {
  const app = Fastify(),
    store = new Store(':memory:');
  t.after(async () => {
    await app.close();
    store.close();
  });
  conversationViewRoutes(app, { store, streams: new Map() } as unknown as Runtime);
  for (const id of ['chat', 'other'])
    store.put('conversation', { id, title: id, projectId: null, permission: 'ask' });
  let at = 0;
  const run = (
    id: string,
    status = 'interrupted',
    conversationId = 'chat',
    parentRunId: string | null = null,
  ) =>
    store.put('run', {
      id,
      conversationId,
      parentRunId,
      status,
      depth: parentRunId ? 1 : 0,
      checkpoints: [],
      createdAt: ++at,
      updatedAt: at,
      termination:
        status === 'interrupted'
          ? { code: 'PLAN_INCOMPLETE', recoverable: true, category: 'plan' }
          : undefined,
    });
  const task = (id: string, status = 'pending') => ({
    id,
    title: id,
    status,
    dependsOn: [],
    acceptance: 'Check the result',
    owner: null,
    note: '',
    evidence: [],
    readPaths: ['private-contract-path'],
  });
  const view = async (query = '') => {
    const response = await app.inject({ url: '/api/conversations/chat' + query });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<ConversationDetail>();
  };
  return { store, run, task, view };
}

const panel = (detail: ConversationDetail) =>
  renderToStaticMarkup(
    createElement(TaskBoardPanel, {
      detail,
      language: 'zh',
      onContinue: async () => assert.fail('viewing a plan must not execute it'),
    }),
  );
const progress = (detail: ConversationDetail) =>
  renderToStaticMarkup(
    createElement(TaskProgress, {
      detail,
      run: detail.runs?.at(-1),
      zh: true,
      onInspect: () => {},
    }),
  );

test('a board survives a later boardless turn and event pagination without becoming the active plan', async (t) => {
  const { store, run, task, view } = fixture(t);
  run('first');
  store.put('task-board', {
    id: 'first',
    revision: 4,
    tasks: [
      task('done', 'done'),
      { ...task('review', 'done'), requireIndependent: true },
      { ...task('dependent', 'done'), dependsOn: ['review'], priority: 10 },
      { ...task('external', 'blocked'), note: 'Waiting for access' },
    ],
  });
  run('foreign', 'interrupted', 'other');
  store.put('task-board', { id: 'foreign', revision: 10, tasks: [task('secret')] });
  run('second', 'completed');
  const detail = await view('?after=25&inputFrom=4');
  assert.equal(detail.taskBoard?.id, 'second');
  assert.deepEqual(detail.taskBoard?.tasks, []);
  assert.deepEqual(
    detail.previousTaskBoards?.map((b) => b.id),
    ['first'],
  );
  assert.equal(detail.previousTaskBoards?.[0].revision, 4);
  assert.equal(detail.previousTaskBoards?.[0].tasks[1].gap, 'independent-required');
  assert.equal(detail.previousTaskBoards?.[0].tasks[2].gap, 'dependency');
  assert.doesNotMatch(JSON.stringify(detail.previousTaskBoards), /private-contract-path/);
  const html = panel(detail);
  assert.match(html, /<details/);
  assert.match(html, /此前未完成计划/);
  assert.match(html, /第 1 轮/);
  assert.match(html, /已完成 1\/4/);
  assert.match(html, /剩余 3/);
  assert.match(html, /受阻 1/);
  assert.match(html, /Waiting for access/);
  assert.match(html, /待独立复核/);
  assert.match(html, /优先核对 · review/);
  assert.match(html, /接续此计划/);
  assert.doesNotMatch(html, /id="plan-task-review"|secret/);
  assert.match(progress(detail), /第 1 轮 · 此前未完成计划/);
  assert.match(html, /data-primary-board="first"/);
  assert.match(html, /data-task-id="review"/);
  const selected = await view('?runId=first');
  assert.equal(selected.taskBoard?.id, 'first');
  assert.deepEqual(selected.previousTaskBoards, []);
  assert.doesNotMatch(panel(selected), /接续此计划/);
});

test('only the active board owns task anchors and the server controls the continuation action', async (t) => {
  const { store, run, task, view } = fixture(t);
  for (const id of ['old', 'latest']) {
    run(id);
    store.put('task-board', { id, revision: 2, tasks: [task('same', 'running')] });
  }
  const detail = await view();
  assert.equal(detail.previousTaskBoards?.[0].id, 'old');
  const html = panel(detail);
  assert.equal(html.match(/id="plan-task-same"/g)?.length, 1);
  assert.equal(html.match(/class="team-panel task-board"/g)?.length, 1);
  assert.equal(html.match(/class="task-board-row"/g)?.length, 1);
  assert.match(html, /task-board-picker/);
  assert.match(html, /已暂停/);
  assert.match(progress(detail), /已暂停 1/);
  assert.doesNotMatch(progress(detail), /此前未完成计划/);
  detail.previousTaskBoards![0].canContinue = false;
  detail.taskBoard!.canContinue = true;
  assert.equal(panel(detail).match(/接续此计划/g)?.length, 1);
  detail.runs!.at(-1)!.status = 'running';
  assert.doesNotMatch(panel(detail), /接续此计划/);
  detail.previousTaskBoards![0].canContinue = true;
  assert.doesNotMatch(panel(detail), /接续此计划/);
});

test('two unfinished plans show only the latest checklist and separate review from work not started', async (t) => {
  const { run, store, task, view } = fixture(t);
  run('first');
  store.put('task-board', {
    id: 'first',
    revision: 8,
    tasks: [{ ...task('old'), note: 'old-note-hidden' }],
  });
  run('recent');
  store.put('task-board', {
    id: 'recent',
    revision: 2,
    tasks: ['a', 'b', 'c', 'd'].map((id) => ({ ...task(id, 'done'), artifacts: [id + '.txt'] })),
  });
  run('question', 'completed');
  const detail = await view();
  const html = panel(detail);
  assert.equal(html.match(/class="team-panel task-board"/g)?.length, 1);
  assert.equal(html.match(/class="task-board-row"/g)?.length, 4);
  assert.equal(html.match(/接续此计划/g)?.length, 1);
  assert.match(html, /全部 4 项待复核/);
  assert.match(progress(detail), /全部 4 项待复核/);
  assert.doesNotMatch(html, /已完成 0\/4|old-note-hidden/);
  assert.match(html, /value="first"/);
});

test('history is bounded and skips completed, superseded and unrelated plans', async (t) => {
  const { run, store, task, view } = fixture(t);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
    run(id);
    store.put('task-board', { id, revision: 1, tasks: [task('one')] });
  }
  run('success', 'completed');
  store.put('task-board', { id: 'success', revision: 2, tasks: [task('one', 'done')] });
  store.put('board-continuation', { id: 'success', sourceRunId: 'e', revision: 1 });
  store.put('board-successor', { id: 'e', runId: 'success' });
  run('unrelated', 'completed', 'other');
  store.put('board-continuation', { id: 'unrelated', sourceRunId: 'f', revision: 1 });
  store.put('board-successor', { id: 'f', runId: 'unrelated' });
  run('latest', 'completed');
  assert.deepEqual(
    (await view()).previousTaskBoards?.map((b) => b.id),
    ['f', 'd', 'c'],
  );
});

test('continued work separates prior reported progress from checks still outstanding now', async (t) => {
  const { run, store, task, view } = fixture(t);
  run('first');
  store.put('task-board', { id: 'first', revision: 4, tasks: [task('a', 'done'), task('b')] });
  run('second', 'running');
  store.put('task-board', {
    id: 'second',
    revision: 5,
    tasks: [{ ...task('a', 'done'), artifacts: ['result.txt'] }, task('b')],
  });
  store.put('board-continuation', {
    id: 'second',
    sourceRunId: 'first',
    revision: 4,
    reportedDone: 1,
  });
  store.put('board-successor', { id: 'first', runId: 'second' });
  const detail = await view();
  assert.deepEqual(detail.previousTaskBoards, []);
  assert.match(panel(detail), /接续自第 1 轮 · 此前已提交 1 项/);
  assert.match(panel(detail), /剩余 2/);
  assert.match(progress(detail), /待复核 1/);
});

test('board membership follows the indexed team tree without reading unrelated runs', (t) => {
  const { run, store, task } = fixture(t);
  run('root');
  run('child', 'interrupted', 'other', 'root');
  run('grandchild', 'failed', 'other', 'child');
  run('unrelated', 'completed', 'other');
  store.put('task-board', {
    id: 'root',
    revision: 1,
    tasks: [{ ...task('work'), owner: 'child' }],
  });
  store.runMetadata = () => assert.fail('global scan');
  const members = new TaskBoard(store).members(store.runHeader('child'));
  assert.deepEqual(
    members.map((m) => m.runId),
    ['root', 'child', 'grandchild'],
  );
  assert.deepEqual(members[1].tasks, ['work']);
});
