import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../server/core/runtime.js';
import { Store } from '../server/storage/store.js';
import { Configuration } from '../server/services/settings.js';
import { checkCommand, modeAllows, checkInteractionCall } from '../server/services/command-mode.js';
import { commandBody, onDemandDesktop } from '../shared/command-modes.js';
import type { Conversation, Run } from '../shared/types.js';
import type { ToolContext } from '../server/contracts/tool-context.js';

const chat: Conversation = {
  id: 'local',
  title: 'Command scope fixture',
  profileId: 'test',
  projectId: null,
  reasoning: 'auto',
  permission: 'ask',
  teamStrategy: 'auto',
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
const adapters = [
  {
    id: 'screen',
    name: 'Windows',
    builtin: 'computer' as const,
    enabled: true,
    command: '',
    args: [],
  },
  { id: 'web', name: 'Browser', builtin: 'browser' as const, enabled: true, command: '', args: [] },
  {
    id: 'other',
    name: 'External',
    capability: 'computer' as const,
    enabled: true,
    command: 'fixture',
    args: [],
  },
];

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'command-modes-'));
  const config = new Configuration(join(dir, 'test.json'));
  config.save({
    ...config.get(),
    defaultProfileId: 'test',
    mcp: adapters,
    profiles: [
      {
        id: 'test',
        name: 'Fake',
        transport: 'openai-chat',
        baseUrl: 'https://example.invalid',
        model: 'test',
      },
    ],
  });
  const store = new Store(join(dir, 'fixture.sqlite'));
  store.put('conversation', chat);
  const runtime = new Runtime(store, config, dir, () => ({
    complete: async () => ({
      message: { role: 'assistant', content: 'Done' },
      usage: { input: 1, output: 1, cached: 0, measured: true },
    }),
  }));
  t.after(async () => {
    await runtime.shutdown();
    store.db.close();
    await rm(dir, { force: true, recursive: true });
  });
  return { runtime, store, config };
}

test('command entry requires an exact local request and respects existing delegation and adapter limits', () => {
  assert.equal(commandBody('/goalkeeper try', 'goal'), '');
  assert.equal(commandBody('/goal   ', 'goal'), '');
  assert.equal(commandBody('/goal\nfinish the milestone', 'goal'), 'finish the milestone');
  assert.throws(() => checkCommand('swarm', '/review x', chat, adapters, 2), {
    code: 'COMMAND_TEXT',
  });
  checkCommand('swarm', '/swarm compare', chat, adapters, 1);
  for (const disabled of [
    { ...chat, teamStrategy: 'off' as const },
    { ...chat, allowedTools: ['read_clock'] },
  ]) {
    assert.throws(() => checkCommand('swarm', '/swarm compare', disabled, adapters, 1), {
      code: 'TEAM_DISABLED',
    });
  }
  assert.throws(() => checkCommand('swarm', '/swarm compare', chat, adapters, 0), {
    code: 'TEAM_DISABLED',
  });
  for (const restricted of [
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { archived: true },
    { isolationId: 'isolated' },
  ]) {
    assert.throws(
      () => checkCommand('guide', '/guide help', { ...chat, ...restricted }, adapters, 1),
      { code: 'COMMAND_SCOPE' },
    );
  }
  assert.throws(() => checkCommand('guide', '/guide help', chat, adapters.slice(1), 1), {
    code: 'ADAPTER_UNAVAILABLE',
  });
  assert.throws(
    () =>
      checkCommand('computer', '/computer edit', { ...chat, permission: 'read-only' }, adapters, 1),
    { code: 'ADAPTER_UNAVAILABLE' },
  );
});

test('the explicit mode is part of the submission identity and cannot switch an active run', async (t) => {
  const { runtime, store } = await fixture(t);
  const options = { clientMessageId: randomUUID(), commandMode: 'guide' as const };
  const first = runtime.submitMessage(chat.id, '/guide show this', options);
  const second = runtime.submitMessage(chat.id, '/guide show this', options);
  assert.equal(first.commandMode, 'guide');
  assert.equal(second.duplicate, true);
  assert.equal(first.runId, second.runId);
  assert.equal(store.runHeader(first.runId).commandMode, 'guide');
  assert.throws(
    () =>
      runtime.submitMessage(chat.id, '/guide show this', {
        clientMessageId: options.clientMessageId,
      }),
    { code: 'MESSAGE_CONFLICT' },
  );
  assert.throws(
    () => runtime.submitMessage(chat.id, '/computer do this', { commandMode: 'computer' }),
    { code: 'COMMAND_ACTIVE' },
  );
  assert.equal(store.runMetadata(chat.id).length, 1);
  assert.equal(store.eventsForRun(first.runId, ['user.message']).length, 1);
});

test('plain text, external snapshots and scheduled prompts never opt into a mode', async (t) => {
  const { runtime, store } = await fixture(t);
  for (const [id, extra] of Object.entries({
    plain: {},
    remote: { chatContext: 'opaque snapshot' },
    timer: { scheduledTrigger: { id: 'wake', name: 'Wake' } },
  })) {
    store.put('conversation', { ...chat, id });
    const result = runtime.start(id, '/guide show this', 0, extra);
    assert.equal(result.commandMode, undefined);
  }
  for (const extra of [
    { chatContext: 'remote' },
    { scheduledTrigger: { id: 'wake', name: 'Wake' } },
    { parentRunId: 'unrelated' },
    { recoveredFrom: 'previous' },
    { controlTicket: 'remote' },
  ]) {
    assert.throws(
      () => runtime.start(chat.id, '/guide show this', 0, { ...extra, commandMode: 'guide' }),
      { code: 'COMMAND_SCOPE' },
    );
  }
  assert.equal(store.runMetadata(chat.id).length, 0);
});

async function adapterFixture(t: TestContext) {
  const { store, runtime, config } = await fixture(t);
  const run: Run = {
    id: 'inspect',
    conversationId: chat.id,
    depth: 0,
    commandMode: 'guide',
    status: 'running',
    parentRunId: null,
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
  };
  store.put('run', run);
  const attempts: string[] = [];
  const ctx = {
    store,
    run,
    config,
    conversation: chat,
    signal: new AbortController().signal,
    inputs: {
      request: async () => {
        attempts.push('approval');
      },
    },
    beforeExecution: () => attempts.push('dispatch'),
    mcp: {
      jobs: { start: () => assert.fail('must not start a background job') },
      list: async (s: { id: string }) => {
        attempts.push('list ' + s.id);
        return [{ name: 'computer_action' }];
      },
      call: async (s: { id: string }, _tool: string, args: { action: string }) => {
        attempts.push(s.id + ' ' + args.action);
        return { content: [{ type: 'text', text: JSON.stringify({ inputDispatched: false }) }] };
      },
    },
  } as unknown as ToolContext;
  const call = (args: Record<string, unknown>, override: Record<string, unknown> = {}) =>
    runtime.registry.invoke(
      'mcp_call',
      {
        serverId: 'screen',
        tool: 'computer_action',
        arguments: args,
        reason: 'test',
        ...override,
      },
      ctx,
    );
  return { ctx, store, registry: runtime.registry, call, attempts };
}

test('guide blocks control, background execution and unrelated adapters before approval or dispatch', async (t) => {
  const { registry, ctx, call, attempts } = await adapterFixture(t);
  const names = registry.modelSpecs(ctx).map((spec) => spec.name);
  assert.ok(names.includes('mcp_call'));
  for (const name of [
    'run_command',
    'bash',
    'spawn_agent',
    'write_file',
    'schedule_followup',
    'mcp_job',
    'cancel_background_command',
  ]) {
    assert(!names.includes(name));
    await assert.rejects(registry.invoke(name, { background: true }, ctx), { code: 'TOOL_DENIED' });
  }
  for (const action of [
    'activate',
    'click',
    'click_image',
    'click_element',
    'focus_element',
    'type',
    'key',
    'drag',
    'scroll',
    'invoke_element',
    'set_value',
    'unrecognized',
  ]) {
    await assert.rejects(call({ action, windowId: '5' }), { code: 'GUIDE_ONLY' });
  }
  for (const windowId of [undefined, '0', '-1', 'not-a-window']) {
    await assert.rejects(call({ action: 'screenshot', windowId }), { code: 'COMMAND_WINDOW' });
  }
  for (const serverId of ['web', 'other']) {
    await assert.rejects(call({ action: 'windows' }, { serverId }), { code: 'COMMAND_ADAPTER' });
  }
  await assert.rejects(call({ action: 'windows' }, { tool: 'browser_open' }), {
    code: 'GUIDE_ONLY',
  });
  await assert.rejects(call({ action: 'windows' }, { background: true }), {
    code: 'MCP_BACKGROUND',
  });
  assert.deepEqual(attempts, []);
});

test('guide discovers only its own adapter, observes under approval, and rechecks permissions before dispatch', async (t) => {
  const { registry, ctx, call, attempts, store } = await adapterFixture(t);
  const discovery = await registry.invoke('mcp_tools', {}, ctx);
  assert.deepEqual(
    JSON.parse(discovery.content).results.map((r: any) => r.serverId),
    ['screen'],
  );
  assert.deepEqual(attempts.splice(0), ['approval', 'dispatch', 'list screen']);
  for (const action of [
    'windows',
    'cursor',
    'inspect',
    'screenshot',
    'watch',
    'wait_for',
    'point',
  ]) {
    await call({ action, windowId: '5' });
    assert.deepEqual(attempts.splice(0), ['approval', 'dispatch', 'screen ' + action]);
  }
  t.mock.method(ctx.inputs, 'request', async () => {
    store.put('conversation', { ...chat, permission: 'read-only' });
  });
  await assert.rejects(call({ action: 'watch', windowId: '5' }), { code: 'MCP_SCOPE' });
  assert.deepEqual(attempts, []);
});

test('interactive commands can inspect receipts, guide remains observation-only, lab is dedicated', () => {
  for (const mode of ['computer', 'guide', 'browser'] as const) {
    assert.ok(modeAllows(mode, 'inspect_operations', 'read'));
    assert.ok(modeAllows(mode, 'resolve_effect', 'coordinate'));
    assert.equal(modeAllows(mode, 'run_command', 'execute'), false);
    assert.equal(modeAllows(mode, 'research_lab', 'execute'), false);
  }
  checkInteractionCall('computer', 'computer', 'computer_action', { action: 'open_url' });
  assert.throws(
    () => checkInteractionCall('guide', 'computer', 'computer_action', { action: 'open_url' }),
    { code: 'GUIDE_ONLY' },
  );
  assert.throws(
    () => checkInteractionCall('computer', 'computer', 'computer_action', { action: 'click' }),
    { code: 'COMMAND_WINDOW' },
  );
  assert.throws(() => checkCommand('lab', '/lab sample', chat, [], 0), { code: 'LAB_SCOPE' });
  checkCommand('lab', '/lab sample', { ...chat, projectId: 'demo' }, [], 0);
  assert.equal(modeAllows(undefined, 'research_lab', 'execute'), false);
  assert.equal(modeAllows('lab', 'research_lab', 'execute'), true);
  for (const name of [
    'read_file',
    'run_command',
    'computer_action',
    'mcp_call',
    'spawn_agent',
    'resolve_effect',
  ])
    assert.equal(modeAllows('lab', name, 'read'), false);
});
test('on demand desktop permission is admitted per local turn only and can be revoked', async (t) => {
  const { runtime, store, config } = await fixture(t);
  const prefs = { enabled: true, speed: 'balanced' as const, instructions: '', onDemand: true };
  config.save({ ...config.get(), desktopAssistant: prefs });
  const user = { origin: 'user' as const, localComposer: true };
  const allowed = runtime.submitMessage(chat.id, 'help with my desktop', user);
  const run = store.runHeader(allowed.runId);
  assert.equal(!!run.desktopAccess, process.platform === 'win32');
  assert.equal(onDemandDesktop(run, prefs), process.platform === 'win32');
  assert.equal(
    onDemandDesktop({ ...run, desktopAccess: true }, { ...prefs, onDemand: false }),
    false,
  );
  assert.equal(
    onDemandDesktop({ ...run, desktopAccess: true }, { ...prefs, enabled: false }),
    false,
  );
  for (const [id, extra] of Object.entries({
    other: { localComposer: false },
    remote: { chatContext: 'snapshot' },
    timer: { scheduledTrigger: { id: 'wake', name: 'wake' } },
    recovery: { recoveredFrom: 'run' },
    control: { controlTicket: 'remote' },
    restricted: { commandMode: 'plan' as const },
  })) {
    store.put('conversation', { ...chat, id });
    const result = runtime.start(id, '/plan help', 0, { ...user, ...extra });
    assert.equal(result.desktopAccess, undefined);
  }
});
