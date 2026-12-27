import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ToolContext } from '../server/contracts/tool-context.js';
import { Runtime } from '../server/core/runtime.js';
import { createApp } from '../server/http/app.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import { installNativeComputer } from '../server/tools/native-computer.js';
import { ToolRegistry } from '../server/tools/registry.js';
import type { Conversation, Run } from '../shared/types.js';

const chat: Conversation = {
  id: 'local',
  title: 'Native desktop scope',
  projectId: null,
  profileId: 'test',
  permission: 'ask',
  reasoning: 'auto',
  knowledge: false,
  memory: false,
  pinned: false,
  archived: false,
  parentId: null,
  forkEvent: null,
  skillIds: [],
  createdAt: 1,
  updatedAt: 1,
};
const desktopAssistant = { enabled: true, speed: 'balanced' as const, instructions: '' };
const windows = { action: 'windows', reason: 'Find the requested window' };
const inspect = { action: 'inspect', windowId: '42', reason: 'Check its controls' };
const tool = 'computer_action';

function run(id: string, commandMode?: Run['commandMode'], fields: Partial<Run> = {}): Run {
  return {
    id,
    commandMode,
    conversationId: chat.id,
    depth: 0,
    parentRunId: null,
    status: 'running',
    checkpoints: [],
    createdAt: 1,
    updatedAt: 1,
    error: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 0,
    estimatedUsd: null,
    maxSteps: 5,
    profileId: 'test',
    reasoning: 'auto',
    ...fields,
  };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'native-computer-scope-'));
  const config = new Configuration(join(directory, 'settings.json'));
  config.save({
    ...config.get(),
    desktopAssistant,
    defaultProfileId: 'test',
    profiles: [
      {
        id: 'test',
        name: 'Test',
        transport: 'openai-chat',
        baseUrl: 'https://example.invalid',
        model: 'test',
      },
    ],
    mcp: [],
  });
  const store = new Store(join(directory, 'fixture.sqlite'));
  store.put('conversation', chat);
  const runtime = new Runtime(store, config, directory, () => ({
    complete: async () => ({
      message: { role: 'assistant', content: 'Done' },
      usage: { input: 1, output: 1, cached: 0, measured: true },
    }),
  }));
  const { app } = await createApp({ directory, runtime });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const context = (current: Run, conversation = chat) =>
    ({
      store,
      config,
      conversation,
      run: current,
      signal: new AbortController().signal,
      inputs: { request: async () => assert.fail('unexpected approval') },
      beforeExecution: () => assert.fail('unexpected desktop dispatch'),
    }) as unknown as ToolContext;
  return { app, runtime, store, config, context, registry: runtime.registry };
}

test('saving local desktop preferences leaves unrelated durable transports connected', async (t) => {
  const { app, runtime, config } = await fixture(t);
  const host = '127.0.0.1:8810';
  const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
  const cookie = String(boot.headers['set-cookie']).split(';')[0];
  const reset = t.mock.method(runtime.mcp, 'close');
  const save = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload,
      headers: {
        host,
        cookie,
        'x-csrf-token': boot.json().csrf,
        'if-match': '"' + config.editVersion + '"',
      },
    });
  assert.equal(
    (await save({ desktopAssistant: { ...desktopAssistant, speed: 'quick' } })).statusCode,
    200,
  );
  assert.equal(config.get().desktopAssistant?.speed, 'quick');
  assert.equal(reset.mock.callCount(), 0);
  assert.equal(
    (
      await save({
        mcp: [{ id: 'disabled', name: 'Example', enabled: false, command: 'test', args: [] }],
      })
    ).statusCode,
    200,
  );
  assert.equal(reset.mock.callCount(), 1);
});

test('explicit Windows modes expose the flat native tool without any MCP setup', async (t) => {
  const { runtime, store, context, registry } = await fixture(t);
  for (const mode of ['guide', 'computer'] as const) {
    const conversation = { ...chat, id: mode };
    store.put('conversation', conversation);
    const start = () =>
      runtime.submitMessage(mode, '/' + mode + ' inspect the editor', { commandMode: mode });
    if (process.platform !== 'win32') {
      assert.throws(start, { code: 'ADAPTER_UNAVAILABLE' });
      assert.equal(registry.checkCall(tool, windows, context(run(mode, mode))).valid, false);
      continue;
    }
    const submitted = start();
    const current = store.runHeader(submitted.runId);
    assert.equal(current.commandMode, mode);
    const ctx = context(current, conversation);
    const tools = registry.modelSpecs(ctx);
    const schema = tools.find((spec) => spec.name === tool)?.parameters;
    assert.ok(schema);
    for (const field of ['action', 'windowId', 'reason']) assert.ok(schema.properties[field]);
    for (const field of ['serverId', 'tool', 'arguments']) assert.ok(!(field in schema.properties));
    assert.equal(registry.checkCall(tool, windows, ctx).valid, true);
    assert.equal(registry.checkCall(tool, inspect, ctx).valid, true);
    assert.equal(registry.checkCall(tool, { action: 'windows' }, ctx).valid, false);
    assert.equal(registry.checkCall(tool, { arguments: inspect }, ctx).valid, false);
    assert.ok(!tools.some((spec) => spec.name.startsWith('mcp_')));
    for (const name of ['mcp_call', 'mcp_tools', 'mcp_job', 'spawn_agent', 'run_command']) {
      await assert.rejects(registry.invoke(name, {}, ctx), { code: 'TOOL_DENIED' });
    }
  }
});

test('ordinary turns and restricted contexts cannot discover or dispatch the native tool', async (t) => {
  const { registry, context, config } = await fixture(t);
  const current = run('control', 'computer');
  const contexts = [
    context(run('plain')),
    context(run('other', 'browser')),
    context({ ...current, depth: 1 }),
    context({ ...current, parentRunId: 'parent' }),
    context({ ...current, recoveryOnly: true }),
    context(current, { ...chat, permission: 'read-only' }),
    context(current, { ...chat, allowedTools: ['mcp_call'] }),
    context(current, { ...chat, remoteChatOnly: true }),
    context(current, { ...chat, remoteMemoryOnly: true }),
    context(current, { ...chat, archived: true }),
    context(current, { ...chat, isolationId: 'copy' }),
  ];
  for (const ctx of contexts) {
    assert.ok(!registry.specs(ctx).some((spec) => spec.name === tool));
    await assert.rejects(registry.invoke(tool, windows, ctx), { code: 'TOOL_DENIED' });
  }
  config.save({ ...config.get(), desktopAssistant: { ...desktopAssistant, enabled: false } });
  await assert.rejects(registry.invoke(tool, windows, context(current)), { code: 'TOOL_DENIED' });
});

test(
  'guide observes approved targets only and rechecks live permissions',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const { context, store } = await fixture(t);
    const registry = new ToolRegistry();
    const calls: string[] = [];
    installNativeComputer(registry, async (args) => {
      calls.push(String(args.action));
      if (args.action === 'windows') return { windows: [{ windowId: '42', processId: 81 }] };
      assert.equal(args.windowId, '42');
      assert.equal(args.expectedProcessId, 81);
      return { controls: [] };
    });
    const current = run('observe', 'guide');
    store.put('run', current);
    const ctx = context(current);
    const invoke = (args: Record<string, unknown>) => registry.invoke(tool, args, ctx);
    t.mock.method(ctx.inputs, 'request', async () => {
      calls.push('approval');
    });
    await assert.rejects(invoke(inspect), { code: 'DESKTOP_TARGET' });
    await assert.rejects(invoke({ ...inspect, action: 'click', x: 0, y: 0 }), {
      code: 'GUIDE_ONLY',
    });
    await invoke(windows);
    await invoke(inspect);
    assert.deepEqual(calls.splice(0), ['approval', 'windows', 'approval', 'inspect']);
    t.mock.method(ctx.inputs, 'request', async () => {
      store.put('conversation', { ...chat, permission: 'read-only' });
    });
    await assert.rejects(invoke(inspect), { code: 'DESKTOP_CHANGED' });
    assert.deepEqual(calls, []);
  },
);

test(
  'stale references do not start effects and a pointer takeover blocks further dispatch',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { config, context, store } = await fixture(t);
    config.save({ ...config.get(), desktopAssistant: { ...desktopAssistant, speed: 'quick' } });
    const registry = new ToolRegistry();
    const calls: string[] = [];
    let moved = false;
    installNativeComputer(registry, async (args) => {
      if (args.action === 'windows') return { windows: [{ windowId: '42', processId: 81 }] };
      calls.push(String(args.action));
      if (moved) throw Error('DESKTOP_POINTER_CHANGED: human moved the pointer');
      return { inputPointer: { x: 10, y: 10 }, inputDispatched: true };
    });
    const current = run('control', 'computer');
    store.put('run', current);
    const ctx = context(current);
    ctx.beforeExecution = () => calls.push('effect');
    t.mock.method(ctx.inputs, 'request', async () => {});
    const invoke = (args: Record<string, unknown>) => registry.invoke(tool, args, ctx);
    const click = { ...inspect, action: 'click', x: 10, y: 10 };
    await invoke(windows);
    await assert.rejects(
      invoke({ ...click, action: 'click_image', screenshotId: randomUUID() }),
      /DESKTOP_STALE/,
    );
    await assert.rejects(invoke({ ...inspect, action: 'click' }), /DESKTOP_POINT/);
    assert.deepEqual(calls, []);
    await invoke(click);
    assert.deepEqual(calls.splice(0), ['effect', 'click']);
    moved = true;
    await assert.rejects(invoke(click), /DESKTOP_POINTER_CHANGED/);
    assert.deepEqual(calls.splice(0), ['effect', 'click']);
    await assert.rejects(invoke(click), { code: 'DESKTOP_TAKEOVER' });
    assert.deepEqual(calls, []);
    assert.equal(store.eventsForRun(current.id, ['interaction.takeover']).length, 1);
    // The native handle cache can expire while the user is in control.
    // Reacquiring handles in the same run must not restore the input grant.
    const later = Date.now() + 121_000;
    const clock = t.mock.method(Date, 'now', () => later);
    try {
      await invoke(windows);
      await assert.rejects(invoke(click), { code: 'DESKTOP_TAKEOVER' });
      assert.deepEqual(calls, []);
    } finally {
      clock.mock.restore();
    }
  },
);

test('takeover stops only active top-level computer and guide runs across chats', async (t) => {
  const { app, store } = await fixture(t);
  const host = '127.0.0.1:8810';
  const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
  const cookie = String(boot.headers['set-cookie']).split(';')[0];
  const headers = { host, cookie, 'x-csrf-token': boot.json().csrf };
  const request = { method: 'POST' as const, url: '/api/desktop/takeover' };
  const active = [
    run('control', 'computer'),
    run('observe', 'guide', { status: 'waiting_approval' }),
    run('next', 'computer', { status: 'queued' }),
  ];
  const untouched = [
    run('plain'),
    run('browser', 'browser'),
    run('done', 'computer', { status: 'completed' }),
    run('failed', 'guide', { status: 'failed' }),
    run('interrupted', 'computer', { status: 'interrupted' }),
    run('worker', undefined, { depth: 1, parentRunId: 'control' }),
    run('child', 'guide', { depth: 1, parentRunId: 'plain' }),
    run('inconsistent', 'computer', { parentRunId: 'plain' }),
  ];
  for (const row of [...active, ...untouched]) {
    store.put('conversation', { ...chat, id: row.id });
    store.put('run', { ...row, conversationId: row.id });
  }
  assert.equal((await app.inject({ ...request, headers: { host } })).statusCode, 401);
  assert.equal((await app.inject({ ...request, headers: { host, cookie } })).statusCode, 403);
  const result = await app.inject({ ...request, headers });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json(), { stopped: active.length });
  for (const row of active) assert.equal(store.runHeader(row.id).status, 'interrupted');
  for (const row of untouched) assert.equal(store.runHeader(row.id).status, row.status, row.id);
  assert.deepEqual((await app.inject({ ...request, headers })).json(), { stopped: 0 });
});
