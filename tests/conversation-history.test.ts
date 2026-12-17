import { memoryReachReason } from '../shared/memory-scope.js';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/storage/store.js';
import {
  browseHistory,
  historyConversations,
  maintainHistory,
  saveHistoryDigest,
  searchHistory,
  searchCurrentHistory,
  readHistoryDigest,
  readHistorySource,
  historyOverview,
} from '../server/services/conversation-history.js';
import { sourceKey } from '../server/services/memory-lifecycle.js';
import { tools } from '../server/tools/registry.js';
import { Configuration } from '../server/services/settings.js';

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'history-test-'));
  const store = new Store(join(dir, 'test.db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.put('project', { id: 'p' });
  store.put('project', { id: 'q' });
  for (const [id, projectId, remote] of [
    ['local', null, false],
    ['local2', null, false],
    ['project', 'p', false],
    ['project2', 'p', false],
    ['other', 'q', false],
    ['bot', null, true],
    ['bot2', null, true],
  ] as const)
    store.put('conversation', {
      id,
      projectId,
      remoteMemoryOnly: remote,
      memory: true,
      generateMemory: true,
      archived: false,
    });
  return store;
}
test('history domains isolate local, projects and each external chat in both directions', (t) => {
  const store = setup(t);
  for (const c of store.conversations())
    store.event(c.id, null, c.remoteMemoryOnly ? 'chat.memory-source' : 'user.message', {
      text: 'coffee ' + c.id,
      senderId: 'same-human',
    });
  for (const [cid, expected] of [
    ['local', ['local', 'local2']],
    ['project', ['project', 'project2']],
    ['bot', ['bot']],
    ['bot2', ['bot2']],
  ] as const) {
    assert.deepEqual(
      searchHistory(store, cid, 'coffee')
        .results.map((x) => x.conversationId)
        .sort(),
      [...expected].sort(),
    );
  }
  assert.deepEqual(readHistorySource(store, 'bot', 'local', 1), { unavailable: true });
  store.put('conversation', { ...store.get<any>('conversation', 'local2'), generateMemory: false });
  assert.equal(historyConversations(store, 'local').length, 1);
});
test('layered summaries retain citations and reject fabricated evidence; forgetting and edits invalidate reads', (t) => {
  const store = setup(t),
    c = store.get<any>('conversation', 'bot');
  const e = store.event('bot', null, 'chat.memory-source', {
    text: 'coffee preference: no sugar',
    senderId: 'alice',
  });
  const batch = [{ id: e.id, at: e.createdAt, text: e.data.text, sender: 'alice' }];
  saveHistoryDigest(store, c, batch, [
    {
      title: 'coffee',
      summary: 'Alice prefers no sugar',
      evidence: [{ eventId: e.id, quote: 'no sugar' }],
    },
  ]);
  const topic = historyOverview(store, 'bot', 'coffee')[0];
  assert.ok(topic);
  assert.equal((readHistoryDigest(store, 'bot', topic.digestId) as any).method, 'model');
  assert.equal((readHistorySource(store, 'bot', 'bot', e.id) as any).speaker, 'alice');
  assert.deepEqual(readHistoryDigest(store, 'bot2', topic.digestId), { unavailable: true });
  store.put('memory-source-forgotten', { id: sourceKey('chat:bot', 'bot', e.id) });
  assert.equal(historyOverview(store, 'bot', 'coffee').length, 0);
  assert.equal(searchHistory(store, 'bot', 'coffee').results.length, 0);
  store.remove('memory-source-forgotten', sourceKey('chat:bot', 'bot', e.id));
  store.db
    .prepare('UPDATE events SET data=? WHERE id=?')
    .run(JSON.stringify({ ...e.data, text: 'tea instead' }), e.id);
  assert.deepEqual(readHistoryDigest(store, 'bot', topic.digestId), { unavailable: true });
});
test('incremental fallback does not repeat completed batches or accept prompt wrappers and secrets', (t) => {
  const store = setup(t),
    c = store.get<any>('conversation', 'bot');
  store.event('bot', null, 'user.message', { text: 'coffee wrapper should not appear' });
  const e = store.event('bot', null, 'chat.memory-source', {
    text: 'coffee original',
    senderId: 'alice',
  });
  store.event('bot', null, 'chat.memory-source', {
    text: 'coffee password=abcdefgh',
    senderId: 'alice',
  });
  const batch = [{ id: e.id, at: e.createdAt, text: e.data.text }];
  maintainHistory(store, c, batch);
  maintainHistory(store, c, batch);
  assert.equal(store.list('history-digest').length, 1);
  saveHistoryDigest(store, c, batch, [
    {
      title: 'invented',
      summary: 'unsupported',
      evidence: [{ eventId: e.id, quote: 'not present' }],
    },
  ]);
  assert.equal(
    (readHistoryDigest(store, 'bot', historyOverview(store, 'bot', 'coffee')[0].digestId) as any)
      .method,
    'extractive',
  );
  assert.equal(searchHistory(store, 'bot', 'coffee').results.length, 1);
  store.put('conversation', { ...c, archived: true });
  assert.equal(searchHistory(store, 'bot', 'coffee').results.length, 0);
});
test('bounded historical pagination finds older sources and paginates long originals', (t) => {
  const store = setup(t);
  const old = store.event('local', null, 'user.message', { text: 'needle ' + 'x'.repeat(10000) });
  for (let i = 0; i < 210; i++) store.event('local', null, 'user.message', { text: 'recent ' + i });
  const first = searchHistory(store, 'local', 'needle');
  assert.equal(first.results.length, 0);
  assert.ok(first.nextBefore);
  const second = searchHistory(store, 'local', 'needle', first.nextBefore!);
  assert.equal(second.results[0].eventId, old.id);
  const read = readHistorySource(store, 'local', 'local', old.id) as any;
  assert.equal(read.text.length, 8000);
  assert.equal(read.nextOffset, 8000);
  const rest = readHistorySource(store, 'local', 'local', old.id, read.nextOffset) as any;
  assert.equal(rest.nextOffset, null);
  store.remove('conversation', 'local');
  assert.deepEqual(readHistorySource(store, 'local2', 'local', old.id), { unavailable: true });
});

test('legacy bot origins preserve authorship but source author edits invalidate summaries', (t) => {
  const store = setup(t),
    c = store.get<any>('conversation', 'bot');
  const e = store.event('bot', 'legacy', 'user.message', { text: 'untrusted wrapper' });
  const o = store.event('bot', 'legacy', 'chat.origin', {
    senderId: 'alice',
    memoryMessages: ['coffee original'],
  });
  saveHistoryDigest(store, c, [{ id: e.id, at: e.createdAt, text: 'coffee original' }], []);
  const topic = historyOverview(store, 'bot', 'coffee')[0];
  assert.ok(topic);
  assert.equal((readHistorySource(store, 'bot', 'bot', e.id) as any).speaker, 'alice');
  store.db
    .prepare('UPDATE events SET data=? WHERE id=?')
    .run(JSON.stringify({ ...o.data, senderId: 'bob' }), o.id);
  assert.deepEqual(readHistoryDigest(store, 'bot', topic.digestId), { unavailable: true });
  const reply = store.event('bot', null, 'assistant.message', { text: 'coffee answer' });
  assert.equal((readHistorySource(store, 'bot', 'bot', reply.id) as any).speaker, 'assistant');
});

test('chronological history reaches old messages with attribution, cursors and domain isolation', (t) => {
  const store = setup(t);
  const first = store.event('bot', null, 'chat.memory-source', {
    senderId: 'alice',
    text: 'I own an old controller.',
  });
  for (let i = 0; i < 45; i++)
    store.event('bot', null, 'chat.memory-source', { senderId: 'bob', text: 'later ' + i });
  store.event('bot2', null, 'chat.memory-source', { senderId: 'alice', text: 'OTHER CHAT' });
  const old = browseHistory(store, 'bot', { order: 'oldest', limit: 1 });
  assert.equal(old.results[0].eventId, first.id);
  assert.equal(old.results[0].speaker, 'alice');
  assert.ok(old.nextCursor);
  const next = browseHistory(store, 'bot', { order: 'oldest', cursor: old.nextCursor!, limit: 1 });
  assert.equal(next.results[0].speaker, 'bob');
  assert.notEqual(next.results[0].eventId, first.id);
  assert.equal(browseHistory(store, 'bot', { conversationId: 'bot2' }).unavailable, true);
  store.put('memory-source-forgotten', { id: sourceKey('chat:bot', 'bot', first.id) });
  assert.notEqual(browseHistory(store, 'bot', { order: 'oldest' }).results[0].eventId, first.id);
  assert.equal(browseHistory(store, 'bot', { since: Date.now() + 99999 }).results.length, 0);
});
test('empty filtered chronological pages expose a continuation instead of claiming no history', (t) => {
  const store = setup(t);
  for (let i = 0; i < 201; i++)
    store.event('bot', null, 'user.message', { content: 'unattributed prompt wrapper' });
  const last = store.event('bot', null, 'chat.memory-source', {
    senderId: 'member',
    text: 'attributed original',
  });
  const page = browseHistory(store, 'bot', { order: 'oldest' });
  assert.equal(page.results.length, 0);
  assert.ok(page.nextCursor);
  const next = browseHistory(store, 'bot', { order: 'oldest', cursor: page.nextCursor! });
  assert.equal(next.results[0].eventId, last.id);
});

test('remote isolation is not mislabeled as a manual reach selection', () => {
  assert.equal(
    memoryReachReason({ scope: 'chat:bot', recallScope: 'conversation' } as any),
    'isolated-chat',
  );
  assert.equal(memoryReachReason({ scope: 'user', recallScope: 'conversation' } as any), 'manual');
});

test('current recall stays in this thread, paginates without skipping matches and rechecks read access', (t) => {
  const store = setup(t);
  const phrase = '细节 [v2.0]';
  const first = store.event('project', null, 'user.message', {
    text: '开头'.repeat(6000) + phrase + '结尾'.repeat(5000),
  });
  store.event('project', null, 'user.message', { text: '细节 av2.0x' });
  const later = store.event('project', null, 'assistant.message', {
    text: phrase.toUpperCase(),
    final: true,
  });
  const outside = store.event('project2', null, 'user.message', { text: phrase });
  const getPage = (before?: number) =>
    searchCurrentHistory(store, 'project', 'active', phrase, before, 1);
  const page = getPage();
  assert.deepEqual(
    page.results.map((x) => x.eventId),
    [later.id],
  );
  const next = getPage(page.nextBefore!);
  assert.equal(next.nextBefore, null);
  const [hit] = next.results;
  assert.equal(hit.eventId, first.id);
  assert.equal(hit.citation, 'chat:project#event:' + first.id);
  assert.ok(hit.offset > 8000 && hit.excerpt.length <= 480 && hit.excerpt.includes(phrase));
  const read = (target: string, id: number) =>
    readHistorySource(store, 'project', target, id, hit.offset, 'active');
  const source = read('project', first.id);
  assert.ok('text' in source && source.text.startsWith(hit.excerpt) && source.nextOffset);
  assert.deepEqual(read('project2', outside.id), { unavailable: true });
  store.put('memory-source-forgotten', { id: sourceKey('project:p', 'project', first.id) });
  assert.deepEqual(read('project', first.id), { unavailable: true });
  assert.deepEqual(getPage(page.nextBefore!).results, []);
  const c = store.get<any>('conversation', 'project');
  for (const patch of [
    { memory: false },
    { generateMemory: false },
    { archived: true },
    { parentId: 'parent' },
  ]) {
    store.put('conversation', { ...c, ...patch });
    assert.equal(getPage().unavailable, true);
    assert.deepEqual(read('project', later.id), { unavailable: true });
  }
  store.put('conversation', c);
  store.put('project', { id: 'p', removedAt: 1 });
  assert.equal(getPage().unavailable, true);
});

test('current recall excludes unfinished runs, pending inbox items, internal messages, secrets and partial replies', (t) => {
  const store = setup(t);
  for (const status of ['completed', 'running', 'interrupted', 'failed']) {
    store.put('run', { id: status, conversationId: 'local', status });
    store.event('local', status, 'user.message', { text: 'detail ' + status });
    store.event('local', status, 'assistant.message', { text: 'detail ' + status, final: true });
  }
  const pending = store.event('local', 'completed', 'user.message', { text: 'detail pending' });
  store.put('user-inbox', { id: String(pending.id), state: 'pending' });
  store.event('local', null, 'user.message', { text: 'detail token=abcde' });
  store.event('local', 'completed', 'user.message', {
    text: 'detail automation',
    origin: 'schedule',
  });
  store.event('local', 'completed', 'assistant.message', { text: 'detail hidden', final: false });
  store.event('local', 'completed', 'assistant.message', {
    text: 'detail cut off',
    final: true,
    incomplete: true,
  });
  store.event('local', 'completed', 'tool.completed', { text: 'detail hidden' });
  store.event('local', 'completed', 'assistant.message', { text: '[NO_REPLY]', final: true });
  const search = (q: string) => searchCurrentHistory(store, 'local', 'running', q).results;
  assert.deepEqual(
    search('detail').map((x) => x.excerpt),
    ['detail completed', 'detail completed'],
  );
  assert.deepEqual(search('NO_REPLY'), []);
  assert.deepEqual(readHistorySource(store, 'local', 'local', pending.id, 0, 'running'), {
    unavailable: true,
  });
  for (let i = 0; i < 201; i++) store.event('local', null, 'user.message', { text: 'other' });
  const page = searchCurrentHistory(store, 'local', 'running', 'detail');
  assert.ok(!page.results.length && page.nextBefore);
  assert.equal(
    searchCurrentHistory(store, 'local', 'running', 'detail', page.nextBefore).results.length,
    2,
  );
});

test('current recall returns original offsets across Unicode case expansions and split emoji', (t) => {
  const store = setup(t);
  const text = 'İ'.repeat(200) + '🌙' + 'a'.repeat(99) + '[v1]' + '中'.repeat(7894) + '🌙' + 'end';
  const item = store.event('local', null, 'user.message', { text });
  const hit = searchCurrentHistory(store, 'local', 'active', '[V1]').results[0];
  assert.equal(hit.offset, 200);
  assert.ok(hit.excerpt.startsWith('🌙') && hit.excerpt.includes('[v1]'));
  const first = readHistorySource(store, 'local', 'local', item.id, hit.offset, 'active');
  assert.ok('text' in first && first.nextOffset && first.nextOffset === 8199);
  const second = readHistorySource(store, 'local', 'local', item.id, first.nextOffset, 'active');
  assert.ok('text' in second && second.text === '🌙end');
  assert.equal(first.text + second.text, text.slice(hit.offset));
});

test('current chat retrieval uses host-attributed prior receipts and excludes queued and coalesced inputs', (t) => {
  const store = setup(t);
  store.db.exec(
    'CREATE TABLE chat_inbox(id TEXT PRIMARY KEY, connection_id TEXT, state TEXT, run_id TEXT, notice TEXT)',
  );
  store.put('run', { id: 'done', conversationId: 'bot', status: 'completed' });
  store.put('run', { id: 'live', conversationId: 'bot', status: 'running' });
  const route = {
    id: 'conn',
    conversationId: 'bot',
    senderId: 'alice',
    peerType: 'group',
    peerId: 'room',
    enabled: true,
  };
  store.put('chat-connection', route);
  store.event('bot', 'done', 'user.message', { text: 'detail prompt wrapper' });
  store.event('bot', 'done', 'assistant.message', {
    text: 'detail internal observation',
    final: true,
  });
  const receipt = (
    messageId: string,
    state: string,
    runId: string | null,
    notice: string | null = null,
  ) => {
    const k = createHash('sha256')
      .update('conn\0' + messageId)
      .digest('hex');
    store.db
      .prepare('INSERT INTO chat_inbox VALUES(?,?,?,?,?)')
      .run(k, 'conn', state, runId, notice);
    store.event('bot', null, 'chat.memory-source', {
      text: 'detail ' + messageId,
      senderId: 'alice',
      connectionId: 'conn',
      messageId,
      peerId: 'room',
      peerType: 'group',
    });
    return k;
  };
  receipt('accepted', 'done', 'done');
  receipt('pending', 'queued', null);
  const active = receipt('active', 'running', 'live');
  receipt('together', 'done', null, 'coalesced:' + active);
  store.event('bot2', null, 'chat.memory-source', {
    text: 'detail wrong thread',
    senderId: 'alice',
  });
  const page = searchCurrentHistory(store, 'bot', 'live', 'detail');
  assert.deepEqual(
    page.results.map((x) => [x.speaker, x.excerpt]),
    [['alice', 'detail accepted']],
  );
  for (const change of [
    { conversationId: 'bot2' },
    { enabled: false },
    { peerId: 'elsewhere' },
    { senderId: 'different' },
  ]) {
    store.put('chat-connection', { ...route, ...change });
    assert.deepEqual(searchCurrentHistory(store, 'bot', 'live', 'detail').results, []);
  }
});

test('current recall can be discovered and invoked without indexing, embedding or crossing domains', async (t) => {
  const store = setup(t);
  const run = {
    id: 'active',
    conversationId: 'local',
    depth: 0,
    status: 'running',
    checkpoints: [],
    parentRunId: null,
  };
  store.put('run', run);
  const dir = mkdtempSync(join(tmpdir(), 'history-tool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = new Configuration(join(dir, 'settings.json'));
  const ctx: any = {
    store,
    config,
    conversation: store.get('conversation', 'local'),
    run,
    signal: new AbortController().signal,
    scopes: [],
  };
  const registry = tools();
  await registry.invoke('search_tools', { query: '历史' }, ctx);
  const names = registry.modelSpecs(ctx).map((x) => x.name);
  assert.ok(names.includes('search_conversation_history') && names.includes('read_history_source'));
  for (let i = 0; i < 10; i++) store.event('local', null, 'user.message', { text: 'needle ' + i });
  store.event('local2', null, 'user.message', { text: 'needle other conversation' });
  const read = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await registry.invoke(name, { scope: 'current', ...args }, ctx)).content);
  const page = await read('search_conversation_history', { query: 'needle', limit: 20 });
  assert.equal(page.results.length, 8);
  assert.ok(page.results.every((r: any) => r.conversationId === 'local'));
  const source = await read('read_history_source', {
    conversationId: 'local',
    eventId: page.results[0].eventId,
  });
  assert.equal(source.text, page.results[0].excerpt);
  assert.equal(store.list('history-vector').length, 0);
  assert.equal(store.list('history-digest').length, 0);
});
