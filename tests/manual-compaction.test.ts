import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { messageUnits } from '../server/core/context-budget.js';
import { Runtime } from '../server/core/runtime.js';
import { archivedSourceLedger, requestSources } from '../server/core/source-ledger.js';
import { createApp } from '../server/http/app.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import type { ModelMessage, Run } from '../shared/types.js';

const user = (content: string): ModelMessage => ({ role: 'user', content });
const answer = (content: string): ModelMessage => ({ role: 'assistant', content });
const summary: ModelMessage = {
  ...user('Confirmed software version. Awaiting external confirmation. ' + '详细交接'.repeat(900)),
  contextKind: 'history-handoff',
};
const history: ModelMessage[] = [
  { role: 'system', content: 'Old system' },
  summary,
  user('Preserve the references'),
  { ...answer(''), calls: [{ name: 'read_file', arguments: { path: 'note' }, id: 'ref' }] },
  { role: 'tool', callId: 'ref', content: 'old observation', sourceWarnings: ['untrusted'] },
  ...Array.from({ length: 32 }, (_, i) => [
    user('Request ' + i),
    answer('Answer ' + i + '历史记录'.repeat(600)),
  ]).flat(),
  user('Latest correction'),
  answer('Current file revision 7'),
  { ...user('Remaining review'), contextKind: 'task-snapshot' },
];

async function fixture(t: TestContext, checkpoints = history) {
  const directory = await mkdtemp(join(tmpdir(), 'manual-compaction-'));
  const config = new Configuration(join(directory, 'settings.json'));
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'test',
        name: 'Test',
        model: 'test',
        transport: 'openai-chat',
        baseUrl: 'https://example.invalid',
        contextWindow: 131072,
      },
    ],
    defaultProfileId: 'test',
  });
  const store = new Store(join(directory, 'fixture.sqlite'));
  store.put('conversation', {
    id: 'chat',
    title: 'Manual compaction',
    profileId: 'test',
    projectId: null,
    permission: 'ask',
    reasoning: 'auto',
    knowledge: false,
    memory: false,
    skillIds: [],
    pinned: false,
    archived: false,
    parentId: null,
    forkEvent: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const run: Run = {
    id: 'prior',
    conversationId: 'chat',
    profileId: 'test',
    reasoning: 'auto',
    status: 'completed',
    depth: 0,
    parentRunId: null,
    createdAt: 1,
    updatedAt: 1,
    error: null,
    inputTokens: 1200,
    outputTokens: 100,
    cachedTokens: 0,
    modelCalls: 1,
    maxSteps: 5,
    estimatedUsd: null,
    checkpoints,
  };
  store.put('run', run);
  const modelInputs: ModelMessage[][] = [];
  const first = Promise.withResolvers<void>();
  const runtime = new Runtime(store, config, directory, () => ({
    complete: async ({ messages }) => {
      modelInputs.push(messages);
      first.resolve();
      return {
        message: { role: 'assistant', content: 'Done' },
        usage: { input: 10, output: 1, cached: 0, measured: true },
      };
    },
  }));
  const { app } = await createApp({ directory, runtime });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const host = '127.0.0.1:8810';
  const boot = await app.inject({ url: '/api/bootstrap', headers: { host } });
  const headers = {
    host,
    cookie: String(boot.headers['set-cookie']).split(';')[0],
    'x-csrf-token': boot.json().csrf,
  };
  const post = () =>
    app.inject({ method: 'POST', url: '/api/conversations/chat/compact', headers });
  const resolve = (id: string) => {
    const row = store.get<{ conversationId: string; text: string }>('spill', id);
    assert.equal(row.conversationId, 'chat');
    return row.text;
  };
  return { runtime, store, run, post, resolve, modelInputs, first: first.promise };
}

test(
  'local compaction shortens the next request without charging or rewriting completed runs',
  { timeout: 15000 },
  async (t) => {
    const { runtime, store, run, post, resolve, modelInputs, first } = await fixture(t);
    const before = await post();
    assert.equal(before.statusCode, 200, before.body);
    const receipt = before.json();
    assert.equal(receipt.compacted, true);
    assert.equal(receipt.summaryRequests, 0);
    assert.equal(receipt.beforeTokens, messageUnits(history));
    assert.ok(receipt.afterTokens < receipt.beforeTokens / 2);
    assert.equal((await post()).json().compacted, false);
    assert.equal(store.eventsForRun(run.id, ['context.compacted']).length, 1);
    assert.deepEqual(store.get('run', run.id), run);
    assert.equal(modelInputs.length, 0);

    const next = runtime.start('chat', 'Continue with revision 7');
    assert.equal(messageUnits(next.checkpoints), receipt.afterTokens);
    assert.ok(next.checkpoints.some((m) => m.content === summary.content));
    assert.ok(next.checkpoints.some((m) => m.contextKind === 'trust-ledger'));
    assert.ok(next.checkpoints.some((m) => m.content === 'Remaining review'));
    assert.ok(next.checkpoints.some((m) => m.content === 'Latest correction'));
    assert.deepEqual(requestSources(next.checkpoints, resolve), requestSources(history));
    await first;
    assert.ok(modelInputs[0].some((m) => m.content.includes('Continue with revision 7')));
    assert.ok(modelInputs[0].some((m) => m.content === summary.content));
    assert.ok(!modelInputs[0].some((m) => m.content.includes('Answer 0' + '历史记录'.repeat(550))));
    assert.ok(modelInputs[0].some((m) => m.content === 'Current file revision 7'));
    assert.deepEqual(store.get('run', run.id), run);
  },
);

test('compaction rejects live conversations, active descendants and unresolved effects', async (t) => {
  const { store, run, post, modelInputs } = await fixture(t);
  store.put('run', { ...run, status: 'waiting_approval' });
  assert.equal((await post()).statusCode, 409);
  store.put('run', run);
  store.put('run', {
    ...run,
    id: 'worker',
    parentRunId: run.id,
    depth: 1,
    conversationId: 'child',
    status: 'running',
  });
  assert.equal((await post()).statusCode, 409);
  store.remove('run', 'worker');
  store.beginEffect(run.id, 'unresolved', {});
  assert.equal((await post()).statusCode, 409);
  assert.equal(modelInputs.length, 0);
  assert.equal(store.eventsForRun(run.id, ['context.compacted']).length, 0);
  assert.equal(store.list('spill').length, 0);
});

test('short history is unchanged and invalid archived sources never cross chats', async (t) => {
  const { store, post, run } = await fixture(t, [user('hello'), answer('hi')]);
  const noOp = await post();
  assert.equal(noOp.statusCode, 200);
  assert.equal(noOp.json().compacted, false);
  const ledger = archivedSourceLedger(requestSources([user('private')]), (text) => {
    store.put('spill', { id: 'other', conversationId: 'another', text });
    return 'other';
  });
  store.put('run', { ...run, checkpoints: [ledger, ...history.slice(1)] });
  const bad = await post();
  assert.equal(bad.statusCode, 403);
  assert.equal(store.list('spill').length, 1);
  assert.equal(store.eventsForRun(run.id, ['context.compacted']).length, 0);
});

test('a changed checkpoint cannot be replaced with a stale projected prefix', async (t) => {
  const { store, post, run, runtime } = await fixture(t);
  assert.equal((await post()).json().compacted, true);
  const corrected = [user('new recorded correction'), answer('revised answer')];
  store.put('run', { ...run, checkpoints: corrected });
  assert.deepEqual(runtime.start('chat', 'continue').checkpoints, corrected);
});
