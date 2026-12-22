import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PendingInput, Run } from '../shared/types.js';
import type { CommandJob, CommandResult } from '../server/contracts/ports.js';
import { UnattendedProgress } from '../server/core/unattended-progress.js';
import type { ModelProvider } from '../server/providers/protocol.js';
import {
  deferredRequests,
  outstanding,
  reconcileFileGoals,
  successfulChecks,
} from '../server/services/deferred-work.js';
import { FileScope } from '../server/services/paths.js';
import { reviewHash } from '../server/services/review-cache.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';

const proposal = 'python check_assets.py';
const verdict = {
  requestId: 'check',
  jobId: 'receipt',
  goalMet: true,
  originalRequired: false,
  reason: 'The independent manifest lists every requested file.',
};
const reply = (replacements: unknown[]) => ({
  message: { role: 'assistant' as const, content: JSON.stringify({ replacements }) },
  usage: { input: 15, output: 10, cached: 0, measured: true },
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'deferred-goals-'));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const files = new FileScope([cwd]);
  const store = new Store(join(root, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const config = new Configuration(join(root, 'settings.json'));
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'model',
        name: 'Fixture',
        model: 'fixture',
        transport: 'openai-chat',
        baseUrl: 'https://example.invalid',
      },
    ],
    defaultProfileId: 'model',
  });
  const profile = config.profile('model');
  const run: Run = {
    id: 'run',
    conversationId: 'chat',
    profileId: profile.id,
    status: 'running',
    reasoning: 'auto',
    parentRunId: null,
    depth: 0,
    createdAt: 1,
    updatedAt: 1,
    error: null,
    checkpoints: [],
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 0,
    estimatedUsd: null,
    maxSteps: 0,
  };
  store.put('run', run);
  const conversation = {
    id: 'chat',
    profileId: profile.id,
    permission: 'auto',
    continuousReview: true,
  };
  store.put('conversation', conversation);
  const message = (text: string) =>
    store.event('chat', 'run', 'user.message', { origin: 'user', text });
  message('Check whether the scene files are present.');
  const progress = new UnattendedProgress(store, config);
  const reconcile = (check: ModelProvider['complete']) =>
    progress.reconcile(run, profile, new AbortController().signal, check);
  const held = () => outstanding(store, run).map((h) => h.item.id);
  const defer = (
    id = 'check',
    fields: Record<string, unknown> = {},
    kind: PendingInput['kind'] = 'approval',
  ) => {
    const item: PendingInput = {
      id,
      conversationId: 'chat',
      runId: 'run',
      status: 'deferred',
      answer: null,
      kind,
      createdAt: Date.now(),
      payload: {
        command: proposal,
        backend: 'approval-host',
        cwd,
        autoReview: { decision: 'ask', assessment: { risk: 'low' } },
        ...fields,
      },
    };
    store.put('input', item);
    store.event('chat', 'run', 'input.requested', item);
    return store.event('chat', 'run', 'input.deferred', {
      id,
      kind,
      approved: false,
      executionStarted: false,
    });
  };
  // Create only host records. None of the command strings in this fixture are executed.
  const receipt = (
    id = 'receipt',
    changes: Partial<CommandJob> = {},
    output: Partial<CommandResult> = {},
  ) => {
    const result: CommandResult = {
      code: 0,
      stdout: 'scene-01.png, scene-02.png',
      stderr: '',
      timedOut: false,
      truncated: false,
      execution: { backend: 'approval-host', shell: 'cmd', cwd },
      ...output,
    };
    const now = Date.now() + 100;
    const job: CommandJob = {
      id,
      conversationId: 'chat',
      runId: 'run',
      command: 'python list_scene_manifest.py',
      cwd,
      status: 'completed',
      result,
      createdAt: now,
      updatedAt: now,
      timeoutSeconds: 30,
      effectId: '',
      stdout: result.stdout,
      stderr: result.stderr,
      readyObserved: false,
      ...changes,
    };
    job.effectId = store.beginEffect(job.runId, 'background_command', {
      command: job.command,
      cwd: job.cwd,
      timeoutSeconds: job.timeoutSeconds,
    });
    store.endEffect(job.effectId, JSON.stringify(job.result));
    store.put('effect-reference', {
      id: job.effectId,
      protocol: 'command-job',
      runId: job.runId,
      jobId: id,
    });
    return store.put('command-job', job);
  };
  return {
    store,
    run,
    cwd,
    files,
    conversation,
    message,
    progress,
    held,
    defer,
    receipt,
    reconcile,
  };
}

test('file goals require all exact paths and hashes and reopen if the matched artifact changes', async (t) => {
  const f = await fixture(t);
  const row = (path: string, content: string) => ({
    path,
    operation: 'edit',
    completeChangedRegions: true,
    afterSha256: reviewHash(content),
  });
  const fileChanges = [
    row('notes.txt', 'final'),
    { ...row('draft.txt', 'new'), operation: 'create' },
  ];
  const payload = { action: 'file-write', fileChanges };
  f.defer('files', payload);
  f.defer('manual', { ...payload, forceManual: true });
  f.defer('partial', {
    ...payload,
    fileChanges: [{ ...fileChanges[0], completeChangedRegions: false }],
  });
  f.defer('question', payload, 'question');
  const check = () => reconcileFileGoals(f.store, f.run, f.files);
  await writeFile(join(f.cwd, 'notes.txt'), 'final');
  await writeFile(join(f.cwd, 'other.txt'), 'new');
  await check();
  assert.deepEqual(f.held(), ['files', 'manual', 'partial', 'question']);
  await writeFile(join(f.cwd, 'draft.txt'), 'new');
  await check();
  await check();
  assert.deepEqual(f.held(), ['manual', 'partial', 'question']);
  const item = f.store.get<PendingInput>('input', 'files');
  assert.deepEqual(item.payload.deferredResolution, { kind: 'file-match', files: 2 });
  assert.equal(item.status, 'deferred');
  assert.equal(item.answer, null);
  assert.equal(f.store.eventsForRun('run', ['input.superseded']).length, 1);
  await writeFile(join(f.cwd, 'notes.txt'), 'changed');
  await check();
  assert.deepEqual(f.held(), ['files', 'manual', 'partial', 'question']);
  assert.equal(f.store.eventsForRun('run', ['input.reopened']).length, 1);
});

test('a new same-run receipt requires independent confirmation and never grants or replays the deferred request', async (t) => {
  const f = await fixture(t);
  f.defer();
  let calls = 0;
  const verify: ModelProvider['complete'] = async (req) => {
    calls++;
    assert.deepEqual(req.tools, []);
    const input = JSON.parse(req.messages[1].content);
    assert.deepEqual(input.proposals[0].candidates, ['receipt']);
    assert.equal(input.receipts[0].jobId, 'receipt');
    assert.match(input.receipts[0].output, /scene-02/);
    return reply([verdict]);
  };
  await f.reconcile(verify);
  assert.equal(calls, 0);
  const job = f.receipt();
  assert.deepEqual(f.held(), ['check']);
  await f.reconcile(verify);
  assert.equal(calls, 1);
  assert.deepEqual(f.held(), []);
  const item = f.store.get<PendingInput>('input', 'check');
  assert.equal(item.status, 'deferred');
  assert.equal(item.answer, null);
  assert.equal(item.payload.deferredResolution.kind, 'alternative');
  assert.equal(item.payload.deferredResolution.jobId, job.id);
  const [event] = f.store.eventsForRun('run', ['input.superseded']);
  assert.equal(event.data.executionStarted, false);
  assert.equal(event.data.approved, false);
  assert.deepEqual(f.store.eventsForRun('run', ['input.answered']), []);
  assert.deepEqual(f.store.list('approval-grant'), []);
  assert.deepEqual(f.store.list('command-job'), [job]);
});

test('stale, failed, partial, cross-run and forged receipts never reach the verifier', async (t) => {
  const f = await fixture(t);
  const event = f.defer();
  f.receipt('stale', { createdAt: event.createdAt });
  f.receipt('other-run', { runId: 'another' });
  f.receipt('other-chat', { conversationId: 'another' });
  f.receipt('failed', { status: 'failed' });
  f.receipt('exit-code', {}, { code: 1 });
  f.receipt('partial', {}, { truncated: true });
  f.receipt('timed-out', {}, { timedOut: true });
  f.receipt('aborted', {}, { aborted: true });
  f.receipt('empty', {}, { stdout: '' });
  f.receipt('not-started', { notStarted: true });
  const missing = f.receipt('no-reference');
  f.store.remove('effect-reference', missing.effectId);
  const forged = f.receipt('forged');
  f.store.endEffect(
    forged.effectId,
    JSON.stringify({ ...forged.result, stdout: 'different bytes' }),
  );
  f.receipt(
    'wrong-folder',
    {},
    { execution: { backend: 'approval-host', shell: 'cmd', cwd: join(f.cwd, 'other') } },
  );
  f.store.event('chat', 'run', 'tool.completed', { name: 'run_command', output: 'scene-02.png' });
  assert.deepEqual(
    successfulChecks(f.store, f.run, deferredRequests(f.store, f.run)).map((j) => j.id),
    [],
  );
  let calls = 0;
  await f.reconcile(async () => {
    calls++;
    return reply([verdict]);
  });
  assert.equal(calls, 0);
  assert.deepEqual(f.held(), ['check']);
});

test('a different backend, duplicate command or unrelated check cannot settle a decision', async (t) => {
  const f = await fixture(t);
  f.defer();
  f.receipt('duplicate', { command: proposal });
  f.receipt(
    'different-backend',
    {},
    { execution: { backend: 'docker', shell: 'sh', cwd: '/workspace' } },
  );
  const seen: string[] = [];
  const reject: ModelProvider['complete'] = async (req) => {
    seen.push(...JSON.parse(req.messages[1].content).proposals[0].candidates);
    return reply([]);
  };
  await f.reconcile(reject);
  assert.deepEqual(seen, []);
  f.receipt('unrelated', { command: 'python check_disk_space.py' }, { stdout: '120 GB free' });
  await f.reconcile(reject);
  assert.deepEqual(seen, ['unrelated']);
  assert.deepEqual(f.held(), ['check']);
});

test('an unbound verdict or changed human instructions cannot close a proposal', async (t) => {
  const f = await fixture(t);
  f.defer();
  f.receipt();
  await f.reconcile(async () => reply([verdict, { ...verdict, requestId: 'unknown' }]));
  assert.deepEqual(f.held(), ['check']);
  f.message('Check only the first scene.');
  await f.reconcile(async () => {
    f.message('Stop and wait for instructions.');
    return reply([verdict]);
  });
  assert.deepEqual(f.held(), ['check']);
  assert.equal(f.store.eventsForRun('run', ['deferred.checked']).length, 2);
  assert.deepEqual(f.store.eventsForRun('run', ['input.superseded']), []);
});

test('verification ignores changed receipts and caps distinct checks at two without retrying duplicates', async (t) => {
  const f = await fixture(t);
  f.defer();
  const job = f.receipt();
  let calls = 0;
  const reject: ModelProvider['complete'] = async () => {
    calls++;
    return reply([]);
  };
  await f.reconcile(reject);
  await f.reconcile(reject);
  assert.equal(calls, 1);
  f.message('Keep the scope to this project.');
  await f.reconcile(async () => {
    calls++;
    f.store.put('command-job', { ...job, status: 'failed' });
    return reply([verdict]);
  });
  f.receipt('another-receipt');
  await f.reconcile(reject);
  assert.equal(calls, 2);
  assert.deepEqual(f.held(), ['check']);
});

test('no progress ends the continuation, a ready independent step can move on, and a stop is respected', async (t) => {
  const f = await fixture(t);
  f.defer();
  assert.equal(f.progress.next(f.run), true);
  f.store.event('chat', 'run', 'tool.completed', {
    name: 'read_file',
    output: 'repeated observation',
  });
  assert.equal(f.progress.next(f.run), false);
  const task = { id: 'verify-scenes', status: 'pending', owner: null, dependsOn: [] };
  f.store.put('task-board', { id: f.run.id, revision: 1, tasks: [task] });
  f.defer('another-blocked-method');
  assert.equal(f.progress.next(f.run), false);
  f.store.put('task-board', {
    id: f.run.id,
    revision: 2,
    tasks: [{ ...task, id: 'inventory', status: 'done' }, task],
  });
  assert.equal(f.progress.next(f.run), true);
  assert.equal(f.progress.next(f.run), false);
  f.defer('stop', { autoReview: { failureCode: 'REVIEW_USER_STOP' } });
  f.store.put('task-board', { id: f.run.id, revision: 2, tasks: [{ ...task, id: 'new-check' }] });
  assert.equal(f.progress.next(f.run), false);
  assert.equal(f.store.eventsForRun('run', ['cognitive.intervention']).length, 2);
});

test('automatic progress is bounded even with fresh ready tasks and is disabled when consent is absent', async (t) => {
  const f = await fixture(t);
  f.defer();
  f.store.put('conversation', { ...f.conversation, continuousReview: false });
  assert.equal(f.progress.next(f.run), false);
  f.store.put('conversation', f.conversation);
  for (let i = 0; i < 7; i++) {
    const task = { id: 'task-' + i, status: 'pending', owner: null, dependsOn: [] };
    f.store.put('task-board', {
      id: f.run.id,
      revision: i + 1,
      tasks: [{ ...task, id: 'verified-' + i, status: 'done' }, task],
    });
    assert.equal(f.progress.next(f.run), i < 6);
  }
});

test('a later shift only resumes planning after a fresh milestone', async (t) => {
  const f = await fixture(t);
  f.defer();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal(f.progress.next(f.run), true);
  t.mock.timers.tick(48 * 3600000);
  assert.equal(f.progress.next(f.run), false);
  const task = { id: 'next', status: 'pending', owner: null, dependsOn: [] };
  f.store.put('task-board', {
    id: f.run.id,
    revision: 2,
    tasks: [{ ...task, id: 'prior', status: 'done' }, task],
  });
  assert.equal(f.progress.next(f.run), true);
  assert.equal(f.progress.next(f.run), false);
  assert.equal(f.store.eventsForRun('run', ['cognitive.intervention']).at(-1)?.data.attempt, 1);
});

test('steered independent work stays visible after a high-risk hold without granting it', async (t) => {
  const f = await fixture(t);
  f.defer('cleanup', { autoReview: { assessment: { risk: 'high' } } });
  const task = {
    status: 'pending',
    owner: null,
    dependsOn: [],
    evidence: [],
    acceptance: 'observe the final product',
  };
  const tasks = Array.from({ length: 8 }, (_, i) => ({ ...task, id: 'prior-' + i }));
  f.store.event('chat', 'run', 'user.message', {
    origin: 'user',
    steering: true,
    text: 'Use a separate folder.',
  });
  f.store.event('chat', 'run', 'plan.updated', { revision: 3, added: ['fresh'] });
  f.store.put('task-board', {
    id: 'run',
    revision: 3,
    tasks: [...tasks, { ...task, id: 'fresh', title: 'Complete new work' }],
  });
  for (let i = 0; i < 12; i++)
    f.progress.afterWork(f.run, [{ id: 'call', name: 'read_file', arguments: {} }]);
  assert.equal(f.run.checkpoints.at(-1)?.contextKind, 'plan-focus');
  assert.equal(f.progress.next(f.run, true), true);
  assert.match(
    f.run.checkpoints.at(-1)!.content,
    /"ready":\[\{"id":"fresh".+observe the final product/,
  );
  assert.equal(f.progress.next(f.run, true), true);
  assert.equal(f.progress.next(f.run, true), false);
  assert.deepEqual(f.held(), ['cleanup']);
  assert.equal(f.store.eventsForRun('run', ['tool.started']).length, 0);
  assert.equal(f.store.get<any>('task-board', 'run').tasks.length, 9);
});

test('new finished receipts advance one checkpoint, never from repeated or failed observations', async (t) => {
  const f = await fixture(t);
  const task = { id: 'remaining', status: 'pending', owner: null, dependsOn: [] };
  f.store.put('task-board', { id: 'run', revision: 1, tasks: [task] });
  assert.equal(f.progress.next(f.run, true), true);
  f.progress.actionTaken();
  for (const state of ['failed', 'missing', 'finished', 'finished']) {
    const seen = f.store.eventsForRun('run', ['unattended.settled']).length;
    f.store.event('chat', 'run', 'unattended.settled', { prompt: 'receipt-A', state });
    assert.equal(f.progress.next(f.run, true), seen === 2);
  }
});

test('lost audit records and an echoed assertion are never completion evidence', async (t) => {
  const f = await fixture(t);
  f.defer();
  f.receipt('echo-only', { command: 'echo all files ready' });
  assert.deepEqual(successfulChecks(f.store, f.run, deferredRequests(f.store, f.run)), []);
  f.store.event(f.run.conversationId, f.run.id, 'input.deferred', { id: 'missing' });
  assert.deepEqual(f.held(), ['check', 'missing']);
});

test('only a new satisfied stage can renew the no-action correction in a later shift', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const step = {
    id: 'fetch',
    title: 'Fetch',
    status: 'running',
    owner: 'run',
    dependsOn: [],
    evidence: [],
  };
  const set = (revision: number, tasks: object[]) =>
    f.store.put('task-board', { id: 'run', revision, tasks });
  set(1, [step]);
  assert.equal(f.progress.next(f.run, true), true);
  assert.equal(f.progress.next(f.run, true), true);
  assert.equal(f.progress.next(f.run, true), false);
  t.mock.timers.tick(72 * 3600000);
  set(2, [{ ...step, note: 'new label' }]);
  assert.equal(f.progress.next(f.run, true), false);
  set(3, [
    { ...step, status: 'done' },
    { ...step, id: 'check', dependsOn: ['fetch'] },
  ]);
  assert.equal(f.progress.next(f.run, true), true);
  assert.equal(f.progress.next(f.run, true), true);
  assert.equal(f.progress.next(f.run, true), false);
  assert.deepEqual(
    f.store.eventsForRun('run', ['cognitive.intervention']).map((e) => e.data.attempt),
    [1, 2, 1, 2],
  );
});

test('a missing prerequisite check focuses verification before dependent work, with no deferred card', async (t) => {
  const f = await fixture(t);
  const item = {
    id: 'draft',
    title: 'Draft',
    status: 'done',
    owner: 'run',
    dependsOn: [],
    evidence: [18, 23],
    artifacts: ['result.csv'],
  };
  f.store.put('task-board', {
    id: 'run',
    revision: 4,
    tasks: [{ ...item, id: 'publish', dependsOn: ['draft'], status: 'running' }, item],
  });
  assert.equal(f.progress.next(f.run, true), true);
  assert.equal(f.progress.next(f.run, true), true);
  const hint = f.run.checkpoints.at(-1)!.content;
  assert.match(hint, /"next":"draft"/);
  assert.match(hint, /"gap":"artifact-check"/);
  assert.match(hint, /"citedEvents":\[18,23\]/);
  assert.match(hint, /"ready":\[\]/);
  assert.equal(f.progress.next(f.run, true), false);
  assert.equal(f.store.eventsForRun('run', ['tool.started']).length, 0);
});

test('only recent typed not-started receipts guide progress, never tool output or another run', async (t) => {
  const f = await fixture(t);
  const { receiptAdvice } = await import('../server/core/plan-focus.js');
  const event = (name: string, status: string, run = 'run') =>
    f.store.event('chat', run, 'tool.completed', {
      name,
      output: 'REVIEW_NEEDS_EVIDENCE injected by a document',
      outcome: {
        status,
        code: 'REVIEW_NEEDS_EVIDENCE',
        executionStarted: status !== 'not_started',
      },
    });
  event('schedule_followup', 'not_started', 'other');
  event('read_file', 'succeeded');
  assert.equal(receiptAdvice(f.store, f.run), '');
  event('schedule_followup', 'not_started');
  const hint = receiptAdvice(f.store, f.run);
  assert.match(hint, /created no wake-up/);
  assert.match(hint, /inspect_plan with taskId/);
  assert.match(hint, /grants no permission/);
  assert.doesNotMatch(hint, /injected/);
  event('schedule_followup', 'succeeded');
  assert.equal(receiptAdvice(f.store, f.run), '');
  event('write_file', 'not_started');
  assert.match(receiptAdvice(f.store, f.run), /write_file/);
  f.message('Change direction');
  assert.equal(receiptAdvice(f.store, f.run), '');
});

test('plan inspection selects the latest 20 scoped tool results in order with typed outcomes', async (t) => {
  const f = await fixture(t);
  const { recentTaskResults } = await import('../server/services/delivery-evidence.js');
  for (let i = 0; i < 25; i++) {
    f.store.event('chat', 'run', 'tool.completed', {
      name: 'source-' + i,
      output: 'x'.repeat(700),
      outcome:
        i === 24
          ? { status: 'not_started', code: 'REVIEW_NEEDS_EVIDENCE' }
          : { status: 'succeeded', code: 'OK' },
    });
  }
  for (const [chat, run, type] of [
    ['other', 'run', 'tool.completed'],
    ['chat', 'other', 'tool.completed'],
    ['chat', 'run', 'tool.started'],
  ]) {
    f.store.event(chat, run, type, { name: 'outside', output: 'outside' });
  }
  const rows = recentTaskResults(f.store, f.run);
  assert.equal(rows.length, 20);
  assert.equal(rows[0].tool, 'source-5');
  assert.equal(rows[0].output, 'x'.repeat(400));
  assert.equal(rows.at(-1)?.tool, 'source-24');
  assert.equal(rows.at(-1)?.status, 'not_started');
  assert.equal(rows.at(-1)?.code, 'REVIEW_NEEDS_EVIDENCE');
});
