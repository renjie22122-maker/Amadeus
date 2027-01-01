import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/storage/store.js';
import { MaintenanceEvidence } from '../server/services/maintenance-evidence.js';
import { serviceResponsiveness } from '../server/services/responsiveness.js';

test('type and run cursors are exclusive and retain event ordering across interleaved conversations', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  assert.equal(store.latestEventId('c'), 0);
  const a = store.event('c', 'r', 'tool.completed', { name: 'first' });
  const b = store.event('c', 's', 'tool.completed', { name: 'other' });
  const c = store.event('c', 'r', 'tool.started', {});
  const d = store.event('c', 'r', 'tool.completed', { name: 'last' });
  store.event('x', 's', 'tool.completed', {});
  assert.deepEqual(store.events('c', a.id), [b, c, d]);
  assert.deepEqual(store.events('c', a.id, 'tool.completed'), [b, d]);
  assert.deepEqual(store.events('c', d.id, 'tool.completed'), []);
  assert.deepEqual(store.eventsForRun('r', ['tool.completed'], a.id), [d]);
  assert.deepEqual(store.eventsForRun('r', undefined, a.id), [c, d]);
  assert.equal(store.latestEventId('c'), d.id);
});

function auto(store: Store) {
  return Number(store.db.prepare('PRAGMA wal_autocheckpoint').get()?.wal_autocheckpoint);
}
async function until(ready: () => boolean) {
  const deadline = performance.now() + 18000;
  while (!ready()) {
    assert.ok(performance.now() < deadline, 'WAL maintenance did not become ready in time');
    await delay(30);
  }
}

test(
  'background WAL checkpoint runs on a disposable file database and closes without losing writes',
  { timeout: 35000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'amadeus-wal-'));
    const path = join(dir, 'test.sqlite');
    const store = new Store(path);
    store.db.exec('PRAGMA wal_autocheckpoint=321');
    const prior = auto(store);
    const sync = store.db.prepare('PRAGMA synchronous').get()?.synchronous;
    const service = serviceResponsiveness(store, true);
    let reopened: Store | undefined;
    try {
      await until(() => service.status().mode !== 'automatic');
      assert.equal(service.status().mode, 'background');
      assert.equal(auto(store), 0);
      assert.equal(store.db.prepare('PRAGMA synchronous').get()?.synchronous, sync);
      const previous = service.status().checkpoint?.at;
      store.transaction(() => {
        for (let i = 0; i < 64; i++)
          store.event('w', 'r', 'tool.completed', { output: 'test'.repeat(4096) });
      });
      await until(
        () => !!service.status().checkpoint && service.status().checkpoint?.at !== previous,
      );
      const state = service.status();
      assert.equal(state.failures, 0);
      assert.ok(state.checkpoint && state.checkpoint.pages > 0);
      assert.ok(state.checkpoint.flushed > 0 && state.checkpoint.flushed <= state.checkpoint.pages);
      t.diagnostic('background PASSIVE checkpoint ' + JSON.stringify(state.checkpoint));
      await service.close();
      await service.close();
      assert.equal(auto(store), prior);
      store.event('w', 'r', 'tool.completed', { marker: 'after worker stopped' });
      store.close();
      reopened = new Store(path);
      assert.equal(reopened.events('w').length, 65);
      assert.equal(reopened.events('w').at(-1)?.data.marker, 'after worker stopped');
    } finally {
      await service.close();
      if (store.db.isOpen) store.close();
      reopened?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('in-memory databases keep automatic maintenance and never launch the checkpoint worker', async () => {
  const store = new Store(':memory:');
  const before = auto(store);
  const service = serviceResponsiveness(store, true);
  try {
    assert.equal(service.status().mode, 'automatic');
    assert.equal(auto(store), before);
    assert.equal(service.status().checkpoint, undefined);
  } finally {
    await service.close();
    store.close();
  }
});

test('evidence refresh filters by chat, outcome and type, rechecks deletions and merges new receipts', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const evidence = new MaintenanceEvidence(store);
  const signal = new AbortController().signal;
  await evidence.warm('c', signal);
  assert.deepEqual(evidence.current('c'), []);
  const ids: number[] = [];
  store.transaction(() => {
    for (let n = 0; n < 512; n++) {
      const data =
        n % 4 === 0
          ? { verification: { passed: n % 8 === 0 } }
          : n % 4 === 1
            ? { outcome: { status: 'failed' } }
            : n % 4 === 2
              ? { outcome: { status: 'unknown' } }
              : { verification: { passed: null } };
      const event = store.event('c', 'r', 'tool.completed', { ...data, output: 'x'.repeat(2048) });
      if (n % 4 <= 1) ids.push(event.id);
    }
  });
  const other = store.event('other', 'r', 'tool.completed', { outcome: { status: 'failed' } });
  store.event('c', 'r', 'tool.started', { verification: { passed: true } });
  const signalIds = () => evidence.current('c').map((row) => row.id);
  const start = performance.now();
  const pending = evidence.warm('c', signal);
  await tick();
  assert.equal(store.db.isTransaction, false);
  const last = store.event('c', 'r', 'tool.completed', { verification: { passed: true } });
  await pending;
  ids.push(last.id);
  const warmed = performance.now();
  assert.deepEqual(signalIds(), ids);
  t.diagnostic(
    '512 receipts, warm ' +
      Math.round(warmed - start) +
      ' ms, candidate read ' +
      Math.round(performance.now() - warmed) +
      ' ms',
  );
  assert.deepEqual(
    evidence.current('other').map((row) => row.id),
    [other.id],
  );
  await evidence.warm('c', signal);
  assert.deepEqual(signalIds(), ids);
  const removed = ids.splice(121, 1)[0];
  store.db.prepare('DELETE FROM events WHERE id=?').run(removed);
  assert.deepEqual(signalIds(), ids);
  store.db.prepare('DELETE FROM events WHERE id=?').run(ids.pop()!);
  await evidence.warm('c', signal);
  assert.deepEqual(signalIds(), ids);
  const added = store.event('c', 'r', 'tool.completed', { outcome: { status: 'failed' } });
  ids.push(added.id);
  await evidence.warm('c', signal);
  assert.deepEqual(signalIds(), ids);
  store.db.prepare("DELETE FROM events WHERE conversation_id='c'").run();
  assert.deepEqual(signalIds(), []);
  await evidence.warm('c', signal);
  assert.deepEqual(signalIds(), []);
});

test('a cancelled evidence warmup can resume without duplicated or skipped verification events', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const index = new MaintenanceEvidence(store);
  const parent = new AbortController();
  store.event('c', 'r', 'tool.completed', { verification: { passed: false } });
  await index.warm('c', parent.signal);
  for (let i = 0; i < 160; i++)
    store.event('c', 'r', 'tool.completed', { outcome: { status: 'failed' } });
  const warming = index.warm('c', parent.signal);
  parent.abort();
  await assert.rejects(warming, { name: 'AbortError' });
  const expected = store.events('c').map((row) => row.id);
  assert.deepEqual(
    index.current('c').map((row) => row.id),
    expected,
  );
  await index.warm('c', new AbortController().signal);
  assert.deepEqual(
    index.current('c').map((row) => row.id),
    expected,
  );
});
