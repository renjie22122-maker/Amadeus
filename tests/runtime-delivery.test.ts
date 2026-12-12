import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Runtime } from '../server/core/runtime.js';
import { TaskBudget } from '../server/core/task-budget.js';
import { projectHistory } from '../server/core/history-projector.js';
import { Store } from '../server/storage/store.js';
import { Configuration } from '../server/services/settings.js';
import { Verification } from '../server/services/verification.js';
import { DelegationManager } from '../server/core/delegation-manager.js';
import type { ModelProvider, ModelRequest } from '../server/providers/protocol.js';
import type { Run, Settings } from '../shared/types.js';

const result = (content: string) => ({
  message: { role: 'assistant' as const, content },
  usage: { input: 12, output: 3, cached: 0, measured: true },
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function fixture(
  t: TestContext,
  complete: ModelProvider['complete'],
  settings: Partial<Settings> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-delivery-'));
  const store = new Store(':memory:'),
    config = new Configuration(join(dir, 'config.json'));
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'model',
        name: 'Test',
        transport: 'openai-chat',
        baseUrl: 'https://example.com',
        model: 'test',
      },
    ],
    defaultProfileId: 'model',
    ...settings,
  });
  const runtime = new Runtime(store, config, dir, () => ({ complete }));
  store.put('conversation', {
    id: 'chat',
    title: 'Delivery',
    profileId: 'model',
    reasoning: 'auto',
    permission: 'ask',
    skillIds: [],
    projectId: null,
    memory: false,
    knowledge: false,
    createdAt: 1,
    updatedAt: 1,
  });
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { runtime, store, config };
}

test('idempotent acceptance commits once, rolls back scheduling, and preserves unselected drafts', async (t) => {
  const offsets: number[] = [];
  let calls = 0;
  const { runtime, store } = await fixture(t, async (req) => {
    ++calls;
    req.onText('🧪');
    req.onText('ok');
    return result('🧪ok');
  });
  runtime.bus.on('delta', (e) => offsets.push(e.offset));
  const options = { clientMessageId: 'once', attachmentIds: ['selected'] };
  for (const id of ['selected', 'other'])
    store.put('attachment', {
      id,
      conversationId: 'chat',
      text: id,
      name: id,
      mime: 'text/plain',
      size: 5,
    });
  assert.throws(
    () =>
      store.transaction(() => {
        runtime.submitMessage('chat', 'ask', options);
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.runMetadata().length, 0);
  assert.equal(store.list('message-receipt').length, 0);
  const done = once(runtime.bus, 'finished');
  const first = runtime.submitMessage('chat', 'ask', options);
  assert.equal(first.duplicate, false);
  assert.equal(runtime.submitMessage('chat', 'ask', options).eventId, first.eventId);
  assert.throws(() => runtime.submitMessage('chat', 'changed', options), {
    code: 'MESSAGE_CONFLICT',
  });
  await done;
  assert.equal(runtime.submitMessage('chat', 'ask', options).duplicate, true);
  assert.equal(calls, 1);
  assert.deepEqual(offsets, [0, 2]);
  assert.equal(store.events('chat', 0, 'user.message').length, 1);
  assert.equal(store.get<any>('attachment', 'selected').messageEventId, first.eventId);
  assert.equal(store.get<any>('attachment', 'other').messageEventId, undefined);
});

test('an internal team message never adopts draft files or clears a user response contract', async (t) => {
  const entered = deferred(),
    release = deferred();
  let calls = 0;
  const { runtime, store } = await fixture(t, async (req) => {
    if (++calls === 1) {
      entered.resolve();
      await release.promise;
      return result('draft');
    }
    assert(
      req.messages.some(
        (m) => m.contextKind === 'runtime-advice' && m.content.includes('team-note'),
      ),
    );
    assert(!JSON.stringify(req.messages).includes('private draft'));
    return result('answer');
  });
  const done = once(runtime.bus, 'finished');
  const run = runtime.start('chat', 'hello');
  await entered.promise;
  try {
    const child = {
      ...run,
      id: 'member',
      conversationId: 'other',
      parentRunId: run.id,
      status: 'completed' as const,
    };
    store.put('run', child);
    store.put('attachment', {
      id: 'draft',
      conversationId: 'chat',
      text: 'private draft',
      name: 'draft',
      mime: 'text/plain',
      size: 20,
    });
    store.put('response-contract', {
      id: run.id,
      format: 'text',
      prefix: '',
      userRequirement: 'plain text',
    });
    runtime.message(child, run.id, 'team-note');
  } finally {
    release.resolve();
  }
  await done;
  assert.equal(store.runHeader(run.id).status, 'completed');
  assert.equal(store.get<any>('attachment', 'draft').messageEventId, undefined);
  assert.equal(store.events('chat', 0, 'user.message').length, 1);
  assert.equal(store.events('chat', 0, 'team.message.received').length, 1);
  assert(store.maybe('response-contract', run.id));
  assert.deepEqual(
    store
      .events('chat', 0, 'assistant.message')
      .filter((e) => e.data.final)
      .map((e) => e.data.text),
    ['answer'],
  );
});

for (const action of ['stop', 'steer'] as const) {
  test('delivery rechecks ' + action + ' after awaiting the verification snapshot', async (t) => {
    const entered = deferred(),
      release = deferred();
    const refresh = Verification.prototype.refresh;
    t.mock.method(
      Verification.prototype,
      'refresh',
      async function (this: Verification, ...args: Parameters<typeof refresh>) {
        entered.resolve();
        await release.promise;
        return refresh.apply(this, args);
      },
    );
    const { runtime, store } = await fixture(t, async (req) =>
      result(req.messages.some((m) => m.content === 'late') ? 'revised' : 'obsolete'),
    );
    const done = once(runtime.bus, 'finished');
    const run = runtime.start('chat', 'first');
    await entered.promise;
    try {
      if (action === 'stop') runtime.stop(run.id);
      else {
        const opts = { clientMessageId: 'late-id', attachmentIds: [] };
        assert(runtime.submitMessage('chat', 'late', opts).queued);
        assert(runtime.submitMessage('chat', 'late', opts).duplicate);
      }
    } finally {
      release.resolve();
    }
    await done;
    assert.equal(store.runHeader(run.id).status, action === 'stop' ? 'interrupted' : 'completed');
    assert.equal(store.pendingUserInbox('chat').length, 0);
    assert.deepEqual(
      store
        .events('chat', 0, 'assistant.message')
        .filter((e) => e.data.final)
        .map((e) => e.data.text),
      action === 'stop' ? [] : ['revised'],
    );
  });
}

test('automatic child wait renews on timeout without a model poll or a premature final', async (t) => {
  let waits = 0,
    calls = 0;
  const { runtime, store } = await fixture(t, async (req) => {
    if (++calls === 1) return result('draft');
    assert(JSON.stringify(req.messages).includes('child result'));
    return result('accepted');
  });
  const done = once(runtime.bus, 'finished');
  const run = runtime.start('chat', 'start');
  store.put('run', {
    ...run,
    id: 'worker',
    parentRunId: run.id,
    conversationId: 'worker-chat',
    status: 'running',
  });
  t.mock.method(DelegationManager.prototype, 'wait', async () => {
    assert.equal(calls, 1);
    assert.equal(store.events('chat', 0, 'assistant.message').length, 0);
    if (++waits === 1) return [{ waitReason: 'timeout', status: 'running', answer: '' }];
    store.transition('worker', 'completed');
    return [{ waitReason: 'completed', status: 'completed', answer: 'child result' }];
  });
  await done;
  assert.equal(waits, 2);
  assert.equal(calls, 2);
  assert.equal(store.finalAnswerForRun(run), 'accepted');
});

test('portable history excludes pending, rejected and superseded responses, retaining copied branch history', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.event('c', null, 'assistant.message', { text: 'branch', final: true });
  store.event('c', 'r', 'user.message', { text: 'request' });
  store.event('c', 'r', 'assistant.message', { text: 'premature', final: true });
  store.event('c', 'r', 'assistant.message', { text: 'verified', final: true });
  store.event('c', 'r', 'assistant.message', { text: 'broken', final: true, incomplete: true });
  store.event('c', 'r', 'user.message', { text: 'resume', origin: 'resume' });
  store.event('c', 'bad', 'assistant.message', { text: 'failed', final: true });
  const pending = store.event('c', 'r', 'user.message', { text: 'pending' });
  const history = projectHistory(
    store.events('c'),
    [
      { id: 'r', status: 'completed' },
      { id: 'bad', status: 'failed' },
    ],
    undefined,
    [{ id: String(pending.id) }],
  );
  assert.deepEqual(
    history.map((e) => e.data.text),
    ['branch', 'request', 'verified'],
  );
});

test('task admission reserves across siblings, caps output, and separates endpoint concurrency', async (t) => {
  const { store, config } = await fixture(t, async () => result('unused'), {
    taskBudget: { maxRequests: 1, maxTokens: 200, maxUsd: 0.01 },
    maxEndpointRequests: 1,
  });
  const budget = new TaskBudget(store, () => config.get());
  const run = {
    id: 'root',
    conversationId: 'chat',
    createdAt: Date.now(),
    parentRunId: null,
  } as Run;
  store.put('run', run);
  budget.initialize(run);
  const child = { ...run, id: 'child', parentRunId: run.id };
  const profile = { ...config.profile('model'), prices: { input: 1, output: 1, cached: 1 } };
  const req: ModelRequest = {
    profile,
    messages: [],
    signal: new AbortController().signal,
    tools: [],
    onText() {},
  };
  const entered = deferred(),
    release = deferred();
  const first = budget.complete(child, req, async (input) => {
    entered.resolve();
    assert(input.profile.maxOutputTokens <= 200);
    await release.promise;
    return result('ok');
  });
  await entered.promise;
  let blocked = true;
  const same = budget.endpoint(profile.baseUrl + '/', req.signal, async () => {
    blocked = false;
  });
  try {
    await budget.endpoint('https://elsewhere.test', req.signal, async () => {
      assert(blocked);
    });
    await assert.rejects(
      budget.complete(
        run,
        { ...req, profile: { ...profile, baseUrl: 'https://elsewhere.test' } },
        async () => result('unused'),
      ),
      { code: 'TASK_BUDGET_REQUESTS' },
    );
  } finally {
    release.resolve();
  }
  await Promise.all([first, same]);
  assert(!blocked);
  const saved = store.get<any>('task-budget', run.id);
  assert.equal(saved.requests, 1);
  assert.equal(saved.reservedTokens, 0);
  assert.equal(saved.tokens, 15);
  assert.equal(saved.usd, 15 / 1e6);
});

test('unknown pricing refuses a cost-capped request before contacting the model', async (t) => {
  let calls = 0;
  const { runtime, store } = await fixture(
    t,
    async () => {
      calls++;
      return result('unexpected');
    },
    { taskBudget: { maxUsd: 1 } },
  );
  const done = once(runtime.bus, 'finished');
  const run = runtime.start('chat', 'test');
  await done;
  assert.equal(calls, 0);
  assert.equal(store.runHeader(run.id).termination?.code, 'TASK_BUDGET_PRICE');
});

test('a task deadline interrupts a pending provider and retains the budget limit reason', async (t) => {
  const { runtime, store } = await fixture(
    t,
    async (req) => {
      await new Promise<void>((_, reject) =>
        req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }),
      );
      return result('unexpected');
    },
    { taskBudget: { maxSeconds: 1 } },
  );
  const done = once(runtime.bus, 'finished');
  const run = runtime.start('chat', 'test');
  await done;
  assert.equal(store.runHeader(run.id).termination?.code, 'TASK_BUDGET_TIME');
});
