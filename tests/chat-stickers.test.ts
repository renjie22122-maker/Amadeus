import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, id } from '../server/storage/store.js';
import {
  listChatStickers,
  saveChatSticker,
  stickerReferences,
  removeChatSticker,
} from '../server/services/chat-stickers.js';
import type { ChatConnection } from '../shared/chat-connections.js';
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'stickers-')),
    store = new Store(join(dir, 'test.db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const c = {
    id: id(),
    transport: 'onebot11',
    conversationId: 'chat',
    accountId: 'bot',
    peerId: 'group',
    peerType: 'group',
    endpoint: 'ws://127.0.0.1:3009',
  } as ChatConnection;
  function image(chat = 'chat', hash = 'abc') {
    const key = id(),
      path = join(dir, key + '.png');
    writeFileSync(path, Buffer.from('image fixture'));
    store.put('attachment', {
      id: key,
      path,
      mime: 'image/png',
      sha256: hash,
      conversationId: chat,
      messageEventId: 1,
    });
    return 'attachment:' + key;
  }
  return { store, c, image };
}
test('library deduplicates bytes, updates labels and preserves originals on removal', (t) => {
  const { store, c, image } = fixture(t),
    ref = image();
  const x = saveChatSticker(store, c, { reference: ref, name: 'happy', tags: ['smile', 'smile'] });
  const y = saveChatSticker(store, c, { reference: image(), name: 'joy', tags: ['smile'] });
  assert.equal(x.id, y.id);
  assert.equal(listChatStickers(store, c, 'JOY').total, 1);
  assert.deepEqual(stickerReferences(store, c, [y.id]), [y.reference]);
  removeChatSticker(store, c, y.id);
  assert.equal(listChatStickers(store, c).total, 0);
  assert.ok(store.maybe('attachment', ref.slice(11)));
});
test('library cannot leak across conversation, peer, account or endpoint', (t) => {
  const { store, c, image } = fixture(t),
    x = saveChatSticker(store, c, { reference: image(), name: 'x' });
  assert.throws(() => saveChatSticker(store, c, { reference: image('other'), name: 'x' }));
  for (const change of [
    { conversationId: 'other' },
    { peerId: 'other' },
    { accountId: 'other' },
    { endpoint: 'ws://127.0.0.1:9999' },
  ]) {
    const other = { ...c, ...change };
    assert.equal(listChatStickers(store, other).total, 0);
    assert.throws(() => stickerReferences(store, other, [x.id]));
    assert.throws(() => removeChatSticker(store, other, x.id));
  }
});
test('missing files and unattached files cannot masquerade as sendable stickers', (t) => {
  const { store, c, image } = fixture(t),
    ref = image(),
    x = saveChatSticker(store, c, { reference: ref, name: 'x' });
  const a = store.get<any>('attachment', ref.slice(11));
  rmSync(a.path);
  assert.equal(listChatStickers(store, c).items[0].available, false);
  assert.throws(() => stickerReferences(store, c, [x.id]));
  const ref2 = image(),
    a2 = store.get<any>('attachment', ref2.slice(11));
  store.put('attachment', { ...a2, messageEventId: undefined });
  assert.throws(() => saveChatSticker(store, c, { reference: ref2, name: 'x' }));
});

test('favorites importer uses the declared API, deduplicates and never sends messages', async (t) => {
  const { store, c } = fixture(t);
  const { ChatTransports } = await import('../server/services/chat-transports.js');
  const dir = mkdtempSync(join(tmpdir(), 'sticker-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const transports: any = new ChatTransports({ store, directory: dir } as any);
  const session = { abort: new AbortController() };
  transports.chatSession = () => session;
  transports.current = () => true;
  const actions: string[] = [];
  transports.socketRequest = async (_c: any, _s: any, action: string) => {
    actions.push(action);
    return ['https://example.com/1', 'https://example.com/1', 'https://example.com/fail'];
  };
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tZAAAAAASUVORK5CYII=',
    'base64',
  );
  transports.downloadMedia = async (url: string) => {
    if (url.endsWith('fail')) throw Error('unavailable');
    return png;
  };
  const result = await transports.importFavoriteStickers(c);
  assert.deepEqual(actions, ['fetch_custom_face_detail', 'fetch_custom_face']);
  assert.equal(result.imported.length, 1);
  assert.equal(result.failed, 1);
  assert.equal(listChatStickers(store, c).total, 1);
  assert.equal(listChatStickers(store, c).items[0].available, true);
  const again = await transports.importFavoriteStickers(c);
  assert.deepEqual(again.imported, result.imported);
  assert.equal(listChatStickers(store, c).total, 1);
});
test('favorites importer does not save after route changes during download', async (t) => {
  const { store, c } = fixture(t);
  const { ChatTransports } = await import('../server/services/chat-transports.js');
  const transports: any = new ChatTransports({ store } as any);
  let current = true;
  transports.chatSession = () => ({ abort: new AbortController() });
  transports.current = () => current;
  transports.socketRequest = async () => ['https://example.com/1'];
  transports.downloadMedia = async () => {
    current = false;
    return Buffer.from('89504e470d0a1a0a', 'hex');
  };
  const result = await transports.importFavoriteStickers(c);
  assert.equal(result.failed, 1);
  assert.equal(listChatStickers(store, c).total, 0);
});

test('reply plans resolve persistent stickers to local upload references without claiming delivery', async (t) => {
  const { store, c, image } = fixture(t);
  c.enabled = true;
  c.revision = 1;
  const { registerChatInteraction } = await import('../server/services/chat-interaction.js');
  registerChatInteraction({ store, get: () => c, authorize: () => {} } as any, {
    query: async () => [],
    importMedia: async () => [],
  });
  store.db.exec(
    'CREATE TABLE chat_inbox(id TEXT, connection_id TEXT, received_at INTEGER, state TEXT, text TEXT, run_id TEXT, sender_id TEXT)',
  );
  store.db
    .prepare(
      "INSERT INTO chat_inbox(id,connection_id,received_at,state,text,run_id) VALUES('active',?,?,'running','','r')",
    )
    .run(c.id, Date.now());
  const x = saveChatSticker(store, c, { reference: image(), name: 'reaction' }),
    defs: any[] = [];
  (await import('../server/tools/chat-tools.js')).installChatTools({
    add: (x: any) => defs.push(x),
  } as any);
  const tool = defs.find((x) => x.name === 'prepare_chat_reply'),
    checked: string[] = [];
  const ctx: any = {
    store,
    conversation: { id: c.conversationId },
    run: { id: 'r' },
    media: { streamOutput: (ref: string) => checked.push(ref) },
  };
  const result = JSON.parse(
    (await tool.run(tool.schema.parse({ stickerIds: [x.id], mediaOnly: true }), ctx)).content,
  );
  assert.equal(result.prepared, true);
  assert.equal(result.finalTextWillBeSent, false);
  assert.match(result.note, /not delivered/);
  assert.deepEqual(checked, [x.reference]);
  assert.deepEqual(store.get<any>('chat-reply-plan', 'r').references, [x.reference]);
  store.put('chat-proactive-run', { id: 'r', createdAt: Date.now() });
  await assert.rejects(() => tool.run(tool.schema.parse({}), ctx), /specify messages/);
  const planned = JSON.parse(
    (await tool.run(tool.schema.parse({ messages: ['hi'] }), ctx)).content,
  );
  assert.equal(planned.finalTextWillBeSent, false);
  assert.match(planned.note, /\[CHAT_PREPARED\]/);
  assert.equal(planned.delivery, undefined);
});

import { createHash } from 'node:crypto';
import { saveNativeFavorite, favoriteBytes } from '../server/services/chat-native-favorites.js';
function nativeFixture(t: any) {
  const f = fixture(t),
    bytes = Buffer.from('image fixture'),
    ref = f.image('chat', createHash('sha256').update(bytes).digest('hex'));
  return { ...f, bytes, ref, md5: createHash('md5').update(bytes).digest('hex') };
}
test('native favorite addition is verified from QQ details and repeated save does not add again', async (t) => {
  const { store, c, bytes, ref, md5 } = nativeFixture(t);
  let added = false,
    adds = 0;
  const request = async (action: string) => {
    if (action === 'add_custom_face') {
      added = true;
      adds++;
      return { result: 0 };
    }
    return added
      ? [{ md5: md5.toUpperCase(), resId: 'native-id', url: 'https://example.com/favorite' }]
      : [];
  };
  const input = { reference: ref, name: 'reaction' };
  const saved = await saveNativeFavorite(store, c, input, request, () => true);
  assert.equal(saved.native?.state, 'confirmed');
  await saveNativeFavorite(store, c, input, request, () => true);
  assert.equal(adds, 1);
  assert.deepEqual(
    await favoriteBytes(
      store,
      c,
      ref,
      request,
      async () => bytes,
      () => true,
    ),
    bytes,
  );
  assert.equal(
    await favoriteBytes(
      store,
      { ...c, peerId: 'other' },
      ref,
      request,
      async () => bytes,
      () => true,
    ),
    undefined,
  );
});
test('native add timeout is reconciled without replaying an unknown write', async (t) => {
  const { store, c, ref } = nativeFixture(t);
  let adds = 0;
  const request = async (action: string) => {
    if (action === 'add_custom_face') {
      adds++;
      throw Error('response lost');
    }
    return [];
  };
  const input = { reference: ref, name: 'reaction' };
  const first = await saveNativeFavorite(store, c, input, request, () => true);
  assert.equal(first.native?.state, 'unconfirmed');
  await saveNativeFavorite(store, c, input, request, () => true);
  assert.equal(adds, 1);
});
test('native read failure or mismatched bytes uses cache; route changes never fall through', async (t) => {
  const { store, c, ref, md5 } = nativeFixture(t);
  const request = async () => [{ md5, resId: 'native-id', url: 'https://example.com/favorite' }];
  await saveNativeFavorite(store, c, { reference: ref, name: 'x' }, request, () => true);
  assert.equal(
    await favoriteBytes(
      store,
      c,
      ref,
      request,
      async () => Buffer.from('wrong'),
      () => true,
    ),
    undefined,
  );
  assert.equal(
    await favoriteBytes(
      store,
      c,
      ref,
      async () => {
        throw Error('offline');
      },
      async () => Buffer.alloc(0),
      () => true,
    ),
    undefined,
  );
  await assert.rejects(
    () =>
      favoriteBytes(
        store,
        c,
        ref,
        request,
        async () => Buffer.from('wrong'),
        () => false,
      ),
    /Chat changed/,
  );
});
test('native collection failure stays visible, cache remains and changed input cannot be uploaded', async (t) => {
  const { store, c, ref } = nativeFixture(t);
  const x = await saveNativeFavorite(
    store,
    c,
    { reference: ref, name: 'x' },
    async (action) => (action === 'add_custom_face' ? { result: 1 } : []),
    () => true,
  );
  assert.equal(x.native?.state, 'failed');
  assert.equal(listChatStickers(store, c).items[0].available, true);
  writeFileSync(store.get<any>('attachment', ref.slice(11)).path, 'changed');
  let calls = 0;
  await assert.rejects(
    () =>
      saveNativeFavorite(
        store,
        c,
        { reference: ref, name: 'x' },
        async () => {
          calls++;
          return [];
        },
        () => true,
      ),
    /changed/,
  );
  assert.equal(calls, 0);
});

test('bounded native listing misses do not re-add a previously verified favorite', async (t) => {
  const { store, c, ref, md5 } = nativeFixture(t);
  const x = await saveNativeFavorite(
    store,
    c,
    { reference: ref, name: 'x' },
    async () => [{ md5, resId: 'r', url: 'https://example.com/i' }],
    () => true,
  );
  let calls = 0;
  const y = await saveNativeFavorite(
    store,
    c,
    { reference: ref, name: 'x' },
    async (action) => {
      assert.equal(action, 'fetch_custom_face_detail');
      calls++;
      return [];
    },
    () => true,
  );
  assert.equal(calls, 1);
  assert.deepEqual(y.native, x.native);
  const z = await saveNativeFavorite(
    store,
    c,
    { reference: ref, name: 'x' },
    async () => {
      throw Error('offline');
    },
    () => true,
  );
  assert.deepEqual(z.native, x.native);
});

test('no 500-entry capacity or lookup cutoff; pagination can reach older entries', (t) => {
  const { store, c, image } = fixture(t);
  for (let i = 0; i < 505; i++)
    saveChatSticker(store, c, { reference: image('chat', 'hash' + i), name: 'entry ' + i });
  assert.equal(listChatStickers(store, c).total, 505);
  assert.equal(listChatStickers(store, c, '', 500, 24).items.length, 5);
  assert.equal(listChatStickers(store, c, 'entry 0').total, 1);
});

test('pixel identity merges re-encoded files, keeps old references and separates chats', async (t) => {
  const { store, c, image } = fixture(t);
  const sharp = (await import('sharp')).default;
  const { createHash } = await import('node:crypto');
  const { reconcileChatStickers } = await import('../server/services/chat-stickers.js');
  const source = sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } });
  const refs: string[] = [];
  for (const compressionLevel of [0, 9]) {
    const bytes = await source.clone().png({ compressionLevel }).toBuffer();
    const ref = image('chat', createHash('sha256').update(bytes).digest('hex'));
    const a = store.get<any>('attachment', ref.slice(11));
    writeFileSync(a.path, bytes);
    refs.push(ref);
    saveChatSticker(store, c, { reference: ref, name: 'red' });
  }
  assert.equal(listChatStickers(store, c).total, 2);
  const old = listChatStickers(store, c).items;
  assert.equal((await reconcileChatStickers(store, c)).merged, 1);
  assert.equal(listChatStickers(store, c).total, 1);
  for (const row of old) assert.deepEqual(stickerReferences(store, c, [row.id]), [row.reference]);
  removeChatSticker(store, c, listChatStickers(store, c).items[0].id);
  await reconcileChatStickers(store, c);
  assert.equal(listChatStickers(store, c).total, 0);
  for (const ref of refs) assert.ok(store.maybe('attachment', ref.slice(11)));
});

test('full native catalog grows prefixes and stops when bridge repeats its capped catalog', async () => {
  const { fetchFavoriteCatalog } = await import('../server/services/chat-native-favorites.js');
  const calls: number[] = [];
  const rows = await fetchFavoriteCatalog(async (_action, p: any) => {
    calls.push(p.count);
    return Array.from({ length: Math.min(p.count, 600) }, (_, i) => 'url' + i);
  }, 'fetch_custom_face');
  assert.equal(rows.length, 600);
  assert.deepEqual(calls, [256, 512, 1024]);
  let attempts = 0;
  await fetchFavoriteCatalog(async () => {
    attempts++;
    return Array.from({ length: 512 }, (_, i) => 'url' + i);
  }, 'fetch_custom_face');
  assert.equal(attempts, 2);
});
