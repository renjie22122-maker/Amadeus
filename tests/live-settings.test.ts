import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Conversation, ModelMessage, PendingInput, ToolCall } from '../shared/types.js';
import { Runtime } from '../server/core/runtime.js';
import { createApp } from '../server/http/app.js';
import type { ModelProvider, ModelRequest } from '../server/providers/protocol.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';

const reply = (content: string, extra: Partial<ModelMessage> = {}) => ({
  message: { role: 'assistant' as const, content, ...extra },
  usage: { input: 10, output: 2, cached: 0, measured: true },
});
const read: ToolCall = { id: 'read-one', name: 'read_file', arguments: { path: 'notes.txt' } };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'live-settings-'));
  const directory = join(root, 'state');
  const workspace = join(root, 'workspace');
  await mkdir(directory);
  await mkdir(workspace);
  await writeFile(join(workspace, 'notes.txt'), 'observation from the first step');
  const store = new Store(join(directory, 'fixture.sqlite'));
  const config = new Configuration(join(directory, 'settings.json'));
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'first',
        name: 'First model',
        model: 'first-model',
        baseUrl: 'https://first.invalid',
        transport: 'openai-chat',
        reasoningFormat: 'openai',
        efforts: ['auto', 'low'],
      },
      {
        id: 'next',
        name: 'Next model',
        model: 'next-model',
        baseUrl: 'https://next.invalid',
        transport: 'openai-responses',
        reasoningFormat: 'openai',
        efforts: ['auto', 'high'],
      },
      {
        id: 'qwen',
        name: 'Local Qwen4',
        model: 'qwen4-35b-a3b-128k',
        baseUrl: 'http://127.0.0.1:1/v1',
        transport: 'openai-chat',
        reasoningFormat: 'qwen4',
        efforts: ['auto', 'none', 'low', 'high', 'max'],
        reasoning: 'none',
      },
    ],
    defaultProfileId: 'first',
  });
  store.put('project', { id: 'p', folders: [workspace] });
  store.put('conversation', {
    id: 'chat',
    title: 'Live settings fixture',
    projectId: 'p',
    profileId: 'first',
    reasoning: 'auto',
    permission: 'auto',
    skillIds: [],
    knowledge: false,
    memory: false,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    forkEvent: null,
    archived: false,
    pinned: false,
  });
  let complete: ModelProvider['complete'];
  const runtime = new Runtime(store, config, directory, () => ({
    complete: (req) => complete(req),
  }));
  const { app } = await createApp({ directory, runtime });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const host = '127.0.0.1:8810';
  const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
  const headers = {
    host,
    cookie: String(boot.headers['set-cookie']).split(';')[0],
    'x-csrf-token': boot.json().csrf,
  };
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: '/api/conversations/chat', headers, payload });
  const change = (patchFields: Record<string, unknown>) =>
    patch({ liveRunId: runtime.active('chat')!.id, ...patchFields });
  const start = (
    provider: ModelProvider['complete'],
    message = 'Read notes.txt and report your observation.',
  ) => {
    complete = provider;
    return runtime.start('chat', message, 5);
  };
  const wait = async (id: string) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const current = store.runHeader(id);
      if (!['queued', 'running'].includes(current.status)) return current;
      await sleep(10);
    }
    throw Error('Timed out waiting for the synthetic run.');
  };
  const conversation = () => store.get<Conversation>('conversation', 'chat');
  return {
    app,
    headers,
    runtime,
    store,
    config,
    workspace,
    start,
    wait,
    conversation,
    patch,
    change,
  };
}

test('Qwen4 conversations respect the profile default and reject unsupported idle changes atomically', async (t) => {
  const f = await fixture(t);
  const created = await f.app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: f.headers,
    payload: { profileId: 'qwen' },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().reasoning, 'none');
  const rejected = await f.patch({ profileId: 'qwen', reasoning: 'medium' });
  assert.equal(rejected.statusCode, 409);
  assert.equal(f.conversation().profileId, 'first');
  assert.equal(f.conversation().reasoning, 'auto');
  assert.equal((await f.patch({ profileId: 'qwen' })).statusCode, 200);
  assert.equal(f.conversation().reasoning, 'none');
  assert.equal((await f.patch({ reasoning: 'medium' })).statusCode, 409);
  assert.equal(f.conversation().reasoning, 'none');
  assert.equal((await f.patch({ reasoning: 'low' })).statusCode, 200);
  assert.equal(f.conversation().reasoning, 'low');
  assert.equal((await f.patch({ profileId: 'next' })).statusCode, 200);
  assert.equal(f.conversation().reasoning, 'auto');
});

const complexTask = '请深入分析并发故障的根因，比较多种方案并给出回归测试和回滚方案';

test('endpoint queue rechecks live model selection before consuming a step', async (t) => {
  const f = await fixture(t);
  f.config.save({ ...f.config.get(), maxEndpointRequests: 1 });
  const seen: string[] = [];
  const lock = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  f.runtime.bus.on('inference', (frame) => {
    if (frame.phase === 'queued') queued.resolve();
  });
  const hold = f.runtime['budget'].endpoint(
    'https://first.invalid',
    new AbortController().signal,
    () => lock.promise,
  );
  try {
    const run = f.start(async (req) => {
      seen.push(req.profile.id);
      return reply('Hello!');
    }, 'Hello');
    await Promise.race([queued.promise, sleep(3000, undefined, { ref: false })]);
    assert.equal(f.store.eventsForRun(run.id, ['model.started']).length, 0);
    assert.equal((await f.change({ profileId: 'next' })).statusCode, 200);
    lock.resolve();
    const result = await f.wait(run.id);
    assert.equal(result.status, 'completed', result.error || 'run ended unexpectedly');
    assert.deepEqual(seen, ['next']);
    assert.equal(f.store.eventsForRun(run.id, ['model.started']).length, 1);
  } finally {
    lock.resolve();
    await hold;
  }
});

test('stopping from the queue notice releases the waiter without spending a model call', async (t) => {
  const f = await fixture(t);
  f.config.save({ ...f.config.get(), maxEndpointRequests: 1 });
  let calls = 0;
  const lock = Promise.withResolvers<void>();
  const hold = f.runtime['budget'].endpoint(
    'https://first.invalid',
    new AbortController().signal,
    () => lock.promise,
  );
  f.runtime.bus.on('inference', (frame) => {
    if (frame.phase === 'queued') f.runtime.stop(frame.runId);
  });
  try {
    const run = f.start(async () => {
      calls++;
      return reply('Unexpected request');
    }, 'Hello');
    const stopped = await f.wait(run.id);
    assert.equal(stopped.status, 'interrupted');
    assert.equal(stopped.termination?.code, 'CANCELLED');
    assert.equal(f.store.eventsForRun(run.id, ['model.started']).length, 0);
    assert.equal(calls, 0);
  } finally {
    lock.resolve();
    await hold;
  }
});

test('Qwen4 auto is stable across tools and recalculated for a new user turn', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.patch({ profileId: 'qwen', reasoning: 'auto' })).statusCode, 200);
  const seen: string[] = [];
  const first = f.start(async ({ profile }) => {
    seen.push(profile.reasoning);
    return seen.length === 1 ? reply('', { calls: [read] }) : reply('Analysis complete.');
  }, complexTask);
  const analysis = await f.wait(first.id);
  assert.equal(analysis.status, 'completed', analysis.error || 'Analysis failed');
  assert.equal(analysis.reasoning, 'auto');
  assert.equal(analysis.effectiveReasoning, 'high');
  assert.deepEqual(seen, ['high', 'high']);
  const next = f.start(async ({ profile }) => {
    seen.push(profile.reasoning);
    return reply('你好！');
  }, '你好');
  const greeting = await f.wait(next.id);
  assert.equal(greeting.status, 'completed', greeting.error || 'Greeting failed');
  assert.equal(greeting.reasoning, 'auto');
  assert.equal(greeting.effectiveReasoning, 'none');
  assert.deepEqual(seen, ['high', 'high', 'none']);
  assert.equal(f.conversation().reasoning, 'auto');
});

test('Qwen4 live manual overrides take effect at the next model call without replaying tools', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.patch({ profileId: 'qwen', reasoning: 'auto' })).statusCode, 200);
  const seen: string[] = [];
  const changes: number[] = [];
  const run = f.start(async ({ profile }) => {
    seen.push(profile.reasoning);
    if (seen.length === 1) {
      changes.push((await f.change({ reasoning: 'max' })).statusCode);
      return reply('', { calls: [{ id: 'list', name: 'list_files', arguments: { path: '.' } }] });
    }
    if (seen.length === 2) {
      changes.push((await f.change({ reasoning: 'none' })).statusCode);
      return reply('', { calls: [read] });
    }
    return reply('Read complete.');
  }, complexTask);
  const done = await f.wait(run.id);
  assert.equal(done.status, 'completed', done.error || 'Run did not finish');
  assert.deepEqual(changes, [200, 200]);
  assert.deepEqual(seen, ['high', 'max', 'none']);
  assert.equal(done.reasoning, 'none');
  assert.equal(done.effectiveReasoning, 'none');
  assert.equal(f.conversation().reasoning, 'none');
  assert.equal(f.store.eventsForRun(run.id, ['tool.started']).length, 2);
});

test('live Qwen4 auto follows user steering and does not carry its effort into another provider', async (t) => {
  const f = await fixture(t);
  const seen: string[][] = [];
  const changes: number[] = [];
  const run = f.start(async ({ profile }) => {
    seen.push([profile.id, profile.reasoning]);
    if (seen.length === 1) {
      changes.push((await f.change({ profileId: 'qwen', reasoning: 'auto' })).statusCode);
      return reply('', { calls: [read] });
    }
    if (seen.length === 2) {
      f.runtime.steer('chat', '请解释文件内容');
      return reply('Superseded by user input.');
    }
    if (seen.length === 3) {
      changes.push((await f.change({ profileId: 'next' })).statusCode);
      return reply('', { calls: [{ id: 'list', name: 'list_files', arguments: { path: '.' } }] });
    }
    return reply('Read complete.');
  }, complexTask);
  const done = await f.wait(run.id);
  assert.equal(done.status, 'completed', done.error || 'Run did not finish');
  assert.deepEqual(changes, [200, 200]);
  assert.deepEqual(seen, [
    ['first', 'auto'],
    ['qwen', 'high'],
    ['qwen', 'low'],
    ['next', 'auto'],
  ]);
  assert.equal(done.reasoning, 'auto');
  assert.equal(done.effectiveReasoning, undefined);
});

test('switching between turns uses the compacted checkpoint and never reopens the previous connection', async (t) => {
  const f = await fixture(t);
  const first = f.start(async () => reply('Initial answer.'));
  assert.equal((await f.wait(first.id)).status, 'completed');
  const previous = f.store.get<import('../shared/types.js').Run>('run', first.id);
  previous.checkpoints = [
    { role: 'system', content: 'Obsolete host instructions' },
    {
      role: 'user',
      contextKind: 'history-handoff',
      content: 'Keep phase 2, acceptance still pending',
    },
    { role: 'user', content: 'Already summarized request' },
    {
      role: 'assistant',
      content: 'Previous answer',
      reasoning: 'hide-my-thinking',
      native: ['signature-secret'],
    },
  ];
  f.store.put('run', previous);
  f.store.event('chat', first.id, 'user.message', { text: 'DO NOT REEXPAND THIS OLD TRANSCRIPT' });
  assert.equal((await f.patch({ profileId: 'next', reasoning: 'auto' })).statusCode, 200);
  const inputs: ModelRequest[] = [];
  const next = f.start(async (r) => {
    inputs.push(r);
    return reply('Ready.');
  });
  const done = await f.wait(next.id);
  assert.equal(done.status, 'completed', done.error || 'Failed to run next turn');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].profile.id, 'next');
  const context = JSON.stringify(inputs[0].messages);
  assert.match(context, /Keep phase 2/);
  assert.match(context, /Previous answer/);
  assert.doesNotMatch(context, /DO NOT REEXPAND|signature-secret|hide-my-thinking|Obsolete host/);
});

test('the next call uses live model and reasoning choices without leaking provider state or replaying a tool', async (t) => {
  const f = await fixture(t);
  const seen: Pick<ModelRequest, 'profile' | 'messages'>[] = [];
  let status = 0;
  const subagentModels = { defaultProfileId: 'next', allowedProfileIds: ['next'] };
  const run = f.start(async ({ profile, messages }) => {
    seen.push(structuredClone({ profile, messages }));
    if (seen.length > 1) return reply('Read complete.');
    status = (
      await f.change({
        profileId: 'next',
        reasoning: 'high',
        subagentModels,
        teamStrategy: 'off',
        teamMode: 'hierarchy',
        continuousReview: true,
      })
    ).statusCode;
    return reply('', {
      calls: [read],
      reasoning: 'first-provider-private-reasoning',
      native: [{ type: 'thinking', signature: 'first-provider-native-signature' }],
    });
  });
  const finished = await f.wait(run.id);
  assert.equal(status, 200);
  assert.equal(finished.status, 'completed', finished.error || 'Run did not finish');
  assert.deepEqual(
    seen.map(({ profile: p }) => [p.id, p.transport, p.reasoning]),
    [
      ['first', 'openai-chat', 'auto'],
      ['next', 'openai-responses', 'high'],
    ],
  );
  const next = seen[1].messages;
  assert.doesNotMatch(
    JSON.stringify(next),
    /first-provider-(?:private-reasoning|native-signature)/,
  );
  assert.match(JSON.stringify(next), /observation from the first step/);
  assert.equal(f.store.eventsForRun(run.id, ['tool.started']).length, 1);
  const c = f.conversation();
  assert.equal(c.profileId, 'next');
  assert.equal(c.reasoning, 'high');
  assert.equal(c.teamStrategy, 'off');
  assert.equal(c.teamMode, 'hierarchy');
  assert.equal(c.continuousReview, true);
  assert.deepEqual(c.subagentModels, subagentModels);
});

test('live changes reject stale run IDs, permission or backend changes and unsupported effort atomically', async (t) => {
  const f = await fixture(t);
  const attempts: number[] = [];
  const seen: string[] = [];
  const run = f.start(async ({ profile }) => {
    seen.push(profile.reasoning);
    if (seen.length > 1) return reply('Read complete.');
    for (const fields of [
      { liveRunId: 'different-run', reasoning: 'low' },
      { permission: 'trusted', profileId: 'next' },
      { execution: { backend: 'docker', network: 'deny' }, continuousReview: true },
      { profileId: 'next', reasoning: 'low', teamStrategy: 'off' },
    ])
      attempts.push((await f.change(fields)).statusCode);
    attempts.push((await f.change({ reasoning: 'low' })).statusCode);
    return reply('', { calls: [read] });
  });
  const finished = await f.wait(run.id);
  assert.equal(finished.status, 'completed', finished.error || 'Run did not finish');
  assert.equal(attempts.length, 5);
  assert.ok(
    attempts.slice(0, 4).every((status) => status >= 400 && status < 500),
    String(attempts),
  );
  assert.equal(attempts[4], 200);
  assert.deepEqual(seen, ['auto', 'low']);
  const c = f.conversation();
  assert.equal(c.permission, 'auto');
  assert.equal(c.execution, undefined);
  assert.equal(c.profileId, 'first');
  assert.equal(c.teamStrategy, undefined);
  assert(!c.continuousReview);
  const stale = await f.patch({ liveRunId: run.id, reasoning: 'auto' });
  assert.equal(stale.statusCode, 409);
  assert.equal(f.conversation().reasoning, 'low');
});

test('enabling continuous review during assessment preserves the current approval and defers only future requests', async (t) => {
  const f = await fixture(t);
  let steps = 0,
    reviews = 0,
    changed = 0;
  const run = f.start(async (req) => {
    if (req.messages[0].content.includes('independent action authorization assessor')) {
      if (++reviews === 1) changed = (await f.change({ continuousReview: true })).statusCode;
      return reply(
        JSON.stringify({
          risk: 'low',
          authorization: 'none',
          evidence: [],
          bounded: true,
          effectsKnown: true,
          sensitiveData: false,
          securityChange: false,
          reason: 'The user asked for a read only.',
        }),
      );
    }
    if (++steps > 2) return reply('No writes were made.');
    return reply('', {
      calls: [
        {
          id: 'write-' + steps,
          name: 'write_file',
          arguments: { path: 'result-' + steps + '.txt', content: 'unapproved' },
        },
      ],
    });
  });
  const pending = await f.wait(run.id);
  assert.equal(changed, 200);
  assert.equal(pending.status, 'waiting_approval');
  assert.equal(f.store.pendingInputs().length, 1);
  const first = f.store.pendingInputs()[0];
  assert.equal(first.payload.path, 'result-1.txt');
  f.runtime.inputs.answer(first.id, 'Denied', false);
  const stopped = await f.wait(run.id);
  assert.equal(stopped.status, 'interrupted');
  assert.equal(reviews, 2);
  assert.equal(f.store.pendingInputs().length, 0);
  const deferred = f.store.list<PendingInput>('input').filter((item) => item.status === 'deferred');
  assert.deepEqual(
    deferred.map((item) => item.payload.path),
    ['result-2.txt'],
  );
  for (const name of ['result-1.txt', 'result-2.txt'])
    await assert.rejects(readFile(join(f.workspace, name)), { code: 'ENOENT' });
});
