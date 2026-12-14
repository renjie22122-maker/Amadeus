import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Conversation, PendingInput, ToolCall } from '../shared/types.js';
import { Runtime } from '../server/core/runtime.js';
import { createApp } from '../server/http/app.js';
import type { ModelProvider } from '../server/providers/protocol.js';
import { ChatConnections } from '../server/services/chat-connections.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';

const reply = (content: string, calls?: ToolCall[]) => ({
  message: { role: 'assistant' as const, content, calls },
  usage: { input: 10, output: 2, cached: 0, measured: true },
});
const write: ToolCall = {
  id: 'write',
  name: 'write_file',
  arguments: { path: 'result.txt', content: 'generated' },
};
const question: ToolCall = {
  id: 'ask',
  name: 'ask_user',
  arguments: { question: 'Which delivery address should be used?' },
};
function assessment(allowed: boolean) {
  return reply(
    JSON.stringify({
      risk: 'low',
      authorization: allowed ? 'explicit' : 'none',
      evidence: allowed ? [0] : [],
      bounded: true,
      effectsKnown: true,
      sensitiveData: false,
      securityChange: false,
      reason: allowed
        ? 'The user requested this exact output.'
        : 'No authority to write this file.',
    }),
  );
}

async function fixture(t: TestContext, complete: ModelProvider['complete']) {
  const root = await mkdtemp(join(tmpdir(), 'continuous-review-'));
  const directory = join(root, 'state'),
    workspace = join(root, 'workspace');
  await mkdir(directory);
  await mkdir(workspace);
  const db = join(directory, 'fixture.sqlite');
  const store = new Store(db),
    config = new Configuration(join(directory, 'settings.json'));
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'test',
        name: 'Fixture',
        transport: 'openai-chat',
        model: 'test',
        baseUrl: 'https://example.invalid',
      },
    ],
    defaultProfileId: 'test',
  });
  store.put('project', { id: 'p', folders: [workspace] });
  store.put('conversation', {
    id: 'chat',
    title: 'Continuous review',
    profileId: 'test',
    reasoning: 'auto',
    permission: 'auto',
    projectId: 'p',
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
  const runtime = new Runtime(store, config, directory, () => ({ complete }));
  const { app } = await createApp({ directory, runtime });
  let closed = false;
  const close = async () => {
    if (!closed) {
      await app.close();
      closed = true;
    }
  };
  t.after(async () => {
    await close();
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
  const enable = async () => {
    const response = await patch({ continuousReview: true });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().continuousReview, true);
  };
  const answer = (id: string, remember = false) =>
    app.inject({
      method: 'POST',
      url: '/api/inputs/' + id,
      headers,
      payload: { answer: 'late approval', allow: true, remember },
    });
  const wait = async (id: string) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const run = store.runHeader(id);
      // An unexpected wait is a failure, so return immediately instead of timing out.
      if (!['queued', 'running'].includes(run.status)) return run;
      await sleep(10);
    }
    throw Error('The synthetic run did not settle.');
  };
  return { store, runtime, workspace, db, close, patch, enable, answer, wait };
}

test('continuous review is opt-in, cannot change mid-run and clears outside auto permission', async (t) => {
  let steps = 0;
  const f = await fixture(t, async (req) => {
    if (req.messages[0].content.includes('independent action authorization assessor'))
      return assessment(false);
    return ++steps === 1 ? reply('', [write]) : reply('No file written.');
  });
  const conversation = () => f.store.get<Conversation>('conversation', 'chat');
  assert(!conversation().continuousReview);
  const run = f.runtime.start('chat', 'Read the instructions.');
  assert.equal((await f.wait(run.id)).status, 'waiting_approval');
  assert.equal((await f.patch({ continuousReview: true })).statusCode, 409);
  assert(!conversation().continuousReview);
  f.runtime.inputs.answer(f.store.pendingInputs()[0].id, 'Denied', false);
  assert.equal((await f.wait(run.id)).status, 'completed');
  for (const permission of ['ask', 'trusted', 'read-only']) {
    await f.enable();
    assert.equal((await f.patch({ permission })).statusCode, 200);
    assert(!conversation().continuousReview);
    assert.equal((await f.patch({ continuousReview: true })).statusCode, 400);
    assert(!conversation().continuousReview);
    assert.equal((await f.patch({ permission: 'auto' })).statusCode, 200);
    assert(!conversation().continuousReview);
  }
  await f.enable();
  assert.equal((await f.patch({ continuousReview: false })).statusCode, 200);
  assert(!conversation().continuousReview);
});

test('unapproved work and questions are deferred without execution, waiting or reusable consent', async (t) => {
  let steps = 0,
    reviews = 0;
  const f = await fixture(t, async (req) => {
    if (req.messages[0].content.includes('independent action authorization assessor')) {
      reviews++;
      return assessment(false);
    }
    if (++steps === 1) return reply('', [write]);
    if (steps === 2)
      return reply('', [
        { ...write, id: 'repeat' },
        question,
        { id: 'read', name: 'read_file', arguments: { path: 'notes.txt' } },
      ]);
    if (steps === 4) return reply('', [{ ...question, id: 'live-question' }]);
    if (steps > 4) return reply('New question answered.');
    return reply('The independent check finished. The remaining decisions are deferred.');
  });
  await writeFile(join(f.workspace, 'notes.txt'), 'independent observation');
  await f.enable();
  const run = f.runtime.start('chat', 'Read notes.txt and report the result.', 5);
  const stopped = await f.wait(run.id);
  assert.equal(stopped.status, 'interrupted', stopped.error || 'Unexpected terminal status');
  assert.equal(steps, 3);
  assert.equal(reviews, 1);
  await assert.rejects(readFile(join(f.workspace, 'result.txt')), { code: 'ENOENT' });
  assert.equal(f.store.unknownEffects('chat').length, 0);
  assert.equal(f.store.pendingInputs().length, 0);
  const events = f.store.events('chat');
  assert(
    !events.some(
      (e) =>
        e.type === 'run.status' && ['waiting_user', 'waiting_approval'].includes(e.data.status),
    ),
  );
  const tools = events.filter((e) => e.type === 'tool.completed').map((e) => e.data);
  for (const id of ['write', 'repeat', 'ask']) {
    const outcome = tools.find((d) => d.callId === id)?.outcome;
    assert.equal(outcome?.code, 'REVIEW_DEFERRED');
    assert.equal(outcome?.executionStarted, false);
  }
  const read = tools.find((d) => d.callId === 'read');
  assert.equal(read?.outcome.status, 'succeeded');
  assert.match(read.output, /independent observation/);
  const messages = events.filter((e) => e.type === 'assistant.message');
  assert(
    messages.some(
      (e) => e.data.final === false && e.data.text.includes('independent check finished'),
    ),
  );
  assert(!messages.some((e) => e.data.final === true));
  const held = f.store.list<PendingInput>('input');
  assert.deepEqual(held.map((q) => q.kind).sort(), ['approval', 'question']);
  assert.equal(f.store.eventsForRun(run.id, ['input.deferred']).length, 2);
  // Simulate a linked conversation without registering a transport or sending a message.
  const channel = new ChatConnections(f.store, f.runtime, f.workspace);
  f.store.db
    .prepare(
      'INSERT INTO chat_inbox(id,connection_id,received_at,state,text,run_id) VALUES(?,?,?,?,?,?)',
    )
    .run('fixture', 'offline', Date.now(), 'running', '', run.id);
  (channel as any).offerApprovals({ id: 'offline', remoteApprovals: true, revision: 1 });
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM chat_approval').get()?.n, 0);
  // A new request can be answered, but an old decision cannot be revived.
  assert.equal((await f.patch({ continuousReview: false })).statusCode, 200);
  const fresh = f.runtime.start('chat', 'Ask a fresh question.');
  assert.equal((await f.wait(fresh.id)).status, 'waiting_user');
  for (const q of held) {
    assert.equal(q.status, 'deferred');
    assert.equal(q.answer, null);
    assert.equal((await f.answer(q.id, q.kind === 'approval')).statusCode, 409);
  }
  assert.equal(f.runtime.inputs.grants.list('chat').length, 0);
  assert.equal(f.store.selectedEvents('chat', ['input.answered']).length, 0);
  const live = f.store.pendingInputs();
  assert.equal(live.length, 1);
  assert.equal(live[0].runId, fresh.id);
  assert.equal((await f.answer(live[0].id)).statusCode, 200);
  assert.equal((await f.wait(fresh.id)).status, 'completed');
  await f.enable();
  await f.close();
  const reopened = new Store(f.db);
  try {
    reopened.recover();
    assert.equal(reopened.get<Conversation>('conversation', 'chat').continuousReview, true);
    assert.equal(reopened.pendingInputs().length, 0);
    for (const q of held)
      assert.equal(reopened.get<PendingInput>('input', q.id).status, 'deferred');
  } finally {
    reopened.close();
  }
});

test('continuous review preserves valid automatic authorization and can finish normally', async (t) => {
  let steps = 0,
    reviews = 0;
  const f = await fixture(t, async (req) => {
    if (req.messages[0].content.includes('independent action authorization assessor')) {
      reviews++;
      return assessment(true);
    }
    return ++steps === 1 ? reply('', [write]) : reply('File created.');
  });
  await f.enable();
  const run = f.runtime.start('chat', 'Write the word generated to result.txt.');
  const stopped = await f.wait(run.id);
  assert.equal(stopped.status, 'completed', stopped.error || 'Unexpected terminal status');
  assert.equal(reviews, 1);
  assert.equal(steps, 2);
  assert.equal(await readFile(join(f.workspace, 'result.txt'), 'utf8'), 'generated');
  assert.deepEqual(
    f.store.list<PendingInput>('input').map((q) => q.status),
    ['answered'],
  );
  assert.equal(f.store.selectedEvents('chat', ['input.answered'])[0].data.automatic, true);
});

test('human-only background requests remain unapproved and do not occupy a waiter', async (t) => {
  let steps = 0,
    executions = 0;
  const f = await fixture(t, async () =>
    ++steps === 1
      ? reply('', [{ id: 'guard', name: 'manual_fixture', arguments: {} }])
      : reply('The manual step was deferred.'),
  );
  f.runtime.registry.add({
    name: 'manual_fixture',
    effect: 'coordinate',
    description: 'Synthetic manual authorization gate.',
    schema: z.object({}),
    run: async (_args, c) => {
      await c.inputs.request(
        c.run,
        'approval',
        { forceManual: true, action: 'fixture' },
        c.signal,
        { background: true, id: 'synthetic-request' },
      );
      executions++;
      return { content: 'unreachable' };
    },
  });
  await f.enable();
  const run = f.runtime.start('chat', 'Check the manual gate.');
  const stopped = await f.wait(run.id);
  assert.equal(stopped.status, 'interrupted', stopped.error || 'Unexpected terminal status');
  assert.equal(executions, 0);
  assert.equal(f.store.get<PendingInput>('input', 'synthetic-request').status, 'deferred');
  assert.equal(f.store.pendingInputs().length, 0);
  assert.equal(f.store.list('approval-review').length, 0);
  assert.equal((await f.answer('synthetic-request', true)).statusCode, 409);
});

test('an independently satisfied file goal closes without approving or replaying the deferred write', async (t) => {
  let steps = 0;
  const f = await fixture(t, async (req) => {
    if (req.messages[0].content.includes('independent action authorization assessor'))
      return assessment(false);
    if (++steps === 1) return reply('', [write]);
    // A separate producer supplied the exact target after the write was held.
    await writeFile(join(f.workspace, 'result.txt'), 'generated', { flag: 'wx' });
    return reply('The requested content is now present.');
  });
  await f.enable();
  const run = f.runtime.start('chat', 'Ensure result.txt contains the word generated.');
  const stopped = await f.wait(run.id);
  assert.equal(stopped.status, 'completed', stopped.error || 'Unexpected terminal status');
  assert.equal(steps, 2);
  const [held] = f.store.list<PendingInput>('input');
  assert.equal(held.status, 'deferred');
  assert.equal(held.answer, null);
  assert.deepEqual(held.payload.deferredResolution, { kind: 'file-match', files: 1 });
  const [tool] = f.store.eventsForRun(run.id, ['tool.completed']);
  assert.equal(tool.data.outcome.code, 'REVIEW_DEFERRED');
  assert.equal(tool.data.outcome.executionStarted, false);
  const receipts = f.store.eventsForRun(run.id, ['input.superseded']);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].data.id, held.id);
  assert.equal(receipts[0].data.approved, false);
  assert.equal(receipts[0].data.executionStarted, false);
  assert.equal(f.store.eventsForRun(run.id, ['input.answered']).length, 0);
  assert.equal(f.runtime.inputs.grants.list('chat').length, 0);
  assert.equal((await f.answer(held.id, true)).statusCode, 409);
});

test('an unverified process proposal prompts one independent check and does not loop on a blocked goal', async (t) => {
  let steps = 0,
    executions = 0;
  const f = await fixture(t, async (req) => {
    if (++steps === 1) return reply('', [{ id: 'guard', name: 'process_fixture', arguments: {} }]);
    if (steps === 2) return reply('Cannot confirm process ownership.');
    if (steps === 3) {
      assert(req.messages.some((m) => m.content.includes('[Host continuous review')));
      return reply('', [{ id: 'read', name: 'read_file', arguments: { path: 'notes.txt' } }]);
    }
    return reply('The notes were checked. The process decision remains unresolved.');
  });
  f.runtime.registry.add({
    name: 'process_fixture',
    effect: 'coordinate',
    description: 'Synthetic process approval only. No process API or shell.',
    schema: z.object({}),
    run: async (_args, c) => {
      await c.inputs.request(
        c.run,
        'approval',
        {
          command: 'Stop-Process -Id 7321',
          backend: 'approval-host',
          cwd: f.workspace,
          reason: 'Synthetic cleanup proposal.',
        },
        c.signal,
      );
      executions++;
      return { content: 'unreachable' };
    },
  });
  await writeFile(join(f.workspace, 'notes.txt'), 'independent observation');
  await f.enable();
  const run = f.runtime.start('chat', 'Check the cleanup proposal and inspect notes.txt.', 6);
  const stopped = await f.wait(run.id);
  assert.equal(stopped.status, 'interrupted', stopped.error || 'Unexpected terminal status');
  assert.equal(steps, 4);
  assert.equal(executions, 0);
  const [held] = f.store.list<PendingInput>('input');
  assert.equal(held.status, 'deferred');
  assert.equal(held.payload.autoReview.failureCode, 'UNVERIFIED_PROCESS_OWNER');
  assert.equal(held.payload.deferredResolution, undefined);
  assert.equal(f.store.pendingInputs().length, 0);
  const replans = f.store
    .eventsForRun(run.id, ['cognitive.intervention'])
    .filter((e) => e.data.reason === 'CONTINUOUS_PROGRESS');
  assert.equal(replans.length, 1);
  const calls = f.store.eventsForRun(run.id, ['tool.completed']);
  assert.deepEqual(
    calls.map((e) => e.data.callId),
    ['guard', 'read'],
  );
  assert.equal(calls[0].data.outcome.executionStarted, false);
  assert.equal(calls[1].data.outcome.status, 'succeeded');
  assert.match(calls[1].data.output, /independent observation/);
  assert.equal(f.store.eventsForRun(run.id, ['input.answered', 'input.superseded']).length, 0);
});
