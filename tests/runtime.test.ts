import { AppError } from '../server/core/errors.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Runtime } from '../server/core/runtime.js';
import { createApp } from '../server/http/app.js';
import type { ModelProvider } from '../server/providers/protocol.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import { MemoryChecks } from '../server/services/memory-checks.js';
import { recoverModelWaits, restartTicket } from '../server/core/recovery-plugin.js';
async function setup(provider: ModelProvider) {
  const dir = await mkdtemp(join(tmpdir(), 'agentdemo-runtime-'));
  const store = new Store(join(dir, 'db.sqlite')),
    config = new Configuration(join(dir, 'config.json'));
  config.save({
    ...{ ...config.get(), commandBackend: 'approval-host' as const },
    profiles: [
      {
        id: 'test',
        name: 'Test',
        transport: 'openai-chat',
        baseUrl: 'https://example.com',
        model: 'test',
      },
    ],
    defaultProfileId: 'test',
  });
  store.put('conversation', {
    id: 'chat',
    title: 'Runtime test',
    projectId: null,
    profileId: 'test',
    reasoning: 'auto',
    permission: 'ask',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    archived: false,
    parentId: null,
    forkEvent: null,
    skillIds: [],
    knowledge: true,
    memory: true,
  });
  return { dir, store, config, runtime: new Runtime(store, config, dir, () => provider) };
}
const result = (content: string, calls?: any[]) => ({
  message: { role: 'assistant' as const, content, calls },
  usage: { input: 10, output: 2, cached: 0, measured: true },
});
// Functional completion polling is not a latency assertion. Hosted runners can
// pause synchronous SQLite/OS work for seconds; retain a bounded scheduling margin.
// Production deadlines and assertions about retry counts remain unchanged.
async function until(fn: () => boolean, ms = 3000) {
  const budgetMs = Math.max(ms, 30000);
  const started = performance.now();
  while (!fn()) {
    if (performance.now() - started > budgetMs)
      throw new Error(
        `State predicate did not become true: elapsedMs=${Math.round(performance.now() - started)}, budgetMs=${budgetMs}`,
      );
    await new Promise((r) => setTimeout(r, 10));
  }
}
test('plain answer finishes in one model call without compulsory finish or review', async () => {
  const f = await setup({
    complete: async (r) => {
      r.onText('Hello');
      return result('Hello');
    },
  });
  const r = f.runtime.start('chat', 'Hi');
  await until(() => f.store.get<any>('run', r.id).status === 'completed');
  const done = f.store.get<any>('run', r.id);
  assert.equal(done.modelCalls, 1);
  assert.equal(done.inputTokens, 10);
  assert.equal(done.estimatedUsd, null);
  assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 0);
  await f.runtime.shutdown();
  f.store.close();
});

test('invalid wake can be corrected in the same run with a single scheduling approval and no phantom effect', async () => {
  const timer = {
    prompt: 'Continue ordinary project work',
    dueAt: Date.now() + 1200000,
    intervalMs: 1200000,
    maxRuns: 24,
    endAt: Date.now() + 8 * 3600000,
  };
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      calls++;
      if (calls === 1)
        return result('', [
          {
            id: 'invalid',
            name: 'schedule_followup',
            arguments: { ...timer, continueBatches: true },
          },
        ]);
      if (calls === 2) {
        const error = req.messages.find((m) => m.callId === 'invalid')?.content ?? '';
        assert.match(error, /SCHEDULE_LIMIT/);
        assert.match(error, /omit continueBatches/i);
        assert.ok(
          req.messages.some((m) => m.content.includes('Configuration was rejected before storage')),
        );
        return result('', [{ id: 'inspect', name: 'inspect_schedules', arguments: {} }]);
      }
      if (calls === 3)
        return result('', [{ id: 'corrected', name: 'schedule_followup', arguments: timer }]);
      return result('Created the requested reminder.');
    },
  });
  try {
    f.config.save({ ...f.config.get(), approveFileWrites: true });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
    });
    const requests: any[] = [];
    f.runtime.inputs.request = async (_run, _kind, payload) => {
      requests.push(payload);
      return 'Approved';
    };
    const run = f.runtime.start('chat', 'Use a bounded same-chat follow-up for project work');
    await until(() =>
      ['completed', 'interrupted', 'failed'].includes(f.store.runHeader(run.id).status),
    );
    assert.equal(f.store.runHeader(run.id).status, 'completed');
    const events = f.store.eventsForRun(run.id, ['tool.completed']);
    assert.deepEqual(
      events.map((e) => e.data.outcome.status),
      ['not_started', 'succeeded', 'succeeded'],
    );
    assert.equal(events[0].data.outcome.executionStarted, false);
    assert.equal(events[0].data.outcome.effectId, undefined);
    assert.equal(requests.length, 1);
    assert.match(requests[0].reason, /Schedule future/);
    const saved = f.store.list<any>('scheduled-work');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].maxRuns, 24);
    assert.equal(saved[0].endAt, timer.endAt);
    assert.equal(saved[0].verifyExternalOutputs, undefined);
    assert.equal(f.store.unknownEffects('chat').length, 0);
    assert.equal(f.store.runHeader(run.id).recoveryOnly, false);
    assert.equal(
      f.store.eventsForRun(run.id, ['file.changes-limited', 'effect.unknown']).length,
      0,
    );
    assert.deepEqual(
      f.store.db
        .prepare('SELECT state FROM effects WHERE run_id=?')
        .all(run.id)
        .map((x) => x.state),
      ['completed'],
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('verified schedule gets one same-run chance to advance and report after a prose-only answer', async () => {
  let calls = 0;
  const receipt = '12345678-1234-1234-1234-123456789abc';
  const f = await setup({
    complete: async (request) => {
      calls++;
      if (calls === 1) return result('Previously reviewed. Next batch planned.');
      if (calls === 2) {
        assert.match(request.messages.at(-1)!.content, /No report_scheduled_result/);
        return result('', [
          {
            id: 'report',
            name: 'report_scheduled_result',
            arguments: {
              outcome: 'update',
              summary: 'New queue receipt',
              externalJobIds: [receipt],
            },
          },
        ]);
      }
      return result('Waiting on the new receipt');
    },
  });
  try {
    f.store.put('scheduled-work', {
      id: 'schedule',
      conversationId: 'chat',
      runId: 'wake',
      intervalMs: 60000,
      maxRuns: 3,
      verifyExternalOutputs: true,
      continueBatches: true,
    });
    f.runtime.start('chat', 'Continue authorized work', 0, {
      runId: 'wake',
      scheduledTrigger: { id: 'schedule', name: 'fixture' },
    });
    await until(() => f.store.runHeader('wake').status === 'completed');
    assert.equal(calls, 3);
    assert.deepEqual(f.store.get<any>('schedule-report', 'wake').externalJobIds, [receipt]);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});
test('scheduled host recovers only a current submission, independently of final prose', async () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  for (const source of ['current', 'previous']) {
    const f = await setup({ complete: async () => result('All done.') });
    try {
      f.store.put('scheduled-work', {
        id: 'schedule',
        conversationId: 'chat',
        runId: 'wake',
        intervalMs: 60000,
        maxRuns: 3,
        verifyExternalOutputs: true,
        continueBatches: true,
      });
      f.store.put('command-job', {
        id: 'job',
        conversationId: 'chat',
        runId: source === 'current' ? 'wake' : 'old',
        stdout: 'prompt_id ' + id,
        status: 'completed',
      });
      f.runtime.start('chat', 'Continue', 0, {
        runId: 'wake',
        scheduledTrigger: { id: 'schedule', name: 'fixture' },
      });
      await until(() =>
        ['completed', 'interrupted', 'failed'].includes(f.store.runHeader('wake').status),
      );
      const report = f.store.maybe<any>('schedule-report', 'wake');
      if (source === 'current') {
        assert.equal(f.store.runHeader('wake').status, 'completed');
        assert.equal(report.source, 'host-command-receipts');
        assert.equal(report.outcome, 'update');
        assert.deepEqual(report.externalJobIds, [id]);
      } else {
        assert.equal(report, undefined);
        assert.equal(f.store.runHeader('wake').termination?.code, 'SCHEDULE_REPORT_MISSING');
      }
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});
test('idle event streams and speculative TCP connections do not hold service shutdown open', async () => {
  const f = await setup({ complete: async () => result('unused') });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const { connect } = await import('node:net');
  const idle = connect(Number(new URL(url).port), '127.0.0.1');
  const guard = setTimeout(() => {
    controller.abort();
    idle.destroy();
  }, 10000);
  try {
    await new Promise<void>((resolve, reject) => {
      idle.once('connect', resolve);
      idle.once('error', reject);
    });
    const boot = await fetch(url + '/api/bootstrap');
    const cookie = boot.headers.get('set-cookie')!.split(';')[0];
    await boot.text();
    const res = await fetch(url + '/api/events', {
      headers: { cookie },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    await reader.read();
    await app.close();
    assert.equal(
      controller.signal.aborted,
      false,
      'service should close with the client still subscribed',
    );
  } finally {
    clearTimeout(guard);
    idle.destroy();
    controller.abort();
    await app.close();
  }
});
async function setupMcpCall(background = true) {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      if (calls === 1)
        return result('', [
          {
            id: 'mcp-call',
            name: 'mcp_call',
            arguments: {
              serverId: 'fixture',
              tool: 'slow',
              arguments: {},
              reason: 'MCP fixture',
              background,
            },
          },
        ]);
      return result('Independent reasoning finished.');
    },
  });
  f.config.save({
    ...f.config.get(),
    mcp: [{ id: 'fixture', name: 'Fixture', command: 'fake', args: [], enabled: true }],
  });
  const effects = (runId: string) =>
    f.store.db
      .prepare('SELECT id,tool,state FROM effects WHERE run_id=?')
      .all(runId)
      .map(({ id, tool, state }) => ({ id, tool, state }));
  return { ...f, effects, calls: () => calls };
}
test('MCP background call permits independent reasoning and finalization waits for the original receipt', async () => {
  let executions = 0,
    release!: (value: any) => void;
  const pending = new Promise<any>((resolve) => {
    release = resolve;
  });
  const f = await setupMcpCall();
  f.runtime.mcp.call = async () => {
    executions++;
    return pending;
  };
  try {
    const run = f.runtime.start('chat', 'Run slow MCP work and reason independently');
    await until(() => f.store.list<any>('input').some((i) => i.status === 'pending'));
    const input = f.store.list<any>('input').find((i) => i.status === 'pending');
    assert.equal(executions, 0);
    f.runtime.inputs.answer(input.id, 'approved', true);
    await until(() => f.calls() >= 2);
    const jobs = f.runtime.mcp.jobs!.running(run.id);
    assert.equal(jobs.length, 1);
    assert.deepEqual(f.effects(run.id), [
      { id: jobs[0].effectId, tool: 'mcp_background', state: 'started' },
    ]);
    assert.notEqual(f.store.get<any>('run', run.id).status, 'completed');
    const before = f.calls();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(f.calls(), before, 'No model polling while waiting for completion');
    release({ content: [{ type: 'text', text: 'done' }] });
    await until(() => f.store.get<any>('run', run.id).status === 'completed');
    assert.equal(executions, 1);
    assert.equal(f.store.unknownEffects('chat').length, 0);
    assert.equal(f.runtime.mcp.jobs!.list('chat')[0].status, 'completed');
    assert.deepEqual(f.effects(run.id), [
      { id: jobs[0].effectId, tool: 'mcp_background', state: 'completed' },
    ]);
  } finally {
    release({ content: [] });
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('MCP job refusal leaves no effect and a lost response keeps only the original effect', async () => {
  for (const mode of ['closed', 'lost-response', 'inline']) {
    const f = await setupMcpCall(mode !== 'inline');
    let executions = 0;
    f.runtime.mcp.call = async () => {
      executions++;
      throw new Error('Connection lost after dispatch');
    };
    try {
      const run = f.runtime.start('chat', 'Call the fixture once');
      await until(() => f.store.pendingInputs().length === 1);
      assert.deepEqual(f.effects(run.id), []);
      assert.equal(executions, 0);
      if (mode === 'closed') await f.runtime.mcp.jobs!.close();
      f.runtime.inputs.answer(f.store.pendingInputs()[0].id, 'approved', true);
      await until(() => f.calls() >= 2);
      const jobs = f.runtime.mcp.jobs!.list('chat');
      assert.equal(executions, mode === 'closed' ? 0 : 1);
      assert.equal(jobs.length, mode === 'lost-response' ? 1 : 0);
      if (mode === 'closed') {
        assert.deepEqual(f.effects(run.id), []);
        assert(f.store.events('chat').some((e) => e.data.outcome?.code === 'MCP_CLOSING'));
      } else {
        const effects = f.effects(run.id);
        assert.equal(effects.length, 1);
        assert.equal(effects[0].state, 'started');
        assert.equal(effects[0].tool, mode === 'inline' ? 'mcp_call' : 'mcp_background');
        if (mode === 'lost-response') {
          assert.equal(jobs[0].status, 'unknown');
          assert.equal(effects[0].id, jobs[0].effectId);
        }
      }
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('MCP OAuth and job HTTP endpoints retain cookie, CSRF and callback state boundaries', async () => {
  const f = await setup({ complete: async () => result('done') });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    f.config.save({
      ...f.config.get(),
      mcp: [
        {
          id: 'oauth',
          name: 'OAuth',
          command: '',
          args: [],
          enabled: true,
          transport: 'http',
          url: 'https://example.com/mcp',
          oauth: { enabled: true },
        },
      ],
    });
    const host = '127.0.0.1:8810';
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/mcp/oauth/oauth/login', headers: { host } }))
        .statusCode,
      401,
    );
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
    const cookie = String(boot.headers['set-cookie']).split(';')[0];
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mcp/oauth/oauth/login',
          headers: { host, cookie },
        })
      ).statusCode,
      403,
    );
    const status = await app.inject({ url: '/api/mcp/oauth/oauth', headers: { host, cookie } });
    assert.equal(status.json().signedIn, false);
    const callback = await app.inject({
      url: '/mcp/oauth/callback?state=forged&code=secret',
      headers: { host },
    });
    assert.equal(callback.statusCode, 400);
    assert.ok(!callback.body.includes('secret'));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/mcp/jobs/chat/fake/cancel',
          headers: { host, cookie },
        })
      ).statusCode,
      403,
    );
  } finally {
    await app.close();
  }
});
test('real model requests gain team guidance after discovery and receive clock context', async () => {
  const { TEAM_PROTOCOL } = await import('../server/core/prompts.js');
  let calls = 0;
  const f = await setup({
    complete: async (request) => {
      calls++;
      const guidance = request.messages.filter((m) => m.contextKind === 'workflow-guidance');
      assert.ok(request.tools.some((t) => t.name === 'read_clock'));
      assert.ok(
        request.messages.some(
          (m) => m.contextKind === 'runtime-snapshot' && m.content.includes('observedAtUtc'),
        ),
      );
      if (calls === 1) {
        assert.equal(guidance.length, 0);
        assert.ok(!request.messages[0].content.includes(TEAM_PROTOCOL));
        return result('', [
          { id: 'discover-team', name: 'search_tools', arguments: { query: 'configure_team' } },
        ]);
      }
      assert.equal(guidance.length, 1);
      assert.equal(guidance[0].content, TEAM_PROTOCOL);
      return result('Available team procedure inspected.');
    },
  });
  try {
    const run = f.runtime.start('chat', 'Inspect available collaboration procedures.');
    await until(() => f.store.get<any>('run', run.id).status === 'completed');
    assert.equal(calls, 2);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('question waits for user and resumes same run', async () => {
  let n = 0;
  const f = await setup({
    complete: async () =>
      ++n === 1
        ? result('', [
            {
              id: 'q',
              name: 'ask_user',
              arguments: { question: 'Which format?', options: ['CSV', 'JSON'] },
            },
          ])
        : result('Selected JSON'),
  });
  const r = f.runtime.start('chat', 'Prepare output');
  await until(() => f.store.get<any>('run', r.id).status === 'waiting_user');
  assert.equal(n, 1);
  const q = f.store.list<any>('input')[0];
  f.runtime.inputs.answer(q.id, 'JSON', true);
  await until(() => f.store.get<any>('run', r.id).status === 'completed');
  assert.equal(n, 2);
  assert(
    f.store
      .get<any>('run', r.id)
      .checkpoints.some((m: any) => m.role === 'tool' && m.content === 'JSON'),
  );
  await f.runtime.shutdown();
  f.store.close();
});
test('approval denial does not execute command and model sees denial', async () => {
  let n = 0;
  const f = await setup({
    complete: async () =>
      ++n === 1
        ? result('', [
            {
              id: 'cmd',
              name: 'run_command',
              arguments: { command: 'echo forbidden', reason: 'Testing authorization' },
            },
          ])
        : result('Command was denied'),
  });
  const work = await mkdtemp(join(tmpdir(), 'agentdemo-approved-project-'));
  f.store.put('project', { id: 'p', name: 'p', folders: [work], createdAt: 1 });
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
  const r = f.runtime.start('chat', 'Try command');
  await until(() => f.store.get<any>('run', r.id).status === 'waiting_approval');
  f.runtime.inputs.answer(f.store.list<any>('input')[0].id, 'Do not execute', false);
  await until(() => f.store.get<any>('run', r.id).status === 'completed');
  assert(
    f.store
      .get<any>('run', r.id)
      .checkpoints.some((m: any) => m.role === 'tool' && m.content.includes('APPROVAL_DENIED')),
  );
  assert.equal(f.store.unknownEffects('chat').length, 0);
  await f.runtime.shutdown();
  f.store.close();
});
test('steering arrives at a model boundary and is not lost at completion', async () => {
  let release: () => void = () => {},
    count = 0;
  const gate = new Promise<void>((r) => (release = r));
  const f = await setup({
    complete: async (r) => {
      count++;
      if (count === 1) await gate;
      else assert(r.messages.some((m) => m.content.includes('Use blue')));
      return result(count === 1 ? 'Initial' : 'Blue');
    },
  });
  const r = f.runtime.start('chat', 'Design');
  await until(() => count === 1);
  f.runtime.steer('chat', 'Use blue');
  release();
  await until(() => f.store.get<any>('run', r.id).status === 'completed');
  assert.equal(count, 2);
  await f.runtime.shutdown();
  f.store.close();
});
test('child receives parent session knowledge, minimal context and no write tools', async (t) => {
  let parentCalls = 0;
  const f = await setup({
    complete: async (r) => {
      const facts = r.messages.findLast((m) => m.contextKind === 'runtime-snapshot')!.content;
      const isChild = facts.includes('"depth":1');
      if (isChild) {
        assert(!r.tools.some((t) => t.name === 'write_file' || t.name === 'run_command'));
        assert(facts.includes('session:chat'));
        return result('Child inspected evidence');
      }
      parentCalls++;
      if (parentCalls === 1)
        return result('', [
          {
            id: 'spawn',
            name: 'spawn_agent',
            arguments: {
              task: 'Independently inspect the provided knowledge for a bounded answer.',
              deliverable: 'Return one sourced finding.',
            },
          },
        ]);
      return result('Parent incorporates child');
    },
  });
  t.after(async () => {
    await f.runtime.shutdown();
    f.store.close();
  });
  f.runtime.knowledge.import('session:chat', 'notes', 'cobalt = blue');
  const r = f.runtime.start('chat', 'Delegate this evidence check');
  // This tests scope/tool isolation, not a five-second latency SLA on a shared CI host.
  await until(
    () => ['completed', 'failed', 'interrupted'].includes(f.store.get<any>('run', r.id).status),
    30000,
  );
  assert.equal(f.store.get<any>('run', r.id).status, 'completed');
  const children = f.store.runs().filter((x) => x.parentRunId === r.id);
  assert.equal(children.length, 1);
  assert.equal(children[0].status, 'completed');
});
test('service recovery marks live tasks interrupted and does not replay', async () => {
  const f = await setup({ complete: async () => result('unused') });
  f.store.put('run', {
    id: 'dead',
    conversationId: 'chat',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
  });
  f.store.beginEffect('dead', 'run_command', { command: 'unknown' });
  f.store.recover();
  assert.equal(f.store.get<any>('run', 'dead').status, 'interrupted');
  const resumed = f.runtime.start('chat', 'Explain the interrupted operation');
  assert.equal(resumed.recoveryOnly, true);
  await until(() => f.store.get<any>('run', resumed.id).status === 'interrupted');
  assert.equal(f.store.unknownEffects('chat').length, 1);
  f.store.close();
});
test('HTTP requires local host, cookie and CSRF for state changes', async () => {
  const f = await setup({ complete: async () => result('test') });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  const denied = await app.inject({
    method: 'GET',
    url: '/api/state',
    headers: { host: '127.0.0.1:8810' },
  });
  assert.equal(denied.statusCode, 401);
  assert.equal(
    (await app.inject({ url: '/api/bootstrap', headers: { host: 'evil.test' } })).statusCode,
    403,
  );
  const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
  const cookie = String(boot.headers['set-cookie']).split(';')[0],
    csrf = boot.json().csrf;
  f.store.put('memory', { id: 'state-memory', content: 'library only' });
  const shell = (
    await app.inject({ url: '/api/state?view=shell', headers: { host: '127.0.0.1:8810', cookie } })
  ).json();
  assert.equal(shell.memories, undefined);
  assert.equal(shell.documents, undefined);
  assert(Array.isArray(shell.conversations));
  const full = (
    await app.inject({ url: '/api/state', headers: { host: '127.0.0.1:8810', cookie } })
  ).json();
  assert(full.memories.some((m: any) => m.id === 'state-memory'));

  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { host: '127.0.0.1:8810', cookie },
        payload: {},
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { host: '127.0.0.1:8810', cookie, 'x-csrf-token': csrf },
        payload: {},
      })
    ).statusCode,
    200,
  );
  await app.close();
});

test('failed stream retains partial text and measured usage without claiming completion', async () => {
  const f = await setup({
    complete: async (r) => {
      r.onText('Partial answer');
      throw Object.assign(new Error('truncated'), {
        usage: { input: 70, output: 30, cached: 0, measured: true },
      });
    },
  });
  const run = f.runtime.start('chat', 'Test interruption');
  await until(() => f.store.get<any>('run', run.id).status === 'failed');
  const r = f.store.get<any>('run', run.id);
  assert.equal(r.modelCalls, 1);
  assert.equal(r.inputTokens, 70);
  assert.equal(r.outputTokens, 30);
  assert(
    f.store
      .events('chat')
      .some(
        (e) =>
          e.type === 'assistant.message' && e.data.incomplete && e.data.text === 'Partial answer',
      ),
  );
  await f.runtime.shutdown();
  f.store.close();
});
test('missing provider usage is marked incomplete, not known zero', async () => {
  const f = await setup({
    complete: async () => {
      throw new Error('network failure');
    },
  });
  const run = f.runtime.start('chat', 'Test network failure');
  await until(() => f.store.get<any>('run', run.id).status === 'failed');
  assert.equal(f.store.get<any>('run', run.id).usageComplete, false);
  assert.equal(f.store.get<any>('run', run.id).estimatedUsd, null);
  await f.runtime.shutdown();
  f.store.close();
});

test('recursive children finish under one shared model pool', async () => {
  const f = await setup({
    complete: async (request) => {
      const facts = request.messages.findLast((m) => m.contextKind === 'runtime-snapshot')!.content;
      if (facts.includes('"depth":2')) return result('Grandchild result');
      const spawned = request.messages.some(
        (m) => m.role === 'tool' && m.content.includes('runId'),
      );
      if (!spawned)
        return result('', [
          {
            id: 'delegate-' + (facts.includes('"depth":1') ? 'child' : 'root'),
            name: 'spawn_agent',
            arguments: {
              task: 'Inspect one independent detail and return a compact observation.',
              deliverable: 'Return exactly one useful finding.',
            },
          },
        ]);
      return result('Incorporated delegated result');
    },
  });
  const r = f.runtime.start('chat', 'Delegate a bounded tree check');
  await until(() => f.store.get<any>('run', r.id).status === 'completed', 5000);
  const runs = f.store.runs();
  assert.equal(runs.length, 3);
  assert(runs.every((r) => r.status === 'completed'));
  assert.equal(Math.max(...runs.map((r) => r.depth)), 2);
  await f.runtime.shutdown();
  f.store.close();
});

test('isolated worker tools, project preservation and delegation off are enforced by host', async (t) => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const f = await setup({
    complete: async (r) => {
      const child = r.messages
        .findLast((m) => m.contextKind === 'runtime-snapshot')!
        .content.includes('"depth":1');
      if (child) {
        assert.ok(r.tools.some((t) => t.name === 'write_file'));
        assert.ok(
          !r.tools.some((t) => t.name === 'run_command'),
          'Host backend must never be exposed to child',
        );
        if (!r.messages.some((m) => m.role === 'tool'))
          return result('', [
            {
              id: 'child-write',
              name: 'write_file',
              arguments: { path: 'child.txt', content: 'isolated' },
            },
          ]);
        return result('child complete');
      }
      if (!r.messages.some((m) => m.role === 'tool'))
        return result('', [
          {
            id: 'spawn',
            name: 'spawn_agent',
            arguments: {
              task: 'Write a bounded child file in your isolated copy.',
              deliverable: 'Create child.txt and report.',
              mode: 'isolated',
            },
          },
        ]);
      return result('parent complete');
    },
  });
  t.after(async () => {
    await f.runtime.shutdown();
    f.store.close();
  });
  const project = await mkdtemp(join(tmpdir(), 'agentdemo-project-'));
  await writeFile(join(project, 'base.txt'), 'parent');
  f.store.put('project', { id: 'p', name: 'p', folders: [project], createdAt: 1 });
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
  const run = f.runtime.start('chat', 'delegate');
  await until(() => f.store.get<any>('run', run.id).status === 'completed', 30000);
  const child = f.store.runs().find((r) => r.parentRunId === run.id)!;
  assert.equal(child.status, 'completed');
  await assert.rejects(readFile(join(project, 'child.txt')));
  const review: any = await f.runtime.inspectChanges(run, child.id);
  assert.equal(review.changes[0].path, '@0/child.txt');
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), teamStrategy: 'off' });
  const context = await f.runtime.context(run);
  assert.ok(!f.runtime.registry.specs(context).some((t) => t.name === 'spawn_agent'));
  await assert.rejects(
    f.runtime.spawn(run, 'Another independent task here', 'Return a real result'),
    /disabled/,
  );
});

test('inspection shows request usage separately from totals and enforces file/run scope', async () => {
  const f = await setup({ complete: async () => result('A direct answer') });
  const first = f.runtime.start('chat', 'First question');
  await until(() => f.store.get<any>('run', first.id).status === 'completed');
  const second = f.runtime.start('chat', 'Second question');
  await until(() => f.store.get<any>('run', second.id).status === 'completed');
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
    const headers = {
      host: '127.0.0.1:8810',
      cookie: String(boot.headers['set-cookie']).split(';')[0],
    };
    const saved = f.store.get<any>('run', second.id);
    const { sampleContext } = await import('../server/core/context-budget.js');
    const selectedProfile = {
      ...f.runtime.config.profile(saved.profileId),
      reasoning: 'max' as const,
    };
    saved.reasoning = 'max';
    saved.contextSample = sampleContext(saved.checkpoints, [], selectedProfile, 10);
    f.store.put('run', saved);
    let contextBuilds = 0;
    const originalContext = f.runtime.context.bind(f.runtime);
    f.runtime.context = async (...args: Parameters<typeof originalContext>) => {
      contextBuilds++;
      return originalContext(...args);
    };
    const originalRuns = f.store.runs.bind(f.store);
    f.store.runs = () => {
      throw Error('Context inspection must not scan all full runs');
    };
    f.store.event('chat', first.id, 'context.compacted', { beforeTokens: 100, afterTokens: 20 });
    const meter = await app.inject({ url: '/api/conversations/chat/context-meter', headers });
    assert.equal(meter.json().budget.tokens, 10);
    assert.equal(contextBuilds, 0);
    for (const [id, status] of [
      ['older', 'answered'],
      ['visible', 'answered'],
      ['pending', 'pending'],
    ]) {
      const input = { id, conversationId: 'chat', runId: second.id, status };
      f.store.put('input', input);
      f.store.event('chat', second.id, 'input.requested', input);
    }
    f.store.event('chat', second.id, 'assistant.message', { text: 'last' });
    const tail = await app.inject({ url: '/api/conversations/chat?limit=3&inputFrom=0', headers });
    assert.deepEqual(
      tail
        .json()
        .inputs.map((i: any) => i.id)
        .sort(),
      ['pending', 'visible'],
    );
    const older = await app.inject({
      url: '/api/conversations/chat?limit=1&inputFrom=0&before=' + tail.json().events[0].id,
      headers,
    });
    assert.deepEqual(
      older
        .json()
        .inputs.map((i: any) => i.id)
        .sort(),
      ['older', 'pending'],
    );
    const response = await app.inject({ url: '/api/conversations/chat/context', headers });
    assert.equal(response.statusCode, 200);
    const view = response.json();
    assert.equal(view.compactionCount, 1);
    assert.equal(view.compactions.length, 0);
    assert.equal(view.measuredInput, 10);
    assert.notEqual(view.budget.method, 'estimated');
    assert.ok(view.messages.some((m: any) => m.role === 'system'));
    assert.ok(view.characters > 0);
    assert.equal(view.capacity, 65536);
    assert.ok(view.lastCompactionCheck.checkedAt > 0);
    assert.equal(view.lastCompactionCheck.required, false);
    const summary = await app.inject({ url: '/api/conversations/chat/context?summary=1', headers });
    assert.equal(summary.json().messages.length, 0);
    assert.equal(summary.json().total, view.total);
    const page = await app.inject({ url: '/api/conversations/chat/context?offset=10', headers });
    assert.equal(page.statusCode, 200);
    assert.equal(contextBuilds, 1);
    const changed = f.store.get<any>('run', second.id);
    changed.checkpoints.push({ role: 'user', content: 'new checkpoint marker' });
    f.store.put('run', changed);
    const fresh = await app.inject({ url: '/api/conversations/chat/context?summary=1', headers });
    assert.equal(fresh.json().total, view.total + 1);
    assert.equal(contextBuilds, 2);
    f.store.runs = originalRuns;

    f.store.put('run', {
      ...f.store.get<any>('run', first.id),
      id: 'foreign',
      conversationId: 'other',
    });
    assert.equal(
      (await app.inject({ url: '/api/conversations/chat/context?runId=foreign', headers }))
        .statusCode,
      403,
    );
    const scope = await f.runtime.filesForConversation(f.store.get<any>('conversation', 'chat'));
    await scope.write('preview.html', '<button>Preview</button>');
    assert.equal(
      (
        await app.inject({
          url: '/api/conversations/chat/files?view=text&path=preview.html',
          headers,
        })
      ).json().text,
      '<button>Preview</button>',
    );
    assert.equal(
      (
        await app.inject({
          url: '/api/conversations/chat/files?view=text&path=..%2F..%2Fsettings.json',
          headers,
        })
      ).statusCode,
      403,
    );
    assert.notEqual(
      (
        await app.inject({
          url: '/api/conversations/chat/files?view=asset&path=preview.html',
          headers,
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          url: '/api/conversations/chat/files',
          headers: { host: '127.0.0.1:8810' },
        })
      ).statusCode,
      401,
    );
  } finally {
    await app.close();
  }
});

test('proven pre-execution rejection does not leave an unknown effect', async () => {
  const { NotStartedError } = await import('../server/core/errors.js');
  let count = 0;
  const f = await setup({
    complete: async () =>
      ++count === 1
        ? result('', [{ id: 'blocked', name: 'preflight_test', arguments: {} }])
        : result('Not executed.'),
  });
  const { z } = await import('zod');
  f.runtime.registry.add({
    name: 'preflight_test',
    description: 'test',
    effect: 'write',
    schema: z.object({}),
    run: async () => {
      throw new NotStartedError('NOT_STARTED', 'preflight refused before launch');
    },
  });
  const c = f.store.get<any>('conversation', 'chat');
  f.store.put('conversation', { ...c, permission: 'trusted' });
  const run = f.runtime.start('chat', 'test');
  await until(() => f.store.get<any>('run', run.id).status === 'completed');
  assert.equal(f.store.unknownEffects('chat').length, 0);
  assert.equal(
    (f.store.db.prepare('SELECT state FROM effects WHERE run_id=?').get(run.id) as any).state,
    'not_started',
  );
  f.store.close();
});

test('compaction retains current request and complete tool groups; failed summaries retain history', async () => {
  const { COMPACT } = await import('../server/core/prompts.js');
  let fail = false;
  const f = await setup({
    complete: async (req) => {
      assert.equal(req.messages[0].content, COMPACT);
      return result(fail ? '' : 'Original requirement: Cedar-73, retention 17 days.');
    },
  });
  const profile = { ...f.config.profile(), contextWindow: 32768, maxOutputTokens: 2048 };
  const messages: any[] = [
    { role: 'system', content: 'System' },
    {
      role: 'user',
      content: 'Earlier constraint: do not delete the source dataset; preserve 17 days of logs.',
    },
    { role: 'user', content: 'Current requirement must remain verbatim.' },
    {
      role: 'user',
      contextKind: 'runtime-snapshot',
      content: 'Current scope must remain verbatim.',
    },
  ];
  for (let i = 0; i < 12; i++)
    messages.push(
      {
        role: 'assistant',
        content: 'old '.repeat(1500),
        calls: [{ id: 'c' + i, name: 'read_file', arguments: {} }],
      },
      { role: 'tool', callId: 'c' + i, content: 'data '.repeat(1500) },
    );
  const run: any = {
    id: 'compact-fixture',
    conversationId: 'chat',
    status: 'running',
    checkpoints: messages,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 0,
    estimatedUsd: null,
  };
  f.store.put('task-board', {
    id: run.id,
    revision: 7,
    tasks: [{ id: 'remaining', status: 'blocked', kind: 'verify', dependsOn: [], owner: null }],
  });
  await (f.runtime as any).contextManager.compact(run, profile, new AbortController().signal, []);
  assert.ok(
    run.checkpoints.some(
      (m: any) =>
        m.contextKind === 'task-snapshot' &&
        m.content.includes('"revision":7') &&
        m.content.includes('"status":"blocked"'),
    ),
  );

  assert.ok(
    run.checkpoints.some((m: any) => m.content === 'Current requirement must remain verbatim.'),
  );
  assert.ok(run.checkpoints.some((m: any) => m.content === 'Current scope must remain verbatim.'));
  const calls = new Set(run.checkpoints.flatMap((m: any) => (m.calls || []).map((c: any) => c.id)));
  for (const m of run.checkpoints) if (m.role === 'tool') assert.ok(calls.has(m.callId));
  assert.ok(
    run.checkpoints.some(
      (m: any) =>
        m.contextKind === 'source-ledger' && m.content.includes('do not delete the source dataset'),
    ),
  );
  for (let i = 0; i < 12; i++)
    run.checkpoints.push({ role: 'assistant', content: 'more investigation '.repeat(4000) });
  await (f.runtime as any).contextManager.compact(run, profile, new AbortController().signal, []);
  assert.ok(
    run.checkpoints.some(
      (m: any) =>
        m.contextKind === 'source-ledger' && m.content.includes('do not delete the source dataset'),
    ),
  );
  run.checkpoints = structuredClone(messages);
  const before = JSON.stringify(run.checkpoints);
  fail = true;
  await (f.runtime as any).contextManager.compact(run, profile, new AbortController().signal, []);
  assert.notEqual(JSON.stringify(run.checkpoints), before);
  assert.ok(run.checkpoints.some((m: any) => m.content.includes('archived verbatim')));
  assert.ok(
    f.store
      .list<any>('spill')
      .some((s: any) => s.conversationId === 'chat' && s.text.includes('data data')),
  );
  f.store.close();
});

test('unavailable execution backend suppresses later commands in the same batch without repeat approval', async () => {
  let count = 0;
  const f = await setup({
    complete: async (req) => {
      if (++count === 1)
        return result(
          '',
          [1, 2, 3].map((i) => ({
            id: 'cmd' + i,
            name: 'run_command',
            arguments: { command: 'echo never', reason: 'readiness test' },
          })),
        );
      assert.ok(!req.tools.some((t) => t.name === 'run_command'));
      return result('Backend unavailable; no commands executed.');
    },
  });
  const work = await mkdtemp(join(tmpdir(), 'agentdemo-blocked-'));
  f.store.put('project', { id: 'p', name: 'p', folders: [work], createdAt: 1 });
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
  // Deliberately load old invalid configuration: runtime must handle it, even if new saves reject it.
  const original = f.config.get.bind(f.config);
  f.config.get = () => ({ ...original(), commandBackend: 'native-windows', nativePython: '' });
  const run = f.runtime.start('chat', 'Probe the command backend');
  await until(() => f.store.get<any>('run', run.id).status === 'waiting_approval');
  f.runtime.inputs.answer(f.store.list<any>('input')[0].id, 'Approved', true);
  await until(() => f.store.get<any>('run', run.id).status === 'completed');
  assert.equal(f.store.list<any>('input').length, 1);
  assert.equal(f.store.unknownEffects('chat').length, 0);
  assert.ok(f.store.get<any>('run', run.id).executionBlock);
  f.store.close();
});

test('edit preconditions and invalid arguments do not create uncertain writes', async () => {
  let count = 0;
  const f = await setup({
    complete: async () =>
      ++count === 1
        ? result('', [
            {
              id: 'missing',
              name: 'edit_file',
              arguments: { path: 'file.txt', oldText: 'absent', newText: 'changed' },
            },
            { id: 'invalid', name: 'write_file', arguments: { path: 'file.txt' } },
          ])
        : result('No edits applied.'),
  });
  const { writeFile, readFile } = await import('node:fs/promises');
  const run: any = { id: 'placeholder', conversationId: 'chat' };
  const ctx = await f.runtime.context(run);
  await writeFile(join(ctx.files.roots[0], 'file.txt'), 'original');
  const r = f.runtime.start('chat', 'Try invalid edits');
  await until(() => f.store.get<any>('run', r.id).status === 'completed');
  assert.equal(f.store.unknownEffects('chat').length, 0);
  assert.equal(await readFile(join(ctx.files.roots[0], 'file.txt'), 'utf8'), 'original');
  f.store.close();
});

test('waiting for command approval has no started effect and cancellation needs no inspection', async () => {
  const f = await setup({
    complete: async () =>
      result('', [
        {
          id: 'pending',
          name: 'run_command',
          arguments: { command: 'echo never', reason: 'Approval journal test' },
        },
      ]),
  });
  const work = await mkdtemp(join(tmpdir(), 'agentdemo-awaiting-'));
  f.store.put('project', { id: 'p', name: 'p', folders: [work], createdAt: 1 });
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
  const r = f.runtime.start('chat', 'Wait for approval');
  await until(() => f.store.get<any>('run', r.id).status === 'waiting_approval');
  assert.equal(f.store.unknownEffects('chat').length, 0);
  f.runtime.stop(r.id);
  await until(() => f.store.get<any>('run', r.id).status === 'interrupted');
  assert.equal(f.store.unknownEffects('chat').length, 0);
  f.store.close();
});

test('recovery reconciles exact file contents but leaves arbitrary commands uncertain', async () => {
  const { inspectEffects } = await import('../server/services/recovery.js');
  const f = await setup({
    complete: async (req) => {
      assert.ok(
        req.tools.every(
          (t) =>
            ['read', 'network'].includes(t.effect) ||
            ['ask_user', 'resolve_effect'].includes(t.name),
        ),
      );
      return result('Inspection only.');
    },
  });
  f.store.put('run', {
    id: 'old',
    conversationId: 'chat',
    status: 'interrupted',
    createdAt: 1,
    updatedAt: 1,
  });
  const write = f.store.beginEffect('old', 'write_file', { path: 'done.txt', content: 'expected' });
  f.store.beginEffect('old', 'run_command', { command: 'unknown side effect' });
  const ctx = await f.runtime.context({ id: 'old', conversationId: 'chat' } as any);
  await ctx.files.write('done.txt', 'expected');
  const checked = await inspectEffects(f.store, ctx.files, 'chat');
  assert.deepEqual(checked.resolved, [write]);
  assert.equal(checked.unresolved.length, 1);
  const run = f.runtime.start('chat', 'Inspect results');
  await until(() => f.store.get<any>('run', run.id).status === 'interrupted');
  assert.equal(f.store.unknownEffects('chat').length, 1);
  f.store.close();
});

test('retry authorization records uncertainty without replaying the operation', async () => {
  const f = await setup({
    complete: async () => {
      throw new Error('must not run');
    },
  });
  f.store.put('run', {
    id: 'uncertain',
    conversationId: 'chat',
    status: 'interrupted',
    createdAt: 1,
    updatedAt: 1,
  });
  const effect = f.store.beginEffect('uncertain', 'run_command', { command: 'unknown' });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
  const headers = {
    host: '127.0.0.1:8810',
    cookie: String(boot.headers['set-cookie']).split(';')[0],
    'x-csrf-token': boot.json().csrf,
  };
  const res = await app.inject({
    method: 'POST',
    url: '/api/effects/' + effect + '/allow-retry',
    headers,
    payload: {},
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().executed, false);
  const row = f.store.db.prepare('SELECT state,result FROM effects WHERE id=?').get(effect) as any;
  assert.equal(row.state, 'retry_authorized');
  assert.match(row.result, /remains unknown/);
  assert.equal(f.store.runs().length, 1);
  await app.close();
});

test('protocol repair corrects once and accounts both calls without executing tools', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      if (++calls === 1) throw new AppError('INVALID_ARGUMENTS', 'bad JSON', 502);
      return result('Corrected answer');
    },
  });
  try {
    const r = f.runtime.start('chat', 'Hello');
    await until(() => f.store.get<any>('run', r.id).status === 'completed');
    assert.equal(calls, 2);
    assert.equal(
      f.store.events('chat').filter((e) => e.type === 'model.protocol-repair').length,
      1,
    );
    assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 0);
    assert.equal(f.store.get<any>('run', r.id).modelCalls, 2);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});
test('malformed responses are not retried indefinitely', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      throw new AppError('INVALID_ARGUMENTS', 'bad JSON', 502);
    },
  });
  try {
    const r = f.runtime.start('chat', 'Hello');
    await until(() => f.store.get<any>('run', r.id).status === 'interrupted');
    assert.equal(calls, 3);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('idle worker waits without model polling, wakes on assignment and releases listeners on abort', async () => {
  const f = await setup({
    complete: async () => {
      throw new Error('No model call expected');
    },
  });
  try {
    const lead = {
      id: 'lead-wait',
      conversationId: 'chat',
      parentRunId: null,
      status: 'running',
      createdAt: 1,
      depth: 0,
    } as any;
    const worker = { ...lead, id: 'worker-wait', parentRunId: lead.id, depth: 1 };
    f.store.put('run', lead);
    f.store.put('run', worker);
    const { TaskBoard } = await import('../server/services/task-board.js');
    const board = new TaskBoard(f.store);
    board.create(
      lead,
      [
        { id: 'read', title: 'read', acceptance: 'read', dependsOn: [] },
        { id: 'next', title: 'next', acceptance: 'next', dependsOn: [] },
      ],
      0,
    );
    const before = f.runtime.bus.listenerCount('event'),
      control = new AbortController();
    const wait = f.runtime.awaitAssignment(worker, control.signal);
    assert.equal(f.store.get<any>('run', worker.id).status, 'waiting_children');
    board.update(worker, 'read', 1, 'running', [], 'assigned');
    f.store.event('chat', worker.id, 'team.assigned', {});
    const result: any = await wait;
    assert.equal(result.status, 'assigned');
    assert.equal(f.runtime.bus.listenerCount('event'), before);
    assert.equal(f.store.maybe('team-worker-ready', worker.id), undefined);
    const evidence = f.store.event('chat', worker.id, 'tool.completed', {
      name: 'read_file',
      output: 'read',
    });
    board.update(worker, 'read', 2, 'done', [evidence.id], 'done');
    const cancel = new AbortController(),
      pending = f.runtime.awaitAssignment(worker, cancel.signal);
    cancel.abort();
    await assert.rejects(pending);
    assert.equal(f.runtime.bus.listenerCount('event'), before);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('peer message wait is event driven and member stop does not cancel peers', async () => {
  const f = await setup({
    complete: async () => {
      throw new Error('No model polling');
    },
  });
  try {
    const { Teams } = await import('../server/services/team-space.js');
    const lead = {
      id: 'discussion-root',
      conversationId: 'chat',
      parentRunId: null,
      status: 'running',
      createdAt: 1,
      depth: 0,
    } as any;
    const peer = {
      ...lead,
      id: 'discussion-peer',
      conversationId: 'peer-chat',
      parentRunId: lead.id,
      depth: 1,
    };
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      teamMode: 'creative',
      teamStrategy: 'auto',
    });
    f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), id: 'peer-chat' });
    f.store.put('run', lead);
    f.store.put('run', peer);
    const teams = new Teams(f.store);
    teams.configure(lead, 'creative', [lead.id, peer.id], 3);
    const control = new AbortController(),
      before = f.runtime.bus.listenerCount('event');
    const pending = f.runtime.awaitDiscussion(peer, control.signal, undefined, 1);
    const m = teams.post(lead, 'fictional clue', [peer.id]);
    const response: any = await pending;
    assert.equal(response.messages[0].id, m.id);
    assert.equal(f.runtime.bus.listenerCount('event'), before);
    const next = f.runtime.awaitDiscussion(peer, control.signal, m.id, 1);
    control.abort();
    await assert.rejects(next);
    assert.equal(f.runtime.bus.listenerCount('event'), before);
    f.runtime.stop(lead.id, false);
    assert.equal(f.store.get<any>('run', lead.id).status, 'interrupted');
    assert.equal(f.store.get<any>('run', peer.id).status, 'waiting_children');
    f.runtime.stopTeam(lead.id);
    assert.equal(f.store.get<any>('run', peer.id).status, 'interrupted');
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('newly requested operation after recovery is not deduplicated by matching arguments', async () => {
  const f = await setup({ complete: async () => result('unused') });
  try {
    const old = {
      id: 'previous-write',
      conversationId: 'chat',
      parentRunId: null,
      status: 'interrupted',
      createdAt: 1,
      depth: 0,
    } as any;
    const next = { ...old, id: 'resumed-write', recoveredFrom: old.id, status: 'running' };
    f.store.put('run', old);
    f.store.put('run', next);
    const args = { path: 'already.txt', content: 'old result' };
    const effect = f.store.beginEffect(old.id, 'write_file', args);
    f.store.endEffect(effect, 'Saved already.txt');
    const context = await f.runtime.context(next);
    await context.files.write('already.txt', 'newer user edit');
    const output = await f.runtime.registry.invoke('write_file', args, context);
    assert.doesNotMatch(output.content, /NOT executed again/);
    assert.equal(await context.files.read('already.txt'), 'old result');
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

function truncatedText(visible: string, pendingToolCalls = 0, overflow = false) {
  return Object.assign(
    new AppError(overflow ? 'RESPONSE_SIZE' : 'MODEL_INCOMPLETE', 'limit', 502),
    {
      finishReason: 'length',
      answerCharacters: visible.length,
      pendingToolCalls,
      usage: { input: 10, output: 128, cached: 0, measured: true },
    },
  );
}

test('all four wire protocols resume a length stop with bounded context and no tool capability', async (t) => {
  const { providerFor } = await import('../server/providers/registry.js');
  const sends: any[] = [];
  let transport = '';
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sends.push(JSON.parse(String(init.body)));
    const first = sends.length === 1;
    const text = first
      ? 'Heading\n' + 'word '.repeat(1200) + 'exact boundary'
      : 'exact boundary end.';
    const events =
      transport === 'openai-chat'
        ? [
            {
              choices: [{ delta: { content: text }, finish_reason: first ? 'length' : 'stop' }],
              usage: { prompt_tokens: 20, completion_tokens: 30 },
            },
          ]
        : transport === 'openai-responses'
          ? [
              { type: 'response.output_text.delta', delta: text },
              {
                type: first ? 'response.incomplete' : 'response.completed',
                response: {
                  status: first ? 'incomplete' : 'completed',
                  incomplete_details: first ? { reason: 'max_output_tokens' } : undefined,
                  output: [{ type: 'message' }],
                  usage: { input_tokens: 20, output_tokens: 30 },
                },
              },
            ]
          : transport === 'anthropic'
            ? [
                { type: 'message_start', message: { id: 'x', usage: { input_tokens: 20 } } },
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'text', text: '' },
                },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
                {
                  type: 'message_delta',
                  delta: { stop_reason: first ? 'max_tokens' : 'end_turn' },
                  usage: { output_tokens: 30 },
                },
                { type: 'message_stop' },
              ]
            : [
                {
                  candidates: [
                    { content: { parts: [{ text }] }, finishReason: first ? 'MAX_TOKENS' : 'STOP' },
                  ],
                  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30 },
                },
              ];
    return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  });
  for (const kind of ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const) {
    sends.length = 0;
    transport = kind;
    const f = await setup({ complete: (req) => providerFor(req.profile).complete(req) });
    try {
      f.config.save({
        ...f.config.get(),
        profiles: [
          { ...f.config.profile(), transport: kind, contextWindow: 262144, outputLimit: 131072 },
        ],
      });
      const r = f.runtime.start('chat', 'Write a document');
      await until(() =>
        ['completed', 'interrupted', 'failed'].includes(f.store.runHeader(r.id).status),
      );
      const done = f.store.runHeader(r.id);
      assert.equal(done.status, 'completed', kind + ' ' + done.error);
      assert.equal(done.outputTokens, 60);
      assert.equal(sends.length, 2);
      assert.ok(sends[0].tools?.length);
      assert.equal(sends[1].tools, undefined);
      const limits = sends.map(
        (p) => p.max_tokens ?? p.max_output_tokens ?? p.generationConfig.maxOutputTokens,
      );
      assert.deepEqual(limits, [32768, 65536]);
      assert.equal(done.outputBudget?.tokens, 65536);
      assert.ok(JSON.stringify(sends[1]).includes('exact boundary'));
      assert.ok(!JSON.stringify(sends[1]).includes('Heading\\nword'));
      const answers = f.store.eventsForRun(r.id, ['assistant.message']);
      assert.equal(answers.length, 1);
      assert.equal(
        answers[0].data.text,
        'Heading\n' + 'word '.repeat(1200) + 'exact boundary end.',
      );
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('a new instruction supersedes the draft before the next continuation request', async (t) => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      if (++calls === 1) {
        req.onText('original draft');
        throw truncatedText('original draft');
      }
      assert.ok(req.tools.length);
      assert.ok(req.messages.some((m) => m.content === 'New instruction'));
      assert.ok(!req.messages.some((m) => m.content.includes('original draft')));
      return result('Updated answer');
    },
  });
  t.after(async () => {
    await f.runtime.shutdown();
    f.store.close();
  });
  const event = f.store.event.bind(f.store);
  t.mock.method(f.store, 'event', (...args: Parameters<typeof event>) => {
    const e = event(...args);
    if (e.type === 'model.output_continuation') f.runtime.steer('chat', 'New instruction');
    return e;
  });
  const r = f.runtime.start('chat', 'First request');
  await until(() =>
    ['completed', 'interrupted', 'failed'].includes(f.store.runHeader(r.id).status),
  );
  assert.equal(f.store.runHeader(r.id).status, 'completed');
  assert.deepEqual(
    f.store.eventsForRun(r.id, ['assistant.message']).map((e) => e.data.text),
    ['original draft', 'Updated answer'],
  );
});

test('text continuations resume only the missing suffix across multiple length and byte stops', async (t) => {
  const seen: number[] = [];
  const f = await setup({
    complete: async (req) => {
      seen.push(req.profile.maxOutputTokens);
      if (seen.length === 1)
        return result('', [{ id: 'once', name: 'list_files', arguments: { path: '.' } }]);
      if (seen.length === 2) {
        req.onText('第一章\ncontinuation boundary');
        throw truncatedText('第一章\ncontinuation boundary');
      }
      assert.equal(req.tools.length, 0);
      assert.match(req.messages.at(-1)!.content, /continuation notice/);
      assert.equal(req.messages.at(-2)!.role, 'assistant');
      if (seen.length === 3) {
        assert.equal(req.messages.at(-2)!.content, '第一章\ncontinuation boundary');
        req.onText('continuation boundary followed by part two');
        throw truncatedText('continuation boundary followed by part two', 0, true);
      }
      assert.equal(
        req.messages.at(-2)!.content,
        '第一章\ncontinuation boundary followed by part two',
      );
      const suffix = 'by part two\n结尾';
      req.onText(suffix);
      return {
        ...result(suffix),
        message: {
          role: 'assistant' as const,
          content: suffix,
          native: [{ type: 'text', text: 'fragment' }],
        },
      };
    },
  });
  t.after(async () => {
    await f.runtime.shutdown();
    f.store.close();
  });
  const r = f.runtime.start('chat', 'Write the document');
  await until(() =>
    ['completed', 'interrupted', 'failed'].includes(f.store.runHeader(r.id).status),
  );
  const done = f.store.get<import('../shared/types.js').Run>('run', r.id);
  assert.equal(done.status, 'completed', done.error ?? undefined);
  assert.equal(done.outputTokens, 260);
  assert.equal(done.modelCalls, 4);
  assert.equal(f.store.eventsForRun(r.id, ['tool.started']).length, 1);
  const answers = f.store.eventsForRun(r.id, ['assistant.message']);
  assert.equal(answers.length, 1);
  const expected = '第一章\ncontinuation boundary followed by part two\n结尾';
  assert.equal(answers[0].data.text, expected);
  assert.equal(done.checkpoints.at(-1)?.content, expected);
  assert.equal(done.checkpoints.at(-1)?.native, undefined);
  assert.deepEqual(
    f.store.eventsForRun(r.id, ['model.output_continuation']).map((e) => e.data.reason),
    ['length', 'size'],
  );
  assert.equal(f.store.list('output-draft').length, 0);
});

test('incomplete tools are repaired separately from text and can never be assembled or executed', async (t) => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      if (++calls === 1) {
        req.onText('Partial preamble');
        throw truncatedText('Partial preamble', 1);
      }
      assert.ok(req.tools.length);
      assert.match(req.messages.at(-1)!.content, /None of its tool calls executed/);
      return result('No changes.');
    },
  });
  t.after(async () => {
    await f.runtime.shutdown();
    f.store.close();
  });
  const r = f.runtime.start('chat', 'Inspect');
  await until(() =>
    ['completed', 'failed', 'interrupted'].includes(f.store.runHeader(r.id).status),
  );
  assert.equal(f.store.runHeader(r.id).status, 'completed');
  assert.equal(f.store.eventsForRun(r.id, ['tool.started', 'model.output_continuation']).length, 0);
});

test('continuation respects task caps, detects a stuck answer, refuses tool calls and archives partial output', async () => {
  for (const mode of ['requests', 'repeat', 'tool', 'steps', 'bounded']) {
    let calls = 0;
    const f = await setup({
      complete: async (req) => {
        if (++calls === 2 && mode === 'tool')
          return result('', [{ id: 'rogue', name: 'list_files', arguments: { path: '.' } }]);
        const text = 'some useful visible text ' + (mode === 'bounded' ? calls : 0);
        req.onText(text);
        throw truncatedText(text);
      },
    });
    try {
      if (mode === 'requests') f.config.save({ ...f.config.get(), taskBudget: { maxRequests: 1 } });
      const r = f.runtime.start('chat', 'Write', mode === 'steps' ? 1 : 0);
      await until(() =>
        ['completed', 'failed', 'interrupted'].includes(f.store.runHeader(r.id).status),
      );
      assert.equal(f.store.runHeader(r.id).status, 'interrupted', mode);
      assert.equal(
        calls,
        mode === 'steps' || mode === 'requests' ? 1 : mode === 'bounded' ? 9 : 2,
        mode,
      );
      assert.equal(f.store.eventsForRun(r.id, ['tool.started']).length, 0);
      assert.ok(
        f.store
          .eventsForRun(r.id, ['assistant.message'])
          .some((e) => e.data.incomplete && e.data.text.includes('useful visible text')),
        mode,
      );
      assert.equal(f.store.list('output-draft').length, 0);
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('output truncation retries once, records both costs and preserves completed checkpoints', async () => {
  let n = 0;
  const f = await setup({
    complete: async (req) => {
      n++;
      if (n === 1)
        throw Object.assign(new AppError('MODEL_INCOMPLETE', 'length', 502), {
          finishReason: 'length',
          usage: { input: 10, output: 8192, cached: 0, measured: true },
        });
      assert.match(req.messages.at(-1)!.content, /None of its tool calls executed/);
      return result('Recovered answer');
    },
  });
  try {
    const run = f.runtime.start('chat', 'Hello');
    await until(() => ['completed', 'failed'].includes(f.store.get<any>('run', run.id).status));
    const done = f.store.get<any>('run', run.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.modelCalls, 2);
    assert.equal(done.outputTokens, 8194);
    assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});
test('length failures stop after two corrections; disconnect recovery is bounded to five retries', async () => {
  for (const finishReason of ['length', '']) {
    let n = 0;
    const f = await setup({
      complete: async () => {
        n++;
        throw Object.assign(new AppError('MODEL_INCOMPLETE', 'truncated', 502), { finishReason });
      },
    });
    try {
      const run = f.runtime.start('chat', 'Hello');
      await until(() => f.store.get<any>('run', run.id).status === 'interrupted', 75000);
      assert.equal(n, finishReason === 'length' ? 3 : 6);
      assert.equal(
        f.store.events('chat').filter((e) => e.type === 'model.reconnecting').length,
        finishReason === 'length' ? 0 : 5,
      );
      assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 0);
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('attachments bind once to user messages, including steering', async () => {
  const f = await setup({ complete: async () => result('ok') });
  f.store.put('attachment', {
    id: 'a',
    conversationId: 'chat',
    name: 'note.txt',
    mime: 'text/plain',
    size: 1,
    path: 'unused',
    text: 'unique source',
    createdAt: 1,
  });
  const run = f.runtime.start('chat', 'first');
  await until(() => f.store.get<any>('run', run.id).status === 'completed');
  const event = f.store.events('chat').find((e) => e.type === 'user.message')!;
  assert.equal(event.data.attachments[0].id, 'a');
  assert.equal(f.store.get<any>('attachment', 'a').messageEventId, event.id);
  const second = f.runtime.start('chat', 'second');
  await until(() => f.store.get<any>('run', second.id).status === 'completed');
  const events = f.store.events('chat').filter((e) => e.type === 'user.message');
  assert.equal(events[1].data.attachments.length, 0);
  const messages = f.store
    .get<any>('run', second.id)
    .checkpoints.filter((m: any) => m.role === 'user');
  assert.equal(messages.filter((m: any) => m.content.includes('unique source')).length, 1);
  await f.runtime.shutdown();
  f.store.close();
});

test('steering arriving during failed model call is durably delivered on continuation', async () => {
  let unblock!: () => void,
    entered!: () => void,
    calls = 0;
  const ready = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((_, reject) => (unblock = () => reject(Error('injected failure'))));
  const f = await setup({
    complete: async (req) => {
      if (++calls === 1) {
        entered();
        await gate;
      }
      assert.ok(JSON.stringify(req.messages).includes('late-message-marker'));
      return result('ok');
    },
  });
  try {
    const first = f.runtime.start('chat', 'begin');
    await ready;
    f.runtime.steer('chat', 'late-message-marker');
    unblock();
    await until(() => f.store.get<any>('run', first.id).status === 'failed');
    const second = f.runtime.start('chat', 'continue');
    await until(() => f.store.get<any>('run', second.id).status === 'completed');
    assert.equal(f.store.list<any>('user-inbox').filter((m) => m.state === 'pending').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('a saturated conversation tree cannot block another conversation or leak its input', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const f = await setup({
    complete: async (request) => {
      const text = request.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join(' ');
      seen.push(text);
      if (text.includes('hold-root')) await gate;
      return result('done');
    },
  });
  f.config.save({
    ...{ ...f.config.get(), commandBackend: 'approval-host' as const },
    maxParallelRuns: 1,
  });
  for (const id of ['child', 'grandchild', 'other'])
    f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), id });
  try {
    const root = f.runtime.start('chat', 'hold-root');
    await until(() => seen.length === 1, 15000);
    const child = f.runtime.start('child', 'child-only', 0, {
      parentRunId: root.id,
      depth: 1,
      fresh: true,
    });
    const grandchild = f.runtime.start('grandchild', 'grandchild-only', 0, {
      parentRunId: child.id,
      depth: 2,
      fresh: true,
    });
    const other = f.runtime.start('other', 'independent-only');
    await until(() => f.store.get<any>('run', other.id).status === 'completed', 15000);
    assert.equal(f.store.get<any>('run', child.id).status, 'queued');
    assert.equal(f.store.get<any>('run', grandchild.id).status, 'queued');
    assert.equal(seen.length, 2);
    assert(seen[1].includes('independent-only'));
    assert(!seen[1].includes('hold-root'));
    release();
    await until(() => f.store.get<any>('run', grandchild.id).status === 'completed', 15000);
    // Child completion can legitimately wake the parent for a final summary.
    const childIndex = seen.findIndex((text) => text.includes('child-only'));
    const grandchildIndex = seen.findIndex((text) => text.includes('grandchild-only'));
    assert(childIndex >= 2);
    assert(grandchildIndex > childIndex);
  } finally {
    release();
    await f.runtime.shutdown();
    f.store.close();
  }
});

test(
  'background command permits independent tools, wakes on steering, and finishes without polling',
  { timeout: 60000 },
  async () => {
    let calls = 0,
      jobId = '',
      workedWhileRunning = false;
    const f = await setup({
      complete: async (req) => {
        calls++;
        if (calls === 1)
          return result('', [
            {
              id: 'start-bg',
              name: 'run_command',
              arguments: {
                command:
                  '"' +
                  process.execPath +
                  `" -e "console.log(123);const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync('release-command')){clearInterval(t);console.log(456)}},50)"`,
                folder: 0,
                background: true,
                timeoutSeconds: 45,
                reason: 'bounded background test',
              },
            },
          ]);
        if (calls === 2) {
          jobId = JSON.parse(
            req.messages.find((m) => m.role === 'tool' && m.callId === 'start-bg')!.content,
          ).id;
          workedWhileRunning = f.runtime.background.get('chat', jobId).status === 'running';
          return result('', [
            {
              id: 'independent',
              name: 'write_file',
              arguments: { path: 'independent.txt', content: 'done while command waits' },
            },
          ]);
        }
        if (calls === 3)
          return result('', [
            { id: 'wait-bg', name: 'wait_background_command', arguments: { id: jobId } },
          ]);
        if (calls === 4) {
          assert(req.messages.some((m) => m.role === 'user' && m.content === 'status please'));
          assert.equal(f.runtime.background.get('chat', jobId).status, 'running');
          // Release only after steering was delivered: wall-clock sleeps race slow CI hosts.
          await writeFile(
            join(f.store.get<any>('project', 'p').folders[0], 'release-command'),
            'go',
          );
          return result('', [
            { id: 'wait-again', name: 'wait_background_command', arguments: { id: jobId } },
          ]);
        }
        return result('Background and independent work finished.');
      },
    });
    f.store.put('project', {
      id: 'p',
      name: 'Fixture',
      folders: [await mkdtemp(join(tmpdir(), 'background-work-'))],
      createdAt: 1,
    });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'trusted',
    });
    try {
      const run = f.runtime.start('chat', 'Prepare two independent outputs');
      await until(
        () =>
          f.store
            .events('chat')
            .some((e) => e.type === 'tool.started' && e.data.callId === 'wait-bg'),
        15000,
      );
      await new Promise((r) => setTimeout(r, 100));
      const before = calls;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(calls, before);
      f.runtime.steer('chat', 'status please');
      await until(() => calls >= 4, 15000);
      await until(() => f.store.get<any>('run', run.id).status === 'completed', 15000);
      assert(workedWhileRunning);
      assert.equal(f.runtime.background.get('chat', jobId).status, 'completed');
      assert.equal(f.store.unknownEffects('chat').length, 0);
      assert(calls <= 6, 'waiting must not poll the model');
      assert.equal(
        f.store.events('chat').filter((e) => e.type === 'user.message').length,
        2,
        'host completion must not impersonate user input',
      );
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  },
);

test('background jobs are scoped, cancelled and recovered as unknown without replay', async () => {
  const f = await setup({ complete: async () => result('done') });
  try {
    const run = f.runtime.start('chat', 'fixture');
    await until(() => f.store.get<any>('run', run.id).status === 'completed', 15000);
    const job = f.runtime.background.start(
      run,
      '"' + process.execPath + '" -e "console.log(123);setInterval(()=>{},1000)"',
      f.dir,
      30,
      { ...f.config.get(), commandBackend: 'approval-host' as const },
      new AbortController().signal,
      '123',
    );
    const ready = await f.runtime.background.wait(
      'chat',
      job.id,
      new AbortController().signal,
      15,
      true,
    );
    assert(ready.readyObserved, JSON.stringify(ready));
    assert.equal(ready.status, 'running');
    assert.throws(() => f.runtime.background.get('foreign', job.id), /another conversation/);
    const cancelled = await f.runtime.background.cancel('chat', job.id);
    assert.equal(cancelled.status, 'cancelled');
    const effectId = f.store.beginEffect(run.id, 'background_command', {
      command: 'do not replay',
    });
    f.store.put('command-job', { ...job, id: 'interrupted-job', status: 'running', effectId });
    const { BackgroundCommands } = await import('../server/services/background-commands.js');
    const recovered = new BackgroundCommands(f.store);
    assert.equal(recovered.get('chat', 'interrupted-job').status, 'unknown');
    assert(f.store.unknownEffects('chat').some((e) => e.id === effectId));
    assert.equal((await recovered.cancel('chat', 'interrupted-job')).status, 'unknown');
    await recovered.shutdown();
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

for (const decision of ['approve', 'deny', 'cancel', 'changed'] as const)
  test(
    'deferred approval permits independent work and respects ' + decision,
    { timeout: 75000 },
    async () => {
      let calls = 0,
        jobId = '';
      const f = await setup({
        complete: async (req) => {
          if (++calls === 1)
            return result('', [
              {
                id: 'defer',
                name: 'run_command',
                arguments: {
                  command: 'echo approved > command-marker.txt',
                  background: true,
                  timeoutSeconds: 5,
                  reason: 'test approval boundary',
                },
              },
            ]);
          if (calls === 2) {
            jobId = JSON.parse(
              req.messages.find((m) => m.role === 'tool' && m.callId === 'defer')!.content,
            ).id;
            return result('', [
              {
                id: 'other',
                name: 'write_file',
                arguments: { path: 'independent.txt', content: 'unrelated work' },
              },
            ]);
          }
          return result('Independent work ready; report remaining approval status.');
        },
      });
      const work = await mkdtemp(join(tmpdir(), 'deferred-approval-'));
      f.store.put('project', { id: 'p', name: 'Fixture', folders: [work], createdAt: 1 });
      f.store.put('conversation', {
        ...f.store.get<any>('conversation', 'chat'),
        projectId: 'p',
        permission: 'ask',
      });
      const { access, readFile } = await import('node:fs/promises');
      try {
        const run = f.runtime.start('chat', 'Do independent work during command approval');
        // This verifies ordering/authorization, not a 3-second latency target. Windows CI
        // also probes the command backend and writes SQLite under shared runner load.
        const waitForPhase = async (phase: string, ready: () => boolean) => {
          try {
            await until(() => {
              if (ready()) return true;
              const status = f.store.get<any>('run', run.id).status;
              assert(
                !['failed', 'interrupted', 'cancelled'].includes(status),
                `Run ended unexpectedly during ${phase}: ${status}`,
              );
              return false;
            }, 30000);
          } catch (error) {
            const state = {
              phase,
              runStatus: f.store.get<any>('run', run.id).status,
              modelCalls: calls,
              jobStatus: jobId ? f.runtime.background.get('chat', jobId).status : 'not-created',
              events: f.store
                .events('chat')
                .slice(-8)
                .map((e) => ({ type: e.type, callId: e.data.callId })),
            };
            throw new Error(
              `Approval fixture did not reach expected phase: ${JSON.stringify(state)}`,
              { cause: error },
            );
          }
        };
        await waitForPhase('independent work before approval', () =>
          f.store
            .events('chat')
            .some((e) => e.type === 'tool.completed' && e.data.callId === 'other'),
        );
        const input = f.store.list<any>('input').find((i) => i.status === 'pending');
        assert(input);
        assert(jobId);
        assert.equal(f.runtime.background.get('chat', jobId).approvalId, input.id);
        assert.equal(f.runtime.background.get('chat', jobId).status, 'waiting_approval');
        assert.equal(
          f.store.unknownEffects('chat').length,
          0,
          'approval is not an executed effect',
        );
        assert.equal(await readFile(join(work, 'independent.txt'), 'utf8'), 'unrelated work');
        await assert.rejects(access(join(work, 'command-marker.txt')));
        assert.notEqual(f.store.get<any>('run', run.id).status, 'completed');
        const n = calls;
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(calls, n, 'no model polling while awaiting decision');
        if (decision === 'cancel') {
          await f.runtime.background.cancel('chat', jobId);
          assert.equal(f.store.get<any>('input', input.id).status, 'cancelled');
          assert.throws(
            () => f.runtime.inputs.answer(input.id, 'late approval', true),
            /no longer waiting/,
          );
        } else {
          if (decision === 'changed')
            f.config.save({
              ...{ ...f.config.get(), commandBackend: 'approval-host' as const },
              commandBackend: 'docker',
            });
          f.runtime.inputs.answer(
            input.id,
            decision,
            decision === 'approve' || decision === 'changed',
          );
        }
        await waitForPhase(
          'completion after decision',
          () => f.store.get<any>('run', run.id).status === 'completed',
        );
        const job = f.runtime.background.get('chat', jobId);
        assert.equal(
          job.status,
          decision === 'approve'
            ? 'completed'
            : decision === 'deny'
              ? 'denied'
              : decision === 'changed'
                ? 'failed'
                : 'cancelled',
        );
        if (decision === 'approve')
          assert.match(await readFile(join(work, 'command-marker.txt'), 'utf8'), /approved/);
        else await assert.rejects(access(join(work, 'command-marker.txt')));
      } finally {
        await f.runtime.shutdown();
        f.store.close();
      }
    },
  );

test('conversation accepts more than thirty preferred skills and deduplicates them', async () => {
  const f = await setup({ complete: async () => result('done') });
  const { app } = await createApp({
    directory: f.dir,
    runtime: f.runtime,
  });
  try {
    for (let i = 0; i < 45; i++)
      f.store.put('skill', {
        id: 's' + i,
        name: 'Skill ' + i,
        description: 'fixture',
        enabled: true,
        content: 'fixture',
        source: 'fixture',
      });
    const boot = await app.inject({ method: 'GET', url: '/api/bootstrap' });
    const csrf = boot.json().csrf;
    const cookie = String(boot.headers['set-cookie']).split(';')[0];
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/conversations/chat',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { skillIds: [...Array.from({ length: 45 }, (_, i) => 's' + i), 's0'] },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().skillIds.length, 45);
  } finally {
    await app.close();
  }
});

test('project folders can be edited, removed and restored without deleting history or files', async () => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const f = await setup({ complete: async () => result('unused') });
  const a = await mkdtemp(join(tmpdir(), 'workspace-a-'));
  const b = await mkdtemp(join(tmpdir(), 'workspace-b-'));
  await writeFile(join(a, 'keep.txt'), 'preserve me');
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
    const headers = {
      host: '127.0.0.1:8810',
      cookie: String(boot.headers['set-cookie']).split(';')[0],
      'x-csrf-token': boot.json().csrf,
    };
    const call = (method: any, url: string, payload: any = {}) =>
      app.inject({ method, url, headers, payload });
    const made = await call('POST', '/api/projects', { name: 'Workspace', folders: [a] });
    assert.equal(made.statusCode, 200);
    const project = made.json(),
      url = '/api/projects/' + project.id;
    const chat = f.store.get<any>('conversation', 'chat');
    f.store.put('conversation', { ...chat, projectId: project.id });
    f.store.put('memory', {
      id: 'project-memory',
      scope: 'project:' + project.id,
      content: 'kept',
      active: true,
    });
    const edited = await call('PATCH', url, { name: 'Renamed', folders: [a, b] });
    assert.equal(edited.statusCode, 200);
    assert.equal(edited.json().folders.length, 2);
    assert.equal(
      (await call('PATCH', url, { name: 'Bad', folders: [a, a] })).statusCode >= 400,
      true,
    );
    f.store.put('run', {
      id: 'busy',
      conversationId: 'chat',
      status: 'waiting_approval',
      createdAt: 1,
      updatedAt: 1,
    });
    assert.equal((await call('DELETE', url)).statusCode >= 400, true);
    assert.equal((await call('PATCH', url, { name: 'No', folders: [b] })).statusCode >= 400, true);
    f.store.put('run', {
      id: 'busy',
      conversationId: 'chat',
      status: 'interrupted',
      createdAt: 1,
      updatedAt: 1,
    });
    const removed = await call('DELETE', url);
    assert.equal(removed.statusCode, 200);
    assert.ok(removed.json().removedAt);
    assert.equal(f.store.get<any>('conversation', 'chat').projectId, project.id);
    assert.equal(f.store.get<any>('memory', 'project-memory').scope, 'project:' + project.id);
    assert.equal(await readFile(join(a, 'keep.txt'), 'utf8'), 'preserve me');
    assert.throws(() => f.runtime.start('chat', 'Hello'), /Restore this project/);
    await assert.rejects(
      f.runtime.filesForConversation(f.store.get('conversation', 'chat')),
      /Restore this project/,
    );
    assert.equal(
      (await call('POST', '/api/conversations', { projectId: project.id })).statusCode >= 400,
      true,
    );
    assert.equal((await call('DELETE', url)).json().removedAt, removed.json().removedAt);
    assert.equal(
      (await call('PATCH', url, { name: 'Restored', folders: [a, b] })).json().removedAt,
      null,
    );
    assert.equal(
      (await f.runtime.filesForConversation(f.store.get('conversation', 'chat'))).roots.length,
      2,
    );
  } finally {
    await app.close();
  }
});

test('general library is shared by general chats but excluded from projects and disabled knowledge', async () => {
  const f = await setup({ complete: async () => result('done') });
  try {
    const r = f.runtime.start('chat', 'hi');
    await until(() => f.store.get<any>('run', r.id).status === 'completed');
    const run = f.store.get<any>('run', r.id),
      original = f.store.get<any>('conversation', 'chat');
    const general = await f.runtime.context(run);
    assert(general.scopes.includes('general'));
    f.runtime.knowledge.import('general', 'shared', 'unique_shared_guide');
    assert.equal(general.knowledge.search(general.scopes, 'unique_shared_guide').length, 1);
    const projectDir = await mkdtemp(join(tmpdir(), 'scope-project-'));
    f.store.put('project', { id: 'project', folders: [projectDir] });
    f.store.put('conversation', { ...original, projectId: 'project' });
    const project = await f.runtime.context(run);
    assert(!project.scopes.includes('general'));
    assert.equal(project.knowledge.search(project.scopes, 'unique_shared_guide').length, 0);
    f.store.put('conversation', { ...original, knowledge: false });
    assert.deepEqual((await f.runtime.context(run)).scopes, []);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('persistent members retain private context across parent turns without spawning a replacement', async () => {
  const f = await setup({
    complete: async (req) => {
      const txt = JSON.stringify(req.messages);
      return result(txt.includes('remember-token') ? 'member remembers remember-token' : 'done');
    },
  });
  try {
    const p1 = f.runtime.start('chat', 'first parent turn');
    await until(() => f.store.get<any>('run', p1.id).status === 'completed');
    const key = await f.runtime.spawn(
      p1,
      'Read-only collaborator remember-token; respond briefly.',
      'Confirm the assigned token.',
    );
    await until(() => f.store.get<any>('run', key).status === 'completed');
    const old = f.store.get<any>('run', key),
      member = old.conversationId;
    const p2 = f.runtime.start('chat', 'second parent turn');
    await until(() => f.store.get<any>('run', p2.id).status === 'completed');
    assert.throws(() => f.runtime.message(p2, key, 'hello'), /unrelated/);
    const next: any = await f.runtime.continueMember(
      p2,
      member,
      'What was your earlier assigned token?',
    );
    assert.equal(next.agentId, member);
    assert.notEqual(next.runId, key);
    await until(() => f.store.get<any>('run', next.runId).status === 'completed');
    assert.equal(f.store.get<any>('run', next.runId).parentRunId, p2.id);
    assert(
      f.store
        .events(member)
        .some(
          (e) =>
            e.runId === next.runId &&
            e.type === 'assistant.message' &&
            e.data.text.includes('remember-token'),
        ),
    );
    assert.equal((f.runtime.members(p2) as any[]).length, 1);
    assert.equal(f.store.runs(member).length, 2);
    const other = { ...p2, conversationId: 'someone-else' };
    await assert.rejects(
      f.runtime.continueMember(other, member, 'hi'),
      /owned by this conversation/,
    );
    f.runtime.closeMember(p2, member);
    await assert.rejects(f.runtime.continueMember(p2, member, 'hi'), /closed/);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});
test('continuation refuses unknown effects, changed scope and disabled delegation', async () => {
  const f = await setup({ complete: async () => result('done') });
  try {
    const p = f.runtime.start('chat', 'parent');
    await until(() => f.store.get<any>('run', p.id).status === 'completed');
    const key = await f.runtime.spawn(
      p,
      'Read-only collaborator for testing lifecycle.',
      'Confirm the lifecycle probe.',
    );
    await until(() => f.store.get<any>('run', key).status === 'completed');
    const child = f.store.get<any>('run', key),
      c = f.store.get<any>('conversation', 'chat');
    const effect = f.store.beginEffect(key, 'run_command', { command: 'unknown' });
    await assert.rejects(f.runtime.continueMember(p, key, 'continue'), /unresolved/);
    f.store.endEffect(effect, 'inspected', 'completed');
    f.store.put('conversation', { ...c, teamStrategy: 'off' });
    await assert.rejects(f.runtime.continueMember(p, key, 'continue'), /disabled/);
    f.store.put('conversation', c);
    f.store.put('agent-binding', {
      id: child.conversationId,
      owner: 'chat',
      roots: ['changed'],
      mode: 'read-only',
    });
    await assert.rejects(f.runtime.continueMember(p, key, 'continue'), /roots changed/);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('writable continuation retains unmerged copy then renews merged copy, concurrent activation is single', async () => {
  const f = await setup({ complete: async () => result('done') });
  const { writeFile, readFile } = await import('node:fs/promises');
  const project = await mkdtemp(join(tmpdir(), 'persistent-write-'));
  try {
    await writeFile(join(project, 'a.txt'), 'base');
    f.store.put('project', { id: 'p', folders: [project] });
    f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
    const p1 = f.runtime.start('chat', 'first');
    await until(() => f.store.get<any>('run', p1.id).status === 'completed');
    const key = await f.runtime.spawn(
      p1,
      'Independent collaborator for isolated file changes.',
      'Return the file change summary.',
      'isolated',
    );
    await until(() => f.store.get<any>('run', key).status === 'completed');
    const child = f.store.get<any>('run', key),
      ctx = await f.runtime.context(child);
    await writeFile(await ctx.files.resolve('a.txt'), 'changed');
    const p2 = f.runtime.start('chat', 'followup');
    await until(() => f.store.get<any>('run', p2.id).status === 'completed');
    const results = await Promise.allSettled([
      f.runtime.continueMember(p2, key, 'Check your earlier work'),
      f.runtime.continueMember(p2, key, 'Concurrent followup'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const next: any = (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>)
      .value;
    await until(() => f.store.get<any>('run', next.runId).status === 'completed');
    assert.equal(
      f.store.get<any>('conversation', child.conversationId).isolationId,
      ctx.conversation.isolationId,
    );
    await assert.rejects(f.runtime.inspectChanges!(p1, key), /Not owned/);
    const review = await f.runtime.inspectChanges!(p2, next.runId);
    assert('version' in review);
    await f.runtime.mergeChanges!(p2, next.runId, review.version);
    assert.equal(await readFile(join(project, 'a.txt'), 'utf8'), 'changed');
    const again: any = await f.runtime.continueMember(
      p2,
      next.runId,
      'Work on the current merged revision',
    );
    await until(() => f.store.get<any>('run', again.runId).status === 'completed');
    assert.notEqual(
      f.store.get<any>('conversation', child.conversationId).isolationId,
      ctx.conversation.isolationId,
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('cognitive control warns in the real loop and allows a changed approach to finish', async () => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      calls++;
      if (calls <= 4)
        return result('', [
          { id: 'read-cycle-' + calls, name: 'list_files', arguments: { path: '.' } },
        ]);
      assert.ok(
        req.messages.some(
          (m) => m.contextKind === 'runtime-advice' && m.content.includes('Repeated calls'),
        ),
      );
      return result('The repeated reads gave no new evidence; report the empty directory.');
    },
  });
  try {
    const run = f.runtime.start('chat', 'Inspect the directory without modifying files.');
    // Five model/tool steps exercise behavior, not a three-second performance contract.
    await until(
      () => ['completed', 'failed'].includes(f.store.get<any>('run', run.id).status),
      10000,
    );
    assert.equal(f.store.get<any>('run', run.id).status, 'completed');
    const interventions = f.store.events('chat').filter((e) => e.type === 'cognitive.intervention');
    assert.equal(interventions.length, 1);
    assert.equal(interventions[0].data.action, 'change-strategy');
    assert.equal(f.store.get<any>('cognitive-state', run.id).signals.repeated, true);
    assert.equal(f.store.unknownEffects('chat').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('optional file-write approval prevents a denied mutation without unresolved effects', async () => {
  let n = 0;
  const f = await setup({
    complete: async () =>
      ++n === 1
        ? result('', [
            {
              id: 'write',
              name: 'write_file',
              arguments: { path: 'approval.txt', content: 'must not exist' },
            },
          ])
        : result('Write denied.'),
  });
  try {
    f.config.save({ ...f.config.get(), approveFileWrites: true });
    const run = f.runtime.start('chat', 'Create a file');
    await until(() => f.store.get<any>('run', run.id).status === 'waiting_approval');
    const ctx = await f.runtime.context(run);
    await assert.rejects(ctx.files.read('approval.txt'));
    assert.equal(f.store.unknownEffects('chat').length, 0);
    f.runtime.inputs.answer(f.store.list<any>('input')[0].id, 'No', false);
    await until(() => f.store.get<any>('run', run.id).status === 'completed');
    await assert.rejects(ctx.files.read('approval.txt'));
    assert.equal(f.store.unknownEffects('chat').length, 0);
    assert.ok(
      f.store
        .events('chat')
        .some((e: any) => e.type === 'tool.completed' && e.data.outcome.status === 'denied'),
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('unresolved effect resolution asks the user and never retries the command', async () => {
  let effect = '';
  let n = 0;
  const f = await setup({
    complete: async () =>
      ++n === 1
        ? result('', [
            {
              id: 'resolve',
              name: 'resolve_effect',
              arguments: {
                effectId: effect,
                evidence: 'Inspected current output and confirmed the exact saved result.',
              },
            },
          ])
        : result('Inspection recorded.'),
  });
  try {
    f.store.put('run', {
      id: 'old-effect',
      conversationId: 'chat',
      status: 'interrupted',
      createdAt: 1,
      updatedAt: 1,
    });
    effect = f.store.beginEffect('old-effect', 'run_command', { command: 'never replay this' });
    const run = f.runtime.start('chat', 'Record verified outcome');
    await until(() => f.store.get<any>('run', run.id).status === 'waiting_approval');
    assert.equal(f.store.unknownEffects('chat').length, 1);
    assert.equal(f.store.pendingInputs()[0].payload.tool, 'run_command');
    f.runtime.inputs.answer(f.store.list<any>('input')[0].id, 'Confirmed from inspection', true);
    await until(() =>
      ['completed', 'interrupted'].includes(f.store.get<any>('run', run.id).status),
    );
    assert.equal(f.store.unknownEffects('chat').length, 0);
    const attested = f.store.selectedEvents('chat', ['effect.user-attested']);
    assert.equal(attested.length, 1);
    assert.equal(attested[0].data.verifiedByHost, false);
    assert.equal(
      f.store
        .events('chat')
        .filter((e: any) => e.type === 'tool.started' && e.data.name === 'run_command').length,
      0,
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

function commandForInspection(store: Store, status: 'unknown' | 'running', runId = 'past') {
  if (runId === 'past')
    store.put('run', {
      id: runId,
      conversationId: 'chat',
      status: 'interrupted',
      createdAt: 1,
      updatedAt: 1,
    });
  const effectId = store.beginEffect(runId, 'background_command', { command: 'never replay' });
  store.put('effect-reference', {
    id: effectId,
    runId,
    protocol: 'command-job',
    jobId: 'original',
  });
  store.put('command-job', {
    id: 'original',
    effectId,
    runId,
    conversationId: 'chat',
    status,
    stdout: '',
    stderr: '',
    readyObserved: false,
  });
  return effectId;
}
const confirmCall = (effectId: string, id = 'confirm') => ({
  id,
  name: 'resolve_effect',
  arguments: { effectId, evidence: 'The model believes that all outputs exist.' },
});

test('unattended outcome review saves evidence once, permits independent reads and never grants or replays', async () => {
  for (const mode of ['auto', 'trusted', 'scheduled']) {
    let calls = 0,
      effectId = '';
    const f = await setup({
      complete: async (request) => {
        if (++calls === 1) return result('', [confirmCall(effectId)]);
        if (calls === 2) {
          const outcome = JSON.parse(request.messages.find((m) => m.callId === 'confirm')!.content);
          assert.equal(outcome.status, 'deferred');
          assert.equal(outcome.retryAuthorized, false);
          assert.equal(outcome.resolved, false);
          assert(!request.tools.some((t) => t.name === 'ask_user'));
          return result('', [
            confirmCall(effectId, 'second'),
            { id: 'read', name: 'read_clock', arguments: {} },
            { id: 'ask', name: 'ask_user', arguments: { question: 'Confirm this again?' } },
            {
              id: 'write',
              name: 'write_file',
              arguments: { path: 'blocked.txt', content: 'cannot run' },
            },
          ]);
        }
        return result('Independent checks finished. Original outcome still needs review.');
      },
    });
    try {
      f.store.put('conversation', {
        ...f.store.get<any>('conversation', 'chat'),
        permission: mode === 'scheduled' ? 'ask' : mode,
      });
      effectId = commandForInspection(f.store, 'unknown');
      const run = f.runtime.start(
        'chat',
        'Inspect',
        5,
        mode === 'scheduled' ? { scheduledTrigger: { id: 'scheduled', name: 'wake' } } : {},
      );
      await until(
        () =>
          f.store.runHeader(run.id).status !== 'running' &&
          f.store.runHeader(run.id).status !== 'queued',
      );
      assert.equal(
        f.store.runHeader(run.id).status,
        'interrupted',
        f.store.runHeader(run.id).error || mode,
      );
      assert.equal(calls, 3);
      assert.equal(f.store.unknownEffects('chat').length, 1);
      assert.equal(f.store.list('input').length, 0);
      assert.equal(f.store.list('command-job').length, 1);
      assert.equal(f.store.selectedEvents('chat', ['effect.review-deferred']).length, 1);
      assert.equal(
        f.store.get<any>('effect-review', effectId).evidence,
        confirmCall(effectId).arguments.evidence,
      );
      assert.equal(
        f.store.selectedEvents('chat', ['effect.user-attested', 'effect.retry-authorized']).length,
        0,
      );
      const completed = f.store.selectedEvents('chat', ['tool.completed']).map((e) => e.data);
      assert.equal(completed.find((e) => e.callId === 'read')?.outcome.status, 'succeeded');
      for (const id of ['ask', 'write'])
        assert.equal(completed.find((e) => e.callId === id)?.outcome.code, 'RECOVERY_READ_ONLY');
      assert(
        f.store
          .selectedEvents('chat', ['assistant.message'])
          .some((e) => e.data.incomplete && e.data.text.includes('Independent checks')),
      );
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('an operation becoming unknown during a trusted model step cannot prompt or start another write', async () => {
  let calls = 0,
    runId = '';
  const f = await setup({
    complete: async () => {
      if (++calls === 1) {
        const effectId = commandForInspection(f.store, 'unknown', runId);
        return result('', [
          confirmCall(effectId),
          { name: 'write_file', id: 'later', arguments: { path: 'no.txt', content: 'no' } },
        ]);
      }
      return result('Remaining operation held.');
    },
  });
  try {
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'trusted',
    });
    runId = f.runtime.start('chat', 'Inspect').id;
    await until(() => !['running', 'queued'].includes(f.store.runHeader(runId).status));
    assert.equal(
      f.store.runHeader(runId).status,
      'interrupted',
      f.store.runHeader(runId).error || '',
    );
    assert.equal(f.store.list('input').length, 0);
    assert.equal(f.store.selectedEvents('chat', ['recovery.review-needed']).length, 1);
    assert.equal(
      f.store.selectedEvents('chat', ['tool.completed']).at(-1)?.data.outcome.code,
      'RECOVERY_READ_ONLY',
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('an unknown result within a single unattended batch stops writes and questions before any prompt', async () => {
  const { z } = await import('zod');
  let calls = 0;
  const f = await setup({
    complete: async () =>
      ++calls === 1
        ? result('', [
            { id: 'lost', name: 'lose_receipt', arguments: {} },
            {
              id: 'attempt',
              name: 'write_file',
              arguments: { path: 'do-not-write.txt', content: 'unsafe' },
            },
            { id: 'followup', name: 'ask_user', arguments: { question: 'Do you confirm?' } },
            { id: 'safe', name: 'read_clock', arguments: {} },
          ])
        : result('Kept for local review.'),
  });
  try {
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'trusted',
    });
    f.runtime.registry.add({
      name: 'lose_receipt',
      description: 'Synthetic missing receipt.',
      effect: 'write',
      schema: z.object({}),
      run: (_args, ctx) => {
        ctx.beforeExecution?.();
        throw new Error('Lost receipt after dispatch');
      },
    });
    const run = f.runtime.start('chat', 'One batch');
    await until(() => !['running', 'queued'].includes(f.store.runHeader(run.id).status));
    assert.equal(f.store.runHeader(run.id).status, 'interrupted');
    const outcomes = f.store.selectedEvents('chat', ['tool.completed']).map((e) => e.data.outcome);
    assert.equal(outcomes[0].status, 'unknown');
    assert.deepEqual(
      outcomes.slice(1, 3).map((o) => o.code),
      ['RECOVERY_READ_ONLY', 'RECOVERY_READ_ONLY'],
    );
    assert.equal(outcomes[3].status, 'succeeded');
    assert.equal(f.store.list('input').length, 0);
    assert.equal(f.store.unknownEffects('chat').length, 1);
    assert.equal(f.store.selectedEvents('chat', ['file.changed']).length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('running job directs inspection to the original job and rejects both manual overrides', async () => {
  const f = await setup({ complete: async () => result('unused') });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const effectId = commandForInspection(f.store, 'running');
    const ctx = await f.runtime.context(f.store.get<any>('run', 'past'));
    const res = await f.runtime.registry.invoke(
      'resolve_effect',
      confirmCall(effectId).arguments,
      ctx,
    );
    assert.deepEqual(JSON.parse(res.content).waitingFor, {
      jobId: 'original',
      tool: 'wait_background_command',
    });
    assert.equal(f.store.list('input').length, 0);
    const host = '127.0.0.1:8810';
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
    const headers = {
      host,
      cookie: String(boot.headers['set-cookie']).split(';')[0],
      'x-csrf-token': boot.json().csrf,
    };
    const detail = await app.inject({ url: '/api/conversations/chat', headers });
    assert.equal(detail.json().unknownEffects[0].waitingFor.jobId, 'original');
    for (const path of ['resolve', 'allow-retry']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/effects/' + effectId + '/' + path,
        headers,
        payload: { note: 'premature conclusion' },
      });
      assert.equal(response.statusCode, 409);
      assert.match(response.json().error, /original job is still running/);
    }
    assert.equal(f.store.unknownEffects('chat').length, 1);
  } finally {
    await app.close();
  }
});

test('manual decline retains the evidence without another prompt in the same run', async () => {
  let calls = 0,
    effectId = '';
  const f = await setup({
    complete: async () =>
      ++calls < 3
        ? result('', [confirmCall(effectId, 'review' + calls)])
        : result('Held for later.'),
  });
  try {
    effectId = commandForInspection(f.store, 'unknown');
    const run = f.runtime.start('chat', 'Check first');
    await until(() => f.store.pendingInputs().length === 1);
    f.runtime.inputs.answer(f.store.pendingInputs()[0].id, 'Keep pending', false);
    await until(
      () => f.store.runHeader(run.id).status === 'interrupted' || f.store.list('input').length > 1,
    );
    assert.equal(f.store.list('input').length, 1);
    assert.equal(f.store.unknownEffects('chat').length, 1);
    assert.equal(f.store.list('effect-review').length, 1);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('a parallel exact file check releases only the matching confirmation without a human attestation', async () => {
  let calls = 0,
    effectId = '';
  const f = await setup({
    complete: async () =>
      ++calls === 1 ? result('', [confirmCall(effectId)]) : result('Postimage checked.'),
  });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    f.store.put('run', {
      id: 'past',
      conversationId: 'chat',
      status: 'interrupted',
      createdAt: 1,
      updatedAt: 1,
    });
    effectId = f.store.beginEffect('past', 'write_file', {
      path: 'output.txt',
      content: 'verified',
    });
    const run = f.runtime.start('chat', 'Check existing file');
    await until(() => f.store.pendingInputs().length === 1);
    f.runtime.inputs.releaseInspected('chat', [effectId]);
    assert.equal(f.store.pendingInputs().length, 1);
    const ctx = await f.runtime.context(run);
    await ctx.files.write('output.txt', 'verified');
    const host = '127.0.0.1:8810';
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
    const headers = {
      host,
      cookie: String(boot.headers['set-cookie']).split(';')[0],
      'x-csrf-token': boot.json().csrf,
    };
    const checked = await app.inject({
      method: 'POST',
      url: '/api/conversations/chat/recovery/check',
      headers,
      payload: {},
    });
    assert.deepEqual(checked.json().resolved, [effectId]);
    await until(() => f.store.runHeader(run.id).status === 'completed');
    assert.equal(f.store.pendingInputs().length, 0);
    assert.equal(
      f.store.selectedEvents('chat', ['effect.user-attested', 'input.answered']).length,
      0,
    );
    assert.equal(f.store.selectedEvents('chat', ['input.reconciled']).length, 1);
  } finally {
    await app.close();
  }
});

test('historical collaboration endpoint selects the original round and rejects unrelated run IDs', async () => {
  const f = await setup({ complete: async () => result('done') });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const first = f.runtime.start('chat', 'first round');
    await until(() => f.store.get<any>('run', first.id).status === 'completed');
    f.store.put('task-board', { id: first.id, revision: 7, tasks: [] });
    const second = f.runtime.start('chat', 'second round');
    await until(() => f.store.get<any>('run', second.id).status === 'completed');
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
    const headers = {
      host: '127.0.0.1:8810',
      cookie: String(boot.headers['set-cookie']).split(';')[0],
    };
    const current = await app.inject({ url: '/api/conversations/chat', headers });
    const history = await app.inject({ url: '/api/conversations/chat?runId=' + first.id, headers });
    assert.equal(current.statusCode, 200);
    assert.equal(history.statusCode, 200);
    assert.equal(current.json().taskBoard.id, second.id);
    assert.equal(history.json().taskBoard.id, first.id);
    assert.equal(history.json().taskBoard.revision, 7);
    const other = { ...second, id: 'foreign-round', conversationId: 'other-chat' };
    f.store.put('run', other);
    const rejected = await app.inject({
      url: '/api/conversations/chat?runId=foreign-round',
      headers,
    });
    assert.notEqual(rejected.statusCode, 200);
    assert.match(rejected.body, /Run does not belong/);
  } finally {
    await app.close();
  }
});

test('connection reset after partial output reconnects without executing partial tools', async () => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      if (++calls === 1) {
        req.onText('unfinished output');
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
        });
      }
      return result('Connected again');
    },
  });
  try {
    const r = f.runtime.start('chat', 'hello');
    await until(() => f.store.get<any>('run', r.id).status === 'completed', 6000);
    assert.equal(calls, 2);
    const events = f.store.events('chat');
    assert.equal(events.filter((e) => e.type === 'model.reconnecting').length, 1);
    assert.equal(events.filter((e) => e.type === 'tool.started').length, 0);
    assert(events.some((e) => e.type === 'assistant.message' && e.data.incomplete));
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('a fresh successful model step resets the malformed response repair allowance', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      if ([1, 2, 4, 5].includes(calls)) throw new AppError('INVALID_ARGUMENTS', 'bad JSON', 502);
      if (calls === 3)
        return result('', [{ id: 'read-once', name: 'list_files', arguments: { path: '.' } }]);
      return result('done');
    },
  });
  try {
    const r = f.runtime.start('chat', 'inspect');
    await until(() => f.store.get<any>('run', r.id).status === 'completed', 6000);
    assert.equal(calls, 6);
    assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 1);
    assert.equal(
      f.store.events('chat').filter((e) => e.type === 'model.protocol-repair').length,
      4,
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('stop cancels model reconnection waiting without another request', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    },
  });
  try {
    const r = f.runtime.start('chat', 'hello');
    await until(() => f.store.events('chat').some((e) => e.type === 'model.reconnecting'));
    await f.runtime.shutdown();
    assert.equal(calls, 1);
    assert.equal(f.store.get<any>('run', r.id).status, 'interrupted');
  } finally {
    f.store.close();
  }
});

test(
  'foreground command auto-yields once, continues independent work and receives steering',
  { timeout: 45000 },
  async () => {
    let calls = 0,
      jobId = '',
      workedWhileRunning = false;
    const f = await setup({
      complete: async (req) => {
        calls++;
        if (calls === 1)
          return result('', [
            {
              id: 'start-bg',
              name: 'run_command',
              arguments: {
                command:
                  '"' +
                  process.execPath +
                  "\" -e \"const fs=require('fs');console.log(123);const timer=setInterval(()=>{if(fs.existsSync('release-command')){clearInterval(timer);console.log(456)}},25)\"",
                folder: 0,
                yieldAfterSeconds: 0.15,
                timeoutSeconds: 30,
                reason: 'bounded background test',
              },
            },
          ]);
        if (calls === 2) {
          jobId = JSON.parse(
            req.messages.find((m) => m.role === 'tool' && m.callId === 'start-bg')!.content,
          ).id;
          workedWhileRunning = f.runtime.background.get('chat', jobId).status === 'running';
          return result('', [
            {
              id: 'independent',
              name: 'write_file',
              arguments: { path: 'independent.txt', content: 'done while command waits' },
            },
          ]);
        }
        if (calls === 3)
          return result('', [
            { id: 'wait-bg', name: 'wait_background_command', arguments: { id: jobId } },
          ]);
        if (calls === 4) {
          assert(req.messages.some((m) => m.role === 'user' && m.content === 'status please'));
          assert.equal(f.runtime.background.get('chat', jobId).status, 'running');
          // Release only after steering was delivered: wall-clock sleeps race slow CI hosts.
          await writeFile(
            join(f.store.get<any>('project', 'p').folders[0], 'release-command'),
            'go',
          );
          return result('', [
            { id: 'wait-again', name: 'wait_background_command', arguments: { id: jobId } },
          ]);
        }
        return result('Background and independent work finished.');
      },
    });
    f.store.put('project', {
      id: 'p',
      name: 'Fixture',
      folders: [await mkdtemp(join(tmpdir(), 'background-work-'))],
      createdAt: 1,
    });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'trusted',
    });
    try {
      const run = f.runtime.start('chat', 'Prepare two independent outputs');
      // Includes real shell/process startup and two tool executions. The generic
      // 3-second polling budget is not a meaningful deadline on loaded CI hosts.
      try {
        await until(() => {
          const state = f.store.get<any>('run', run.id).status;
          assert(
            !['failed', 'interrupted', 'completed'].includes(state),
            `Run terminated before background wait: ${state}`,
          );
          return f.store
            .events('chat')
            .some((e) => e.type === 'tool.started' && e.data.callId === 'wait-bg');
        }, 15000);
      } catch (error) {
        const state = f.store.get<any>('run', run.id).status;
        const events = f.store
          .events('chat')
          .slice(-10)
          .map((e) => e.type);
        throw new Error(
          `Background wait not reached: status=${state}, calls=${calls}, events=${events.join(',')}`,
          { cause: error },
        );
      }
      await new Promise((r) => setTimeout(r, 100));
      const before = calls;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(calls, before);
      f.runtime.steer('chat', 'status please');
      await until(() => calls >= 4);
      await until(() => f.store.get<any>('run', run.id).status === 'completed', 7000);
      assert(workedWhileRunning);
      assert.equal(f.store.events('chat').filter((e) => e.type === 'command.yielded').length, 1);
      assert.equal(f.runtime.background.list('chat').length, 1);
      assert.equal(f.runtime.background.get('chat', jobId).timeoutSeconds, 30);
      assert.equal(
        f.runtime.background.get('chat', jobId).result?.stdout.replaceAll('\r', '').trim(),
        '123\n456',
      );
      assert.equal(f.runtime.background.get('chat', jobId).status, 'completed');
      assert.equal(f.store.unknownEffects('chat').length, 0);
      assert(calls <= 6, 'waiting must not poll the model');
      assert.equal(
        f.store.events('chat').filter((e) => e.type === 'user.message').length,
        2,
        'host completion must not impersonate user input',
      );
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  },
);

test(
  'auto-yield preserves command timeout and never treats scheduling as a passed test',
  { timeout: 15000 },
  async () => {
    let calls = 0,
      jobId = '';
    const f = await setup({
      complete: async (req) => {
        calls++;
        if (calls === 1)
          return result('', [
            {
              id: 'timeout-test',
              name: 'run_command',
              arguments: {
                command: '"' + process.execPath + '" -e "setTimeout(()=>console.log(999),10000)"',
                timeoutSeconds: 1,
                yieldAfterSeconds: 0.1,
                reason: 'Timeout behavior test',
              },
            },
          ]);
        if (calls === 2) {
          const output = JSON.parse(
            req.messages.find((m) => m.role === 'tool' && m.callId === 'timeout-test')!.content,
          );
          jobId = output.id;
          assert.equal(output.status, 'running');
          assert.equal(output.autoBackground, true);
          const event = f.store
            .events('chat')
            .find((e) => e.type === 'tool.completed' && e.data.callId === 'timeout-test')!;
          const { resultSucceeded } = await import('../server/core/tool-outcome.js');
          assert.equal(resultSucceeded(event.data), false);
          return result('', [
            { id: 'wait-timeout', name: 'wait_background_command', arguments: { id: jobId } },
          ]);
        }
        assert.equal(f.runtime.background.get('chat', jobId).result?.timedOut, true);
        return result('Observed actual timeout.');
      },
    });
    f.store.put('project', {
      id: 'p',
      name: 'Fixture',
      folders: [await mkdtemp(join(tmpdir(), 'auto-timeout-'))],
      createdAt: 1,
    });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'trusted',
    });
    try {
      const run = f.runtime.start('chat', 'Check timeout');
      await until(() => f.store.get<any>('run', run.id).status === 'completed', 10000);
      assert.equal(f.runtime.background.list('chat').length, 1);
      assert.equal(f.runtime.background.get('chat', jobId).result?.stdout.includes('999'), false);
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  },
);

test('empty deliveries recover with measured usage and no invented tool requirement', async () => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      if (++calls === 1) return result('   ');
      assert.match(req.messages.at(-1)!.content, /nonempty answer if no tool is needed/);
      return result('Recovered answer');
    },
  });
  try {
    const r = f.runtime.start('chat', 'Hello');
    await until(() => f.store.get<any>('run', r.id).status === 'completed');
    const run = f.store.get<any>('run', r.id);
    assert.equal(calls, 2);
    assert.equal(run.inputTokens, 20);
    assert.equal(run.outputTokens, 4);
    assert.equal(run.modelCalls, 2);
    assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('persistent empty delivery is interrupted after bounded repair, never completed', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      return result('');
    },
  });
  try {
    const r = f.runtime.start('chat', 'Hello');
    await until(() => f.store.get<any>('run', r.id).status === 'interrupted');
    assert.equal(calls, 3);
    assert.equal(f.store.get<any>('run', r.id).termination.code, 'EMPTY_RESPONSE');
    assert.equal(f.store.get<any>('run', r.id).inputTokens, 30);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('memory repair supplies pending checks and tools but never clears a check on its own', async () => {
  for (const resolve of [true, false]) {
    let calls = 0;
    let checkId = '';
    const f = await setup({
      complete: async (req) => {
        calls++;
        if (calls === 1) {
          const evidence = f.store.event('chat', 'memory-run', 'tool.completed', {
            verification: { passed: true },
          });
          const memory = {
            id: 'fixture',
            scope: 'user',
            kind: 'experience',
            active: true,
            status: 'active',
            revision: 1,
            createdAt: 1,
            content: 'Baking conditions',
            conditions: 'Requires an oven',
            evidence: [{ conversationId: 'chat', eventId: evidence.id }],
          } as const;
          f.store.put('memory', memory);
          checkId = new MemoryChecks(f.store).register(f.store.runHeader('memory-run'), [memory])[0]
            .id;
        } else if (calls === 2) {
          assert.ok(req.tools.some((t) => t.name === 'resolve_memory_check'));
          assert.ok(
            req.messages.some(
              (m) => m.content.includes(checkId) && m.content.includes('Requires an oven'),
            ),
          );
          if (resolve)
            return result('', [
              {
                id: 'check',
                name: 'resolve_memory_check',
                arguments: {
                  id: checkId,
                  status: 'not-applicable',
                  reason: 'The current task is a spreadsheet calculation and involves no baking.',
                },
              },
            ]);
        }
        return result('Calculated');
      },
    });
    try {
      f.runtime.start('chat', 'Calculate', 0, { runId: 'memory-run' });
      await until(() =>
        ['completed', 'failed', 'interrupted'].includes(f.store.runHeader('memory-run').status),
      );
      const run = f.store.runHeader('memory-run');
      assert.equal(calls, 3);
      assert.equal(run.status, resolve ? 'completed' : 'interrupted');
      if (!resolve) assert.equal(run.termination?.code, 'MEMORY_CHECK_PENDING');
      assert.equal(
        f.store.get<any>('memory-check', checkId).status,
        resolve ? 'not-applicable' : 'pending',
      );
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('stream overflow reduces only the failing step and never replays prior tools', async () => {
  const limits: number[] = [];
  const efforts: string[] = [];
  const f = await setup({
    complete: async (req) => {
      limits.push(req.profile.maxOutputTokens);
      efforts.push(req.profile.reasoning);
      assert.equal(req.managedRetries, true);
      if (limits.length === 1 || limits.length === 4)
        return result('', [
          { id: 'inspect-' + limits.length, name: 'list_files', arguments: { path: '.' } },
        ]);
      if (limits.length < 4) {
        req.onText('partial');
        throw Object.assign(new AppError('RESPONSE_SIZE', 'oversized stream'), {
          reasoningCharacters: 261783,
          pendingToolCalls: 1,
        });
      }
      return result('Finished');
    },
  });
  try {
    f.config.save({
      ...f.config.get(),
      profiles: f.config.get().profiles.map((p) => ({
        ...p,
        // Exercise stream retries, not a separate context-compaction model request.
        contextWindow: 131072,
        maxOutputTokens: 32768,
        reasoningFormat: 'openai',
        efforts: ['auto', 'low'],
      })),
    });
    const r = f.runtime.start('chat', 'Inspect');
    await until(() =>
      ['completed', 'interrupted', 'failed'].includes(f.store.runHeader(r.id).status),
    );
    assert.equal(
      f.store.runHeader(r.id).status,
      'completed',
      f.store.runHeader(r.id).error ?? undefined,
    );
    assert.deepEqual(limits, [32768, 32768, 8192, 4096, 32768]);
    assert.deepEqual(efforts, ['auto', 'auto', 'low', 'low', 'auto']);
    const events = f.store.events('chat');
    assert.deepEqual(
      events.filter((e) => e.type === 'tool.started').map((e) => e.data.callId),
      ['inspect-1', 'inspect-4'],
    );
    assert.equal(
      events.filter((e) => e.type === 'assistant.message' && e.data.incomplete).length,
      2,
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'model.protocol-repair').map((e) => e.data.outputLimit),
      [8192, 4096],
    );
    assert.equal(f.config.get().profiles[0].maxOutputTokens, 32768);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('size and length errors share two repairs, then interrupt without executing a partial call', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      if (++calls === 2)
        throw Object.assign(new AppError('MODEL_INCOMPLETE', 'limit'), { finishReason: 'length' });
      throw new AppError('RESPONSE_SIZE', 'too large');
    },
  });
  try {
    const r = f.runtime.start('chat', 'Inspect');
    await until(() => f.store.runHeader(r.id).status === 'interrupted');
    assert.equal(calls, 3);
    assert.equal(f.store.runHeader(r.id).termination?.code, 'RESPONSE_SIZE');
    assert.equal(f.store.eventsForRun(r.id, ['tool.started']).length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('HTTP 503 resumes the same run after one backoff without repeating a tool', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      if (++calls === 1)
        return result('', [{ id: 'inspect', name: 'list_files', arguments: { path: '.' } }]);
      if (calls === 2) throw new AppError('MODEL_HTTP_503', 'busy');
      return result('done');
    },
  });
  try {
    const r = f.runtime.start('chat', 'Inspect');
    await until(() => f.store.runHeader(r.id).status === 'completed');
    assert.equal(calls, 3);
    assert.equal(f.store.eventsForRun(r.id, ['tool.started']).length, 1);
    const retry = f.store.eventsForRun(r.id, ['model.reconnecting'])[0];
    assert.equal(retry.data.failure.code, 'MODEL_HTTP_503');
    assert.equal(retry.data.extended, false);
    assert.equal(retry.data.delayMs, 2000);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('stop cancels an extended retry and a spent request budget never enters cooldown', async () => {
  for (const limited of [false, true]) {
    let calls = 0;
    const f = await setup({
      complete: async () => {
        calls++;
        throw Object.assign(new AppError('MODEL_HTTP_429', 'busy'), { retryAfterMs: 180000 });
      },
    });
    try {
      f.config.save({
        ...f.config.get(),
        modelRecovery: 'always',
        ...(limited ? { taskBudget: { maxRequests: 1 } } : {}),
      });
      const r = f.runtime.start('chat', 'Inspect');
      if (!limited) {
        await until(() => f.store.eventsForRun(r.id, ['model.reconnecting']).length > 0);
        const event = f.store.eventsForRun(r.id, ['model.reconnecting'])[0];
        assert.equal(event.data.extended, true);
        assert.equal(event.data.delayMs, 180000);
        f.runtime.stop(r.id);
      }
      await until(() => f.store.runHeader(r.id).status === 'interrupted');
      assert.equal(f.store.eventsForRun(r.id, ['model.reconnecting']).length, limited ? 0 : 1);
      assert.equal(
        f.store.runHeader(r.id).termination?.code,
        limited ? 'MODEL_HTTP_429' : 'CANCELLED',
      );
      assert.equal(calls, 1);
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('scheduled report repair narrows the final request to the receipt and never resubmits work', async () => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      if (++calls === 3) {
        assert.deepEqual(
          req.tools.map((t) => t.name),
          ['report_scheduled_result'],
        );
        return result('', [
          {
            id: 'receipt',
            name: 'report_scheduled_result',
            arguments: {
              outcome: 'update',
              summary: 'Receipt verified',
              externalJobIds: ['12345678-1234-1234-1234-123456789abc'],
            },
          },
        ]);
      }
      return result('Waiting for result');
    },
  });
  try {
    f.store.put('scheduled-work', {
      id: 'schedule',
      conversationId: 'chat',
      runId: 'wake',
      intervalMs: 60000,
      maxRuns: 3,
      verifyExternalOutputs: true,
      continueBatches: true,
    });
    f.runtime.start('chat', 'Check once', 0, {
      runId: 'wake',
      scheduledTrigger: { id: 'schedule', name: 'fixture' },
    });
    await until(() => f.store.runHeader('wake').status === 'completed');
    assert.equal(calls, 4);
    assert.equal(f.store.eventsForRun('wake', ['tool.started']).length, 1);
    assert.equal(f.store.get<any>('schedule-report', 'wake').outcome, 'update');
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('length repairs retain output settings and never replay completed operations', async () => {
  let calls = 0;
  let allowance: number | undefined;
  const f = await setup({
    complete: async (req) => {
      calls++;
      allowance ??= req.profile.maxOutputTokens;
      assert.equal(req.profile.maxOutputTokens, allowance);
      if (calls === 1)
        return result('', [{ id: 'once', name: 'list_files', arguments: { path: '.' } }]);
      if (calls <= 3) {
        req.onText('incomplete');
        throw Object.assign(new AppError('MODEL_INCOMPLETE', 'limit'), { finishReason: 'length' });
      }
      return result('Done');
    },
  });
  try {
    const r = f.runtime.start('chat', 'Inspect');
    await until(() => f.store.get<any>('run', r.id).status === 'completed');
    assert.equal(calls, 4);
    const events = f.store.events('chat');
    assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
    assert.deepEqual(
      events.filter((e) => e.type === 'model.protocol-repair').map((e) => e.data.attempt),
      [1, 2],
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('unrecoverable output length remains bounded', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      throw Object.assign(new AppError('MODEL_INCOMPLETE', 'limit'), { finishReason: 'length' });
    },
  });
  try {
    const r = f.runtime.start('chat', 'Hello');
    await until(() => f.store.get<any>('run', r.id).status === 'interrupted');
    assert.equal(calls, 3);
    assert.equal(f.store.events('chat').filter((e) => e.type === 'tool.started').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('strict final format repairs representation without rerunning the completed tool', async () => {
  let n = 0;
  const f = await setup({
    complete: async () => {
      n++;
      if (n === 1)
        return result('', [
          {
            id: 'contract',
            name: 'set_response_contract',
            arguments: { format: 'number', userRequirement: 'Return just the number' },
          },
        ]);
      return result(n === 2 ? '<answer>42</answer>' : '42');
    },
  });
  try {
    const run = f.runtime.start('chat', 'Return just the number 42.');
    await until(() => f.store.get<any>('run', run.id).status === 'completed', 10000);
    assert.equal(n, 3);
    const events = f.store.events('chat');
    assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
    assert.equal(events.filter((e) => e.type === 'delivery.format-rejected').length, 1);
    assert(
      events.some(
        (e) =>
          e.type === 'assistant.message' && (e.data as any).text === '42' && (e.data as any).final,
      ),
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('plain reply and provider failure never hydrate unrelated historical runs at finalization', async () => {
  for (const fail of [false, true]) {
    const f = await setup({
      complete: async () => {
        if (fail) throw new AppError('TEST_FAILURE', 'non-retryable test failure');
        return result('Hello');
      },
    });
    let bulkReads = 0;
    f.store.runs = (() => {
      bulkReads++;
      throw Error('Historical checkpoint bulk load forbidden');
    }) as typeof f.store.runs;
    try {
      const r = f.runtime.start('chat', 'Hi');
      await until(() =>
        ['completed', 'failed', 'interrupted'].includes(f.store.runHeader(r.id).status),
      );
      assert.equal(f.store.runHeader(r.id).status, fail ? 'failed' : 'completed');
      assert.equal(bulkReads, 0);
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test(
  'explicit foreground wait yields to steering without restarting the process',
  { timeout: 15000 },
  async () => {
    let calls = 0,
      jobId = '',
      received = false;
    const f = await setup({
      complete: async (req) => {
        calls++;
        if (calls === 1)
          return result('', [
            {
              id: 'long',
              name: 'run_command',
              arguments: {
                command:
                  '"' +
                  process.execPath +
                  '" -e "console.log(123);setTimeout(()=>console.log(456),2500)"',
                folder: 0,
                yieldAfterSeconds: 0,
                timeoutSeconds: 10,
                reason: 'steering regression',
              },
            },
          ]);
        if (calls === 2) {
          received = req.messages.some(
            (m) => m.role === 'user' && m.content === 'keep current work; change next step',
          );
          jobId = JSON.parse(
            req.messages.find((m) => m.role === 'tool' && m.callId === 'long')!.content,
          ).id;
          assert.equal(f.runtime.background.get('chat', jobId).status, 'running');
          return result('', [
            { id: 'wait', name: 'wait_background_command', arguments: { id: jobId } },
          ]);
        }
        return result('Done');
      },
    });
    f.store.put('project', {
      id: 'p',
      name: 'fixture',
      folders: [await mkdtemp(join(tmpdir(), 'explicit-wait-'))],
      createdAt: 1,
    });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'trusted',
    });
    try {
      const r = f.runtime.start('chat', 'Run bounded work');
      await until(() => f.runtime.background.list('chat').some((j) => j.status === 'running'));
      f.runtime.steer('chat', 'keep current work; change next step');
      await until(() => received, 2000);
      await until(() => f.store.get<any>('run', r.id).status === 'completed', 7000);
      assert.equal(f.runtime.background.list('chat').length, 1);
      assert.equal(
        f.runtime.background.get('chat', jobId).result?.stdout.replaceAll('\r', '').trim(),
        '123\n456',
      );
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  },
);

test('subagent model defaults and explicit allowlists apply to spawn and continuation', async () => {
  const f = await setup({ complete: async () => result('Done') });
  f.config.save({
    ...f.config.get(),
    profiles: [
      ...f.config.get().profiles,
      { ...f.config.profile('test'), id: 'second', name: 'Second', model: 'second' },
      { ...f.config.profile('test'), id: 'third', name: 'Third', model: 'third' },
    ],
  });
  try {
    const parent = f.runtime.start('chat', 'Parent task');
    await until(() => f.store.runHeader(parent.id).status === 'completed');
    await assert.rejects(
      f.runtime.spawn(
        parent,
        'Independent investigation task',
        'Return verified observations',
        'read-only',
        undefined,
        undefined,
        'second',
      ),
      /not allowed/,
    );
    assert.equal(f.store.runMetadata().length, 1);
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      subagentModels: { defaultProfileId: 'second', allowedProfileIds: ['third'] },
    });
    const id = await f.runtime.spawn(
      parent,
      'Independent investigation task',
      'Return verified observations',
    );
    await until(() => f.store.runHeader(id).status === 'completed');
    assert.equal(f.store.runHeader(id).profileId, 'second');
    assert.equal(
      f.store.get<any>('conversation', f.store.runHeader(id).conversationId).permission,
      'read-only',
    );
    const next: any = await f.runtime.continueMember(
      parent,
      id,
      'Review the result',
      undefined,
      'third',
    );
    await until(() => f.store.runHeader(next.runId).status === 'completed');
    assert.equal(f.store.runHeader(next.runId).profileId, 'third');
    assert.equal(next.agentId, f.store.runHeader(id).conversationId);
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      subagentModels: null,
    });
    await assert.rejects(
      f.runtime.continueMember(parent, id, 'Try a removed choice', undefined, 'third'),
      /not allowed/,
    );
    const inherited: any = await f.runtime.continueMember(parent, id, 'Follow parent model');
    await until(() => f.store.runHeader(inherited.runId).status === 'completed');
    assert.equal(f.store.runHeader(inherited.runId).profileId, 'test');
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('conversation model settings validate connections and remain locked during active runs', async () => {
  const f = await setup({
    complete: async () =>
      result('', [
        { id: 'q', name: 'ask_user', arguments: { question: 'Wait here', options: ['Yes', 'No'] } },
      ]),
  });
  f.config.save({
    ...f.config.get(),
    profiles: [
      ...f.config.get().profiles,
      { ...f.config.profile('test'), id: 'second', model: 'second' },
    ],
  });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
    const headers = {
      host: '127.0.0.1:8810',
      cookie: String(boot.headers['set-cookie']).split(';')[0],
      'x-csrf-token': boot.json().csrf,
    };
    const patch = (payload: any) =>
      app.inject({ method: 'PATCH', url: '/api/conversations/chat', headers, payload });
    assert.equal(
      (await patch({ subagentModels: { defaultProfileId: 'missing', allowedProfileIds: [] } }))
        .statusCode,
      409,
    );
    const saved = await patch({
      profileId: 'second',
      subagentModels: { defaultProfileId: null, allowedProfileIds: ['test', 'test'] },
    });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json().subagentModels.allowedProfileIds, ['test']);
    assert.equal(saved.json().reasoning, 'auto');
    const run = f.runtime.start('chat', 'Wait');
    await until(() => f.store.runHeader(run.id).status === 'waiting_user');
    assert.equal((await patch({ profileId: 'test' })).statusCode, 409);
    assert.equal((await patch({ subagentModels: null })).statusCode, 409);
    assert.equal(f.store.runHeader(run.id).profileId, 'second');
  } finally {
    await app.close();
  }
});

test('scheduled wake-up is labelled and never consumes unsent user attachments', async () => {
  let modelInput = '';
  const f = await setup({
    complete: async (request) => {
      modelInput = JSON.stringify(request);
      return result('Checked');
    },
  });
  try {
    f.store.put('attachment', {
      id: 'draft',
      conversationId: 'chat',
      name: 'private-draft.txt',
      text: 'UNSENT_PRIVATE_DRAFT_SENTINEL',
      mime: 'text/plain',
      size: 1,
    });
    const run = f.runtime.start('chat', 'Check progress', 0, {
      scheduledTrigger: { id: 'schedule', name: 'Progress' },
    });
    await until(() => f.store.get<any>('run', run.id).status === 'completed');
    const event = f.store.events('chat', 0, 'user.message')[0];
    assert.deepEqual(event.data.scheduledTrigger, { id: 'schedule', name: 'Progress' });
    assert.deepEqual(event.data.attachments, []);
    assert.equal(f.store.get<any>('attachment', 'draft').messageEventId, undefined);
    assert.equal(modelInput.includes('UNSENT_PRIVATE_DRAFT_SENTINEL'), false);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('automatic evidence repair continues the real tool loop without a human approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-loop-'));
  await writeFile(join(root, 'context.txt'), 'Expected result is verified.');
  let steps = 0,
    reviews = 0;
  const f = await setup({
    complete: async (req) => {
      if (req.messages[0]?.content.includes('independent action authorization assessor')) {
        reviews++;
        const assessment = {
          risk: 'low',
          authorization: 'explicit',
          evidence: [0],
          bounded: true,
          effectsKnown: reviews > 1,
          sensitiveData: false,
          securityChange: false,
          reason: 'Need the scoped context before editing.',
          ...(reviews === 1
            ? {
                remediation: {
                  kind: 'inspect',
                  instruction:
                    'Read context.txt in the current project, then propose the requested file.',
                },
              }
            : {}),
        };
        return result(JSON.stringify(assessment));
      }
      steps++;
      if (steps === 1 || steps === 3)
        return result('', [
          {
            id: 'write-' + steps,
            name: 'write_file',
            arguments: { path: 'output.txt', content: 'verified' },
          },
        ]);
      if (steps === 2) {
        await assert.rejects(readFile(join(root, 'output.txt')));
        assert.ok(
          req.messages.some(
            (m) => m.role === 'tool' && m.content.includes('REVIEW_NEEDS_EVIDENCE'),
          ),
        );
        return result('', [
          { id: 'inspect', name: 'read_file', arguments: { path: 'context.txt' } },
        ]);
      }
      return result('Done.');
    },
  });
  try {
    f.store.put('project', { id: 'p', folders: [root] });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'auto',
    });
    const run = f.runtime.start(
      'chat',
      'Use context.txt to create output.txt with the requested result.',
    );
    await until(
      () =>
        ['completed', 'failed', 'waiting_approval'].includes(
          f.store.get<any>('run', run.id).status,
        ),
      10000,
    );
    assert.equal(f.store.get<any>('run', run.id).status, 'completed');
    assert.equal(reviews, 2);
    assert.equal(steps, 4);
    assert.equal(await readFile(join(root, 'output.txt'), 'utf8'), 'verified');
    assert.equal(f.store.list<any>('input').filter((q) => q.status === 'pending').length, 0);
    assert.equal(f.store.list<any>('review-replan').length, 1);
    assert.equal(f.store.unknownEffects('chat').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('same parent can repeatedly continue one member beyond the active child capacity', async () => {
  const f = await setup({ complete: async () => result('done') });
  try {
    f.config.save({ ...f.config.get(), maxChildren: 1 });
    const parent = f.runtime.start('chat', 'long task');
    await until(() => f.store.get<any>('run', parent.id).status === 'completed');
    const key = await f.runtime.spawn(parent, 'bounded work', 'result');
    await until(() => f.store.get<any>('run', key).status === 'completed');
    for (let i = 0; i < 10; i++) {
      const next: any = await f.runtime.continueMember(parent, key, 'Next verification ' + i);
      await until(() => f.store.get<any>('run', next.runId).status === 'completed');
    }
    assert.equal((f.runtime.members(parent) as any[]).length, 1);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});
test('expired model step timeout does not restart another full timeout window', async () => {
  let calls = 0;
  const f = await setup({
    complete: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 1050));
      throw new AppError('MODEL_TIMEOUT', 'timeout', 504);
    },
  });
  try {
    f.config.save({
      ...f.config.get(),
      profiles: f.config.get().profiles.map((p) => ({ ...p, timeoutMs: 1000 })),
    });
    const run = f.runtime.start('chat', 'hello');
    await until(() => f.store.get<any>('run', run.id).status === 'interrupted', 5000);
    assert.equal(calls, 1);
    assert.equal(f.store.get<any>('run', run.id).usageComplete, false);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('remote chat snapshots replace prior projections while real user messages remain chronological', async () => {
  const seen: any[] = [];
  const dispatchNote = '回复已排好，等发送结果';
  const f = await setup({
    complete: async (request) => {
      seen.push(structuredClone(request.messages));
      return result(seen.length === 1 ? dispatchNote : 'Done');
    },
  });
  try {
    for (let i = 0; i < 3; i++) {
      const r = f.runtime.start('chat', 'User message ' + i, 0, {
        chatContext: 'Remote snapshot ' + i,
      });
      await until(() => f.store.get<any>('run', r.id).status === 'completed');
      assert.ok(!seen[i].some((m: any) => m.role === 'assistant' && m.content === dispatchNote));
      assert.deepEqual(
        seen[i].filter((m: any) => m.contextKind === 'chat-snapshot').map((m: any) => m.content),
        ['Remote snapshot ' + i],
      );
      assert.ok(
        !seen[i]
          .filter((m: any) => m.role === 'user' && !m.contextKind)
          .some((m: any) => m.content.includes('Remote snapshot')),
      );
    }
    assert.deepEqual(
      f.store
        .events('chat')
        .filter((e) => e.type === 'user.message')
        .map((e) => e.data.text),
      ['User message 0', 'User message 1', 'User message 2'],
    );
    assert.ok(
      f.store
        .events('chat')
        .some((e) => e.type === 'assistant.message' && e.data.text === dispatchNote),
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});
test('continuous work can recover a second premature answer without retrying deferred cleanup', async () => {
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      calls++;
      if (calls <= 2) return result('I prepared a preview. Shall I continue?');
      if (calls === 3) {
        assert.ok(req.tools.some((t) => t.name === 'update_task'));
        assert.ok(req.tools.some((t) => t.name === 'record_verification'));
        assert.ok(
          req.messages.some(
            (m) =>
              m.content.includes('One final recovery') &&
              m.content.includes('Check the current time'),
          ),
        );
        return result('', [{ id: 'clock', name: 'read_clock', arguments: {} }]);
      }
      if (calls === 4) {
        const e = f.store
          .events('chat')
          .find((e) => e.type === 'tool.completed' && e.data.name === 'read_clock')!;
        return result('', [
          {
            id: 'finish',
            name: 'update_task',
            arguments: { id: 'independent', status: 'done', revision: 1, evidence: [e.id] },
          },
        ]);
      }
      return result('Time checked. Cleanup was not performed.');
    },
  });
  try {
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
    });
    const run = f.runtime.start('chat', 'Check the current time independently.', 8);
    f.store.put('input', {
      id: 'high',
      conversationId: 'chat',
      runId: run.id,
      status: 'deferred',
      answer: null,
      kind: 'approval',
      payload: { command: 'blocked cleanup', autoReview: { assessment: { risk: 'high' } } },
    });
    f.store.event('chat', run.id, 'input.deferred', { id: 'high' });
    f.store.put('task-board', {
      id: run.id,
      revision: 1,
      tasks: [
        {
          id: 'independent',
          title: 'Time',
          kind: 'inspect',
          status: 'pending',
          owner: null,
          dependsOn: [],
          evidence: [],
          note: '',
          acceptance: 'Check the current time',
        },
      ],
    });
    await until(() => f.store.runHeader(run.id).status === 'interrupted');
    assert.equal(calls, 5);
    assert.deepEqual(
      f.store.eventsForRun(run.id, ['tool.started']).map((e) => e.data.name),
      ['read_clock', 'update_task'],
    );
    assert.equal(f.store.get<any>('task-board', run.id).tasks[0].status, 'done');
    assert.equal(f.store.get<any>('input', 'high').answer, null);
    assert.equal(f.store.eventsForRun(run.id, ['assistant.message']).length, 1);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('paged deferred cards start one scoped continuation with a fresh manual decision, never an old grant', async () => {
  const blocked = {
    command: 'test scope A',
    cwd: 'project',
    backend: 'approval-host',
    reason: 'untrusted-original',
  };
  const skipped = { ...blocked, command: 'test scope B' };
  let calls = 0;
  const f = await setup({
    complete: async (req) => {
      const current = f.runtime.active('chat')!;
      if (++calls === 1) {
        for (const payload of [blocked, skipped])
          await assert.rejects(
            f.runtime.inputs.request(
              current,
              'approval',
              { ...payload, forceManual: true },
              req.signal,
            ),
            { code: 'REVIEW_DEFERRED' },
          );
        await assert.rejects(
          f.runtime.inputs.request(current, 'question', { question: 'Which format?' }, req.signal),
          { code: 'REVIEW_DEFERRED' },
        );
        return result('Work held');
      }
      if (calls === 2) {
        const user = req.messages.findLast((m) => m.role === 'user' && !m.contextKind)!;
        assert.ok(user.content.includes('PDF') && user.content.includes('Keep inside project'));
        assert.ok(!user.content.includes('untrusted-original'));
        const scope = f.store.get<any>('deferred-followup', current.id);
        assert.equal(scope.review.length, 1);
        assert.equal(scope.skipped.length, 1);
        assert.equal(scope.manual, undefined);
        await assert.rejects(
          f.runtime.inputs.request(
            current,
            'approval',
            { ...skipped, reason: 'changed wording' },
            req.signal,
          ),
          { code: 'APPROVAL_DENIED' },
        );
        const answer = await f.runtime.inputs.request(current, 'approval', blocked, req.signal);
        assert.equal(answer, 'Reviewed now');
      }
      return result('Done');
    },
  });
  f.store.put('conversation', {
    ...f.store.get<any>('conversation', 'chat'),
    permission: 'auto',
    continuousReview: true,
  });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
    const headers = {
      host: '127.0.0.1:8810',
      cookie: String(boot.headers['set-cookie']).split(';')[0],
      'x-csrf-token': boot.json().csrf,
    };
    const prior = f.runtime.start('chat', 'Make the project');
    await until(() => f.store.runHeader(prior.id).status === 'interrupted');
    const view = await app.inject({ url: '/api/conversations/chat?limit=1&inputFrom=0', headers });
    const items = view.json().inputs;
    assert.equal(items.length, 3);
    assert.equal(view.json().events.length, 1);
    const decisions = items.map((q: any) => ({
      inputId: q.id,
      ...(q.kind === 'question'
        ? { action: 'answer', note: 'PDF' }
        : q.payload.command === blocked.command
          ? { action: 'review', note: 'Keep inside project' }
          : { action: 'skip', note: '' }),
    }));
    const follow = (values: any) =>
      app.inject({
        method: 'POST',
        url: '/api/conversations/chat/deferred-followup',
        headers,
        payload: { runId: prior.id, decisions: values },
      });
    assert.equal((await follow(decisions.slice(1))).statusCode, 409);
    assert.equal(
      (await follow(decisions.map((d: any) => ({ ...d, action: 'review' })))).statusCode,
      409,
    );
    assert.equal(
      (await follow(decisions.map((d: any) => ({ ...d, inputId: 'foreign' })))).statusCode,
      409,
    );
    const submitted = await follow(decisions);
    assert.equal(submitted.statusCode, 200, submitted.body);
    const key = submitted.json().runId;
    assert.equal((await follow(decisions)).json().duplicate, true);
    assert.equal(
      (await follow(decisions.map((d: any) => ({ ...d, action: 'skip' })))).statusCode,
      409,
    );
    await until(() =>
      ['waiting_approval', 'failed', 'interrupted'].includes(f.store.runHeader(key).status),
    );
    assert.equal(
      f.store.runHeader(key).status,
      'waiting_approval',
      f.store.runHeader(key).error ?? undefined,
    );
    const waiting = f.store.pendingInputs()[0];
    assert.equal(waiting.payload.forceManual, true);
    assert.equal(waiting.payload.followupReview, true);
    assert.equal(waiting.payload.command, blocked.command);
    assert.ok(!items.some((i: any) => i.id === waiting.id));
    assert.throws(() => f.runtime.inputs.answer(items[0].id, 'old', true), { code: 'STALE_INPUT' });
    f.runtime.inputs.answer(waiting.id, 'Reviewed now', true);
    await until(() => f.store.runHeader(key).status === 'completed');
    assert.equal(calls, 2);
    assert.equal(f.store.get<any>('conversation', 'chat').continuousReview, true);
    for (const original of items) assert.deepEqual(f.store.get('input', original.id), original);
    assert.equal(f.store.eventsForRun(key, ['input.followup'])[0].data.approved, false);
    const next = f.runtime.start('chat', 'New scope');
    await until(() => f.store.runHeader(next.id).status === 'completed');
    assert.equal(f.store.maybe('deferred-followup', next.id), undefined);
  } finally {
    await app.close();
  }
});

test('steered delivery reconciles the old branch before another final answer without redoing work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'steered-scope-'));
  await writeFile(join(root, 'evidence.txt'), 'Already available');
  let count = 0,
    release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const text = '改为核对现有报告，不再需要生成表格。';
  const f = await setup({
    complete: async (req) => {
      count++;
      const call = (name: string, args: object) =>
        result('', [{ id: 'scope-' + count, name, arguments: args }]);
      if (count === 1)
        return call('create_plan', {
          revision: 0,
          tasks: [{ id: 'old', title: 'Make a spreadsheet', acceptance: 'Supply the sheet' }],
        });
      if (count === 2) {
        await gate;
        return result('Obsolete draft.');
      }
      if (count === 3)
        return call('extend_plan', {
          revision: 1,
          tasks: [{ id: 'current', title: 'Check report', acceptance: 'Inspect evidence.txt' }],
        });
      if (count === 4) return call('read_file', { path: 'evidence.txt' });
      if (count === 5) {
        const read = f.store
          .events('chat')
          .find((e) => e.type === 'tool.completed' && e.data.name === 'read_file')!;
        return call('update_task', {
          revision: 2,
          id: 'current',
          status: 'done',
          evidence: [read.id],
        });
      }
      if (count === 6) return result('Premature draft');
      if (count === 7) {
        const hint = req.messages.findLast((m) => m.content.includes('[Host scope review'));
        assert.ok(hint?.content.includes('"prior":[{"id":"old"'));
        const event = f.store
          .events('chat')
          .find((e) => e.type === 'user.message' && e.data.steering)!;
        return call('extend_plan', {
          revision: 3,
          tasks: [],
          supersede: {
            taskIds: ['old'],
            replacementIds: ['current'],
            userEventId: event.id,
            quote: text,
            reason: 'User switched to checking existing results.',
          },
        });
      }
      return result('Checked the existing report.');
    },
  });
  try {
    f.store.put('project', { id: 'p', folders: [root] });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'auto',
      continuousReview: true,
    });
    const run = f.runtime.start('chat', 'Create the spreadsheet', 12);
    await until(() => count === 2);
    f.runtime.steer('chat', text);
    release();
    await until(() =>
      ['failed', 'interrupted', 'completed'].includes(f.store.runHeader(run.id).status),
    );
    const events = f.store.events('chat');
    const completed = events.filter((e) => e.type === 'tool.completed');
    assert.equal(
      f.store.runHeader(run.id).status,
      'completed',
      JSON.stringify(
        completed.map((e) => [
          e.data.name,
          e.data.outcome?.code,
          String(e.data.output).slice(0, 150),
        ]),
      ),
    );
    assert.equal(count, 8);
    assert.equal(completed.filter((e) => e.data.name === 'read_file').length, 1);
    assert.equal(f.store.get<any>('task-board', run.id).superseded[0].task.id, 'old');
    assert.deepEqual(
      events.filter((e) => e.type === 'assistant.message' && e.data.final).map((e) => e.data.text),
      ['Checked the existing report.'],
    );
  } finally {
    release();
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('continuous board resumes in place after ordinary repairs stall and verifies existing work before delivery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-board-'));
  await writeFile(join(root, 'draft.txt'), 'existing artifact');
  let resumed = 0;
  const f = await setup({
    complete: async (req) => {
      const advice = req.messages.findLast((m) =>
        m.content.includes('[Host automatic plan continuation'),
      );
      if (!advice && !resumed) return result('Stopping at a partial draft.');
      const call = (name: string, args: object) =>
        result('', [{ id: 'resume-' + resumed, name, arguments: args }]);
      resumed++;
      if (resumed === 1) {
        assert.match(advice!.content, /"focus":"artifact"/);
        assert.match(advice!.content, /"path":"draft.txt","observed":true/);
        return call('read_file', { path: 'draft.txt' });
      }
      if (resumed === 2 || resumed === 4) {
        const read = f.store.events('chat').findLast((e) => e.type === 'tool.completed')!;
        const board = f.store.get<any>('task-board', read.runId!);
        return call('update_task', {
          id: resumed === 2 ? 'artifact' : 'finish',
          revision: board.revision,
          status: 'done',
          evidence: [read.id],
        });
      }
      if (resumed === 3) return call('read_clock', {});
      return result('Artifacts checked and the remaining task finished.');
    },
  });
  try {
    f.store.put('project', { id: 'p', folders: [root] });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
      projectId: 'p',
    });
    const run = f.runtime.start('chat', 'Check the existing artifact then report the clock.', 13);
    const task = {
      owner: null,
      status: 'pending',
      note: '',
      acceptance: 'Read the file',
      evidence: [],
      dependsOn: [],
    };
    f.store.put('task-board', {
      id: run.id,
      revision: 1,
      tasks: [
        { ...task, id: 'artifact', title: 'Check draft', artifacts: ['draft.txt'] },
        {
          ...task,
          id: 'finish',
          title: 'Read clock',
          acceptance: 'Record the time',
          dependsOn: ['artifact'],
        },
      ],
    });
    await until(() => !f.runtime.active('chat'));
    const completed = f.store.runHeader(run.id);
    assert.equal(completed.status, 'completed', completed.error ?? undefined);
    assert.equal(f.store.runMetadata('chat').length, 1);
    const events = f.store.events('chat');
    assert.equal(events.filter((e) => e.type === 'user.message').length, 1);
    assert.equal(events.filter((e) => e.type === 'assistant.message' && e.data.final).length, 1);
    assert.equal(
      events.filter((e) => e.type === 'assistant.message' && e.data.incomplete).length,
      0,
    );
    assert.deepEqual(
      events
        .filter((e) => e.type === 'plan.autocontinue')
        .map((e) => [e.data.taskId, e.data.remaining, e.data.observed]),
      [['artifact', 2, 1]],
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'tool.started').map((e) => e.data.name),
      ['read_file', 'update_task', 'read_clock', 'update_task'],
    );
    assert.equal(f.store.get<any>('task-board', run.id).tasks[0].verification.status, 'checked');
    assert.equal(await readFile(join(root, 'draft.txt'), 'utf8'), 'existing artifact');
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('continuous board stops without inventing progress and respects explicit model step caps', async () => {
  for (const cap of [2, 15]) {
    const f = await setup({ complete: async () => result('Premature answer.') });
    try {
      f.store.put('conversation', {
        ...f.store.get<any>('conversation', 'chat'),
        permission: 'auto',
        continuousReview: true,
      });
      const run = f.runtime.start('chat', 'Finish the plan.', cap);
      f.store.put('task-board', {
        id: run.id,
        revision: 1,
        tasks: [
          {
            id: 'step',
            title: 'Check',
            acceptance: 'Read files',
            owner: null,
            status: 'pending',
            evidence: [],
            dependsOn: [],
          },
        ],
      });
      await until(() => !f.runtime.active('chat'));
      const stopped = f.store.runHeader(run.id);
      assert.equal(stopped.status, 'interrupted');
      assert.equal(stopped.termination?.code, 'PLAN_INCOMPLETE');
      assert.ok(stopped.modelCalls <= Math.min(6, cap));
      assert.equal(f.store.eventsForRun(run.id, ['plan.autocontinue']).length, cap === 2 ? 0 : 1);
      assert.equal(f.store.runMetadata('chat').length, 1);
    } finally {
      await f.runtime.shutdown();
      f.store.close();
    }
  }
});

test('continuous board exits a repeated read loop once with matching observations and no replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'board-read-'));
  await writeFile(join(root, 'result.txt'), 'ready');
  let calls = 0,
    recovered = false;
  const f = await setup({
    complete: async (req) => {
      calls++;
      if (recovered) return result('Verified.');
      const hint = req.messages.findLast((m) =>
        m.content.includes('[Host automatic plan continuation'),
      );
      if (!hint && calls < 14)
        return result('', [
          { id: 'read-' + calls, name: 'read_file', arguments: { path: 'result.txt' } },
        ]);
      assert.match(hint?.content ?? '', /Stop the repeated read loop/);
      const e = f.store.events('chat').findLast((e) => e.type === 'tool.completed')!;
      assert.ok(hint!.content.includes('"readEvent":' + e.id));
      recovered = true;
      return result('', [
        {
          id: 'commit',
          name: 'update_task',
          arguments: { id: 'check', revision: 1, status: 'done', evidence: [e.id] },
        },
      ]);
    },
  });
  try {
    f.store.put('project', { id: 'p', folders: [root] });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
      projectId: 'p',
    });
    const run = f.runtime.start('chat', 'Check existing result.txt.', 16);
    f.store.put('task-board', {
      id: run.id,
      revision: 1,
      tasks: [
        {
          id: 'check',
          title: 'Observe',
          acceptance: 'Read the result',
          artifacts: ['result.txt'],
          owner: null,
          status: 'pending',
          evidence: [],
          dependsOn: [],
        },
      ],
    });
    await until(() => !f.runtime.active('chat'));
    const stopped = f.store.runHeader(run.id);
    assert.equal(stopped.status, 'completed', stopped.error ?? undefined);
    const [continuation] = f.store.eventsForRun(run.id, ['plan.autocontinue']);
    assert.deepEqual(continuation.data.repeatedReads, ['read_file']);
    assert.deepEqual(
      f.store
        .events('chat')
        .filter((e) => e.id > continuation.id && e.type === 'tool.started')
        .map((e) => e.data.name),
      ['update_task'],
    );
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('named cancellation is reconciled before the next model call, leaving unrelated work live', async () => {
  let calls = 0,
    release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const f = await setup({
    complete: async (req) => {
      calls++;
      const call = (name: string, args: object) =>
        result('', [{ id: 'cancel-' + calls, name, arguments: args }]);
      if (calls === 1)
        return call('create_plan', {
          revision: 0,
          tasks: [
            { id: 'export', title: '导出 PDF', acceptance: 'PDF file' },
            { id: 'time', title: '核对时间', acceptance: 'Read the clock' },
          ],
        });
      if (calls === 2) {
        await wait;
        return result('Old draft');
      }
      if (calls === 3) {
        assert.ok(req.messages.some((m) => m.content.includes('"cancelled":["export"]')));
        return call('read_clock', {});
      }
      if (calls === 4) {
        const e = f.store.events('chat').findLast((e) => e.type === 'tool.completed')!;
        return call('update_task', { revision: 2, id: 'time', status: 'done', evidence: [e.id] });
      }
      return result('PDF export cancelled, time checked.');
    },
  });
  try {
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
    });
    const run = f.runtime.start('chat', '导出 PDF，再核对时间。', 8);
    await until(() => calls === 2);
    f.runtime.steer('chat', '取消导出 PDF，其他任务继续');
    release();
    await until(() => !f.runtime.active('chat'));
    const final = f.store.runHeader(run.id);
    assert.equal(final.status, 'completed', final.error ?? undefined);
    const b = f.store.get<any>('task-board', run.id);
    assert.deepEqual(
      b.tasks.map((t: any) => t.id),
      ['time'],
    );
    assert.deepEqual(b.superseded[0].replacementIds, []);
    assert.equal(b.superseded[0].task.status, 'pending');
    assert.equal(calls, 5);
  } finally {
    release();
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('unfinished plan keeps its board and stops repeated unchanged completion checks', async () => {
  const f = await setup({ complete: async () => result('Stage result; more remains.') });
  try {
    const run = f.runtime.start('chat', 'Work in phases');
    f.store.put('task-board', {
      id: run.id,
      revision: 3,
      tasks: [
        {
          id: 'phase',
          title: 'Read source',
          status: 'running',
          acceptance: 'inspect',
          dependsOn: [],
          owner: run.id,
          evidence: [],
          note: 'Halfway',
        },
      ],
    });
    await until(() => f.store.get<any>('run', run.id).status === 'interrupted');
    const stopped = f.store.get<any>('run', run.id);
    assert.equal(stopped.termination.code, 'PLAN_INCOMPLETE');
    assert.equal(stopped.modelCalls, 2);
    assert.match(stopped.error, /计划已暂停/);
    assert.doesNotMatch(stopped.error, /Declared plan/);
    const draft = f.store.eventsForRun(run.id, ['assistant.message']).at(-1)!;
    assert.equal(draft.data.incomplete, true);
    assert.equal(draft.data.final, false);
    assert.equal(f.store.get<any>('task-board', run.id).tasks[0].status, 'running');
    const { scheduledPlanContext } = await import('../server/services/scheduled-work.js');
    const job = { conversationId: 'chat', planSourceRunId: run.id } as any;
    assert.match(scheduledPlanContext(f.store, job, 'chat'), /Halfway/);
    assert.equal(scheduledPlanContext(f.store, job, 'other'), '');
    assert.equal(scheduledPlanContext(f.store, { ...job, conversationId: 'other' }, 'other'), '');
    assert.equal(scheduledPlanContext(f.store, { ...job, destination: 'new-chat' }, 'chat'), '');
    assert.equal(scheduledPlanContext(f.store, { ...job, planSourceRunId: undefined }, 'chat'), '');
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('continuous plan repairs a premature handoff after a tool never started, without replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stage-read-'));
  await writeFile(join(root, 'input.txt'), 'Source already available.');
  let steps = 0,
    reviews = 0;
  const f = await setup({
    complete: async (req) => {
      if (req.messages[0]?.content.includes('independent action authorization assessor')) {
        reviews++;
        return result(
          JSON.stringify({
            risk: 'low',
            authorization: 'explicit',
            evidence: [0],
            bounded: true,
            effectsKnown: false,
            sensitiveData: false,
            securityChange: false,
            reason: 'Inspect current scope first.',
            remediation: {
              kind: 'inspect',
              instruction: 'Inspect the existing input and scope first.',
            },
          }),
        );
      }
      steps++;
      if (steps === 1)
        return result('', [
          {
            id: 'proposal',
            name: 'write_file',
            arguments: { path: 'extra.txt', content: 'Optional' },
          },
        ]);
      if (steps === 2) {
        assert.ok(
          req.messages.some(
            (m) => m.contextKind === 'plan-focus' && m.content.includes('"needsEvidence":true'),
          ),
        );
        return result('I will stop for now.');
      }
      if (steps === 3) return result('Here is an interim summary.');
      if (steps === 4) {
        assert.ok(
          req.messages.some(
            (m) =>
              m.content.includes('One final recovery') && m.content.includes('"next":"source"'),
          ),
        );
        return result('', [{ id: 'read', name: 'read_file', arguments: { path: 'input.txt' } }]);
      }
      if (steps === 5) {
        const read = f.store
          .events('chat')
          .find((e) => e.type === 'tool.completed' && e.data.name === 'read_file')!;
        return result('', [
          {
            id: 'done',
            name: 'update_task',
            arguments: { id: 'source', status: 'done', revision: 1, evidence: [read.id] },
          },
        ]);
      }
      return result('Source read. Optional file was not created.');
    },
  });
  try {
    f.store.put('project', { id: 'p', folders: [root] });
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      projectId: 'p',
      permission: 'auto',
      continuousReview: true,
    });
    const run = f.runtime.start(
      'chat',
      'Read input.txt. You may also create extra.txt if needed.',
      9,
    );
    f.store.put('task-board', {
      id: run.id,
      revision: 1,
      tasks: [
        {
          id: 'source',
          title: 'Inspect the source',
          status: 'pending',
          owner: null,
          dependsOn: [],
          evidence: [],
          artifacts: ['input.txt'],
          note: '',
          acceptance: 'Read the source file.',
        },
      ],
    });
    await until(() =>
      ['completed', 'interrupted', 'failed', 'waiting_approval'].includes(
        f.store.runHeader(run.id).status,
      ),
    );
    assert.equal(
      f.store.runHeader(run.id).status,
      'completed',
      f.store.runHeader(run.id).error ?? undefined,
    );
    assert.equal(steps, 6);
    assert.equal(reviews, 1);
    assert.deepEqual(
      f.store.eventsForRun(run.id, ['tool.started']).map((e) => e.data.name),
      ['write_file', 'read_file', 'update_task'],
    );
    assert.equal(f.store.eventsForRun(run.id, ['input.deferred']).length, 0);
    assert.equal(f.store.eventsForRun(run.id, ['unattended.observed']).length, 1);
    assert.equal(
      f.store
        .eventsForRun(run.id, ['cognitive.intervention'])
        .filter((e) => e.data.reason === 'CONTINUOUS_ACTION_REPAIR').length,
      1,
    );
    await assert.rejects(readFile(join(root, 'extra.txt')), { code: 'ENOENT' });
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('resume keeps reported work, verifies the existing file and finishes its dependent step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'resume-plan-'));
  await writeFile(join(root, 'report.txt'), 'already produced');
  let step = 0;
  const f = await setup({
    complete: async (req) => {
      step++;
      if (step <= 2) return result('An artifact needs a check.');
      const call = (name: string, args: object) =>
        result('', [{ id: 's' + step, name, arguments: args }]);
      if (step === 3) {
        assert.ok(
          req.messages.some(
            (m) =>
              m.content.includes('[Host plan continuation') &&
              m.content.includes('"next":"report"'),
          ),
        );
        return result('A command passed. We can stop here.');
      }
      if (step === 4) {
        assert.ok(
          req.messages.some((m) => m.content.includes('Use read_file for each missing artifact')),
        );
        return call('read_file', { path: 'report.txt' });
      }
      if (step === 5) {
        const read = f.store
          .events('chat')
          .find((e) => e.type === 'tool.completed' && e.data.name === 'read_file')!;
        return call('update_task', {
          id: 'report',
          status: 'done',
          revision: 3,
          evidence: [read.id],
        });
      }
      if (step === 6) return result('Report is ready.');
      if (step === 7) return call('read_clock', {});
      if (step === 8) {
        const clock = f.store
          .events('chat')
          .find((e) => e.type === 'tool.completed' && e.data.name === 'read_clock')!;
        return call('update_task', {
          id: 'clock',
          status: 'done',
          revision: 5,
          evidence: [clock.id],
        });
      }
      return result('Existing report checked and current time observed.');
    },
  });
  try {
    f.store.put('project', { id: 'p', folders: [root] });
    f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
    const original = f.runtime.start('chat', 'Check the report and then the time.', 12);
    f.store.put('task-board', {
      id: original.id,
      revision: 2,
      tasks: [
        {
          id: 'report',
          title: 'Report',
          acceptance: 'Read the report',
          dependsOn: [],
          status: 'done',
          artifacts: ['report.txt'],
          owner: original.id,
          evidence: [999],
          note: 'Prepared',
        },
        {
          id: 'clock',
          title: 'Time',
          acceptance: 'Check time',
          dependsOn: ['report'],
          status: 'pending',
          owner: null,
          evidence: [],
          note: '',
        },
      ],
    });
    await until(() => !f.runtime.active('chat'));
    assert.equal(f.store.runHeader(original.id).status, 'interrupted');
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
    });
    const r = f.runtime.submitMessage(
      'chat',
      'Continue the unfinished task. Inspect existing results first. Do not replay completed or unknown side effects.',
      { origin: 'resume', attachmentIds: [], maxSteps: 12 },
    );
    await until(() => !f.runtime.active('chat'));
    const run = f.store.runHeader(r.runId);
    assert.equal(run.status, 'completed', String(run.error));
    const board = f.store.get<any>('task-board', r.runId);
    assert.equal(board.tasks[0].verification.status, 'checked');
    assert.equal(board.tasks[1].status, 'done');
    assert.deepEqual(f.store.get<any>('task-board', original.id).tasks[0].evidence, [999]);
    assert.deepEqual(
      f.store.eventsForRun(r.runId, ['tool.completed']).map((e) => e.data.name),
      ['read_file', 'update_task', 'read_clock', 'update_task'],
    );
    assert.equal(step, 9);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('a named board request crosses boardless turns, exposes the plan to tools and gates premature completion', async () => {
  let inspecting = false;
  let seen: any;
  const f = await setup({
    complete: async (req) => {
      if (!inspecting) return result('Acknowledged.');
      const observed = req.messages.find((m) => m.callId === 'inspect-history');
      if (!observed)
        return result('', [{ id: 'inspect-history', name: 'inspect_plan', arguments: {} }]);
      seen = JSON.parse(observed.content);
      return result('The board is empty. All work is finished.');
    },
  });
  try {
    const first = f.runtime.start('chat', 'Prepare and verify the deliverables', 3);
    f.store.put('task-board', {
      id: first.id,
      revision: 4,
      tasks: Array.from({ length: 7 }, (_, i) => ({
        id: 'part-' + i,
        title: 'Part ' + i,
        acceptance: 'Check original output',
        dependsOn: i ? ['part-0'] : [],
        owner: null,
        status: 'pending',
        note: '',
        evidence: [],
      })),
    });
    await until(() => !f.runtime.active('chat'));
    assert.equal(f.store.runHeader(first.id).status, 'interrupted');
    for (let i = 0; i < 2; i++) {
      const other = f.runtime.start('chat', 'What happened in the last batch?');
      await until(() => !f.runtime.active('chat'));
      assert.equal(f.store.maybe('task-board', other.id), undefined);
    }
    inspecting = true;
    const receipt = f.runtime.submitMessage('chat', '继续完成任务板上未完成的所有任务', {
      origin: 'user',
      maxSteps: 7,
    });
    await until(() => !f.runtime.active('chat'));
    const run = f.store.runHeader(receipt.runId);
    assert.equal(seen?.board?.id, run.id);
    assert.equal(seen.board.revision, 5);
    assert.equal(seen.board.tasks.length, 7);
    assert.equal(seen.history, undefined);
    assert.equal(seen.ready[0].id, 'part-0');
    assert.equal(f.store.get<any>('board-continuation', run.id).sourceRunId, first.id);
    assert.equal(f.store.get<any>('task-board', first.id).revision, 4);
    assert.equal(run.status, 'interrupted');
    assert.equal(run.termination?.code, 'PLAN_INCOMPLETE');
    assert.equal(f.store.unknownEffects('chat').length, 0);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('execution request that only receives repeated proposals pauses without false success', async () => {
  const f = await setup({
    complete: async () => result('不能在本轮完成所有接口。建议下一步先选一个批次。'),
  });
  try {
    f.store.put('project', { id: 'p', folders: [f.dir] });
    f.store.put('conversation', { ...f.store.get<any>('conversation', 'chat'), projectId: 'p' });
    const run = f.runtime.start('chat', '继续推进，把所有接口逐项补齐并测试');
    await until(() => !f.runtime.active('chat'));
    const stopped = f.store.runHeader(run.id);
    assert.equal(stopped.status, 'interrupted');
    assert.equal(stopped.modelCalls, 2);
    assert.equal(stopped.termination?.code, 'STAGNATION');
    assert.equal(
      f.store.eventsForRun(run.id, ['assistant.message']).some((e) => e.data.final),
      false,
    );
    const question = f.runtime.start('chat', '现在所有接口都可用吗？');
    await until(() => !f.runtime.active('chat'));
    assert.equal(f.store.runHeader(question.id).status, 'completed');
    assert.equal(f.store.runHeader(question.id).modelCalls, 1);
    const limited = f.runtime.start('chat', '继续推进，把所有接口逐项补齐并测试', 1);
    await until(() => !f.runtime.active('chat'));
    assert.equal(f.store.runHeader(limited.id).status, 'interrupted');
    assert.equal(f.store.runHeader(limited.id).modelCalls, 1);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('explicit historical plan selection checks both revisions and starts one scoped continuation', async () => {
  const f = await setup({ complete: async () => result('Waiting for a missing dependency.') });
  const { app } = await createApp({ directory: f.dir, runtime: f.runtime });
  try {
    const boot = await app.inject({ url: '/api/bootstrap', headers: { host: '127.0.0.1:8810' } });
    const headers = {
      host: '127.0.0.1:8810',
      cookie: String(boot.headers['set-cookie']).split(';')[0],
      'x-csrf-token': boot.json().csrf,
    };
    const prior = f.runtime.start('chat', 'Prepare an export', 3);
    f.store.put('task-board', {
      id: prior.id,
      revision: 3,
      tasks: [
        {
          id: 'export',
          title: 'Export',
          acceptance: 'Check rows',
          status: 'blocked',
          dependsOn: [],
          note: 'Input missing',
          evidence: [],
          owner: prior.id,
        },
      ],
    });
    await until(() => !f.runtime.active('chat'));
    const question = f.runtime.start('chat', 'What happened?');
    await until(() => !f.runtime.active('chat'));
    const view = async () =>
      (await app.inject({ url: '/api/conversations/chat?limit=5', headers })).json();
    assert.equal((await view()).previousTaskBoards[0].canContinue, true);
    const select = (revision: number, latestRunId = question.id) =>
      app.inject({
        method: 'POST',
        url: '/api/conversations/chat/continue-board',
        headers,
        payload: { runId: prior.id, revision, latestRunId },
      });
    assert.equal((await select(2)).statusCode, 409);
    assert.equal((await select(3, prior.id)).statusCode, 409);
    assert.equal(f.store.runMetadata('chat').length, 2);
    const response = await select(3);
    assert.equal(response.statusCode, 200, response.body);
    await until(() => !f.runtime.active('chat'));
    const fresh = await view();
    assert.equal(fresh.taskBoard.id, response.json().runId);
    assert.equal(fresh.taskBoard.continuation.sourceRunId, prior.id);
    assert.equal(fresh.taskBoard.tasks[0].status, 'blocked');
    assert.deepEqual(fresh.previousTaskBoards, []);
    assert.equal((await select(3)).statusCode, 409);
    assert.equal(f.store.runMetadata('chat').length, 3);
  } finally {
    await app.close();
  }
});

function recoverySetup(f: Awaited<ReturnType<typeof setup>>, continuous = true) {
  f.config.save({
    ...f.config.get(),
    recoveryPlugin: {
      mode: 'all',
      retryMax: 3,
      continueMax: 1,
      windowMinutes: 15,
      resumeOnRestart: true,
    },
  });
  if (continuous)
    f.store.put('conversation', {
      ...f.store.get<any>('conversation', 'chat'),
      permission: 'auto',
      continuousReview: true,
    });
}
const pluginDelay = () =>
  Object.assign(new AppError('MODEL_HTTP_429', 'rate limit'), { retryAfterMs: 180000 });

test('plugin handles empty replies after protocol repair, wakes on steering and never replays tools', async () => {
  let calls = 0;
  const f = await setup({
    complete: async (r) => {
      if (++calls === 1)
        return result('', [{ id: 'inspect', name: 'list_files', arguments: { path: '.' } }]);
      if (calls <= 4) throw new AppError('EMPTY_RESPONSE', 'empty');
      assert.ok(r.messages.some((x) => x.content.includes('fresh requirement')));
      return result('done');
    },
  });
  try {
    recoverySetup(f, false);
    const run = f.runtime.start('chat', 'Inspect');
    await until(
      () =>
        f.store.eventsForRun(run.id, ['model.reconnecting']).length > 0 ||
        !f.runtime.active('chat'),
    );
    const event = f.store.eventsForRun(run.id, ['model.reconnecting'])[0];
    assert.equal(event?.data.recoveryKind, 'empty');
    assert.equal(event.data.plugin, true);
    f.runtime.steer('chat', 'fresh requirement');
    await until(() => !f.runtime.active('chat'));
    assert.equal(f.store.runHeader(run.id).status, 'completed');
    assert.equal(f.store.eventsForRun(run.id, ['tool.started']).length, 1);
    assert.equal(calls, 5);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('plugin waits are cancellable and reject changed policy, expired time, unknown outcomes and pending decisions', async () => {
  const f = await setup({
    complete: async () => {
      throw pluginDelay();
    },
  });
  try {
    recoverySetup(f);
    const r = f.runtime.start('chat', 'Inspect');
    const ticket = () => restartTicket(f.store, f.config, f.store.runHeader(r.id));
    await until(() => !!f.store.maybe('model-retry-wait', r.id) || !f.runtime.active('chat'));
    assert.ok(ticket());
    assert.equal(
      restartTicket(f.store, f.config, f.store.runHeader(r.id), Date.now() + 1000000),
      undefined,
    );
    const c = f.store.get<any>('conversation', 'chat');
    f.store.put('conversation', { ...c, permission: 'ask' });
    assert.equal(ticket(), undefined);
    f.store.put('conversation', c);
    const action = f.store.beginEffect(r.id, 'test', {});
    assert.equal(ticket(), undefined);
    f.store.endEffect(action, 'checked');
    f.store.put('input', {
      id: 'approval',
      conversationId: 'chat',
      runId: r.id,
      status: 'pending',
      kind: 'approval',
    });
    assert.equal(ticket(), undefined);
    f.store.remove('input', 'approval');
    assert.ok(ticket());
    f.runtime.stop(r.id);
    await until(() => !f.runtime.active('chat'));
    assert.equal(f.store.runHeader(r.id).termination?.code, 'CANCELLED');
    assert.equal(f.store.maybe('model-retry-wait', r.id), undefined);
    assert.deepEqual(recoverModelWaits(f.store, f.config), []);
  } finally {
    await f.runtime.shutdown();
    f.store.close();
  }
});

test('only the saved local continuous model wait survives restart with the same id and budget', async () => {
  let calls = 0;
  const provider = {
    complete: async () => {
      calls++;
      if (calls === 1)
        return result('', [{ id: 'first', name: 'list_files', arguments: { path: '.' } }]);
      if (calls === 2) throw pluginDelay();
      return result('done');
    },
  };
  const f = await setup(provider);
  recoverySetup(f);
  f.config.save({ ...f.config.get(), taskBudget: { maxRequests: 4 } });
  const r = f.runtime.start('chat', 'Inspect', 3);
  await until(() => !!f.store.maybe('model-retry-wait', r.id) || !f.runtime.active('chat'));
  await f.runtime.shutdown();
  f.store.close();
  const store = new Store(join(f.dir, 'db.sqlite'));
  const runtime = new Runtime(store, f.config, f.dir, () => provider);
  try {
    assert.equal(store.runHeader(r.id).status, 'running');
    // Advance just the fixture's cooldown. The task budget remains the original one.
    const ticket = store.get<any>('model-retry-wait', r.id);
    assert.equal(ticket.steps, 2);
    store.put('model-retry-wait', {
      ...ticket,
      plan: { ...ticket.plan, notBefore: Date.now() - 2, retryAt: Date.now() - 1 },
    });
    const keys = recoverModelWaits(store, f.config);
    assert.deepEqual(keys, [r.id]);
    runtime.restoreModelWaits(keys);
    runtime.restoreModelWaits(keys);
    await until(() => !runtime.active('chat'));
    assert.equal(store.runHeader(r.id).status, 'completed');
    assert.equal(calls, 3);
    assert.equal(store.runMetadata('chat').length, 1);
    assert.equal(store.eventsForRun(r.id, ['tool.started']).length, 1);
    assert.equal(
      store.eventsForRun(r.id, ['model.reconnecting']).filter((x) => x.data.resumed).length,
      1,
    );
    assert.equal(store.get<any>('task-budget', r.id).requests, 3);
    assert.equal(store.maybe('model-retry-wait', r.id), undefined);
  } finally {
    await runtime.shutdown();
    store.close();
  }
});
