import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  observePlan,
  recheckBoard,
  reviewedTasks,
  reviewPeers,
} from '../server/core/board-review.js';
import { recordInput } from '../server/core/message-inbox.js';
import { inheritBoard } from '../server/core/board-continuation.js';
import type { Runtime } from '../server/core/runtime.js';
import type { ModelRequest } from '../server/providers/protocol.js';
import { ReviewFiles, scanBoard } from '../server/services/board-recheck.js';
import { inspectScheduledPlan, pinScheduledPlan } from '../server/services/scheduled-plan.js';
import { FileScope } from '../server/services/paths.js';
import { TaskBoard, type Board } from '../server/services/task-board.js';
import { observeTasks, stamp, Verification } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';
import { parseReview } from '../server/core/board-model-review.js';
import type { Conversation, Run } from '../shared/types.js';

async function fixture(t: TestContext, requirements = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'amadeus-review-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  const directory = join(temp, 'runtime');
  const project = join(temp, 'project');
  await mkdir(directory);
  await mkdir(project);
  const input = join(project, 'input.txt');
  const output = join(project, 'report.txt');
  await writeFile(input, 'source');
  await writeFile(output, 'draft');
  const files = new FileScope([project]);
  const chat = {
    id: 'chat',
    projectId: 'project',
    profileId: 'mock',
    permission: 'auto',
  } as Conversation;
  store.put('project', { id: chat.projectId!, folders: [project] });
  store.put('conversation', chat);
  const requests: ModelRequest[] = [];
  const runtime = {
    store,
    directory,
    config: {
      profile: () => ({ id: 'mock', model: 'fixture', efforts: ['none'], maxOutputTokens: 3000 }),
    },
    reviewBoard: async (_chat: string, request: ModelRequest, validate: () => void) => {
      validate();
      requests.push(request);
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            items: [{ index: 0, verdict: 'supported', reason: 'The excerpt contains a draft.' }],
          }),
        },
      };
    },
  } as unknown as Runtime;
  const boards = new TaskBoard(store);
  function start(id: string, createdAt: number) {
    const run = {
      id,
      createdAt,
      conversationId: chat.id,
      status: 'interrupted',
      parentRunId: null,
      depth: 0,
    } as Run;
    store.put('run', run);
    boards.create(
      run,
      [
        {
          id: 'task-' + id,
          title: 'Build report',
          acceptance: 'A report covers the source',
          dependsOn: [],
          readPaths: ['@0/input.txt'],
          artifacts: ['@0/report.txt'],
          ...requirements,
        },
      ],
      0,
    );
    return run;
  }
  const source = start('source', 1);
  async function complete(run: Run, tool: 'run_command' | 'read_file') {
    const board = boards.get(run);
    const [task] = board.tasks;
    const [target] = await observeTasks(
      files,
      board.tasks,
      tool === 'read_file' ? task.artifacts![0] : undefined,
    );
    const { paths, ...observed } = target;
    const event = store.event(chat.id, run.id, 'tool.completed', {
      name: tool,
      outcome: { status: 'succeeded', code: 'OK' },
      output:
        tool === 'run_command'
          ? JSON.stringify({ code: 0, timedOut: false, stdout: 'passed' })
          : await files.read(task.artifacts![0]),
      verification: {
        passed: true,
        tasks: [{ ...observed, revision: board.revision, after: await stamp(files, paths) }],
      },
    });
    const updated = boards.update(run, task.id, board.revision, 'done', [event.id], 'reported');
    if (tool === 'read_file')
      await new Verification(store).record(run, files, task.id, updated.revision, event.id);
    return event.id;
  }
  const original = () => boards.get(source);
  const scan = async () =>
    (
      await scanBoard(
        store,
        chat,
        source,
        original(),
        new ReviewFiles([project], directory),
        new AbortController().signal,
      )
    ).report.findings[0].review;
  const review = async (enabled?: boolean) => {
    const request = { runId: source.id, revision: original().revision };
    if (enabled === undefined) await recheckBoard(runtime, chat.id, request);
    else await recheckBoard(runtime, chat.id, { ...request, enabled }, true);
    return reviewedTasks(runtime, chat, source, original());
  };
  function unchanged(board: Board) {
    assert.deepEqual(original(), board);
    assert.equal(store.runHeader(source.id).status, 'interrupted');
    assert.equal(store.eventsForRun(source.id, ['tool.started', 'input.requested']).length, 0);
    assert.deepEqual(store.unknownEffects(chat.id), []);
  }
  return {
    store,
    chat,
    runtime,
    files,
    source,
    input,
    output,
    requests,
    start,
    complete,
    original,
    scan,
    review,
    unchanged,
  };
}

test('scheduled inspection merges exact local observations only while artifact inputs still match', async (t) => {
  const f = await fixture(t);
  const evidence = await f.complete(f.source, 'run_command');
  const original = f.original();
  const task = f.store.put('scheduled-work', {
    id: 'schedule',
    prompt: 'Inspect',
    runId: 'wake',
    conversationId: f.chat.id,
    runConversationId: f.chat.id,
    planSourceRunId: f.source.id,
    dueAt: 0,
    enabled: true,
    status: 'running',
  });
  pinScheduledPlan(f.store, task, task.runId, f.chat.id);
  const wake = f.store.put('run', {
    ...f.source,
    id: task.runId,
    scheduledTaskId: task.id,
    status: 'running',
    createdAt: 20,
  } as Run);
  const files = new FileScope(f.files.roots, f.runtime.directory);
  const inspect = () =>
    inspectScheduledPlan(f.store, wake, files, new AbortController().signal, original.tasks[0].id);
  const matched = await inspect();
  assert.equal(matched?.satisfied, 1);
  assert.deepEqual(matched?.board.tasks[0].evidence, [evidence]);
  await writeFile(f.input, 'new input');
  const changed = await inspect();
  assert.equal(changed?.satisfied, 0);
  assert.equal(changed?.board.tasks[0].artifactCheck, 'changed');
  f.store.put('conversation', { ...f.chat, allowedTools: ['inspect_plan'] });
  assert.equal(await inspect(), undefined);
  assert.equal(f.requests.length, 0);
  f.unchanged(original);
});

test('recheck projects a stable command observation and detects dependency, artifact and removal changes', async (t) => {
  const f = await fixture(t);
  const id = await f.complete(f.source, 'run_command');
  const before = f.original();
  assert.equal(before.tasks[0].verification, undefined);
  const finding = await f.scan();
  assert.equal(finding.state, 'verified');
  assert.deepEqual(finding.evidence, [id]);
  assert.equal((await f.review()).tasks[0].gap, undefined);
  await writeFile(f.input, 'updated source');
  const changed = await f.scan();
  assert.equal(changed.state, 'changed');
  assert.equal(changed.matched, 1);
  await writeFile(f.input, 'source');
  await writeFile(f.output, 'modified');
  const edited = (await f.review()).tasks[0];
  assert.equal(edited.autoReview?.state, 'changed');
  assert.ok(edited.gap);
  await rm(f.output);
  const missing = (await f.review()).tasks[0];
  assert.equal(missing.autoReview?.state, 'missing');
  assert.ok(missing.gap);
  assert.equal(f.requests.length, 0);
  f.unchanged(before);
});

test('a verified later equivalent task can close a historical gap in the projection only', async (t) => {
  const f = await fixture(t);
  const before = f.original();
  assert.equal((await f.scan()).state, 'candidate');
  const later = f.start('later', 2);
  const id = await f.complete(later, 'read_file');
  const finding = await f.scan();
  assert.equal(finding.state, 'verified');
  assert.equal(finding.laterRunId, later.id);
  assert.deepEqual(finding.evidence, [id]);
  const [task] = (await f.review()).tasks;
  assert.equal(task.status, 'done');
  assert.equal(task.gap, undefined);
  assert.equal(before.tasks[0].status, 'pending');
  f.unchanged(before);
});

test('a separately verified deliverable supplies only file evidence under the original current graph', async (t) => {
  const f = await fixture(t);
  const originalCommand = await f.complete(f.source, 'run_command');
  const board = f.original();
  const [task] = board.tasks;
  task.dependsOn = ['upstream'];
  task.requires = ['validated-source'];
  task.provides = ['report'];
  const upstream = {
    ...task,
    id: 'upstream',
    title: 'Input',
    dependsOn: [],
    requires: [],
    provides: ['validated-source'],
    artifacts: ['@0/input.txt'],
    readPaths: [],
  };
  const version = await stamp(f.files, upstream.artifacts);
  const inputCheck = f.store.event(f.chat.id, f.source.id, 'tool.completed', {
    name: 'read_file',
    outcome: { status: 'succeeded', code: 'OK' },
    output: 'source',
    verification: {
      passed: true,
      tasks: [
        {
          taskId: upstream.id,
          revision: board.revision,
          before: version,
          after: version,
          checkedPaths: upstream.artifacts,
        },
      ],
    },
  });
  upstream.evidence = [inputCheck.id];
  board.tasks.push(upstream);
  f.store.put('task-board', board);
  await new Verification(f.store).record(
    f.source,
    f.files,
    upstream.id,
    board.revision,
    inputCheck.id,
  );
  await writeFile(f.output, 'revised report');
  const later = f.start('later', 2);
  const boards = new TaskBoard(f.store);
  const standalone = boards.get(later);
  standalone.tasks[0].id = task.id;
  f.store.put('task-board', standalone);
  const command = await f.complete(later, 'run_command');
  const completed = boards.get(later);
  const observed = f.store.eventsForRun(later.id, ['tool.completed'])[0].data.verification;
  observed.tasks[0].checkedPaths = task.artifacts;
  const read = f.store.event(f.chat.id, later.id, 'tool.completed', {
    name: 'read_file',
    outcome: { status: 'succeeded', code: 'OK' },
    output: 'revised report',
    verification: observed,
  });
  completed.tasks[0].evidence.push(read.id);
  f.store.put('task-board', completed);
  assert.equal((await f.scan()).state, 'changed', 'an unchecked later command is insufficient');
  await new Verification(f.store).record(later, f.files, task.id, completed.revision, command);
  const finding = await f.scan();
  assert.equal(finding.state, 'verified');
  assert.equal(finding.laterRunId, later.id);
  assert.deepEqual(new Set(finding.evidence), new Set([originalCommand, command, read.id]));
  const original = f.original();
  assert.equal((await f.review()).tasks[0].gap, undefined);
  f.unchanged(original);
  const amendment = boards.get(later);
  amendment.tasks[0].acceptance = 'Only a summary';
  f.store.put('task-board', amendment);
  assert.equal((await f.scan()).state, 'changed');
  amendment.tasks[0].acceptance = task.acceptance;
  f.store.put('task-board', amendment);
  original.tasks[1].verification!.status = 'stale';
  f.store.put('task-board', original);
  assert.equal((await f.scan()).state, 'review-required');
});

test('a pending explicit resume keeps the prior goal change through artifact observation', async (t) => {
  const f = await fixture(t);
  const boards = new TaskBoard(f.store);
  await f.complete(f.source, 'run_command');
  const part = (id: string) => ({
    id,
    title: id,
    acceptance: 'Deliver ' + id,
    dependsOn: ['task-source'],
  });
  boards.extend(f.source, [part('obsolete')], f.original().revision);
  const text = 'Replace the spreadsheet with an interactive chart. Keep the source report.';
  const change = recordInput(f.store, f.source, text, true, { origin: 'user' });
  const input = f.store.get<{ id: string }>('user-inbox', String(change));
  f.store.put('user-inbox', { ...input, state: 'delivered', deliveredRunId: f.source.id });
  const original = boards.extend(f.source, [part('chart')], f.original().revision);
  f.source.termination = { code: 'PLAN_INCOMPLETE', category: 'plan', recoverable: true };
  f.store.put('run', f.source);
  const run = {
    ...f.source,
    id: 'resume',
    createdAt: 3,
    status: 'running' as const,
    termination: undefined,
  };
  f.store.put('run', run);
  const options = {
    origin: 'resume' as const,
    boardSource: { runId: f.source.id, latestRunId: f.source.id, revision: original.revision },
  };
  // Runtime.start copies the board before recording the resume input. The first
  // observation happens before the model receives that pending input.
  inheritBoard(f.store, f.chat, run, f.source, 'Continue this board', options);
  recordInput(f.store, run, 'Continue this board', false, options);
  const prompt = () => f.store.get<{ content: string }>('runtime-inbox', 'plan:' + run.id).content;
  assert.ok(prompt().includes(text));
  await observePlan(f.runtime, run, new AbortController().signal, true);
  const advice = prompt();
  assert.match(advice, /Observations:/);
  assert.ok(advice.includes(text));
  assert.ok(advice.includes('"userEventId":' + change));
  assert.match(advice, /"added":\["chart"\]/);
  assert.match(advice, /"priorOutsideNewDependencies":\["obsolete"\]/);
  assert.match(advice, /no new permission/);
  assert.equal(f.store.hasPendingInbox('user-inbox', run.id), true);
  const current = boards.get(run);
  assert.equal(current.tasks[0].verification?.status, 'checked');
  assert.deepEqual(
    current.tasks.slice(1).map((task) => task.status),
    ['pending', 'pending'],
  );
  assert.equal(f.store.eventsForRun(run.id, ['tool.started', 'input.requested']).length, 0);
  f.unchanged(original);
});

test('resuming rechecks the current snapshot and creates only new host observations', async (t) => {
  for (const changed of [false, true]) {
    const f = await fixture(t);
    const oldId = await f.complete(f.source, 'run_command');
    const before = f.original();
    assert.equal((await f.review()).tasks[0].gap, undefined);
    const run = { ...f.source, id: 'next', createdAt: 3, status: 'running' as const };
    f.store.put('run', run);
    inheritBoard(f.store, f.chat, run, f.source, '继续', {});
    if (changed) await writeFile(f.output, 'newer version');
    const signal = new AbortController().signal;
    await observePlan(f.runtime, run, signal, true);
    await observePlan(f.runtime, run, signal, true);
    const [task] = new TaskBoard(f.store).get(run).tasks;
    assert.equal(task.verification?.status, changed ? undefined : 'checked');
    assert.equal(f.store.eventsForRun(run.id, ['plan.observed']).length, changed ? 0 : 1);
    assert.equal(task.evidence.includes(oldId), false);
    if (!changed) {
      assert.equal(task.verification?.checkedBy, run.id);
      assert.equal(task.verification?.independent, false);
      await writeFile(f.input, 'new input');
      const latest = await new Verification(f.store).refresh(
        run,
        new FileScope([join(f.output, '..')]),
      );
      assert.equal(latest.tasks[0].verification?.status, 'stale');
    }
    assert.equal(
      f.store.eventsForRun(run.id, ['tool.started', 'tool.completed', 'input.requested']).length,
      0,
    );
    f.unchanged(before);
  }
});
test('continuous mode can bind a genuine successful observation without a tool replay', async (t) => {
  const f = await fixture(t);
  await f.complete(f.source, 'run_command');
  const run = { ...f.source, status: 'running' as const };
  f.store.put('run', run);
  const check = () => observePlan(f.runtime, run, new AbortController().signal, false);
  await check();
  assert.equal(f.original().tasks[0].verification, undefined);
  f.store.put('conversation', { ...f.chat, continuousReview: true });
  await check();
  assert.equal(f.original().tasks[0].verification?.status, 'checked');
  assert.equal(f.store.eventsForRun(run.id, ['tool.completed']).length, 1);
  assert.equal(f.store.eventsForRun(run.id, ['plan.observed']).length, 1);
  f.store.put('run', { ...run, status: 'interrupted' });
  const again = await f.scan();
  assert.equal(again.state, 'verified');
  assert.deepEqual(again.evidence, [f.original().tasks[0].verification!.eventId]);
});

test('a large file is fully scanned but a sample alone cannot close a gap', async (t) => {
  const f = await fixture(t, { artifacts: ['@0/report.txt', '@0/large.txt'] });
  await writeFile(join(f.output, '..', 'large.txt'), 'PRIVATE_LARGE'.repeat(320000));
  const [row] = (await f.review(true)).tasks;
  assert.equal(row.autoReview?.state, 'candidate');
  assert.equal(row.autoReview?.recheck?.segmented, 1);
  assert.equal(row.autoReview?.recheck?.files, 2);
  assert.ok(row.gap);
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /PRIVATE_LARGE/);
});
test('protected credentials and outside-project files are excluded before review', async (t) => {
  for (const path of ['@0/.env', '@0/credentials.json', '@0/../outside.txt']) {
    const f = await fixture(t, { artifacts: [path] });
    await writeFile(join(f.output, '..', path.slice(3)), 'secret');
    const [row] = (await f.review(true)).tasks;
    assert.equal(row.autoReview?.state, 'unavailable');
    assert.ok(row.gap);
    assert.equal(f.requests.length, 0);
  }
});
test('independent or semantic requirements survive a matching source check', async (t) => {
  for (const requirement of [{ requireIndependent: true }, { requireSemantic: true }]) {
    const f = await fixture(t, requirement);
    await f.complete(f.source, 'run_command');
    const before = f.original();
    assert.equal((await f.scan()).state, 'review-required');
    const [task] = (await f.review(true)).tasks;
    assert.equal(task.autoReview?.model?.verdict, 'supported');
    assert.equal(task.autoReview?.state, 'review-required');
    assert.ok(task.gap);
    f.unchanged(before);
  }
});

async function laterReview(t: TestContext, peer = false) {
  const f = await fixture(t, { acceptance: 'Report contains total；python check.py --check' });
  await f.complete(f.source, 'run_command');
  await writeFile(f.output, 'total 6\n' + 'rows\n'.repeat(920000) + 'completed final section');
  const root = join(f.output, '..');
  const script = join(root, 'check.py');
  await writeFile(script, 'assert "total" in open("report.txt").read()');
  for (const path of [script, f.output, f.input]) await utimes(path, 123, 123);
  const c = peer ? { ...f.chat, id: 'linked' } : f.chat;
  if (peer) f.store.put('conversation', c);
  const run = {
    ...f.source,
    id: 'later',
    createdAt: 2,
    conversationId: c.id,
    status: 'completed' as const,
  };
  f.store.put('run', run);
  f.store.event(c.id, run.id, 'user.message', { text: 'report.txt PRIVATE_PEER_TEXT' });
  f.store.event(c.id, run.id, 'tool.started', {
    name: 'run_command',
    callId: 'check',
    arguments: { folder: 0, command: 'python check.py --check' },
  });
  const receipt = f.store.event(c.id, run.id, 'tool.completed', {
    name: 'run_command',
    callId: 'check',
    outcome: { status: 'succeeded', code: 'OK', executionStarted: true },
    output: JSON.stringify({
      code: 0,
      execution: { cwd: root, backend: 'approval-host' },
      stdout: 'report.txt | 6 rows\nPRIVATE_RAW_OUTPUT',
      stderr: 'Ran 3 tests in 2s\nOK',
    }),
  });
  const model = f.runtime.reviewBoard;
  const decision = {
    index: 0,
    verdict: 'pass',
    reason: 'Total and checks agree',
    events: [receipt.id],
    coverage: [[1], [2]],
  };
  f.runtime.reviewBoard = async (...args) => {
    const result = await model(...args);
    result.message.content = JSON.stringify({ items: [decision] });
    return result;
  };
  return { ...f, run, receipt, decision, script, c };
}

test('a successful check without current version coverage explains the gap without granting proof', async (t) => {
  const f = await laterReview(t);
  const launch = f.store.eventsForRun(f.run.id, ['tool.started'])[0];
  for (const [delta, reason] of [
    [-500, /检查已成功/],
    [5000, /较早的成功检查/],
  ] as const) {
    const time = new Date(launch.createdAt + delta);
    await utimes(f.script, time, time);
    const finding = await f.scan();
    assert.notEqual(finding.state, 'verified');
    assert.deepEqual(finding.recheck?.receipts, []);
    assert.match(finding.recheck?.reason ?? '', reason);
  }
  assert.equal(f.requests.length, 0);
});

test('a later read keeps a previous count separate, then reuses only a freshly matched assessment', async (t) => {
  const f = await laterReview(t);
  const view = () => reviewedTasks(f.runtime, f.chat, f.source, f.original());
  assert.equal((await f.review(true)).tasks[0].gap, undefined);
  const read = { ...f.run, id: 'read-only', createdAt: 3, status: 'running' as const };
  f.store.put('run', read);
  const stale = view();
  assert.equal(stale.canRecheck, false);
  assert.equal(stale.previousVerified, 1);
  assert.ok(stale.tasks[0].gap);
  assert.equal(stale.tasks[0].autoReview, undefined);
  assert.equal(stale.modelReviewState, undefined);
  f.store.event(f.chat.id, read.id, 'tool.started', {
    callId: 'peek',
    name: 'read_file',
    arguments: { path: '@0/report.txt' },
  });
  const hint = f.store.event(f.chat.id, read.id, 'tool.completed', {
    callId: 'peek',
    name: 'read_file',
    outcome: { status: 'succeeded', code: 'OK' },
  });
  f.store.put('run', { ...read, status: 'completed' });
  const fresh = await f.review();
  assert.equal(fresh.previousVerified, undefined);
  assert.equal(fresh.tasks[0].gap, undefined);
  assert.ok(fresh.tasks[0].autoReview?.references.includes(hint.id));
  assert.equal(f.requests.length, 1);
  await writeFile(f.output, 'a newer version without a receipt');
  const different = await f.review();
  assert.ok(different.tasks[0].gap);
  assert.notEqual(different.tasks[0].autoReview?.recheck?.state, 'passed');
  assert.equal(different.previousVerified, undefined);
});

test('historical artifact counts do not mark blocked dependencies complete', async (t) => {
  const f = await laterReview(t);
  const board = f.original();
  const task = board.tasks[0];
  const upstream = {
    ...task,
    id: 'upstream',
    status: 'pending' as const,
    artifacts: [],
    evidence: [],
    dependsOn: [],
  };
  board.tasks = [upstream, { ...task, dependsOn: [upstream.id] }];
  f.store.put('task-board', board);
  const view = await f.review(true);
  assert.equal(view.tasks[1].autoReview?.state, 'verified');
  assert.equal(view.tasks[1].gap, 'dependency');
  f.store.put('run', { ...f.run, id: 'next-turn', createdAt: 3 });
  const stale = reviewedTasks(f.runtime, f.chat, f.source, board);
  assert.equal(stale.previousVerified, 1);
  assert.ok(stale.tasks.every((item) => item.gap && !item.autoReview));
});

test('historical check counts require the same workspace, report revision and model permission', async (t) => {
  const f = await laterReview(t);
  await f.review(true);
  f.store.put('run', { ...f.run, id: 'new', createdAt: 3 });
  const view = (c = f.chat, board = f.original()) => reviewedTasks(f.runtime, c, f.source, board);
  assert.equal(view().previousVerified, 1);
  assert.equal(view({ ...f.chat, archived: true }).previousVerified, undefined);
  assert.equal(view(f.chat, { ...f.original(), revision: 99 }).previousVerified, undefined);
  f.store.remove('board-review-preference', f.chat.id);
  assert.equal(view().previousVerified, undefined);
});

test('a checked replacement is reflected immediately, reused on resume and invalidated after edits', async (t) => {
  const f = await laterReview(t);
  const old = f.original();
  const view = await f.review(true);
  const row = view.tasks[0];
  assert.equal(row.autoReview?.recheck?.state, 'passed', JSON.stringify(row.autoReview));
  assert.equal(row.autoReview?.recheck?.segmented, 1);
  assert.equal(row.gap, undefined);
  assert.deepEqual(row.autoReview?.recheck?.receipts, [f.receipt.id]);
  assert.equal((await f.review()).tasks[0].gap, undefined);
  assert.equal(f.requests.length, 1);
  f.unchanged(old);
  const run = { ...f.source, id: 'next', createdAt: 3, status: 'running' as const };
  f.store.put('run', run);
  inheritBoard(f.store, f.chat, run, f.run, '继续', {
    boardSource: { runId: f.source.id, latestRunId: f.run.id, revision: old.revision },
  });
  await observePlan(f.runtime, run, new AbortController().signal, true);
  const board = new TaskBoard(f.store).get(run);
  assert.equal(board.tasks[0].verification?.status, 'checked');
  assert.equal(board.tasks[0].verification?.independent, false);
  assert.equal(f.store.eventsForRun(run.id, ['tool.started', 'tool.completed']).length, 0);
  await writeFile(f.output, 'changed again');
  assert.equal(
    (await new Verification(f.store).refresh(run, new FileScope([join(f.output, '..')]))).tasks[0]
      .verification?.status,
    'stale',
  );
});
test('a model cannot silently skip a criterion, cite a foreign event or approve a changed script', async (t) => {
  for (const mode of ['criterion', 'citation', 'script']) {
    const f = await laterReview(t);
    if (mode === 'criterion') f.decision.coverage = [[1]];
    if (mode === 'citation') f.decision.events = [999];
    if (mode === 'script') await writeFile(f.script, 'print("new")');
    const v = await f.review(true);
    assert.ok(v.tasks[0].gap, mode + ' ' + JSON.stringify(v.tasks[0].autoReview));
    assert.notEqual(v.tasks[0].autoReview?.recheck?.state, 'passed');
  }
});
test('manual evidence supplements rebind the scope once without consuming automatic budget', async (t) => {
  const f = await laterReview(t);
  f.decision.events = [123456];
  const initial = await f.review(true);
  assert.ok(initial.tasks[0].gap);
  assert.equal(initial.canSupplement, true);
  const opts = { runId: f.source.id, revision: f.original().revision, supplement: true };
  const before = f.store.get('board-review-window', f.chat.id);
  await assert.rejects(recheckBoard(f.runtime, f.chat.id, { ...opts, automatic: true }), {
    code: 'SUPPLEMENT_UNAVAILABLE',
  });
  const call = f.runtime.reviewBoard;
  f.runtime.reviewBoard = async (...args) => {
    const response = await call(...args);
    const {
      tasks: [item],
    } = JSON.parse(args[1].messages[1].content);
    assert.equal(item.scope, 'T0-R' + f.receipt.id + '-F1');
    response.message.content = JSON.stringify({
      items: [
        {
          index: 0,
          scope: item.scope,
          proof: [1, 2],
          verdict: 'pass',
          reason: 'Report total matches the scoped check.',
        },
      ],
    });
    return response;
  };
  await recheckBoard(f.runtime, f.chat.id, opts);
  const view = await f.review();
  assert.equal(view.tasks[0].gap, undefined);
  assert.equal(view.canSupplement, false);
  assert.deepEqual(view.tasks[0].autoReview?.recheck?.receipts, [f.receipt.id]);
  assert.deepEqual(f.store.get('board-review-window', f.chat.id), before);
  await assert.rejects(recheckBoard(f.runtime, f.chat.id, opts), {
    code: 'SUPPLEMENT_UNAVAILABLE',
  });
  assert.equal(f.requests.length, 2);
});
test('an unrelated scope or wrong source id never establishes acceptance', async (t) => {
  for (const problem of ['foreign', 'file', 'criteria']) {
    const f = await laterReview(t);
    const call = f.runtime.reviewBoard;
    f.runtime.reviewBoard = async (...args) => {
      const response = await call(...args);
      const {
        tasks: [item],
      } = JSON.parse(args[1].messages[1].content);
      response.message.content = JSON.stringify({
        items: [
          {
            index: 0,
            scope: problem === 'foreign' ? 'T1-R6-F3' : item.scope,
            proof: problem === 'file' ? [1, 5] : problem === 'criteria' ? [1] : [1, 2],
            verdict: 'pass',
            reason: 'Claimed.',
          },
        ],
      });
      return response;
    };
    const view = await f.review(true);
    assert.ok(view.tasks[0].gap);
    assert.equal(view.tasks[0].autoReview?.recheck?.state, 'incomplete');
  }
});
test('receipt sharing is bilateral, scoped, redacted and revocable', async (t) => {
  const f = await laterReview(t, true);
  const config = {
    runId: f.source.id,
    revision: f.original().revision,
    enabled: true,
    shareProjectChecks: true,
    settingsOnly: true,
  };
  await recheckBoard(f.runtime, f.chat.id, config, true);
  assert.deepEqual(reviewPeers(f.runtime, f.chat), []);
  const own = f.store.get<{ id: string; key: string }>('board-review-preference', f.chat.id);
  f.store.put('board-review-preference', { ...own, id: f.c.id, conversationId: f.c.id });
  assert.deepEqual(reviewPeers(f.runtime, f.chat), [f.c.id]);
  const v = await f.review();
  assert.equal(v.tasks[0].autoReview?.recheck?.state, 'passed');
  assert.doesNotMatch(
    JSON.stringify(f.requests[0].messages),
    /PRIVATE_PEER_TEXT|PRIVATE_RAW_OUTPUT/,
  );
  f.store.put('run', { ...f.run, id: 'new-peer-turn', createdAt: 3 });
  const prior = reviewedTasks(f.runtime, f.chat, f.source, f.original());
  assert.equal(prior.previousVerified, 1);
  assert.ok(prior.tasks[0].gap);
  assert.equal(prior.tasks[0].autoReview, undefined);
  f.store.remove('board-review-preference', f.c.id);
  assert.equal(
    reviewedTasks(f.runtime, f.chat, f.source, f.original()).previousVerified,
    undefined,
  );
  assert.ok(reviewedTasks(f.runtime, f.chat, f.source, f.original()).tasks[0].gap);
  assert.deepEqual(reviewPeers(f.runtime, f.chat), []);
});
test('review parsing tolerates single-item envelopes but refuses ambiguous mappings or actions', () => {
  const one = { verdict: 'uncertain', reason: 'Needs validation' };
  assert.equal(parseReview(JSON.stringify(one), 1)[0].index, 0);
  assert.equal(parseReview(JSON.stringify([{ ...one, index: '0' }]), 1)[0].verdict, 'uncertain');
  assert.throws(() => parseReview(JSON.stringify({ ...one, index: 1 }), 1));
  assert.throws(() => parseReview(JSON.stringify([one, one]), 2));
  assert.throws(() =>
    parseReview(
      JSON.stringify([
        { ...one, index: 0 },
        { ...one, index: 0 },
      ]),
      2,
    ),
  );
  assert.throws(() => parseReview(JSON.stringify({ ...one, execute: 'never' }), 1));
  assert.throws(() => parseReview('not a verdict', 1));
  assert.equal(parseReview('uncertain 还需检查总数', 1)[0].reason, '还需检查总数');
  assert.equal(parseReview('GAP：缺少一列', 1)[0].verdict, 'gap');
  assert.throws(() => parseReview('supported item one\nuncertain item two', 1));
  assert.throws(() => parseReview('supported verified locally', 2));
});
test('single prose verdict is advisory and malformed output stores no raw text', async (t) => {
  const f = await fixture(t);
  const model = f.runtime.reviewBoard;
  let response = 'uncertain Check the remaining columns';
  f.runtime.reviewBoard = async (...args) => {
    const result = await model(...args);
    result.message.content = response;
    return result;
  };
  const check = await f.review(true);
  assert.equal(check.tasks[0].autoReview?.model?.verdict, 'uncertain');
  assert.ok(check.tasks[0].gap);
  assert.match(f.requests[0].messages[0].content, /just one task/);
  await writeFile(f.output, 'next');
  response = 'Unparseable PRIVATE_DRAFT';
  const failed = await f.review();
  assert.equal(failed.modelReviewState, 'failed');
  const usage = f.store.get<{ issue: string }>('board-model-usage', f.source.id);
  assert.equal(usage.issue, 'format');
  assert.doesNotMatch(JSON.stringify(usage), /PRIVATE_DRAFT/);
});
test('review selection finds implementation in the middle of a longer output', async (t) => {
  const f = await fixture(t, { acceptance: 'Confirm validate_references handles duplicates' });
  await writeFile(
    f.output,
    'preamble '.repeat(600) +
      'def validate_references():\n    reject_repeated_ids()\n' +
      'footer '.repeat(600),
  );
  await f.review(true);
  const content = f.requests[0].messages[1].content;
  assert.match(content, /reject_repeated_ids/);
  assert.ok(content.length < 2000);
});
test('model review is opt-in, tool-free, advisory and cached by the checked version', async (t) => {
  const f = await fixture(t);
  const before = f.original();
  await f.review();
  assert.equal(f.requests.length, 0);
  const review = await f.review(true);
  assert.equal(review.modelReviewState, 'complete');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].tools, []);
  assert.equal(f.requests[0].messages.length, 2);
  assert.equal(review.tasks[0].autoReview?.model?.verdict, 'supported');
  assert.equal(review.tasks[0].status, 'pending');
  assert.ok(review.tasks[0].gap);
  const repeated = await f.review();
  assert.deepEqual(repeated.tasks[0].autoReview?.model, review.tasks[0].autoReview?.model);
  assert.equal(f.requests.length, 1);
  await writeFile(f.output, 'second draft');
  await f.review();
  assert.equal(f.requests.length, 2);
  const disabled = await f.review(false);
  assert.equal(disabled.tasks[0].autoReview?.model, undefined);
  assert.equal(await readFile(f.output, 'utf8'), 'second draft');
  f.unchanged(before);
});

test('changes to a file or the current model during review discard the recommendation', async (t) => {
  for (const change of ['file', 'model']) {
    const f = await fixture(t);
    const call = f.runtime.reviewBoard;
    f.runtime.reviewBoard = async (...args) => {
      const response = await call(...args);
      if (change === 'file') await writeFile(f.output, 'changed during review');
      else f.runtime.config.profile = () => ({ ...args[1].profile, model: 'other' });
      return response;
    };
    await assert.rejects(() => f.review(true), { code: 'BOARD_CHANGED' });
    assert.equal(f.store.maybe('board-recheck', f.source.id), undefined);
    assert.equal(f.requests.length, 1);
    if (change === 'model') {
      const view = await f.review();
      assert.equal(view.modelReviewEnabled, false);
      assert.equal(f.requests.length, 1);
    }
  }
});
test('a failed model check keeps the local finding and throttles automatic retries', async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  f.runtime.reviewBoard = async () => {
    attempts++;
    throw Error('offline');
  };
  const first = await f.review(true);
  assert.equal(first.modelReviewState, 'failed');
  assert.ok(first.tasks[0].gap);
  const next = await f.review();
  assert.equal(next.modelReviewState, 'limited');
  assert.equal(next.tasks[0].autoReview?.state, 'candidate');
  assert.equal(attempts, 1);
});
