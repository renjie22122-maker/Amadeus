import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectHistory } from '../server/core/history-projector.js';
import { historySource } from '../server/services/conversation-history.js';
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

test('MCP quarantine survives old clients, renamed paths and explicit enable attempts', async (t) => {
  const { config } = await fixture(t);
  const external = {
    id: 'custom',
    labOnly: true,
    enabled: true,
    name: 'External',
    command: 'fixture',
    args: [],
  };
  config.save({
    ...config.get(),
    mcp: [
      ...adapters,
      external,
      { ...external, id: 'alias', labOnly: false, args: ['D:\\Demo\\v6-lab\\lab.mjs'] },
      { ...external, id: 'dsh-purge-lab', labOnly: false },
    ],
  });
  for (const flag of [undefined, false]) {
    const old = config.get();
    const restricted = old.mcp.slice(adapters.length);
    assert.equal(restricted.length, 3);
    assert.ok(restricted.every((s) => s.labOnly && !s.enabled));
    for (const s of restricted) {
      s.labOnly = flag;
      s.enabled = true;
    }
    config.save(old);
    assert(
      config
        .get()
        .mcp.slice(adapters.length)
        .every((s) => s.labOnly && !s.enabled),
    );
    assert.deepEqual(config.get().mcp.slice(0, adapters.length), adapters);
  }
});

test('Lab MCP runtime never invokes the model or consumes draft attachments', async (t) => {
  const { store, runtime, config } = await fixture(t);
  store.put('project', { id: 'p', folders: [tmpdir()] });
  store.put('conversation', { ...chat, title: 'New chat', projectId: 'p' });
  store.put('attachment', {
    id: 'draft',
    conversationId: chat.id,
    name: 'draft',
    text: 'not for the model',
    size: 10,
  });
  const select = { commandMode: 'lab' as const, origin: 'user' as const, localComposer: true };
  for (const text of ['/lab workspace list', '/lab mcp sample']) {
    assert.throws(() => runtime.submitMessage(chat.id, text), { code: 'LAB_SELECTION' });
    assert.throws(() => runtime.submitMessage(chat.id, text, { ...select, localComposer: false }), {
      code: 'LAB_SELECTION',
    });
  }
  assert.throws(() => runtime.submitMessage(chat.id, '/lab mcp sample and run extra', select), {
    code: 'LAB_SELECTION',
  });
  assert.throws(
    () => runtime.submitMessage(chat.id, '/lab mcp sample', { ...select, localComposer: false }),
    { code: 'LAB_SELECTION' },
  );
  config.save({ ...config.get(), dockerImage: 'different:1' });
  const { runId } = runtime.submitMessage(chat.id, '/lab mcp sample', select);
  for (let i = 0; i < 150 && runtime.active(chat.id); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.runHeader(runId).status, 'completed', store.runHeader(runId).error ?? '');
  assert.equal(store.runHeader(runId).modelCalls, 0);
  assert.equal(store.eventsForRun(runId, ['tool.started']).length, 1);
  assert.equal(store.get<any>('attachment', 'draft').messageEventId, undefined);
  assert.equal(store.get<any>('conversation', chat.id).titleGeneration, undefined);
  assert.equal(store.eventsForRun(runId, ['user.message'])[0].data.attachments.length, 0);
  const privateEvents = store.eventsForRun(runId, ['user.message', 'assistant.message']);
  assert.equal(privateEvents.length, 2);
  for (const event of privateEvents) assert.equal(historySource(store, chat, event.id), undefined);
  assert.deepEqual(projectHistory(privateEvents, store.runMetadata(chat.id)), []);
});

test(
  'opt in: continuous chat Lab request waits for a one-time human decision and uses no model',
  {
    skip: process.env.AMADEUS_LAB_DOCKER_TEST !== '1',
    timeout: 90000,
  },
  async (t) => {
    const { store, runtime, config } = await fixture(t);
    const folder = await mkdtemp(join(tmpdir(), 'lab-turn-'));
    t.after(() => rm(folder, { force: true, recursive: true }));
    store.put('project', { id: 'p', folders: [folder] });
    store.put('conversation', {
      ...chat,
      projectId: 'p',
      permission: 'auto',
      continuousReview: true,
    });
    config.save({ ...config.get(), dockerImage: 'node:24-bookworm-slim' });
    const { runId } = runtime.submitMessage(chat.id, '/lab mcp sample', {
      commandMode: 'lab',
      localComposer: true,
      origin: 'user',
    });
    for (let i = 0; i < 600 && runtime.active(chat.id) && !store.pendingInputs().length; i++)
      await new Promise((r) => setTimeout(r, 40));
    const approval = store.pendingInputs()[0];
    assert.ok(approval, JSON.stringify(store.eventsForRun(runId, ['tool.completed'])));
    assert(
      approval.payload.localLab &&
        approval.payload.forceManual &&
        !approval.payload.repeatableBinding,
    );
    assert.throws(() => runtime.inputs.answer(approval.id, '', true, true), {
      code: 'APPROVAL_SCOPE',
    });
    runtime.inputs.answer(approval.id, '', true, false);
    for (let i = 0; i < 900 && runtime.active(chat.id); i++)
      await new Promise((r) => setTimeout(r, 40));
    const row = store.runHeader(runId);
    assert.equal(row.status, 'completed', row.error ?? '');
    assert.equal(row.modelCalls, 0);
    assert.equal(store.eventsForRun(runId, ['tool.started']).length, 1);
    assert.equal(store.eventsForRun(runId, ['approval.reviewing', 'input.deferred']).length, 0);
    assert.match(store.eventsForRun(runId, ['assistant.message']).at(-1)?.data.text, /资产 2 项/);
  },
);

test(
  'opt in: isolated workspace edits and one-time report downloads require local approval even under continuous review',
  { skip: process.env.AMADEUS_LAB_DOCKER_TEST !== '1', timeout: 300_000 },
  async (t) => {
    const { LabStore } = await import('../server/services/lab-store.js');
    const { takeLabExport } = await import('../server/services/lab-export.js');
    const { readdir, rmdir } = await import('node:fs/promises');
    const { store, runtime, config } = await fixture(t);
    const folder = await mkdtemp(join(tmpdir(), 'lab-workspace-turn-'));
    t.after(() => rmdir(folder));
    store.put('project', { id: 'p', folders: [folder] });
    const other = 'other-chat';
    for (const id of [chat.id, other])
      store.put('conversation', {
        ...chat,
        id,
        projectId: 'p',
        permission: 'auto',
        continuousReview: true,
      });
    const lab = new LabStore(store, 'p', chat.id);
    const select = { commandMode: 'lab' as const, localComposer: true, origin: 'user' as const };
    const policy = (labWorkspacePolicy: 'disabled' | 'inspect' | 'manage' | 'confirm-all') =>
      config.save({ ...config.get(), dockerImage: 'node:24-bookworm-slim', labWorkspacePolicy });
    const submit = (command: string, id = chat.id) =>
      runtime.submitMessage(id, '/lab workspace ' + command, select);
    const run = async (command: string, allow = true, id = chat.id) => {
      const { runId } = submit(command, id);
      for (let i = 0; i < 600 && runtime.active(id) && !store.pendingInputs().length; i++)
        await new Promise((r) => setTimeout(r, 40));
      const approvals = store.pendingInputs();
      assert.equal(
        approvals.length,
        1,
        command + ' ' + JSON.stringify(store.eventsForRun(runId, ['tool.completed'])),
      );
      const approval = approvals[0];
      assert.equal(approval.runId, runId);
      assert.equal(approval.kind, 'approval');
      const { payload } = approval;
      assert.ok(payload.localLab && payload.forceManual && !payload.repeatableBinding);
      assert.equal(payload.action, 'defensive-lab');
      assert.equal(payload.check, 'workspace');
      assert.equal(
        payload.labLevel,
        command.startsWith('export') ? 'export' : /^(show|list)\b/.test(command) ? 'read' : 'write',
      );
      assert.equal(payload.backend, 'docker');
      assert.equal(payload.policy.network, 'deny');
      assert.equal(payload.policy.workspace, 'snapshot');
      assert.throws(() => runtime.inputs.answer(approval.id, '', true, true), {
        code: 'APPROVAL_SCOPE',
      });
      runtime.inputs.answer(approval.id, '', allow, false);
      for (let i = 0; i < 1000 && runtime.active(id) && !store.pendingInputs().length; i++)
        await new Promise((r) => setTimeout(r, 40));
      const result = store.runHeader(runId);
      assert.equal(result.status, 'completed', command + ' ' + (result.error ?? result.status));
      assert.equal(result.modelCalls, 0);
      assert.equal(store.eventsForRun(runId, ['input.requested']).length, 1);
      assert.equal(store.eventsForRun(runId, ['approval.reviewing', 'input.deferred']).length, 0);
      const tools = store.eventsForRun(runId, ['tool.completed']);
      assert.equal(tools.length, 1);
      assert.equal(tools[0].data.name, 'research_lab');
      const { outcome } = tools[0].data;
      assert.equal(outcome.status, allow ? 'succeeded' : 'denied', command + ' ' + outcome.code);
      if (!allow) assert.equal(outcome.executionStarted, false);
      assert.equal(store.unknownEffects(id).length, 0);
      const messages = store.eventsForRun(runId, ['user.message', 'assistant.message']);
      assert.equal(messages.length, 2);
      assert.deepEqual(projectHistory(messages, store.runMetadata(id)), []);
      return { runId, text: String(messages[1].data.text) };
    };

    const blocked = { code: 'LAB_WORKSPACE_POLICY' };
    policy('disabled');
    assert.throws(() => submit('list'), blocked);
    policy('inspect');
    assert.throws(() => submit('create W37'), blocked);
    policy('manage');
    assert.throws(() => submit('export W37 json'), blocked);
    assert.throws(() => submit('create W37 extra'), { code: 'LAB_SELECTION' });
    assert.equal(store.runMetadata(chat.id).length, 0);
    await run('create W37', false);
    assert.deepEqual(lab.list(), []);
    await run('create W37');
    assert.equal(lab.get('W37')?.version, 1);
    await run('asset W37 A7 yes yes no application');
    const current = lab.get('W37');
    assert.ok(current);
    assert.equal(current.version, 2);
    assert.deepEqual(current.data.assets, [
      { id: 'A7', ownerAssigned: true, inScope: true, reviewed: false, kind: 'application' },
    ]);
    policy('inspect');
    const show = await run('show W37');
    assert.match(show.text, /\| 资产 \| 1 \|/);
    const isolated = await run('list', true, other);
    assert.doesNotMatch(isolated.text, /\b(?:W37|A7)\b/);
    assert.deepEqual(new LabStore(store, 'p', other).list(), []);
    policy('confirm-all');
    const report = await run('export W37 json');
    const token = /\/api\/lab\/exports\/([a-f0-9-]{36})/i.exec(report.text)?.[1];
    assert.ok(token, 'A successful export must return a local download link');
    const take = (id = chat.id, runId = report.runId) =>
      takeLabExport(store, config, token, id, runId);
    assert.throws(() => take(other), { code: 'LAB_EXPORT_GONE' });
    assert.throws(() => take(chat.id, show.runId), { code: 'LAB_EXPORT_GONE' });
    policy('manage');
    assert.throws(() => take(), { code: 'LAB_EXPORT_SCOPE' });
    policy('confirm-all');
    const file = take();
    assert.equal(file.fileName, 'lab-W37-v2.json');
    assert.deepEqual(JSON.parse(file.body), current.data);
    assert.throws(() => take(), { code: 'LAB_EXPORT_GONE' });
    assert.deepEqual(lab.get('W37'), current);
    assert.deepEqual(await readdir(folder), []);
  },
);
