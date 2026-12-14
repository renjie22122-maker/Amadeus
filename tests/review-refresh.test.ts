import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { PendingInput, Run } from '../shared/types.js';
import { Inputs } from '../server/services/approvals.js';
import { AutoReview } from '../server/services/auto-review.js';
import { prepareCommandReview } from '../server/services/command-review-binding.js';
import { FileScope } from '../server/services/paths.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';

const task = 'Collect finished frames from the local project.';
const extra = 'Also include the number collected in the summary.';
const restrict = 'Only list the available frames. Do not copy them.';

// Synthetic reviewer and project. No network request or command execution.
async function fixture(t: TestContext, initial = task) {
  const dir = await mkdtemp(join(tmpdir(), 'review-refresh-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const config = new Configuration(join(dir, 'settings.json'));
  config.save({
    ...config.get(),
    commandBackend: 'approval-host',
    profiles: [
      {
        id: 'test',
        name: 'Fixture',
        transport: 'openai-chat',
        baseUrl: 'https://example.invalid',
        model: 'test',
      },
    ],
    defaultProfileId: 'test',
  });
  const cwd = join(dir, 'project');
  await mkdir(join(cwd, 'scene', 'scripts'), { recursive: true });
  const script = join(cwd, 'scene', 'scripts', 'fetch_outputs.py');
  await writeFile(script, '# fixture only');
  const files = new FileScope([cwd]);
  const command = {
    cwd,
    command: 'cd /d "scene" && python -X utf8 scripts\\fetch_outputs.py',
    backend: 'approval-host',
  };
  const { binding } = await prepareCommandReview(files, command);
  assert.ok(binding?.complete);
  const payload = { ...command, commandSourceBinding: binding };
  store.put('project', { id: 'project', folders: [cwd] });
  const conversation = store.put('conversation', {
    id: 'chat',
    projectId: 'project',
    profileId: 'test',
    permission: 'auto',
    continuousReview: true,
  });
  const run = store.put<Run>('run', {
    id: 'run',
    conversationId: 'chat',
    profileId: 'test',
    status: 'running',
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
    maxSteps: 5,
    reasoning: 'auto',
  });
  store.event('chat', 'run', 'user.message', { text: initial, origin: 'user' });
  const steer = (text: string) =>
    store.event('chat', 'run', 'user.message', { text, origin: 'user', steering: true });
  const controller = new AbortController();
  const prompts: string[][] = [];
  const setup = (onCall: (index: number) => void | Promise<void>, beforeInspect?: () => void) => {
    const reviewer = new AutoReview(
      store,
      config,
      () => ({
        complete: async (req) => {
          const { humanMessages }: { humanMessages: { id: number; text: string }[] } = JSON.parse(
            req.messages[1].content,
          );
          const texts = humanMessages.map((m) => m.text);
          prompts.push(texts);
          await onCall(prompts.length);
          const grant = texts.lastIndexOf(task);
          const allowed = grant > texts.lastIndexOf(restrict);
          return {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                risk: 'low',
                authorization: allowed ? 'explicit' : 'none',
                evidence: allowed ? [humanMessages[grant].id] : [],
                bounded: true,
                effectsKnown: true,
                sensitiveData: false,
                securityChange: false,
                reason: allowed ? 'Requested collection.' : 'Copying is no longer authorized.',
              }),
            },
            usage: { input: 10, output: 3, cached: 1, measured: true },
          };
        },
      }),
      async () => {
        beforeInspect?.();
        return files;
      },
    );
    const inputs = new Inputs(store, (...args) => reviewer.review(...args));
    return {
      review: (operation: Record<string, unknown> = payload) =>
        reviewer.review(run, operation, controller.signal),
      request: () =>
        inputs.request(run, 'approval', payload, controller.signal, { background: true }),
    };
  };
  return { store, run, setup, steer, prompts, script, controller, conversation, payload };
}

test('steering during evidence collection is included in the first and only assessment', async (t) => {
  const f = await fixture(t);
  let injected = false;
  const { request } = f.setup(
    () => {},
    () => {
      if (!injected) f.steer(extra);
      injected = true;
    },
  );
  await request();
  assert.deepEqual(f.prompts, [[task, extra]]);
  assert.equal(f.store.eventsForRun('run', ['input.deferred']).length, 0);
});

test('continuous review coalesces new instructions and records only one final automatic approval', async (t) => {
  const f = await fixture(t);
  const format = 'Use a table.';
  const { request } = f.setup((call) => {
    if (call !== 1) return;
    f.steer(extra);
    f.steer(format);
    f.store.event('chat', 'run', 'user.message', { text: restrict, origin: 'team' });
    f.store.event('chat', 'run', 'user.message', { text: restrict, scheduledTrigger: true });
  });
  await request();
  assert.deepEqual(f.prompts, [[task], [task, extra, format]]);
  const inputs = f.store.list<PendingInput>('input');
  assert.deepEqual(
    inputs.map((item) => item.status),
    ['answered'],
  );
  const reviews = f.store.list<{ usage: { input: number; output: number; cached: number } }>(
    'approval-review',
  );
  assert.equal(reviews.length, 1);
  const { input, output, cached } = reviews[0].usage;
  assert.deepEqual([input, output, cached], [20, 6, 2]);
  const events = f.store.eventsForRun('run', ['input.deferred', 'input.answered']);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'input.answered');
  assert.equal(events[0].data.automatic, true);
});

test('an instruction narrowing scope while the provider works supersedes the original allow', async (t) => {
  const f = await fixture(t);
  const { request } = f.setup((call) => {
    if (call === 1) f.steer(restrict);
  });
  await assert.rejects(request(), { code: 'REVIEW_DEFERRED' });
  assert.deepEqual(f.prompts, [[task], [task, restrict]]);
  assert.equal(f.store.eventsForRun('run', ['input.answered']).length, 0);
  assert.equal(f.store.eventsForRun('run', ['input.deferred']).length, 1);
  assert.equal(f.store.pendingInputs().length, 0);
});

test('a clarification granting the requested scope can resolve a stale ask without deferral', async (t) => {
  const f = await fixture(t, restrict);
  const { request } = f.setup((call) => {
    if (call === 1) f.steer(task);
  });
  await request();
  assert.deepEqual(f.prompts, [[restrict], [restrict, task]]);
  assert.equal(f.store.eventsForRun('run', ['input.deferred']).length, 0);
  const [approval] = f.store.list<PendingInput>('input');
  assert.equal(approval.status, 'answered');
  assert.deepEqual(approval.payload.autoReview.assessment.evidence, [1]);
});

test('identical in-flight assessments share the refresh and both discard the stale answer', async (t) => {
  const f = await fixture(t);
  const { review } = f.setup((call) => {
    if (call === 1) f.steer(restrict);
  });
  const operation = { action: 'copy', path: 'frames' };
  const results = await Promise.all([review(operation), review(operation)]);
  assert.deepEqual(f.prompts, [[task], [task, restrict]]);
  assert.equal(
    results.reduce((n, result) => n + (result.usage?.input || 0), 0),
    20,
  );
  for (const result of results) {
    assert.equal(result.decision, 'ask');
    assert.equal(result.assessment.authorization, 'none');
  }
});

test('a different request already waiting in the review queue uses the newest instructions on dispatch', async (t) => {
  const f = await fixture(t);
  const { review } = f.setup(async (call) => {
    if (call !== 1) return;
    // Yield once to let the second request queue behind the first in the same chat.
    await nextTurn();
    f.steer(restrict);
  });
  const results = await Promise.all([
    review({ action: 'copy', path: 'frames/first' }),
    review({ action: 'copy', path: 'frames/second' }),
  ]);
  assert.deepEqual(f.prompts, [[task], [task, restrict], [task, restrict]]);
  for (const result of results) assert.equal(result.assessment.authorization, 'none');
});

test('new steering during each assessment eventually stops without accepting a stale allow', async (t) => {
  const f = await fixture(t);
  const { request } = f.setup((call) => {
    if (call <= 3) f.steer('Update ' + call);
  });
  await assert.rejects(request(), { code: 'REVIEW_DEFERRED' });
  assert.deepEqual(f.prompts, [[task], [task, 'Update 1'], [task, 'Update 1', 'Update 2']]);
  assert.equal(f.store.eventsForRun('run', ['input.answered']).length, 0);
  assert.equal(f.store.eventsForRun('run', ['input.deferred']).length, 1);
});

test('cancellation wins even when a new human instruction would trigger another assessment', async (t) => {
  const f = await fixture(t);
  const { request } = f.setup(() => {
    f.steer(extra);
    f.controller.abort();
  });
  await assert.rejects(request(), { name: 'AbortError' });
  assert.equal(f.prompts.length, 1);
  assert.equal(f.store.list('input').length, 0);
});

for (const update of ['stop', 'long message', 'burst'] as const) {
  test(
    'a stale allow cannot survive a ' + update + ' that prevents full reassessment',
    async (t) => {
      const f = await fixture(t);
      const { review } = f.setup((call) => {
        if (call !== 1) return;
        if (update === 'stop') f.steer('请立即停止当前任务！');
        if (update === 'long message') f.steer('x'.repeat(5000) + restrict);
        if (update === 'burst') {
          f.steer(restrict);
          for (let i = 0; i < 12; i++) f.steer('Update ' + i);
        }
      });
      assert.equal((await review()).decision, 'ask');
      assert.equal(f.prompts.length, 1);
    },
  );
}

test('display edits and consumption of a prior grant introduce no new human authorization', async (t) => {
  const f = await fixture(t);
  const parallel = new Inputs(f.store);
  const operation = { command: 'echo fixture', backend: 'approval-host' };
  parallel.grants.create('chat', {
    ...operation,
    repeatableBinding: parallel.grants.binding('chat'),
  });
  const { review } = f.setup(async () => {
    f.store.put('conversation', {
      ...f.conversation,
      title: 'Retitled',
      pinned: true,
      updatedAt: 2,
    });
    await parallel.request(f.run, 'approval', operation, f.controller.signal);
  });
  assert.equal((await review()).decision, 'allow');
  assert.deepEqual(f.prompts, [[task]]);
  assert.equal(parallel.grants.list('chat')[0].remaining, 99);
});

for (const change of [
  'source',
  'action',
  'permission',
  'project scope',
  'human decision',
] as const) {
  test('steering cannot override a concurrent change to ' + change, async (t) => {
    const f = await fixture(t);
    const { review } = f.setup(async (call) => {
      if (call !== 1) return;
      f.steer(extra);
      if (change === 'source') await writeFile(f.script, '# changed after inspection');
      if (change === 'action') f.payload.command = 'echo different operation';
      if (change === 'permission')
        f.store.put('conversation', { ...f.conversation, permission: 'ask' });
      if (change === 'project scope') f.store.put('project', { id: 'project', folders: [] });
      if (change === 'human decision')
        f.store.put('input', {
          id: 'other-approval',
          conversationId: 'chat',
          runId: 'run',
          kind: 'approval',
          status: 'denied',
          answer: 'Do not write files.',
          payload: { action: 'copy', path: 'frames' },
        });
    });
    assert.equal((await review()).decision, 'ask');
    assert.equal(f.prompts.length, 1);
  });
}
