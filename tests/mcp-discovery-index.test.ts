import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Settings } from '../shared/types.js';
import { Store } from '../server/storage/store.js';
import { Configuration } from '../server/services/settings.js';
import { FileScope } from '../server/services/paths.js';
import { tools, type ToolContext } from '../server/tools/registry.js';
import { approvedMcp } from '../server/tools/mcp-index.js';
import { ToolExecutor } from '../server/core/tool-executor.js';
import { NotStartedError } from '../server/foundation/errors.js';

type Server = Settings['mcp'][number];
const adapter = (id: string, extra: Partial<Server> = {}): Server => ({
  id,
  name: 'Adapter ' + id,
  args: [],
  enabled: true,
  command: 'not-a-real-process',
  ...extra,
});
const item = (name: string, description = 'local fixture', size = 1) => ({
  name,
  description,
  inputSchema: {
    type: 'object' as const,
    properties: { value: { type: 'string', description: 'x'.repeat(size) } },
  },
});
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-catalog-'));
  const store = new Store(':memory:');
  const config = new Configuration(join(root, 'settings.json'));
  let fetches = 0,
    invocations = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    throw Error('external fetch is forbidden in local catalog tests');
  });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
    assert.equal(fetches, 0);
    assert.equal(invocations, 0);
  });
  const settings: Settings = {
    ...config.get(),
    embedding: { backend: 'remote', baseUrl: 'https://invalid.example', apiKey: '', model: 'mock' },
    mcp: [adapter('alpha')],
  };
  const history: string[] = [];
  const catalog: Record<string, ReturnType<typeof item>[]> = { alpha: [item('fixture_one')] };
  const registry = tools();
  const ctx = {
    store,
    signal: new AbortController().signal,
    files: new FileScope([root]),
    scopes: ['project:test'],
    conversation: store.put('conversation', {
      id: 'chat',
      permission: 'ask',
      projectId: 'p',
      teamStrategy: 'off',
    }),
    run: store.put('run', {
      id: 'run',
      conversationId: 'chat',
      depth: 0,
      status: 'running',
      checkpoints: [],
    }),
    config: { get: () => settings },
    inputs: {
      request: async (_run: unknown, kind: string, payload: { command: string }) => {
        assert.equal(kind, 'approval');
        history.push(payload.command);
        return 'approved by test fixture';
      },
    },
    mcp: {
      list: async (server: Server, conversationId: string) => {
        assert.equal(conversationId, 'chat');
        assert.equal(history.at(-1), 'Discover MCP tools: ' + server.name);
        history.push('list ' + server.id);
        return catalog[server.id];
      },
      call: async () => {
        invocations++;
        throw Error('never call a tool during discovery');
      },
    },
  } as unknown as ToolContext;
  const invoke = async (name: string, args: Record<string, unknown> = {}, scope = ctx) =>
    JSON.parse((await registry.invoke(name, args, scope)).content);
  const search = async (args: Record<string, unknown> = {}, scope = ctx) =>
    invoke('search_tools', { source: 'mcp', ...args }, scope);
  return { ctx, catalog, settings, registry, history, store, root, search, invoke };
}

test('GitHub adapters require explicit discovery, a fresh approval per read and bounded filtered logs', async (t) => {
  const f = fixture(t);
  f.catalog.alpha = [item('issue_read'), item('actions_list'), item('get_job_logs')];
  const calls: any[] = [];
  f.ctx.mcp.call = async (_s, name, args) => {
    calls.push([name, args]);
    return {
      structuredContent: { debug: 'SECRET_FIELD' },
      content: [
        {
          type: 'text',
          text:
            name === 'get_job_logs'
              ? '##[error] TS1234\nAuthorization: Bearer SECRET_TEST\nhttps://example.com/a?sig=SECRET_LINK'
              : '{}',
        },
      ],
    };
  };
  f.ctx.invokeTool = async (tool, args) => {
    assert.equal(tool, 'mcp_call');
    const r = await f.registry.invoke(tool, args, f.ctx);
    assert.doesNotMatch(r.content, /SECRET_(TEST|LINK)/);
    return { ...r, outcome: r.outcome || { status: 'succeeded', code: 'OK' }, eventId: 42 };
  };
  const query = { serverId: 'alpha', repository: 'owner/repo', number: 55, operation: 'issue' };
  await assert.rejects(f.invoke('github_mcp_read', query));
  await f.invoke('mcp_tools');
  await f.invoke('github_mcp_read', query);
  assert.deepEqual(calls[0], [
    'issue_read',
    { owner: 'owner', repo: 'repo', method: 'get', issue_number: 55 },
  ]);
  await f.invoke('github_mcp_read', { ...query, operation: 'jobs' });
  assert.equal(calls[1][1].resource_id, '55');
  const report = await f.invoke('github_job_logs', {
    serverId: 'alpha',
    repository: 'owner/repo',
    jobId: 7,
  });
  assert.equal(report.receipt, 42);
  assert.equal(calls[2][1].job_id, 7);
  assert.match(JSON.stringify(report), /TS1234/);
  assert.doesNotMatch(JSON.stringify(report), /SECRET_/);
  assert.equal(f.history.filter((h) => h.startsWith('MCP ')).length, 3);
  f.settings.mcp[0].enabled = false;
  await assert.rejects(f.invoke('github_mcp_read', query));
  assert.equal(calls.length, 3);
});

const logRequest = {
  serverId: 'alpha',
  tool: 'get_job_logs',
  reason: 'Check a test run',
  arguments: { owner: 'owner', repo: 'repo', job_id: 42, tail_lines: 50, return_content: true },
};
test('GitHub log URLs, unbounded options and durable jobs are refused before approval or execution', async (t) => {
  const f = fixture(t);
  f.settings.mcp[0].name = 'GitHub';
  let effects = 0;
  f.ctx.beforeExecution = () => {
    effects++;
  };
  for (const request of [
    { ...logRequest, background: true },
    ...[
      { return_content: false },
      { return_content: 'true' },
      { job_id: undefined },
      { job_id: -1 },
      { return_url: true },
      { tail_lines: 201 },
      { run_id: 42 },
    ].map((change) => ({ ...logRequest, arguments: { ...logRequest.arguments, ...change } })),
    { ...logRequest, arguments: { job_id: 42 } },
  ]) {
    await assert.rejects(f.invoke('mcp_call', request), { code: 'GITHUB_LOG_MODE' });
  }
  for (const method of [
    'get_workflow_run_logs_url',
    'download_workflow_run_artifact',
    'other_method',
  ]) {
    await assert.rejects(
      f.invoke('mcp_call', {
        ...logRequest,
        tool: 'actions_get',
        arguments: { method, resource_id: '42' },
      }),
      { code: 'GITHUB_ACTION_MODE' },
    );
  }
  assert.deepEqual(f.history, []);
  assert.equal(effects, 0);
});
test('GitHub log errors, signed URLs and untrusted extra fields do not reach durable tool receipts', async (t) => {
  const f = fixture(t);
  const executor = new ToolExecutor(f.store, f.registry, f.root);
  const raw = 'https://logs.example/path/SECRET_URL';
  const responses = [
    {
      content: [
        {
          type: 'text',
          text:
            '##[error] TS9999\n' +
            raw +
            '\nhttps:\\/\\/logs.example\\/x?sig=SECRET_ESCAPED\nBearer SECRET_BEARER\nsecret: SECRET_VALUE',
        },
        { type: 'resource_link', uri: raw },
      ],
      structuredContent: { logs: 'SECRET_STRUCTURED' },
      _meta: { token: 'SECRET_META' },
    },
    { content: [{ type: 'text', text: raw }] },
    { content: [{ type: 'text', text: 'SECRET_FAILURE' }], isError: true },
    new Error('SECRET_CONNECTION ' + raw),
  ];
  let calls = 0;
  f.ctx.mcp.call = async () => {
    const next = responses[calls++];
    if (next instanceof Error) throw next;
    return next as any;
  };
  for (const [i] of responses.entries()) {
    const [output] = await executor.batch(
      f.ctx.run,
      [{ id: 'read' + i, name: 'mcp_call', arguments: logRequest }],
      f.ctx,
    );
    assert.doesNotMatch(output, /SECRET_|logs\.example/);
    assert.match(output, i === 0 ? /TS9999/ : i === 3 ? /GITHUB_LOG_TRANSPORT/ : /No safe GitHub/);
  }
  assert.equal(calls, responses.length);
  assert.doesNotMatch(JSON.stringify(f.store.events('chat')), /SECRET_|logs\.example/);
});
test('GitHub JSON logs bind the requested job before clipping and retain only safe log lines', async (t) => {
  const f = fixture(t);
  const executor = new ToolExecutor(f.store, f.registry, f.root);
  const payload = {
    job_id: 42,
    logs_content:
      'x'.repeat(43000) +
      '\n##[error] TS5555\nhttps://logs.example/file?sig=SECRET_LINK\nTOKEN=SECRET_CREDENTIAL\nDone',
    message: 'SECRET_METADATA',
    original_length: 50000,
  };
  const responses = [
    JSON.stringify(payload),
    JSON.stringify({ ...payload, job_id: '42' }),
    JSON.stringify({ ...payload, job_id: 41 }),
    JSON.stringify({ ...payload, job_id: undefined }),
    JSON.stringify({ ...payload, logs_content: { text: 'SECRET_NON_TEXT' } }),
    JSON.stringify({ ...payload, logs_content: 'https://logs.example/signed/SECRET_URL' }),
    JSON.stringify([payload]),
    '{"job_id":42,"logs_content":"SECRET_PARTIAL"',
  ];
  let i = 0;
  f.ctx.mcp.call = async () => ({
    content: [
      { type: 'text', text: 'SECRET_EXTRA' },
      { type: 'text', text: responses[i++] },
    ],
  });
  for (const [index] of responses.entries()) {
    const [output] = await executor.batch(
      f.ctx.run,
      [{ id: 'job-' + index, name: 'mcp_call', arguments: logRequest }],
      f.ctx,
    );
    assert.doesNotMatch(output, /SECRET_|logs\.example|original_length|logs_content/);
    if (index < 2) {
      assert.match(output, /TS5555/);
      assert.match(output, /Done/);
    } else {
      assert.match(output, /No safe GitHub/);
      assert.doesNotMatch(output, /TS5555/);
    }
  }
  assert.equal(i, responses.length);
  assert.doesNotMatch(JSON.stringify(f.store.events('chat')), /SECRET_|logs\.example/);
});
test('metadata reads still pass, and unrelated MCP tools keep their own arguments and output', async (t) => {
  const f = fixture(t);
  f.settings.mcp.push(adapter('github'));
  f.ctx.mcp.call = async (_server, name) => ({ content: [{ type: 'text', text: name }] });
  for (const [serverId, tool, args] of [
    ...['get_workflow_run', 'get_workflow_job', 'get_workflow', 'get_workflow_run_usage'].map(
      (method) => ['github', 'actions_get', { method, owner: 'a', repo: 'b' }],
    ),
    ['alpha', 'get_job_logs', { job_id: 'local' }],
    ['alpha', 'actions_get', { method: 'get_event' }],
  ]) {
    const output = await f.invoke('mcp_call', {
      serverId,
      tool,
      arguments: args,
      reason: 'metadata',
    });
    assert.equal(output.content[0].text, tool);
  }
  assert.equal(f.history.length, 6);
});

test('MCP searches are local and require approved discovery, including with remote embeddings configured', async (t) => {
  const f = fixture(t);
  const query = { query: 'fixture_one', semantic: true, includeSchema: true };
  assert.equal((await f.search(query)).total, 0);
  assert.deepEqual(f.history, []);
  const original = f.ctx.inputs;
  f.ctx.inputs = {
    request: async () => {
      throw new NotStartedError('APPROVAL_DENIED', 'fixture declined');
    },
  };
  await assert.rejects(f.invoke('mcp_tools'), { code: 'APPROVAL_DENIED' });
  assert.equal((await f.search(query)).total, 0);
  assert.deepEqual(f.history, []);
  f.ctx.inputs = original;
  await f.invoke('mcp_tools', { serverId: 'alpha' });
  assert.deepEqual(f.history, ['Discover MCP tools: Adapter alpha', 'list alpha']);
  const browse = await f.search({ includeSchema: true });
  assert.equal(browse.total, 1);
  assert.equal(browse.mode, 'browse');
  assert.ok(!('inputSchema' in browse.results[0]));
  const hit = await f.search(query);
  assert.equal(hit.method, 'lexical');
  assert.equal(hit.permissionsGranted, false);
  assert.equal(hit.results[0].name, 'mcp:alpha:fixture_one');
  assert.equal(hit.results[0].via, 'mcp_call');
  assert.equal(hit.results[0].loaded, true);
  assert.deepEqual(hit.results[0].inputSchema, f.catalog.alpha[0].inputSchema);
  assert.ok(!f.registry.modelSpecs(f.ctx).some((x) => x.name.startsWith('mcp:')));
  assert.ok(f.registry.modelSpecs(f.ctx).some((x) => x.name === 'mcp_call'));
  assert.ok(!JSON.stringify(f.store.maybe('tool-selection', 'run')).includes('fixture_one'));
  assert.equal((await f.search({ ...query, source: 'native' })).mcp, undefined);
  assert.equal(f.history.length, 2);
});

test('native and external tools with the same name remain distinct in audited unified discovery', async (t) => {
  const f = fixture(t);
  f.catalog.alpha = [item('read_file', 'Alpha content')];
  f.catalog.beta = [item('read_file', 'Beta content')];
  f.settings.mcp.push(adapter('beta', { manualApprovalTools: ['read_file'] }));
  await f.invoke('mcp_tools');
  const before = [...f.history];
  const all = await f.search({ source: 'all', query: 'read_file', limit: 12 });
  const names = new Set(all.results.map((r: { name: string }) => r.name));
  for (const name of ['read_file', 'mcp:alpha:read_file', 'mcp:beta:read_file'])
    assert.ok(names.has(name), name);
  const exec = new ToolExecutor(f.store, f.registry, f.root);
  const [out] = await exec.batch(
    f.ctx.run,
    [
      {
        id: 'discover',
        name: 'search_capabilities',
        arguments: {
          query: 'read_file',
          sources: ['tools', 'mcp', 'mcp'],
          semantic: true,
        },
      },
    ],
    f.ctx,
  );
  const data = JSON.parse(out);
  assert.equal(data.permissionsGranted, false);
  assert.ok(data.results.tools.data.results.every((r: { source?: string }) => !r.source));
  const external = data.results.mcp.data.results;
  assert.equal(external.length, 2);
  assert.equal(
    external.find((r: { serverId: string }) => r.serverId === 'beta').manualApprovalRequired,
    true,
  );
  assert.equal(
    external.find((r: { serverId: string }) => r.serverId === 'alpha').manualApprovalRequired,
    false,
  );
  assert.equal(
    f.store
      .events('chat')
      .filter((e) => e.type === 'tool.completed' && e.data.parentCallId === 'discover').length,
    2,
  );
  assert.deepEqual(f.history, before);
});

test('scope and live restrictions hide MCP metadata from other workers, conversations, workspaces and permissions', async (t) => {
  const f = fixture(t);
  await f.invoke('mcp_tools');
  assert.equal(approvedMcp(f.ctx).specs.length, 1);
  const hidden = (c: ToolContext) => assert.equal(approvedMcp(c).specs.length, 0);
  const sibling = fixture(t);
  hidden(sibling.ctx);
  for (const delta of [
    { id: 'other' },
    { depth: 1 },
    { parentRunId: 'parent' },
    { recoveryOnly: true },
    { commandMode: 'lab' },
    { profileId: 'another' },
  ]) {
    hidden({ ...f.ctx, run: { ...f.ctx.run, ...delta } } as ToolContext);
  }
  const other = { ...f.ctx.conversation, id: 'other' };
  f.store.put('conversation', other);
  hidden({ ...f.ctx, conversation: other, run: { ...f.ctx.run, conversationId: other.id } });
  hidden({ ...f.ctx, scopes: ['different'] });
  hidden({ ...f.ctx, files: new FileScope([sibling.root]) });
  for (const delta of [
    { projectId: 'other' },
    { profileId: 'different' },
    { remoteSharedKnowledge: true },
    { isolationId: 'another' },
    { permission: 'read-only' },
    { archived: true },
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { allowedTools: ['search_tools', 'mcp_tools'] },
    { allowedTools: ['search_tools', 'mcp_call'] },
  ]) {
    const c = { ...f.ctx.conversation, ...delta };
    f.store.put('conversation', c);
    hidden(f.ctx);
    assert.equal((await f.search({}, { ...f.ctx, conversation: c } as ToolContext)).total, 0);
  }
  assert.equal(f.history.length, 2);
});

test('changed or disabled servers, quarantine and expired entries cannot be used as discovery results', async (t) => {
  const f = fixture(t);
  const real = Date.now();
  const now = t.mock.method(Date, 'now', () => real);
  await f.invoke('mcp_tools');
  const original = f.settings.mcp[0];
  for (const delta of [
    { enabled: false },
    { args: ['--other'] },
    { allowedTools: [] },
    { manualApprovalTools: ['fixture_one'] },
    { command: 'other' },
    { labOnly: true },
  ]) {
    f.settings.mcp = [{ ...original, ...delta }];
    assert.equal((await f.search()).total, 0);
  }
  f.settings.mcp = [adapter('dsh-purge-lab')];
  await f.invoke('mcp_tools');
  assert.equal(f.history.length, 2);
  f.settings.mcp = [original];
  now.mock.mockImplementation(() => real + 16 * 60_000);
  assert.equal((await f.search()).total, 0);
  assert.equal(f.history.length, 2);
  await f.invoke('mcp_tools');
  assert.equal((await f.search()).total, 1);
});

test('changing the caller while approval or discovery is pending does not transfer the catalog', async (t) => {
  const f = fixture(t);
  const original = f.ctx.inputs;
  f.ctx.inputs = {
    request: async () => {
      f.store.put('conversation', { ...f.ctx.conversation, allowedTools: ['search_tools'] });
      return 'answered';
    },
  };
  await assert.rejects(f.invoke('mcp_tools'), { code: 'MCP_SCOPE' });
  assert.deepEqual(f.history, []);
  f.store.put('conversation', f.ctx.conversation);
  f.ctx.inputs = original;
  f.ctx.mcp.list = async () => {
    f.store.put('conversation', { ...f.ctx.conversation, profileId: 'switched' });
    return f.catalog.alpha;
  };
  await assert.rejects(f.invoke('mcp_tools'), { code: 'MCP_SCOPE' });
  assert.equal(approvedMcp(f.ctx).specs.length, 0);
  f.store.put('conversation', f.ctx.conversation);
  assert.equal(approvedMcp(f.ctx).specs.length, 0);
});

test('a large catalog is bounded and duplicate entries never replace a tool schema', async (t) => {
  const f = fixture(t);
  f.catalog.alpha = [
    item('first', 'trusted-name'),
    item('first', 'wrong schema', 8500),
    item('invalid\ud800'),
    ...Array.from({ length: 220 }, (_, i) => item('tool' + i)),
  ];
  await f.invoke('mcp_tools');
  const all = approvedMcp(f.ctx);
  assert.ok(all.limited);
  assert.ok(all.specs.length <= 200);
  assert.equal(all.specs.filter((s) => s.external.tool === 'first').length, 1);
  assert.ok(!all.specs.some((s) => s.external.tool.startsWith('invalid')));
  const hit = (await f.search({ query: 'first', includeSchema: true })).results[0];
  assert.equal(hit.schemaOmitted, false);
  assert.deepEqual(hit.inputSchema, f.catalog.alpha[0].inputSchema);
  assert.deepEqual(f.history, ['Discover MCP tools: Adapter alpha', 'list alpha']);
});

test('cached schemas respect allowlists, encoded names, size limits and untrusted text', async (t) => {
  const f = fixture(t);
  f.settings.mcp = [adapter('alpha', { allowedTools: ['space:name', 'big'] })];
  f.catalog.alpha = [
    item('space:name', 'Use\nthis\ttool'),
    item('big', 'large schema', 9000),
    item('hidden', 'filtered'),
  ];
  await f.invoke('mcp_tools');
  const all = await f.search({ query: '', includeSchema: true });
  assert.equal(all.total, 2);
  const hit = (await f.search({ query: 'mcp:alpha:space%3Aname', includeSchema: true })).results[0];
  assert.equal(hit.name, 'mcp:alpha:space%3Aname');
  assert.equal(hit.tool, 'space:name');
  assert.doesNotMatch(hit.description, /[\x00-\x1f]/);
  const big = (await f.search({ query: 'big', includeSchema: true })).results[0];
  assert.equal(big.schemaOmitted, true);
  assert.ok(!('inputSchema' in big));
  assert.equal((await f.search({ query: 'hidden' })).total, 0);
  assert.equal(f.history.length, 2);
});
