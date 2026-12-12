import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/storage/store.js';
import { Knowledge } from '../server/services/knowledge.js';
import { decodePreview } from '../server/services/text-decoding.js';
import { shellRuns } from '../server/http/state-response.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server/http/app.js';
import { changedSettings, mergeImportedModels } from '../src/settings-draft.js';
import { decodeFrame } from '../shared/live-events.js';

test('model import merges without resurrecting deleted profiles or losing draft edits', () => {
  const base = {
    editVersion: 'one',
    profiles: [{ id: 'deleted' }, { id: 'existing' }],
    agentName: 'A',
  };
  const draft = {
    ...base,
    profiles: [{ id: 'existing', name: 'pending' }, { id: 'draft' }],
    agentName: 'B',
  };
  const saved = { ...base, editVersion: 'two', profiles: [...base.profiles, { id: 'new' }] };
  const merged = mergeImportedModels(base, draft, saved);
  assert.deepEqual(merged.profiles, [...draft.profiles, { id: 'new' }]);
  assert.deepEqual(changedSettings(saved, merged), { agentName: 'B', profiles: merged.profiles });
});

test('settings patch preserves unrelated fields and stale browser edits cannot overwrite a newer save', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'settings-test-'));
  const { app } = await createApp({ directory });
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const login = await app.inject('/api/bootstrap');
  const { settings, csrf } = login.json();
  const headers = {
    cookie: String(login.headers['set-cookie']).split(';')[0],
    'x-csrf-token': csrf,
    'if-match': '"' + settings.editVersion + '"',
  };
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: '/api/settings', headers, payload });
  const first = await patch({ agentName: 'New name', taskBudget: { maxRequests: 25 } });
  assert.equal(first.statusCode, 200, first.body);
  assert.notEqual(first.json().editVersion, settings.editVersion);
  assert.deepEqual(first.json().profiles, settings.profiles);
  assert.equal(first.json().taskBudget.maxRequests, 25);
  assert.equal((await patch({ agentName: 'Stale' })).statusCode, 409);
  const latest = await app.inject({ url: '/api/settings', headers });
  assert.equal(latest.json().agentName, 'New name');
});

test('fork endpoint accepts only the last successful answer and leaves private attachments behind', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fork-test-'));
  const { app, store } = await createApp({ directory });
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.put('conversation', { id: 'source', title: 'Source', createdAt: 10, pinned: true });
  store.put('run', {
    id: 'r',
    conversationId: 'source',
    status: 'completed',
    createdAt: 10,
    checkpoints: [],
  });
  store.event('source', 'r', 'user.message', {
    text: 'request',
    attachments: [{ id: 'private-id' }],
  });
  const old = store.event('source', 'r', 'assistant.message', { text: 'rejected', final: true });
  store.event('source', 'r', 'user.message', { text: 'internal', origin: 'resume' });
  const answer = store.event('source', 'r', 'assistant.message', { text: 'verified', final: true });
  const bootstrap = await app.inject('/api/bootstrap');
  const fork = (eventId: number) =>
    app.inject({
      method: 'POST',
      url: '/api/conversations/source/fork',
      headers: {
        cookie: String(bootstrap.headers['set-cookie']).split(';')[0],
        'x-csrf-token': bootstrap.json().csrf,
      },
      payload: { eventId },
    });
  assert.equal((await fork(old.id)).statusCode, 400);
  const result = await fork(answer.id);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().pinned, false);
  const history = store.events(result.json().id);
  assert.equal(history.length, 2);
  assert.match(history[0].data.text, /request.*\n.*重新上传/);
  assert.equal(history[1].data.text, 'verified');
  assert.doesNotMatch(JSON.stringify(history), /private-id|rejected|internal/);
});

test('stream wire envelopes validate offsets and known messages but accept future event names', () => {
  const event = { conversationId: 'a', runId: null, id: 1, createdAt: 0, type: 'future', data: {} };
  assert.deepEqual(decodeFrame('agent', JSON.stringify(event))?.value, event);
  assert.equal(
    decodeFrame('agent', JSON.stringify({ ...event, type: 'conversation.title' })),
    null,
  );
  assert.equal(decodeFrame('agent', '{'), null);
  const chunk = { conversationId: 'a', runId: 'r', messageId: 'm', text: '好', offset: 2 };
  assert.deepEqual(decodeFrame('delta', JSON.stringify(chunk))?.value, chunk);
  assert.equal(decodeFrame('delta', JSON.stringify({ ...chunk, offset: -1 })), null);
});

test('afterCommit respects savepoints and outer rollback', (t) => {
  const s = new Store(':memory:');
  t.after(() => s.close());
  const seen: number[] = [];
  s.transaction(() => {
    s.afterCommit(() => seen.push(1));
    assert.throws(() =>
      s.transaction(() => {
        s.afterCommit(() => seen.push(2));
        throw Error('abort inner');
      }),
    );
    s.transaction(() => s.afterCommit(() => seen.push(3)));
    assert.deepEqual(seen, []);
  });
  assert.throws(() =>
    s.transaction(() => {
      s.afterCommit(() => seen.push(4));
      throw Error('abort outer');
    }),
  );
  assert.deepEqual(seen, [1, 3]);
});

test('shell selects the current and live trees without historical checkpoints', (t) => {
  const s = new Store(':memory:');
  t.after(() => s.close());
  s.transaction(() => {
    for (let i = 0; i < 10000; i++)
      s.put('run', {
        id: String(i),
        conversationId: i === 7 ? 'child' : 'c',
        createdAt: i,
        parentRunId: i === 7 ? '5' : null,
        status: i === 4 ? 'running' : 'completed',
      });
  });
  const expected = shellRuns(s.runMetadata()).map((r) => r.id);
  const read = t.mock.method(s.db, 'prepare');
  assert.deepEqual(
    s.shellRunMetadata().map((r) => r.id),
    expected,
  );
  assert.deepEqual(expected, ['4', '5', '7', '9999']);
  assert(!read.mock.calls.some((c) => c.arguments[0].includes('run_checkpoint')));
});

test('a promoted lexical scope stays lexical when a session is searched too', async (t) => {
  const s = new Store(':memory:');
  const kb = new Knowledge(s);
  t.after(() => {
    kb.close();
    s.close();
  });
  kb.import('project:p', 'Project', 'alpha project');
  kb.import('session:c', 'Session', 'alpha session');
  s.put('retrieval-policy', {
    id: 'project:p',
    mode: 'lexical',
    fingerprint: kb.evaluationFingerprint(),
  });
  const result = await kb.queryReport(['session:c', 'project:p'], 'alpha');
  assert.deepEqual(result.retrievalDiagnostics.scopePolicies, [
    { scope: 'session:c', mode: 'hybrid' },
    { scope: 'project:p', mode: 'lexical' },
  ]);
  assert.deepEqual(result.results.map((r) => r.scope).sort(), ['project:p', 'session:c']);
  assert.equal(
    (await kb.queryReport(['project:p'], 'alpha')).retrievalDiagnostics.semanticStatus,
    'disabled_by_policy',
  );
  s.put('retrieval-policy', { id: 'project:p', mode: 'lexical', fingerprint: 'different config' });
  assert.notEqual(
    (await kb.queryReport(['project:p'], 'alpha')).retrievalDiagnostics.semanticStatus,
    'disabled_by_policy',
  );
});

test('attachment previews use the same Chinese and Unicode encodings as document extraction', () => {
  assert.equal(decodePreview(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), false).text, '中文');
  assert.equal(decodePreview(Buffer.from('\ufeff中文', 'utf16le'), false).text, '中文');
  assert.equal(decodePreview(Buffer.from('完整文本', 'utf8'), false).text, '完整文本');
  assert.throws(() => decodePreview(Buffer.from([0, 0, 0, 0]), false));
});
