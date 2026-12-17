import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoReview } from '../server/services/auto-review.js';
import { TaskBudget } from '../server/core/task-budget.js';
import { AppError } from '../server/foundation/errors.js';
import type { ModelRequest } from '../server/providers/protocol.js';
import { Inputs } from '../server/services/approvals.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import type { Run } from '../shared/types.js';
function approved() {
  return JSON.stringify({
    risk: 'low',
    authorization: 'explicit',
    evidence: [0],
    bounded: true,
    effectsKnown: true,
    sensitiveData: false,
    securityChange: false,
    reason: 'Explicit bounded read',
  });
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'agentdemo-review-'));
  const store = new Store(join(dir, 'db.sqlite')),
    config = new Configuration(join(dir, 'settings.json'));
  config.save({
    ...{ ...config.get(), commandBackend: 'approval-host' as const },
    profiles: [
      {
        id: 'test',
        name: 'Test',
        transport: 'openai-chat',
        baseUrl: 'https://review.example',
        model: 'test',
      },
    ],
    defaultProfileId: 'test',
  });
  store.put('conversation', { id: 'chat', permission: 'auto' });
  const run = {
    id: 'run',
    conversationId: 'chat',
    profileId: 'test',
    status: 'running',
    checkpoints: [],
  } as unknown as Run;
  store.put('run', run);
  store.event('chat', 'run', 'user.message', { content: 'Read the requested file.' });
  return { store, config, run };
}
test('automatic approval is a separate tool-free request and records its rationale and usage', async () => {
  const f = await setup();
  let count = 0;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async (req) => {
      count++;
      assert.equal(req.tools.length, 0);
      const env = JSON.parse(req.messages[1].content);
      assert.equal(env.network, 'host');
      assert.equal(env.cwdIsSecurityBoundary, false);
      return {
        message: {
          role: 'assistant',
          content: approved(),
        },
        usage: { input: 20, output: 10, cached: 0, measured: true },
      };
    },
  }));
  const inputs = new Inputs(f.store, (...args) => review.review(...args));
  const answer = await inputs.request(
    f.run,
    'approval',
    { command: 'echo hello' },
    new AbortController().signal,
  );
  assert.match(answer, /Approved by automatic/);
  assert.equal(count, 1);
  assert.equal(f.store.list<any>('approval-review')[0].usage.input, 20);
  assert.equal(f.store.list<any>('input')[0].status, 'answered');
  f.store.close();
});
test('review failure, malformed output and explicit human gates all require a person', async () => {
  const f = await setup();
  for (const content of ['not JSON', '{"decision":"allow"}']) {
    const review = new AutoReview(f.store, f.config, () => ({
      complete: async () => ({
        message: { role: 'assistant', content },
        usage: { input: 1, output: 1, cached: 0, measured: true },
      }),
    }));
    assert.equal((await review.review(f.run, {}, new AbortController().signal)).decision, 'ask');
  }
  let called = false;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async () => {
      called = true;
      throw Error();
    },
  }));
  assert.equal(
    (await review.review(f.run, { forceHuman: true }, new AbortController().signal)).decision,
    'ask',
  );
  assert.equal(called, false);
  assert.equal((await review.review(f.run, {}, new AbortController().signal)).decision, 'ask');
  f.store.close();
});
test('ask mode bypasses reviewer and mode changes invalidate automatic permission', async () => {
  const f = await setup();
  let count = 0;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async () => {
      count++;
      f.store.put('conversation', { id: 'chat', permission: 'ask' });
      return {
        message: { role: 'assistant', content: approved() },
        usage: { input: 1, output: 1, cached: 0, measured: true },
      };
    },
  }));
  assert.equal((await review.review(f.run, {}, new AbortController().signal)).decision, 'ask');
  assert.equal(await review.review(f.run, {}, new AbortController().signal), null);
  assert.equal(count, 1);
  f.store.close();
});

test('only exact built-in queries shortcut review; composed commands and high risk do not', async () => {
  const f = await setup();
  let calls = 0;
  const reviewer = new AutoReview(f.store, f.config, () => ({
    complete: async () => {
      calls++;
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            ...JSON.parse(approved()),
            risk: 'unknown',
            authorization: 'unknown',
          }),
        },
        usage: { input: 1, output: 1, cached: 0, measured: true },
      };
    },
  }));
  try {
    const signal = new AbortController().signal;
    assert.equal(
      (await reviewer.review(f.run, { command: 'cd', cwd: '.', backend: 'approval-host' }, signal))
        .decision,
      'allow',
    );
    assert.equal(calls, 0);
    for (const command of ['cd & echo other', 'cd > changed.txt', 'pwd', 'ver', 'python test.py'])
      assert.equal(
        (await reviewer.review(f.run, { command, cwd: '.', backend: 'approval-host' }, signal))
          .decision,
        'ask',
      );
    assert.equal(calls, 5);
    assert.equal(
      (
        await reviewer.review(
          f.run,
          { command: 'git push', cwd: '.', backend: 'approval-host' },
          signal,
        )
      ).decision,
      'ask',
    );
    assert.equal(calls, 6);
    assert.equal(
      (await reviewer.review(f.run, { command: 'git push', forceHuman: true }, signal)).decision,
      'ask',
    );
    assert.equal(calls, 6);
  } finally {
    f.store.close();
  }
});

test('new instructions, configuration or changed action invalidate approval', async () => {
  for (const change of ['message', 'execution', 'action']) {
    const f = await setup(),
      payload = { command: 'echo hello' };
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: async () => {
        if (change === 'message') f.store.event('chat', 'run', 'user.message', { content: 'Stop' });
        if (change === 'execution')
          f.store.put('conversation', {
            id: 'chat',
            permission: 'auto',
            execution: { backend: 'approval-host', network: 'host' },
          });
        if (change === 'action') payload.command = 'different action';
        return {
          message: { role: 'assistant', content: approved() },
          usage: { input: 1, output: 1, cached: 0, measured: true },
        };
      },
    }));
    try {
      const result = await reviewer.review(f.run, payload, new AbortController().signal);
      assert.equal(result.decision, 'ask');
      assert.match(result.reason, /changed/);
      assert.equal(result.policyVersion, '2026-12-14.3');
    } finally {
      f.store.close();
    }
  }
});

test('reviewer sees same-session manual decisions only, never automatic grants as human authority', async () => {
  const f = await setup();
  for (const [id, chat, auto] of [
    ['human', 'chat', false],
    ['other', 'other', false],
    ['machine', 'chat', true],
  ] as const) {
    f.store.put('input', {
      id,
      conversationId: chat,
      kind: 'approval',
      status: 'answered',
      answer: 'Approved once',
      payload: { command: 'echo hello', ...(auto ? { autoReview: { decision: 'allow' } } : {}) },
    });
  }
  const reviewer = new AutoReview(f.store, f.config, () => ({
    complete: async (req) => {
      const evidence = JSON.parse(req.messages[1].content);
      assert.deepEqual(
        evidence.humanDecisions.map((d: any) => d.id),
        ['human'],
      );
      assert.match(evidence.humanDecisions[0].scope, /one-time/);
      return {
        message: { role: 'assistant', content: approved() },
        usage: { input: 1, output: 1, cached: 0, measured: true },
      };
    },
  }));
  try {
    await reviewer.review(f.run, { command: 'echo hello' }, new AbortController().signal);
  } finally {
    f.store.close();
  }
});

test('review clarification pauses exact action; alternative returns denial without executing', async () => {
  const f = await setup();
  const inputs = new Inputs(f.store, async () => ({
    decision: 'ask',
    reason: 'Need target confirmation',
    assessment: { clarification: 'May I write only the specified report?' },
  }));
  try {
    const waiting = inputs.request(
      f.run,
      'approval',
      { command: 'example' },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 0));
    const item = f.store.list<any>('input')[0];
    assert.equal(item.payload.clarification, 'May I write only the specified report?');
    assert.equal(f.store.get<any>('run', 'run').status, 'waiting_approval');
    const rejected = assert.rejects(waiting, (error: any) => error.code === 'APPROVAL_DENIED');
    inputs.answer(item.id, 'Use a read-only alternative instead', false);
    await rejected;
    assert.equal(f.store.get<any>('run', 'run').status, 'running');
    assert.equal(f.store.get<any>('input', item.id).status, 'denied');
  } finally {
    f.store.close();
  }
});

test('review source reuse is bounded and never forwarded to a separate profile', async () => {
  const { reviewEvidence } = await import('../server/services/review-evidence.js');
  const run: any = {
    checkpoints: Array.from({ length: 5 }, (_, i) => [
      {
        role: 'assistant',
        calls: [{ id: String(i), name: 'read_file', arguments: { path: 'source' + i } }],
      },
      { role: 'tool', callId: String(i), content: 'x'.repeat(9000) },
    ]).flat(),
  };
  const included: any = reviewEvidence(run, true);
  assert.equal(included.reads.length, 3);
  assert.equal(included.reads[0].content.length, 8000);
  assert.equal(included.reads[0].truncated, true);
  assert.equal((reviewEvidence(run, false) as any).reads, undefined);
});

test('waiting for approval has no expiry and consumes no execution deadline', async () => {
  const f = await setup();
  const inputs = new Inputs(f.store);
  try {
    const waiting = inputs.request(
      f.run,
      'approval',
      { command: 'echo pending' },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 60));
    const input = f.store.list<any>('input')[0];
    assert.equal(input.status, 'pending');
    assert.equal(f.store.get<any>('run', 'run').status, 'waiting_approval');
    inputs.answer(input.id, 'Approved', true);
    assert.equal(await waiting, 'Approved');
  } finally {
    f.store.close();
  }
});

test('reviewer reads literal scoped scripts, excludes escapes and notices changed bytes', async () => {
  const { inspectReviewSources } = await import('../server/services/review-evidence.js');
  const { FileScope } = await import('../server/services/paths.js');
  const { writeFile, mkdir } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'review-source-'));
  const work = join(root, 'work');
  await mkdir(work);
  await writeFile(join(root, 'outside.py'), 'secret');
  await writeFile(join(work, 'check.py'), 'print(1)');
  const files = new FileScope([work]);
  const payload = { cwd: work, command: 'python check.py && python ../outside.py' };
  const first = await inspectReviewSources(files, payload);
  assert.equal(first[0].content, 'print(1)');
  assert.equal(first[1].status, 'unavailable');
  assert.equal(JSON.stringify(first).includes('secret'), false);
  await writeFile(join(work, 'check.py'), 'print(2)');
  assert.notEqual((await inspectReviewSources(files, payload))[0].sha256, first[0].sha256);
  assert.deepEqual(await inspectReviewSources(files, { ...payload, cwd: root }), []);
});

test('review failure identifies invalid response versus provider error without leaking body', async () => {
  const f = await setup();
  try {
    const invalid = new AutoReview(f.store, f.config, () => ({
      complete: async () => ({
        message: { role: 'assistant', content: 'not JSON' },
        usage: { input: 100, output: 3, cached: 0, measured: true },
      }),
    }));
    const result = await invalid.review(f.run, {}, new AbortController().signal);
    assert.equal(result.failureCode, 'REVIEW_INVALID_RESPONSE');
    assert.equal(result.usage.input, 200);
    const failed = new AutoReview(f.store, f.config, () => ({
      complete: async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('secret-key-do-not-log'), { code: 'ECONNRESET' }),
        });
      },
    }));
    const failure = await failed.review(f.run, {}, new AbortController().signal);
    assert.equal(failure.failureCode, 'REVIEW_PROVIDER_FAILED');
    assert.equal(failure.providerFailure.transportCode, 'ECONNRESET');
    assert.equal(failure.providerFailure.category, 'network');
    assert.ok(!JSON.stringify(failure).includes('secret-key'));
  } finally {
    f.store.close();
  }
});
test('global test-runner termination requires human scope review without spending reviewer tokens', async () => {
  const f = await setup();
  let calls = 0;
  try {
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: async () => {
        calls++;
        throw Error('unreachable');
      },
    }));
    const result = await reviewer.review(
      f.run,
      {
        command:
          "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '--test' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
      },
      new AbortController().signal,
    );
    assert.equal(result.decision, 'ask');
    assert.equal(result.failureCode, 'UNSCOPED_PROCESS_TERMINATION');
    assert.equal(calls, 0);
  } finally {
    f.store.close();
  }
});
test('package review follows concrete lifecycle scripts without executing them', async () => {
  const { inspectReviewSources } = await import('../server/services/review-evidence.js');
  const { FileScope } = await import('../server/services/paths.js');
  const { writeFile, rm } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'package-review-'));
  try {
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        scripts: { pretest: 'node before.js', test: 'node check.js', posttest: 'node after.js' },
      }),
    );
    for (const file of ['before.js', 'check.js', 'after.js'])
      await writeFile(join(dir, file), 'console.log("synthetic test")');
    const sources = await inspectReviewSources(new FileScope([dir]), {
      cwd: dir,
      command: 'npm test',
    });
    for (const file of ['package.json', 'before.js', 'check.js', 'after.js'])
      assert.ok(sources.some((s) => s.path.endsWith(file) && s.status === 'read'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('identical in-flight reviews share inference but never cache completed permissions', async () => {
  const f = await setup();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async () => {
      calls++;
      await gate;
      return {
        message: { role: 'assistant', content: approved() },
        usage: { input: 100, output: 10, cached: 80, measured: true },
      };
    },
  }));
  const signal = new AbortController().signal;
  const first = review.review(f.run, { command: 'echo hello' }, signal);
  const second = review.review(f.run, { command: 'echo hello' }, signal);
  await new Promise((r) => setTimeout(r, 30));
  release();
  const results = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(results.filter((r) => r.usage).length, 1);
  assert.equal(results[1].sharedReviewId, results[0].id);
  assert.equal(results[0].cache.hitRate, 0.8);
  await review.review(f.run, { command: 'echo hello' }, signal);
  assert.equal(calls, 2);
  f.store.close();
});

test('malformed assessment gets one format repair without weakening gates', async () => {
  const f = await setup();
  let calls = 0;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async () => ({
      message: { role: 'assistant', content: ++calls === 1 ? 'bad json' : approved() },
      usage: { input: 2, output: 3, cached: 0, measured: true },
    }),
  }));
  try {
    const result = await review.review(f.run, { command: 'inspect' }, new AbortController().signal);
    assert.equal(result.decision, 'allow');
    assert.equal(calls, 2);
    assert.equal(result.formatRepairAttempts, 1);
    assert.equal(result.usage.input, 4);
  } finally {
    f.store.close();
  }
});

test('a dropped stream before the first event shares the single repair slot and deadline', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  const signals: AbortSignal[] = [];
  const usage = { input: 4, output: 0, cached: 1, measured: true };
  for (const response of [approved(), 'invalid']) {
    signals.length = 0;
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: async (req) => {
        signals.push(req.signal);
        assert.deepEqual(req.tools, []);
        assert.match(req.messages[0].content, /Required JSON Schema/);
        if (signals.length === 1)
          throw Object.assign(new AppError('MODEL_NETWORK', 'private-response-body'), {
            phase: 'stream',
            streamDiagnostic: { eventCount: 0 },
            usage,
          });
        return { message: { role: 'assistant', content: response }, usage };
      },
    }));
    const result = await reviewer.review(f.run, {}, new AbortController().signal);
    assert.equal(signals.length, 2);
    assert.equal(signals[0], signals[1]);
    assert.equal(result.decision, response === 'invalid' ? 'ask' : 'allow');
    assert.equal(result.emptyResponseRetries, 1);
    assert.equal(result.formatRepairAttempts, undefined);
    assert.equal(result.usage.input, 8);
    assert.equal(result.firstFailureCode, 'MODEL_NETWORK');
    assert.equal(JSON.stringify(result).includes('private-response-body'), false);
    if (response === 'invalid') assert.equal(result.failureCode, 'REVIEW_INVALID_RESPONSE');
  }
});

const receipt = { input: 10, output: 6, cached: 3, measured: true };
function truncated(req: ModelRequest, text = '') {
  if (text) req.onText(text);
  return Object.assign(new AppError('MODEL_INCOMPLETE', 'private-provider-body'), {
    finishReason: 'length',
    answerCharacters: text.length,
    reasoningCharacters: 7000,
    pendingToolCalls: 0,
    usage: receipt,
  });
}

test('truncation gets a single tool-free reassessment with the same evidence and deadline', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  for (const [outputStrategy, outputLimit, maxOutputTokens, expected] of [
    ['adaptive', 6200, 1024, [4096, 6200]],
    ['custom', 10000, 2048, [2048, 2048]],
    ['maximum', 100000, 4096, [4096, 8192]],
    ['maximum', 2000, 4096, [2000, 2000]],
  ] as const) {
    const profile = {
      ...f.config.profile('test'),
      outputStrategy,
      outputLimit,
      maxOutputTokens,
      prices: { input: 1, output: 2, cached: 0 },
    };
    f.config.save({ ...f.config.get(), profiles: [profile] });
    const requests: ModelRequest[] = [];
    const review = new AutoReview(f.store, f.config, () => ({
      complete: async (req) => {
        requests.push(req);
        if (requests.length === 1) throw truncated(req, '{"reason":"private-partial');
        return { message: { role: 'assistant', content: approved() }, usage: receipt };
      },
    }));
    const result = await review.review(f.run, { action: 'read' }, new AbortController().signal);
    assert.equal(result.decision, 'allow');
    assert.deepEqual(
      requests.map((r) => r.profile.maxOutputTokens),
      expected,
    );
    assert.ok(requests.every((r) => r.tools.length === 0));
    assert.deepEqual(requests[0].messages[1], requests[1].messages[1]);
    assert.equal(requests[0].signal, requests[1].signal);
    assert.match(requests[1].messages[0].content, /Required JSON Schema/);
    assert.equal(result.firstFailureCode, 'MODEL_INCOMPLETE');
    assert.equal(result.outputRepairAttempts, 1);
    assert.deepEqual(result.usage, { input: 20, output: 12, cached: 6, measured: true });
    assert.equal(result.estimatedUsd, 38 / 1e6);
    assert.doesNotMatch(JSON.stringify([result, requests[1].messages]), /private-/);
    assert.equal(f.config.profile('test').maxOutputTokens, maxOutputTokens);
  }
});

test('reasoning-only, empty and missing-finish responses use one repair slot per review', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  for (const mode of ['empty', 'thinking', 'missing finish', 'missing schema', 'retry truncated']) {
    const calls: number[] = [];
    const review = new AutoReview(f.store, f.config, () => ({
      complete: async (req) => {
        calls.push(req.profile.maxOutputTokens);
        if (calls.length === 1) {
          if (mode === 'empty')
            return { message: { role: 'assistant', content: '' }, usage: receipt };
          if (mode === 'thinking')
            throw Object.assign(new AppError('EMPTY_RESPONSE', 'no visible output'), {
              reasoningCharacters: 9200,
              usage: receipt,
            });
          if (mode === 'missing finish')
            throw Object.assign(new AppError('MODEL_INCOMPLETE', 'no finish'), {
              finishReason: '',
              usage: receipt,
            });
          throw truncated(req);
        }
        if (mode === 'retry truncated') throw truncated(req);
        return {
          message: { role: 'assistant', content: mode === 'missing schema' ? '{}' : approved() },
          usage: receipt,
        };
      },
    }));
    const result = await review.review(f.run, {}, new AbortController().signal);
    assert.equal(calls.length, 2);
    if (mode === 'thinking') assert.deepEqual(calls, [4096, 8192]);
    const failed = mode === 'missing schema' || mode === 'retry truncated';
    assert.equal(result.decision, failed ? 'ask' : 'allow');
    assert.equal(result.usage.output, 12);
    if (mode === 'retry truncated') assert.equal(result.providerFailure.code, 'MODEL_INCOMPLETE');
    if (mode === 'missing schema') assert.equal(result.failureCode, 'REVIEW_INVALID_RESPONSE');
  }
});

test('incomplete safety restrictions, pending tools and non-length stops cannot be retried into an allow', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  for (const first of [
    '{"effectsKnown":false}',
    '{"risk":"unknown",',
    '{"authorization":"none"}',
    '{"decision":"deny",',
    '{"bounded":false}',
    '{"sensitiveData":true}',
    '{"securityChange":true}',
    '{"clarification":"Confirm authorization?"}',
    'tool',
    'filter',
    'streamed restriction',
  ]) {
    let calls = 0;
    const review = new AutoReview(f.store, f.config, () => ({
      complete: async (req) => {
        if (++calls === 1) {
          if (first === 'tool') throw Object.assign(truncated(req), { pendingToolCalls: 1 });
          if (first === 'filter')
            throw Object.assign(truncated(req), { finishReason: 'content_filter' });
          if (first === 'streamed restriction') throw truncated(req, '{"effectsKnown":false,');
        }
        return {
          message: { role: 'assistant', content: calls === 1 ? first : approved() },
          usage: receipt,
        };
      },
    }));
    const result = await review.review(f.run, {}, new AbortController().signal);
    assert.equal(calls, 1, first);
    assert.equal(result.decision, 'ask', first);
  }
});

test('a recovered assessment superseded by new instructions is invalidated and never replenishes its repair slot', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  let calls = 0;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async (req) => {
      if (++calls === 1) throw truncated(req);
      if (calls === 2)
        f.store.event('chat', 'run', 'user.message', { content: 'Only read the index.' });
      if (calls === 3) {
        assert.match(req.messages[1].content, /Only read the index/);
        throw truncated(req);
      }
      return { message: { role: 'assistant', content: approved() }, usage: receipt };
    },
  }));
  const result = await review.review(f.run, {}, new AbortController().signal);
  assert.equal(calls, 3);
  assert.equal(result.decision, 'ask');
  assert.equal(result.refreshCount, 1);
  assert.equal(result.usage.output, 18);
  assert.equal(f.store.list('approval-review').length, 1);
});

test('truncated concurrent reviews share inference, receipts and the host budget', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  const budget = new TaskBudget(f.store, () => ({
    ...f.config.get(),
    taskBudget: { maxRequests: 2 },
  }));
  budget.initialize(f.run);
  let calls = 0;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: (req) =>
      budget.complete(f.run, req, async (input) => {
        if (++calls === 1) throw truncated(input);
        return { message: { role: 'assistant', content: approved() }, usage: receipt };
      }),
  }));
  const signal = new AbortController().signal;
  const results = await Promise.all([
    review.review(f.run, {}, signal),
    review.review(f.run, {}, signal),
  ]);
  assert.ok(results.every((r) => r.decision === 'allow'));
  assert.equal(
    results.reduce((n, r) => n + (r.usage?.output ?? 0), 0),
    12,
  );
  assert.equal((await review.review(f.run, {}, signal)).decision, 'ask');
  assert.equal(calls, 2);
});

test('a replacement assessment cannot bypass the authorization and risk gates or call tools', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  for (const change of [
    { authorization: 'none' },
    { risk: 'high' },
    { effectsKnown: false },
    { bounded: false },
    { sensitiveData: true },
    { securityChange: true },
    { evidence: [91] },
    { calls: [{ id: 'x', name: 'test', arguments: {} }] },
  ]) {
    let calls = 0;
    const review = new AutoReview(f.store, f.config, () => ({
      complete: async (req) => {
        if (++calls === 1) throw truncated(req);
        return {
          message: {
            role: 'assistant',
            content:
              'calls' in change
                ? approved()
                : JSON.stringify({ ...JSON.parse(approved()), ...change }),
            calls: change.calls,
          },
          usage: receipt,
        };
      },
    }));
    const result = await review.review(f.run, {}, new AbortController().signal);
    assert.equal(calls, 2);
    assert.equal(result.decision, 'ask');
  }
});

test('partial output, explicit decisions and exhausted connection retries never trigger a fresh assessment', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  for (const reply of [
    Object.assign(new AppError('MODEL_NETWORK', 'partial stream'), {
      phase: 'stream',
      streamDiagnostic: { eventCount: 1 },
    }),
    Object.assign(new AppError('MODEL_NETWORK', 'connect'), { phase: 'connect' }),
    Object.assign(new AppError('EMPTY_RESPONSE', 'pending tool'), { pendingToolCalls: 1 }),
    new AppError('MODEL_HTTP_429', 'rate limited'),
    '{"decision":"deny"}',
    '{"allow":false}',
    JSON.stringify({
      ...JSON.parse(approved()),
      authorization: 'unknown',
      clarification: 'Confirm scope',
    }),
  ]) {
    let calls = 0;
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: async () => {
        calls++;
        if (reply instanceof Error) throw reply;
        return {
          message: { role: 'assistant', content: reply },
          usage: { input: 5, output: 5, cached: 0, measured: true },
        };
      },
    }));
    const result = await reviewer.review(f.run, {}, new AbortController().signal);
    assert.equal(result.decision, 'ask');
    assert.equal(calls, 1);
  }
});

test('an empty review cannot escape task budgets, changed evidence or cancellation', async (t) => {
  const f = await setup();
  t.after(() => f.store.close());
  const budget = new TaskBudget(f.store, () => ({
    ...f.config.get(),
    taskBudget: { maxRequests: 1 },
  }));
  budget.initialize(f.run);
  for (const stop of ['budget', 'change', 'cancel']) {
    const controller = new AbortController();
    let calls = 0;
    const failed = async (): Promise<never> => {
      calls++;
      if (stop === 'cancel') controller.abort();
      if (stop === 'change') f.store.event('chat', 'run', 'user.message', { content: 'New scope' });
      throw new AppError('EMPTY_RESPONSE', 'no assessment');
    };
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: (req) => (stop === 'budget' ? budget.complete(f.run, req, failed) : failed()),
    }));
    const result = reviewer.review(f.run, {}, controller.signal);
    if (stop === 'cancel') await assert.rejects(result, { name: 'AbortError' });
    else assert.equal((await result).decision, 'ask');
    assert.equal(calls, 1);
  }
});

test('an otherwise eligible review missing its authorization citation gets one independent reassessment', async () => {
  const f = await setup();
  let calls = 0;
  const review = new AutoReview(f.store, f.config, () => ({
    complete: async () => ({
      message: {
        role: 'assistant',
        content: JSON.stringify({ ...JSON.parse(approved()), evidence: ++calls === 1 ? [] : [0] }),
      },
      usage: { input: 2, output: 3, cached: 0, measured: true },
    }),
  }));
  try {
    const result = await review.review(f.run, { command: 'inspect' }, new AbortController().signal);
    assert.equal(result.decision, 'allow');
    assert.equal(calls, 2);
  } finally {
    f.store.close();
  }
});
test('missing human citations in a partially understood action are repaired once without erasing uncertainty', async () => {
  for (const second of [[0], [93]]) {
    const f = await setup();
    let calls = 0;
    try {
      const reviewer = new AutoReview(f.store, f.config, () => ({
        complete: async (req) => {
          calls++;
          if (calls === 2) assert.match(req.messages[0].content, /only from \[0\]/);
          return {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                ...JSON.parse(approved()),
                risk: 'medium',
                authorization: 'implicit',
                evidence: calls === 1 ? [0, 92] : second,
                effectsKnown: calls !== 1,
              }),
            },
            usage: { input: 4, output: 2, cached: 0, measured: true },
          };
        },
      }));
      const review = await reviewer.review(
        f.run,
        { command: 'python script.py' },
        new AbortController().signal,
      );
      assert.equal(calls, 2);
      assert.equal(review.citationRepair, true);
      assert.equal(review.decision, 'ask');
      assert.equal(review.replan?.kind, second[0] === 0 ? 'inspect' : undefined);
      assert.equal(review.usage.input, 8);
    } finally {
      f.store.close();
    }
  }
});

test('independent commands each receive their own evidence repair allowance up to the overall cap', async () => {
  const f = await setup();
  let n = 0;
  try {
    f.store.put('conversation', { id: 'chat', permission: 'auto', continuousReview: true });
    const inputs = new Inputs(f.store, async () => ({
      decision: 'ask',
      cache: { requestHash: 'hash-' + ++n },
      replan: { kind: 'inspect', instruction: 'Check the requested script.' },
    }));
    for (let i = 0; i < 12; i++)
      await assert.rejects(
        inputs.request(
          f.run,
          'approval',
          { command: 'script ' + Math.floor(i / 3) },
          new AbortController().signal,
        ),
        { code: 'REVIEW_NEEDS_EVIDENCE' },
      );
    assert.equal(f.store.list('review-replan').length, 12);
    await assert.rejects(
      inputs.request(f.run, 'approval', { command: 'script new' }, new AbortController().signal),
      { code: 'REVIEW_DEFERRED' },
    );
    assert.equal(f.store.list('review-replan').length, 12);
    assert.equal(f.store.pendingInputs().length, 0);
  } finally {
    f.store.close();
  }
});

test('a script must be present and unchanged under the selected working directory even if a reviewer infers approval', async (t) => {
  const { FileScope } = await import('../server/services/paths.js');
  const { mkdir, writeFile, rm } = await import('node:fs/promises');
  const { prepareCommandReview } = await import('../server/services/command-review-binding.js');
  const root = await mkdtemp(join(tmpdir(), 'review-actual-script-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await setup();
  t.after(() => f.store.close());
  const folder = join(root, 'episode');
  const script = join(folder, 'check.py');
  const files = new FileScope([root]);
  const request = {
    command: 'cd /d "episode" && python -X utf8 check.py audit > audit.log 2>&1',
    cwd: root,
    backend: 'approval-host',
  };
  await mkdir(folder);
  await writeFile(join(root, 'check.py'), 'ROOT_DECOY');
  let change = false;
  const reviewer = new AutoReview(
    f.store,
    f.config,
    () => ({
      complete: async (req) => {
        assert.doesNotMatch(req.messages[1].content, /ROOT_DECOY/);
        if (change) await writeFile(script, 'modified');
        return {
          message: { role: 'assistant', content: approved() },
          usage: { input: 10, output: 2, cached: 0, measured: true },
        };
      },
    }),
    async () => files,
  );
  const inputs = new Inputs(f.store, (...args) => reviewer.review(...args));
  const signal = new AbortController().signal;
  await assert.rejects(inputs.request(f.run, 'approval', request, signal), {
    code: 'REVIEW_NEEDS_EVIDENCE',
  });
  await assert.rejects(inputs.request(f.run, 'approval', request, signal), {
    code: 'REVIEW_DEFERRED',
  });
  assert.equal(f.store.pendingInputs().length, 0);
  assert.equal(f.store.list<any>('input')[0].status, 'deferred');
  assert.equal(f.store.list<any>('approval-review')[0].sourceEvidence[0].reasonCode, 'missing');
  await writeFile(script, 'SCOPED_SCRIPT');
  const { binding } = await prepareCommandReview(files, request);
  const action = { ...request, commandSourceBinding: binding };
  const reviewed = await reviewer.review(f.run, action, signal);
  assert.equal(reviewed.decision, 'allow');
  assert.equal(reviewed.sourceEvidence[0].path, '@0/episode/check.py');
  assert.doesNotMatch(JSON.stringify(reviewed), /SCOPED_SCRIPT/);
  change = true;
  await assert.rejects(inputs.request(f.run, 'approval', action, signal), {
    code: 'REVIEW_SOURCE_CHANGED',
  });
  const changed = await reviewer.review(f.run, action, signal);
  assert.equal(changed.sourceChanged, true);
  assert.equal(changed.decision, 'ask');
  assert.equal(changed.usage, undefined);
  assert.equal(f.store.unknownEffects('chat').length, 0);
});

test('concurrent malformed reviews share one bounded repair and count usage once', async () => {
  const f = await setup();
  let calls = 0;
  try {
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: async () => {
        const count = ++calls;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          message: { role: 'assistant', content: count === 1 ? 'invalid' : approved() },
          usage: { input: 100, output: 3, cached: 0, measured: true },
        };
      },
    }));
    const signal = new AbortController().signal;
    const results = await Promise.all([
      reviewer.review(f.run, {}, signal),
      reviewer.review(f.run, {}, signal),
    ]);
    assert.equal(calls, 2);
    assert.ok(results.every((r) => r.decision === 'allow'));
    assert.equal(
      results.reduce((n, r) => n + (r.usage?.input || 0), 0),
      200,
    );
  } finally {
    f.store.close();
  }
});

test('evidence repairs return to the agent without approval or side effects and stop at three', async () => {
  const f = await setup();
  let count = 0;
  try {
    const inputs = new Inputs(f.store, async () => ({
      id: 'r' + count,
      decision: 'ask',
      cache: { requestHash: 'evidence' + count++ },
      replan: {
        kind: 'inspect',
        instruction: 'Read the target process ownership and active task status.',
      },
    }));
    for (let n = 0; n < 3; n++) {
      await assert.rejects(
        inputs.request(
          f.run,
          'approval',
          { command: 'scoped-operation' },
          new AbortController().signal,
        ),
        /REVIEW_NEEDS_EVIDENCE|NOT started/,
      );
      assert.equal(f.store.list<any>('input').length, 0);
      assert.equal(f.store.get<any>('run', f.run.id).status, 'running');
    }
    assert.equal(f.store.list<any>('review-replan').length, 3);
    const pending = inputs.request(
      f.run,
      'approval',
      { command: 'scoped-operation' },
      new AbortController().signal,
    );
    const rejected = assert.rejects(pending, /User denied/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const item = f.store.list<any>('input')[0];
    assert.equal(item.status, 'pending');
    inputs.answer(item.id, 'No', false);
    await rejected;
  } finally {
    f.store.close();
  }
});
test('unchanged evidence cannot repeatedly defer a human decision', async () => {
  const f = await setup();
  try {
    const inputs = new Inputs(f.store, async () => ({
      decision: 'ask',
      cache: { requestHash: 'same' },
      replan: { kind: 'revise', instruction: 'Use a narrower target.' },
    }));
    await assert.rejects(
      inputs.request(f.run, 'approval', {}, new AbortController().signal),
      /NOT started/,
    );
    const pending = inputs.request(f.run, 'approval', {}, new AbortController().signal);
    const rejected = assert.rejects(pending, /User denied/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inputs.answer(f.store.list<any>('input')[0].id, 'No', false);
    await rejected;
    assert.equal(f.store.list<any>('review-replan').length, 1);
  } finally {
    f.store.close();
  }
});
test('remediation is never an authorization and allows high-risk inspection but excludes critical risk and missing consent', async () => {
  const { decideAssessment } = await import('../server/services/review-policy.js');
  const base = {
    ...JSON.parse(approved()),
    risk: 'unknown',
    effectsKnown: false,
    remediation: { kind: 'inspect', instruction: 'Inspect scoped source.' },
  };
  const fixable = decideAssessment(base, [0]);
  assert.equal(fixable.decision, 'ask');
  assert.equal(fixable.replan?.kind, 'inspect');
  const high = decideAssessment({ ...base, risk: 'high' }, [0]);
  assert.equal(high.decision, 'ask');
  assert.equal(high.replan?.kind, 'inspect');
  for (const change of [
    { risk: 'critical' },
    { authorization: 'none' },
    { authorization: 'unknown' },
    { securityChange: true },
    { sensitiveData: true },
    { evidence: [99] },
  ]) {
    const review = decideAssessment({ ...base, ...change }, [0]);
    assert.equal(review.decision, 'ask');
    assert.equal(review.replan, undefined);
  }
});

test('format repair receives precise schema issue but never fabricates missing safety fields', async () => {
  const f = await setup();
  let calls = 0;
  try {
    const reviewer = new AutoReview(f.store, f.config, () => ({
      complete: async (req) => {
        calls++;
        if (calls === 2) {
          assert.match(req.messages[0].content, /Required JSON Schema/);
          assert.match(req.messages[0].content, /Validation issues/);
          assert.match(req.messages[0].content, /effectsKnown/);
        }
        return {
          message: {
            role: 'assistant',
            content: JSON.stringify({
              risk: 'low',
              authorization: 'explicit',
              evidence: [0],
              bounded: true,
              sensitiveData: false,
              securityChange: false,
              reason: 'in scope',
            }),
          },
          usage: { input: 20, output: 20, cached: 0, measured: true },
        };
      },
    }));
    const result = await reviewer.review(f.run, {}, new AbortController().signal);
    assert.equal(calls, 2);
    assert.equal(result.decision, 'ask');
    assert.equal(result.failureCode, 'REVIEW_INVALID_RESPONSE');
    assert.equal(result.validationIssue.category, 'schema');
    assert.equal(result.repairValidationIssue.category, 'schema');
  } finally {
    f.store.close();
  }
});
