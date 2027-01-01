import { goalProgress, goalContinuation } from '../server/services/personal-goal-progress.js';
import Fastify from 'fastify';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalAgent } from '../server/services/personal-agent.js';
import { AppError } from '../server/foundation/errors.js';
import { DeviceCommands } from '../server/services/device-commands.js';
import { Store } from '../server/storage/store.js';
import { createPersonalGateway, personalAgentRoutes } from '../server/http/personal-agent.js';
import { ScheduledWorkService } from '../server/services/scheduled-work.js';
function fixture(t: any) {
  const directory = mkdtempSync(join(tmpdir(), 'personal-agent-')),
    store = new Store(join(directory, 'db'));
  t.after(() => {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  });
  store.put('conversation', {
    id: 'c',
    title: 'Primary',
    projectId: null,
    profileId: 'p',
    permission: 'ask',
    parentId: null,
  });
  const calls: any[] = [];
  const runtime: any = {
    store,
    config: {
      profile: () => ({ id: 'p', baseUrl: 'https://model.test', efforts: ['auto', 'high'] }),
      get: () => ({
        defaultProfileId: 'p',
        profiles: [{ id: 'p', name: 'Model', model: 'fixture', baseUrl: 'https://model.test' }],
      }),
    },
    active: () => false,
    start: (conversationId: string, text: string, _steps: number, options: any) => {
      calls.push({ text, ...options });
      store.put('run', { id: options.runId, conversationId, status: 'running' });
    },
    stop: () => {},
  };
  const service = new PersonalAgent(store, runtime);
  service.configure('Dot', 'c');
  const pair = (scopes = ['read', 'message', 'device-control', 'goals']) =>
    service.pair(service.invite('Phone', scopes).code);
  return { store, service, runtime, calls, pair };
}
test('compact mobile history keeps pending decisions accessible beside multi-MiB Unicode messages', async (t) => {
  const f = fixture(t),
    g = createPersonalGateway(f.service);
  t.after(() => g.close());
  const headers = { authorization: 'Bearer ' + f.pair(['read', 'approve']).token };
  const readOnly = { authorization: 'Bearer ' + f.pair(['read']).token };
  const get = (url: string, h = headers) => g.inject({ url, headers: h });
  const old = f.store.event('c', null, 'user.message', { text: 'head' });
  for (let i = 0; i < 23; i++) f.store.event('c', null, 'assistant.message', { text: String(i) });
  const huge = '中'.repeat(8191) + '🐦' + '后'.repeat(800000);
  const last = f.store.event('c', null, 'assistant.message', { text: huge });
  const foreign = f.store.event('elsewhere', null, 'assistant.message', { text: 'private' });
  f.store.put('input', {
    id: 'ask',
    status: 'pending',
    conversationId: 'c',
    kind: 'approval',
    payload: { command: 'preview only on demand' },
  });
  const state = await get('/v1/state?compact=1');
  assert.equal(state.statusCode, 200);
  assert.ok(state.rawPayload.length < 65536);
  assert.equal(state.body.includes('preview only on demand'), false);
  const value = state.json();
  assert.equal(value.events.length, 24);
  assert.equal(value.events.at(-1).data.truncated, true);
  assert.deepEqual(value.inputs, [{ id: 'ask', kind: 'approval' }]);
  assert.equal(
    (await get('/v1/pending?id=ask')).json().inputs[0].payload.command,
    'preview only on demand',
  );
  assert.equal((await get('/v1/pending?id=ask', readOnly)).statusCode, 403);
  assert.equal((await get('/v1/state?compact=1&known=' + last.id)).json().unchanged, true);
  assert.deepEqual((await get('/v1/state?compact=1', readOnly)).json().inputs, []);
  assert.deepEqual(
    (await get('/v1/history?before=' + value.before)).json().events.map((e: any) => e.id),
    [old.id],
  );
  const first = (await get('/v1/history/text?id=' + last.id)).json();
  assert.equal(first.next, 8192);
  assert.equal(first.text, '中'.repeat(8191) + '🐦');
  assert.equal(
    (await get('/v1/history/text?offset=8192&id=' + last.id)).json().text,
    '后'.repeat(8192),
  );
  assert.equal((await get('/v1/history/text?id=' + foreign.id)).statusCode, 404);
  assert.equal(
    (await g.inject({ method: 'POST', url: '/v1/deferred', headers, payload: {} })).statusCode,
    403,
  );
  assert.equal(f.calls.length, 0);
});
test('mobile progress distinguishes historical board from latest root and fails closed on oversized details', async (t) => {
  const f = fixture(t),
    g = createPersonalGateway(f.service);
  t.after(() => g.close());
  const headers = { authorization: 'Bearer ' + f.pair(['read', 'approve']).token };
  for (const [i, id] of ['old', 'current'].entries())
    f.store.put('run', { id, conversationId: 'c', status: 'completed', createdAt: i + 1 });
  f.store.put('task-board', {
    id: 'old',
    revision: 4,
    tasks: [
      { id: 'inspect', title: 'Inspect', status: 'pending', dependsOn: [] },
      {
        id: 'confirm',
        title: 'Confirm',
        status: 'done',
        dependsOn: ['inspect'],
        verification: { status: 'stale' },
      },
    ],
  });
  f.store.put('run', {
    id: 'child',
    conversationId: 'c',
    status: 'completed',
    createdAt: 3,
    parentRunId: 'current',
  });
  f.store.put('task-board', {
    id: 'child',
    revision: 2,
    tasks: [{ title: 'Child', status: 'pending' }],
  });
  const view = (await g.inject({ url: '/v1/progress', headers })).json();
  assert.equal(view.historical, true);
  assert.equal(view.source, 'old');
  assert.equal(view.runId, 'current');
  assert.equal(view.tasks[0].title, 'Inspect');
  assert.equal(view.tasks[1].recheck, true);
  assert.equal(view.tasks[1].checked, false);
  f.store.put('input', {
    id: 'heavy',
    status: 'pending',
    conversationId: 'c',
    kind: 'approval',
    payload: { command: '中'.repeat(600000) },
  });
  assert.equal((await g.inject({ url: '/v1/pending?id=heavy', headers })).statusCode, 413);
  assert.equal(f.calls.length, 0);
});
test('workspace conversations require a separate grant and preserve project boundaries', (t) => {
  const f = fixture(t),
    limited = f.service.authenticate(f.pair(['read', 'message']).token);
  f.store.put('conversation', {
    id: 'other',
    title: 'Other chat',
    projectId: null,
    profileId: 'p',
  });
  assert.throws(() => f.service.conversation(limited, 'other'));
  assert.equal(f.service.conversations(limited).length, 1);
  const full = f.service.authenticate(f.pair(['read', 'message', 'workspace']).token);
  assert.equal(f.service.conversations(full).length, 2);
  f.store.put('conversation', { id: 'external', remoteChatOnly: true, title: 'External' });
  assert.throws(() => f.service.conversation(full, 'external'));
  assert.equal(f.service.conversations(full).length, 2);
  f.store.put('project', { id: 'project', name: 'Project' });
  const created = f.service.createConversation(full, 'project');
  assert.equal(created.projectId, 'project');
  assert.equal(created.permission, 'ask');
  assert.equal(created.includeUserMemory, false);
  f.store.put('conversation', { ...created, archived: true });
  assert.throws(() => f.service.conversation(full, created.id));
});
test('remote memory management checks the selected scope before calling existing memory APIs', async (t) => {
  const f = fixture(t),
    calls: any[] = [];
  const gateway = createPersonalGateway(f.service, undefined, async (...args) => {
    calls.push(args);
    return { ok: true };
  });
  t.after(() => gateway.close());
  f.store.put('project', { id: 'p1', name: 'Project' });
  f.store.put('conversation', { id: 'pc', projectId: 'p1', profileId: 'p', title: 'Project chat' });
  f.store.put('memory', { id: 'private', scope: 'project:p1', content: 'Project-only' });
  const paired = f.pair(['read', 'message', 'workspace']),
    headers = { authorization: 'Bearer ' + paired.token };
  const denied = await gateway.inject({
    method: 'POST',
    url: '/v1/memory',
    headers,
    payload: { action: 'forget', conversationId: 'c', id: 'private' },
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(calls.length, 0);
  const policy = await gateway.inject({
    method: 'POST',
    url: '/v1/memory',
    headers,
    payload: { action: 'policy', conversationId: 'pc', enabled: true },
  });
  assert.equal(policy.statusCode, 200);
  assert.deepEqual(calls[0], [
    'POST',
    '/api/memory-policy',
    { scope: 'project:p1', enabled: true, profileId: 'p' },
  ]);
  const updated = await gateway.inject({
    method: 'POST',
    url: '/v1/conversations/pc/update',
    headers,
    payload: { profileId: 'p' },
  });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual(calls[1], ['PATCH', '/api/conversations/pc', { profileId: 'p' }]);
  const limited = f.pair(['read', 'message']);
  assert.equal(
    (
      await gateway.inject({
        url: '/v1/memory',
        headers: { authorization: 'Bearer ' + limited.token },
      })
    ).statusCode,
    403,
  );
});
test('phone options reject unsupported effort and forward allowed reasoning and search policy', async (t) => {
  const f = fixture(t),
    calls: any[] = [];
  const gateway = createPersonalGateway(f.service, undefined, async (...args) => {
    calls.push(args);
    return { ok: true };
  });
  t.after(() => gateway.close());
  const headers = { authorization: 'Bearer ' + f.pair(['read', 'message']).token };
  const unavailable = await gateway.inject({
    method: 'POST',
    url: '/v1/conversations/c/update',
    headers,
    payload: { reasoning: 'max' },
  });
  assert.equal(unavailable.statusCode, 400);
  assert.equal(calls.length, 0);
  const accepted = await gateway.inject({
    method: 'POST',
    url: '/v1/conversations/c/update',
    headers,
    payload: { reasoning: 'high', webSearch: false },
  });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(calls[0], [
    'PATCH',
    '/api/conversations/c',
    { reasoning: 'high', webSearch: false },
  ]);
});

test('one-use pairing survives service reconstruction, tokens stay out of snapshots and revocation is immediate', (t) => {
  const f = fixture(t),
    invitation = f.service.invite('Phone', ['read']);
  const paired = f.service.pair(invitation.code);
  assert.throws(() => f.service.pair(invitation.code));
  const restored = new PersonalAgent(f.store, f.runtime);
  assert.equal(restored.authenticate(paired.token).id, paired.deviceId);
  assert.ok(!JSON.stringify(restored.snapshot()).includes(paired.token));
  assert.ok(!JSON.stringify(restored.snapshot()).includes('tokenHash'));
  restored.revoke(paired.deviceId);
  assert.throws(() => restored.authenticate(paired.token));
});
test('message replay across restarts dispatches once and refuses changed payload', (t) => {
  const f = fixture(t),
    p = f.pair(),
    d = f.service.authenticate(p.token),
    key = 'same-request';
  const first = f.service.message(d, key, 'do work');
  const restored = new PersonalAgent(f.store, f.runtime);
  assert.equal(restored.message(d, key, 'do work').runId, first.runId);
  assert.equal(f.calls.length, 1);
  assert.throws(() => restored.message(d, key, 'different work'));
  const reader = f.service.authenticate(f.pair(['read']).token);
  assert.throws(() => restored.message(reader, 'new', 'unauthorized'));
});
test('paired message lookup is read-only and device-scoped, with distinct rejection and uncertain outcomes', async (t) => {
  const f = fixture(t);
  const gateway = createPersonalGateway(f.service);
  t.after(() => gateway.close());
  const requestId = '00112233-4455-4677-8899-aabbccddeeff';
  const headers = { authorization: 'Bearer ' + f.pair().token };
  const lookup = (auth = headers) =>
    gateway.inject({ url: '/v1/message/' + requestId, headers: auth });
  const send = (text: string) =>
    gateway.inject({ method: 'POST', url: '/v1/message', headers, payload: { requestId, text } });
  assert.equal((await send('x'.repeat(10001))).json().code, 'INVALID_REQUEST');
  assert.deepEqual((await lookup()).json(), { status: 'missing' });
  const start = f.runtime.start;
  f.runtime.start = () => {
    throw new AppError('ATTACHMENT_SCOPE', 'Choose another file.');
  };
  assert.equal((await send('invalid attachment')).statusCode, 400);
  assert.deepEqual((await lookup()).json(), { status: 'missing' });
  f.runtime.start = (...args: unknown[]) => {
    start(...args);
    throw new AppError('STORE_ERROR', 'Late failure');
  };
  assert.equal((await send('x'.repeat(10000))).statusCode, 503);
  assert.deepEqual((await lookup()).json(), { status: 'needs_attention', runId: f.calls[0].runId });
  assert.deepEqual((await lookup({ authorization: 'Bearer ' + f.pair().token })).json(), {
    status: 'missing',
  });
  assert.equal(
    (await lookup({ authorization: 'Bearer ' + f.pair(['read']).token })).statusCode,
    403,
  );
  assert.equal((await send('x'.repeat(10000))).json().status, 'needs_attention');
  assert.equal(f.calls.length, 1);
});
test('a reserved but uncertain message never re-executes after failure', (t) => {
  const f = fixture(t),
    d = f.service.authenticate(f.pair().token);
  f.runtime.start = () => {
    throw Error('interrupted');
  };
  assert.throws(() => f.service.message(d, 'request', 'work'));
  assert.equal(
    new PersonalAgent(f.store, f.runtime).message(d, 'request', 'work').status,
    'needs_attention',
  );
});
test('goals use durable scheduler and preserve limits, pauses and wake deduplication', (t) => {
  const f = fixture(t),
    now = Date.now();
  const goal = f.service.createGoal({
    title: 'Research',
    objective: 'Read new data',
    success: 'A verified report',
    intervalMs: 60000,
    maxRuns: 2,
    endAt: now + 86400000,
  });
  f.service.goalAction(goal.id, 'pause');
  const scheduler = new ScheduledWorkService(f.store, f.runtime);
  scheduler.tick(now + 10);
  assert.equal(f.calls.length, 0);
  f.service.goalAction(goal.id, 'wake', 'event1');
  scheduler.tick(Date.now() + 10);
  assert.equal(f.calls.length, 1);
  new ScheduledWorkService(f.store, f.runtime).tick(Date.now() + 20);
  assert.equal(f.calls.length, 1);
  assert.throws(() => f.service.goalAction(goal.id, 'wake', 'event2'));
});
test('device actions are scoped, delivered at most once and results are idempotent', (t) => {
  const f = fixture(t),
    p = f.pair(),
    d = f.service.authenticate(p.token);
  f.store.put('paired-device', { ...d, lastSeenAt: Date.now(), capabilities: ['alarm.create'] });
  const commands = new DeviceCommands(f.store);
  assert.throws(() => commands.queue('other', d.id, 'alarm.create', {}));
  assert.throws(() => commands.queue('c', d.id, 'screen.tap', {}));
  const action = commands.queue('c', d.id, 'alarm.create', { hour: 8, minute: 0 });
  assert.equal(commands.claim(d)?.id, action.id);
  assert.equal(new DeviceCommands(f.store).claim(d), null);
  const other = f.service.authenticate(f.pair().token);
  assert.throws(() => commands.result(other, action.id, 'completed', {}));
  commands.result(d, action.id, 'unknown', 'lost connection');
  commands.result(d, action.id, 'completed', 'cannot overwrite unknown outcome');
  assert.equal(f.store.get<any>('device-command', action.id).status, 'unknown');
});
test('gateway has no admin proxy, requires scoped bearer auth and refuses browser origins', async (t) => {
  const f = fixture(t),
    gateway = createPersonalGateway(f.service);
  t.after(() => gateway.close());
  assert.equal((await gateway.inject('/v1/state')).statusCode, 401);
  const paired = f.pair(['read']),
    headers = { authorization: 'Bearer ' + paired.token };
  f.store.event('c', null, 'assistant.message', { text: 'hello' });
  const state = await gateway.inject({ url: '/v1/state', headers });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().events[0].data.text, 'hello');
  assert.equal((await gateway.inject({ url: '/api/bootstrap', headers })).statusCode, 404);
  assert.equal(
    (
      await gateway.inject({
        url: '/v1/state',
        headers: { ...headers, origin: 'https://evil.test' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await gateway.inject({
        method: 'POST',
        url: '/v1/message',
        headers,
        payload: { requestId: '00112233-4455-4677-8899-aabbccddeeff', text: 'do work' },
      })
    ).statusCode,
    403,
  );
  f.service.revoke(paired.deviceId);
  assert.equal((await gateway.inject({ url: '/v1/state', headers })).statusCode, 401);
});

test('desktop dot reads only its bound conversation and voice cannot stop another run', async (t) => {
  const f = fixture(t),
    app = Fastify();
  personalAgentRoutes(app, f.service);
  t.after(() => app.close());
  const state = await app.inject('/api/personal/dot');
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().identity.conversationId, 'c');
  assert.deepEqual(state.json().events, []);
  assert.equal('devices' in state.json(), false);
  f.store.put('run', {
    id: 'receipt-check',
    conversationId: 'c',
    status: 'completed',
    modelCalls: 0,
    createdAt: 100,
  });
  const view = await app.inject('/api/personal/dot/c/runs/receipt-check/receipt');
  assert.equal(view.statusCode, 200);
  assert.equal(view.json().runId, 'receipt-check');
  assert.equal(view.json().deliveryAvailable, false);
  assert.notEqual(
    (await app.inject('/api/personal/dot/other/runs/receipt-check/receipt')).statusCode,
    200,
  );
  const voice = await app.inject({
    method: 'POST',
    url: '/api/personal/voice-turn',
    payload: { text: 'Hello' },
  });
  assert.equal(voice.statusCode, 200);
  const runId = voice.json().runId;
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].runId, runId);
  assert.equal((await app.inject('/api/personal/voice-turn/' + runId)).json().status, 'running');
  f.store.put('run', { id: 'other-run', conversationId: 'c', status: 'running' });
  const stopped: string[] = [];
  f.runtime.stop = (id: string) => stopped.push(id);
  assert.notEqual(
    (await app.inject({ method: 'POST', url: '/api/personal/voice-turn/other-run/stop' }))
      .statusCode,
    200,
  );
  assert.deepEqual(stopped, []);
  assert.equal(
    (await app.inject({ method: 'POST', url: '/api/personal/voice-turn/' + runId + '/stop' }))
      .statusCode,
    200,
  );
  assert.deepEqual(stopped, [runId]);
  f.runtime.active = () => true;
  assert.notEqual(
    (
      await app.inject({
        method: 'POST',
        url: '/api/personal/voice-turn',
        payload: { text: 'Busy' },
      })
    ).statusCode,
    200,
  );
  assert.equal(f.calls.length, 1);
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'c'), archived: true });
  assert.notEqual((await app.inject('/api/personal/dot')).statusCode, 200);
});

test('folded Dot projects counts from only its active root without loading history or approval bodies', async (t) => {
  const { service, store, runtime } = fixture(t),
    app = Fastify();
  personalAgentRoutes(app, service);
  t.after(() => app.close());
  store.put('run', {
    id: 'active',
    conversationId: 'c',
    status: 'waiting_approval',
    commandMode: 'computer',
    createdAt: 100,
    modelCalls: 8,
    error: 'secret',
    checkpoints: [{ content: 'secret' }],
  });
  store.put('run', {
    id: 'newer-completed',
    conversationId: 'c',
    status: 'completed',
    createdAt: 200,
  });
  store.put('run', {
    id: 'child',
    parentRunId: 'active',
    conversationId: 'c',
    status: 'running',
    createdAt: 300,
  });
  store.put('run', { id: 'other', conversationId: 'other', status: 'running', createdAt: 400 });
  store.event('c', 'active', 'user.message', { text: 'secret chat' });
  store.event('other', 'other', 'interaction.takeover', { source: 'pointer' });
  for (const [id, kind, status, runId] of [
    ['a', 'approval', 'pending', 'active'],
    ['q', 'question', 'pending', 'active'],
    ['old', 'approval', 'pending', 'newer-completed'],
    ['closed', 'approval', 'answered', 'active'],
    ['outside', 'approval', 'pending', 'other'],
  ])
    store.put('input', {
      id,
      kind,
      status,
      conversationId: id === 'outside' ? 'other' : 'c',
      runId,
      payload: { command: 'secret command' },
    });
  store.put('task-board', {
    id: 'active',
    tasks: [
      { status: 'done', title: 'secret board' },
      { status: 'done', verification: { status: 'stale' } },
      { status: 'blocked' },
      { status: 'pending' },
    ],
  });
  const folded = '/api/personal/dot/status';
  const full = (await app.inject('/api/personal/dot')).json();
  assert.equal(full.profileId, 'p');
  assert.equal(full.modelName, 'Model');
  assert.equal(full.permission, 'ask');
  assert.equal(full.computerEnabled, false);
  assert.equal(full.latestRunId, 'active');
  assert.equal(full.events[0].text, 'secret chat');
  const forbid = (): never => {
    throw Error('unexpected full read');
  };
  runtime.active = runtime.config.get = forbid;
  store.pendingInputs = store.runMetadata = store.selectedEvents = store.conversations = forbid;
  service.snapshot = forbid;
  assert.deepEqual((await app.inject(folded)).json(), {
    active: true,
    bound: true,
    pending: 2,
    approvals: 1,
    takeover: false,
    run: {
      id: 'active',
      status: 'waiting_approval',
      commandMode: 'computer',
      startedAt: 100,
      step: 8,
    },
    board: { done: 1, total: 4, blocked: 1 },
  });
  store.event('c', 'active', 'interaction.takeover', { source: 'pointer' });
  assert.equal((await app.inject(folded)).json().takeover, true);
  assert.equal((await app.inject({ url: folded, remoteAddress: '192.0.2.1' })).statusCode, 403);
});

test('Dot polling does not create a conversation or fall through a stale binding', async (t) => {
  const { service, store } = fixture(t),
    app = Fastify();
  personalAgentRoutes(app, service);
  t.after(() => app.close());
  const folded = '/api/personal/dot/status';
  store.put('personal-dot-binding', { id: 'local', conversationId: 'not-found' });
  assert.equal((await app.inject(folded)).json().bound, false);
  assert.equal((await app.inject('/api/personal/dot')).json().identity, null);
  store.remove('personal-dot-binding', 'local');
  store.remove('personal-identity', 'primary');
  assert.equal((await app.inject(folded)).json().bound, false);
  assert.equal(store.conversations().length, 1);
  assert.equal(store.runMetadata().length, 0);
});

test('Dot submission and takeover are pinned to the selected destination and live run', async (t) => {
  const { service, store, runtime } = fixture(t),
    app = Fastify();
  personalAgentRoutes(app, service);
  t.after(() => app.close());
  const sent: any[] = [],
    stopped: string[] = [];
  runtime.submitMessage = (id: string, text: string, options: any) => {
    sent.push({ id, text, options });
    return { queued: true };
  };
  runtime.stop = (id: string) => stopped.push(id);
  const key = '00000000-0000-4000-b000-000000000001';
  const message = () =>
    app.inject({
      method: 'POST',
      url: '/api/personal/dot/c/message',
      payload: {
        text: '/guide Help',
        commandMode: 'guide',
        attachmentIds: ['a'],
        clientMessageId: key,
      },
    });
  const stop = (id: string) =>
    app.inject({
      method: 'POST',
      url: '/api/personal/dot/c/runs/' + id + '/takeover',
      payload: {},
    });
  store.put('run', { id: 'live', conversationId: 'c', status: 'running', createdAt: 100 });
  store.put('run', { id: 'past', conversationId: 'c', status: 'completed', createdAt: 50 });
  assert.equal((await message()).statusCode, 200);
  assert.equal(sent[0].id, 'c');
  assert.equal(sent[0].options.clientMessageId, key);
  assert.equal(sent[0].options.commandMode, 'guide');
  assert.equal((await stop('past')).statusCode, 409);
  assert.equal((await stop('other')).statusCode, 409);
  store.put('conversation', { id: 'other', title: 'Other' });
  store.put('personal-dot-binding', { id: 'local', conversationId: 'other' });
  assert.equal((await message()).statusCode, 409);
  assert.equal((await stop('live')).statusCode, 409);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/personal/voice-turn',
        payload: { text: 'old' },
      })
    ).statusCode,
    409,
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(stopped, []);
  store.remove('personal-dot-binding', 'local');
  assert.equal((await stop('live')).statusCode, 200);
  assert.deepEqual(stopped, ['live']);
  assert.equal((await app.inject('/api/personal/dot/status')).json().takeover, true);
});

test('goal checkpoints survive reconstruction, require evidence and never complete schedules', (t) => {
  const f = fixture(t),
    goal = f.service.createGoal({
      title: 'Plan',
      objective: 'Build',
      success: 'Verified artifact',
      intervalMs: 60000,
      maxRuns: 5,
      endAt: Date.now() + 86400000,
    });
  f.store.put('run', { id: 'source', conversationId: 'c', status: 'running' });
  const input = {
    goalId: goal.id,
    revision: 0,
    summary: 'Draft made',
    nextAction: 'Verify',
    blockers: [],
    milestones: [{ title: 'Draft', status: 'done', evidence: 'artifact: report.md' }],
  };
  assert.throws(() => goalProgress(f.store, 'other', input, 'source'));
  assert.throws(() =>
    goalProgress(
      f.store,
      'c',
      { ...input, milestones: [{ title: 'Draft', status: 'done', evidence: '' }] },
      'source',
    ),
  );
  goalProgress(f.store, 'c', input, 'source');
  assert.throws(() => goalProgress(f.store, 'c', input, 'source'));
  assert.match(goalContinuation(f.store, goal.id), /report.md/);
  assert.equal(new PersonalAgent(f.store, f.runtime).snapshot().goals[0].progress.revision, 1);
  assert.equal(f.store.get<any>('scheduled-work', goal.scheduleId).status, 'waiting');
  goalProgress(f.store, 'c', { ...input, revision: 1, summary: 'Revised' }, 'source');
  assert.equal(f.store.list('personal-goal-progress-revision').length, 2);
});
test('editing and resuming an exhausted goal keeps identity, progress and used budget', (t) => {
  const f = fixture(t),
    goal = f.service.createGoal({
      title: 'Plan',
      objective: 'Build',
      success: 'Verified',
      intervalMs: 60000,
      maxRuns: 2,
      endAt: Date.now() + 86400000,
    });
  const task = f.store.get<any>('scheduled-work', goal.scheduleId);
  f.store.put('scheduled-work', {
    ...task,
    dispatchCount: 2,
    status: 'limit_reached',
    enabled: false,
  });
  assert.throws(() => f.service.goalAction(goal.id, 'resume'));
  const updated = f.service.updateGoal(goal.id, { revision: 1, maxRuns: 4 });
  assert.equal(updated.id, goal.id);
  assert.equal(updated.scheduleId, goal.scheduleId);
  assert.equal(f.store.get<any>('scheduled-work', goal.scheduleId).dispatchCount, 2);
  assert.throws(() => f.service.updateGoal(goal.id, { revision: 1, maxRuns: 8 }));
  f.service.goalAction(goal.id, 'resume');
  assert.equal(f.store.get<any>('scheduled-work', goal.scheduleId).status, 'waiting');
  f.store.put('scheduled-work', {
    ...f.store.get<any>('scheduled-work', goal.scheduleId),
    runId: 'active',
  });
  assert.throws(() =>
    f.service.updateGoal(goal.id, { revision: 2, objective: 'Changed while running' }),
  );
});

test('external writing checks Dot binding and exact approved model before calling the provider', async (t) => {
  const f = fixture(t),
    app = Fastify();
  personalAgentRoutes(app, f.service);
  t.after(() => app.close());
  const ctx = await app.inject('/api/personal/dot/writing-context');
  assert.equal(ctx.statusCode, 200);
  const { conversationId, origin, profileKey } = ctx.json();
  assert.equal(origin, 'https://model.test');
  assert.equal(conversationId, 'c');
  assert.match(profileKey, /^[a-f0-9]{64}$/);
  f.runtime.config.profile = () => ({
    id: 'p',
    baseUrl: 'https://changed.test',
    model: 'different',
  });
  const r = await app.inject({
    method: 'POST',
    url: '/api/personal/dot/draft-suggestion',
    payload: { conversationId, draft: 'example', mode: 'sentence', profileKey },
  });
  assert.equal(r.json().code, 'PROFILE_CHANGED');
});
test('local Dot can switch to a project without rebinding the primary identity or exposing remote chats', async (t) => {
  const f = fixture(t),
    app = Fastify();
  personalAgentRoutes(app, f.service);
  t.after(() => app.close());
  const id = '037de182-fad3-4713-927c-25fa8621aabb';
  const remote = '308c817c-4f69-41b5-bc84-49db6cc1d489';
  f.store.put('project', { id: 'example', name: 'Project' });
  f.store.put('conversation', { id, projectId: 'example', title: 'Project chat' });
  f.store.put('conversation', { id: remote, remoteChatOnly: true, title: 'Private bot' });
  assert.deepEqual((await app.inject('/api/personal/dot/projects')).json(), [
    { id: 'example', name: 'Project' },
  ]);
  assert.ok(
    !(await app.inject('/api/personal/dot/conversations')).json().some((c: any) => c.id === remote),
  );
  const bind = (conversationId: string) =>
    app.inject({ method: 'POST', url: '/api/personal/dot/binding', payload: { conversationId } });
  assert.equal((await bind(id)).statusCode, 200);
  assert.notEqual((await bind(remote)).statusCode, 200);
  assert.equal((await app.inject('/api/personal/dot')).json().identity.conversationId, id);
  assert.equal(f.service.identity()?.conversationId, 'c');
});

test('mobile views exclude local research before cursors, pagination, pending approvals, streams and notification queries', async (t) => {
  const f = fixture(t),
    g = createPersonalGateway(f.service);
  t.after(() => g.close());
  const headers = {
    authorization: 'Bearer ' + f.pair(['read', 'message', 'approve', 'stop']).token,
  };
  const get = (url: string) => g.inject({ url, headers });
  const post = (url: string, payload: any) => g.inject({ method: 'POST', url, headers, payload });
  const ordinary = f.store.put('run', {
    id: 'ordinary',
    conversationId: 'c',
    status: 'running',
    createdAt: 1,
  });
  const hidden = f.store.put('run', {
    id: 'lab-private',
    conversationId: 'c',
    status: 'running',
    createdAt: 2,
    commandMode: 'lab',
  });
  const old = f.store.event('c', null, 'user.message', { text: 'head' });
  for (let i = 0; i < 23; i++)
    f.store.event('c', ordinary.id, 'assistant.message', { text: String(i) });
  const visible = f.store.event('c', ordinary.id, 'assistant.message', { text: 'visible' });
  const message = f.store.event('c', hidden.id, 'user.message', { text: 'lab-private command' });
  for (let i = 0; i < 82; i++)
    f.store.event('c', hidden.id, 'assistant.message', { text: 'lab-private report' });
  f.store.event('c', hidden.id, 'run.status', { status: 'running' });
  f.store.put('task-board', {
    id: hidden.id,
    revision: 1,
    tasks: [{ id: 'lab-private', title: 'lab-private', status: 'pending' }],
  });
  f.runtime.streams = new Map(
    [hidden, ordinary].map((r) => [
      r.id,
      { conversationId: 'c', messageId: r.id, text: r.id + ' delta' },
    ]),
  );
  const pending = (id: string, runId: string, localLab?: boolean) =>
    f.store.put('input', {
      id,
      conversationId: 'c',
      runId,
      status: 'pending',
      kind: 'approval',
      payload: { localLab, command: id },
    });
  pending('lab-private-legacy', hidden.id);
  pending('lab-private-marked', ordinary.id, true);
  pending('allow-normal', ordinary.id);
  for (const url of ['/v1/state?compact=1', '/v1/state']) {
    const response = await get(url);
    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.body, /lab-private/);
    const state = response.json();
    assert.equal(state.events.at(-1).id, visible.id);
    assert.equal(state.events.length, state.compact ? 24 : 25);
    assert.deepEqual(
      state.inputs.map((v: any) => v.id),
      ['allow-normal'],
    );
    assert.deepEqual(state.streams, [{ messageId: 'ordinary', text: 'ordinary delta' }]);
    assert.deepEqual(
      state.runs.map((r: any) => r.id),
      [ordinary.id],
    );
  }
  const page = (await get('/v1/history')).json();
  assert.equal(page.cursor, visible.id);
  assert.equal(page.events.length, 24);
  assert.deepEqual(
    (await get('/v1/history?before=' + page.before)).json().events.map((e: any) => e.id),
    [old.id],
  );
  assert.equal((await get('/v1/state?compact=1&known=' + visible.id)).json().unchanged, true);
  assert.equal((await get('/v1/history/text?id=' + message.id)).statusCode, 404);
  assert.equal((await get('/v1/history/text?id=' + visible.id)).json().text, 'visible');
  assert.equal(
    (await post('/v1/device/poll', { capabilities: [] })).json().latestEventId,
    visible.id,
  );
  const progress = await get('/v1/progress');
  assert.doesNotMatch(progress.body, /lab-private/);
  assert.equal(progress.json().runId, ordinary.id);
  assert.equal((await post('/v1/deferred', { runId: hidden.id })).statusCode, 403);
  for (const id of ['lab-private-legacy', 'lab-private-marked']) {
    assert.equal((await get('/v1/pending?id=' + id)).statusCode, 409);
    assert.equal((await post('/v1/input', { id, allow: true })).statusCode, 403);
  }
  const answered: string[] = [];
  f.runtime.inputs = { answer: (id: string) => answered.push(id) };
  assert.equal((await post('/v1/input', { id: 'allow-normal', allow: true })).statusCode, 200);
  assert.deepEqual(answered, ['allow-normal']);
  const stopped: string[] = [];
  f.runtime.stop = (id: string) => stopped.push(id);
  f.runtime.active = () => hidden;
  assert.equal((await post('/v1/stop', {})).statusCode, 403);
  assert.deepEqual(stopped, []);
  f.runtime.active = () => ordinary;
  assert.equal((await post('/v1/stop', {})).statusCode, 200);
  assert.deepEqual(stopped, [ordinary.id]);
});
