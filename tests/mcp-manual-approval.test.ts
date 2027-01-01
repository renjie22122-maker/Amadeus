import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import { canRememberApproval } from '../shared/approval-grants.js';
import { approvalPresentation } from '../shared/approval-presentation.js';
import type { Settings } from '../shared/types.js';
import { Inputs } from '../server/services/approvals.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import { installMcp } from '../server/tools/mcp-tools.js';
import type { ToolRegistry } from '../server/tools/registry.js';

const connection: Settings['mcp'][number] = {
  id: 'example',
  name: 'Example',
  enabled: true,
  command: 'fixture',
  args: [],
  allowedTools: ['save', 'save_preview', 'Save'],
  manualApprovalTools: ['save'],
};

test('MCP manual list survives reload and older settings imports until explicitly cleared', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'manual-mcp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const config = new Configuration(path);
  config.save({ ...config.get(), mcp: [structuredClone(connection)] });
  const reloaded = new Configuration(path);
  assert.deepEqual(reloaded.public().mcp, [connection]);
  const legacy = reloaded.get();
  delete legacy.mcp[0].manualApprovalTools;
  reloaded.save(legacy);
  assert.deepEqual(reloaded.get().mcp, [connection]);
  for (const mcp of [
    [connection, { ...connection, manualApprovalTools: [] }],
    [{ ...connection, manualApprovalTools: ['  '] }],
    [{ ...connection, manualApprovalTools: ['save\npreview'] }],
  ]) {
    assert.throws(() => reloaded.save({ ...reloaded.get(), mcp }));
  }
  reloaded.save({ ...reloaded.get(), mcp: [{ ...connection, manualApprovalTools: [] }] });
  assert.deepEqual(new Configuration(path).get().mcp[0].manualApprovalTools, []);
});

function fixture(t: TestContext, continuousReview = false) {
  const store = new Store(':memory:');
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    store.close();
  });
  const conversation = { id: 'chat', permission: 'auto', continuousReview };
  store.put('conversation', conversation);
  store.put('run', { id: 'r', conversationId: conversation.id, status: 'running', depth: 0 });
  const run = store.runHeader('r');
  const server = structuredClone(connection);
  const counters = { reviews: 0, jobs: 0, calls: 0 };
  const inputs = new Inputs(store, async () => {
    counters.reviews++;
    return { decision: 'allow', reason: 'fixture' };
  });
  const mcp = {
    list: async () =>
      server.allowedTools!.map((name) => ({ name, manualApprovalRequired: name !== 'save' })),
    call: async () => {
      counters.calls++;
      return { content: [] };
    },
    jobs: {
      start: () => {
        counters.jobs++;
        return { id: 'job' };
      },
    },
  };
  const ctx = {
    store,
    run,
    conversation,
    inputs,
    mcp,
    signal: abort.signal,
    config: { get: () => ({ mcp: [structuredClone(server)] }) },
  };
  const tools = new Map<string, Parameters<ToolRegistry['add']>[0]>();
  const registry: Pick<ToolRegistry, 'add'> = {
    add(def) {
      tools.set(def.name, def);
    },
  };
  installMcp(registry as ToolRegistry);
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const def = tools.get(name)!;
    return def.run(def.schema.parse(args), ctx as any);
  };
  const call = (tool: string, background = false) =>
    invoke('mcp_call', { serverId: server.id, tool, arguments: {}, reason: 'fixture', background });
  return {
    store,
    server,
    counters,
    inputs,
    call,
    discover: () => invoke('mcp_tools', { serverId: server.id }),
  };
}

test('manual MCP approval gates foreground and background before submission, even with a matching grant', async (t) => {
  const { store, inputs, call, counters } = fixture(t);
  for (const background of [false, true]) {
    inputs.grants.create('chat', {
      backend: 'external MCP tool',
      cwd: 'Configured MCP server',
      timeoutSeconds: 120,
      command: 'MCP Example / save ' + (background ? '[background] ' : '') + '{}',
      reason: 'fixture',
      repeatableBinding: inputs.grants.binding('chat'),
    });
    const pending = call('save', background);
    const [card] = store.pendingInputs();
    assert.equal(card.payload.forceManual, true);
    assert.equal(canRememberApproval(card.payload), false);
    assert.equal(approvalPresentation(card.payload, true).label, 'MCP 工具需逐次确认');
    assert.equal(counters.jobs, 0);
    assert.equal(counters.calls, background ? 1 : 0);
    assert.throws(() => inputs.answer(card.id, 'remember', true, true), { code: 'APPROVAL_SCOPE' });
    inputs.answer(card.id, 'once', true);
    await pending;
  }
  assert.deepEqual(counters, { calls: 1, jobs: 1, reviews: 0 });
  assert.ok(inputs.grants.list('chat').every((g) => g.remaining === 100));
});

test('unattended selected MCP calls defer without dispatch while exact sibling names use normal review', async (t) => {
  const { store, call, discover, counters } = fixture(t, true);
  const catalog = JSON.parse((await discover()).content);
  assert.deepEqual(
    catalog.results.map((tool: any) => tool.manualApprovalRequired),
    [true, false, false],
  );
  for (const background of [false, true])
    await assert.rejects(call('save', background), { code: 'REVIEW_DEFERRED' });
  assert.equal(store.eventsForRun('r', ['input.deferred']).length, 2);
  assert.equal(store.pendingInputs().length, 0);
  assert.equal(store.runHeader('r').status, 'running');
  assert.deepEqual(counters, { calls: 0, jobs: 0, reviews: 1 });
  await call('save_preview');
  await call('Save', true);
  assert.deepEqual(counters, { calls: 1, jobs: 1, reviews: 3 });
});

test('MCP denial or settings changes while waiting prevent job creation', async (t) => {
  const { server, inputs, store, call, counters } = fixture(t);
  const denied = call('save', true);
  inputs.answer(store.pendingInputs()[0].id, 'no', false);
  await assert.rejects(denied, { code: 'APPROVAL_DENIED' });
  const stale = call('save', true);
  server.manualApprovalTools = [];
  inputs.answer(store.pendingInputs()[0].id, 'once', true);
  await assert.rejects(stale, { code: 'MCP_CHANGED' });
  assert.deepEqual(counters, { calls: 0, jobs: 0, reviews: 0 });
});
