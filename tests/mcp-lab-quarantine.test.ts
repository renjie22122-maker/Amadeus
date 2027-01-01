import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type { Settings } from '../shared/types.js';
import { Store } from '../server/storage/store.js';
import { mcpRoutes } from '../server/http/mcp.js';
import { McpHub } from '../server/services/mcp.js';
import { McpOAuth } from '../server/services/mcp-oauth.js';
import { McpJobs } from '../server/services/mcp-jobs.js';
import { capabilityDecision } from '../server/services/capability-kernel.js';
import { installMcp } from '../server/tools/mcp-tools.js';

const ordinary: Settings['mcp'][number] = {
  id: 'normal',
  name: 'Fixture',
  command: 'unused',
  args: [],
  enabled: true,
};
const blocked = [
  { ...ordinary, id: 'research', labOnly: true },
  { ...ordinary, id: 'dsh-purge-lab' },
  { ...ordinary, id: 'rename', args: ['fixture/v6-lab/lab.mjs'] },
  { ...ordinary, id: 'amadeus-defensive-lab' },
];

test('lab servers do not appear in normal discovery or reach approvals, jobs or resource handlers', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const conversation = {
    id: 'chat',
    permission: 'auto',
    continuousReview: true,
    projectId: 'example',
  };
  store.put('conversation', conversation);
  const hits: string[] = [];
  const tools = new Map<string, any>();
  installMcp({ add: (d: any) => tools.set(d.name, d) } as any);
  const ctx = {
    store,
    run: { id: 'r', depth: 0, commandMode: undefined as 'lab' | undefined },
    conversation,
    config: { get: () => ({ mcp: [...blocked, ordinary], commandBackend: 'docker' }) },
    inputs: { request: async () => hits.push('approval') },
    mcp: {
      list: async ({ id }: { id: string }) => {
        hits.push(id);
        return [{ name: 'status' }];
      },
      jobs: { start: () => hits.push('job') },
    },
  };
  const invoke = async (name: string, args: object = {}) => {
    const tool = tools.get(name);
    return JSON.parse((await tool.run(tool.schema.parse(args), ctx)).content);
  };
  assert.deepEqual(
    (await invoke('interaction_capabilities')).adapters.map((a: any) => a.id),
    ['normal'],
  );
  assert.equal((await invoke('mcp_tools')).total, 1);
  assert.deepEqual(hits.splice(0), ['approval', 'normal']);
  for (const { id: serverId } of blocked) {
    assert.equal((await invoke('mcp_tools', { serverId })).total, 0);
    for (const background of [true, false])
      await assert.rejects(
        invoke('mcp_call', {
          serverId,
          tool: 'status',
          background,
          arguments: {},
          reason: 'fixture',
        }),
        { code: 'MCP_LAB_SCOPE' },
      );
    for (const operation of ['resources', 'templates', 'prompts', 'prompt', 'read'])
      await assert.rejects(
        invoke('mcp_content', {
          serverId,
          operation,
          uri: 'fixture',
          name: 'fixture',
          reason: 'fixture',
        }),
        { code: 'MCP_LAB_SCOPE' },
      );
  }
  ctx.run.commandMode = 'lab';
  for (const name of ['mcp_content', 'mcp_tools', 'mcp_call', 'mcp_job', 'mcp_cancel_job'])
    assert.equal(capabilityDecision(ctx as any, name, 'coordinate').allowed, false);
  assert.equal(capabilityDecision(ctx as any, 'research_lab', 'execute').allowed, true);
  assert.equal((await invoke('mcp_tools')).total, 0);
  await assert.rejects(
    invoke('mcp_call', { serverId: ordinary.id, tool: 'status', arguments: {}, reason: 'fixture' }),
    { code: 'MCP_LAB_SCOPE' },
  );
  assert.deepEqual(hits, []);
});

test('the common client gate blocks even an alias before reading credentials or linking any transport', async () => {
  const hub = new McpHub();
  const oauth = new McpOAuth('unused');
  for (const entry of blocked) {
    const server = { ...entry, envFromHost: { TEST: 'invalid reference' } };
    assert.throws(() => hub.recoveryBinding(server), { code: 'MCP_LAB_SCOPE' });
    await assert.rejects(hub.connect(server), { code: 'MCP_LAB_SCOPE' });
    await assert.rejects(hub.list(server), { code: 'MCP_LAB_SCOPE' });
    await assert.rejects(
      hub.catalog(server, 'resources', undefined, 'chat', new AbortController().signal),
      { code: 'MCP_LAB_SCOPE' },
    );
    assert.throws(() => oauth.status(server), { code: 'MCP_LAB_SCOPE' });
  }
});

test('ordinary receipt APIs quarantine legacy lab jobs across conversations, relaunch and configuration changes', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = { id: 'run', conversationId: 'c', status: 'running' };
  store.put('conversation', { id: 'c' });
  store.put('run', run);
  store.put('run', { ...run, id: 'old-lab', commandMode: 'lab' });
  const ordinaryJob = {
    id: 'ok',
    runId: 'run',
    conversationId: 'c',
    serverId: 'normal',
    status: 'completed',
    result: 'visible',
  };
  store.put('mcp-job', ordinaryJob);
  const receipts = [
    { ...ordinaryJob, id: 'marked', serverId: 'research' },
    { ...ordinaryJob, id: 'reserved', serverId: 'dsh-purge-lab' },
    { ...ordinaryJob, id: 'renamed', runId: 'old-lab' },
  ];
  for (const row of receipts)
    store.put('mcp-job', {
      ...row,
      status: 'running',
      remoteTask: { taskId: 't' },
      recovery: { binding: 's' },
    });
  const restricted = new Set(['research']);
  const jobs = new McpJobs(store, (id) => restricted.has(id));
  let submissions = 0;
  const call = async () => {
    submissions++;
  };
  const signal = new AbortController().signal;
  jobs.configureRecovery(call);
  jobs.recover();
  assert.deepEqual(
    jobs.list('c').map((j) => j.id),
    ['ok'],
  );
  assert.deepEqual(
    jobs.listAll().map((j) => j.id),
    ['ok'],
  );
  assert.equal('result' in jobs.listAll()[0], false);
  assert.equal(jobs.get('c', 'ok').result, 'visible');
  for (const { id } of receipts) {
    assert.throws(() => jobs.get('c', id), { code: 'MCP_JOB_SCOPE' });
    await assert.rejects(jobs.resume('c', id), { code: 'MCP_JOB_SCOPE' });
    await assert.rejects(jobs.cancel('c', id), { code: 'MCP_JOB_SCOPE' });
    await assert.rejects(jobs.wait('c', id, 0, signal), { code: 'MCP_JOB_SCOPE' });
  }
  for (const serverId of ['dsh-purge-lab', 'research'])
    assert.throws(() => jobs.start(run as any, serverId, 'status', call, signal), {
      code: 'MCP_LAB_SCOPE',
    });
  assert.throws(
    () => jobs.start({ ...run, commandMode: 'lab' } as any, 'normal', 'status', call, signal),
    { code: 'MCP_LAB_SCOPE' },
  );
  restricted.add('normal');
  assert.deepEqual(jobs.list('c'), []);
  await jobs.close();
  assert.equal(submissions, 0);
});

test('OAuth endpoints and login callbacks cannot resolve quarantined services', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.setErrorHandler((e: any, _request, reply) =>
    reply.status(e.status ?? 500).send({ code: e.code }),
  );
  const oauth = {
    status: () => ({ configured: true }),
    finish: async (_params: URLSearchParams, lookup: (id: string) => unknown) => {
      assert.equal(lookup('research'), undefined);
      assert.equal(lookup('normal'), ordinary);
      return 'normal';
    },
  };
  mcpRoutes(app, {
    config: { get: () => ({ mcp: [...blocked, ordinary] }) },
    mcp: { oauth, closeServer: async () => {} },
  } as any);
  for (const path of ['', '/login', '/logout']) {
    const response = await app.inject({
      method: path ? 'POST' : 'GET',
      url: '/api/mcp/research/oauth' + path,
    });
    assert.equal(response.json().code, 'MCP_SERVER');
  }
  assert.equal((await app.inject({ url: '/api/mcp/normal/oauth' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/mcp/oauth/callback' })).statusCode, 200);
});
