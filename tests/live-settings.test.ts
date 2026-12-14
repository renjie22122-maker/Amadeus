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
  const start = (provider: ModelProvider['complete']) => {
    complete = provider;
    return runtime.start('chat', 'Read notes.txt and report your observation.', 5);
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
  return { runtime, store, workspace, start, wait, conversation, patch, change };
}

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
