import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../server/storage/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Run } from '../shared/types.js';

const msg = (content: string) => ({ role: 'user' as const, content });
const big = msg('历史正文'.repeat(6000));
test('thousand-turn history has a bounded physical prefix, survives reopen and isolates conversations', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-blocks-'));
  const path = join(root, 'fixture.sqlite');
  let store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const checkpoints = [big];
  let naive = 0;
  const timings: number[] = [];
  for (let i = 0; i < 1000; i++) {
    checkpoints.push(msg('turn-' + i));
    const start = performance.now();
    store.put('run', {
      id: 'r' + i,
      conversationId: 'c',
      status: 'completed',
      createdAt: i,
      checkpoints,
    });
    timings.push(performance.now() - start);
    naive += Buffer.byteLength(JSON.stringify(checkpoints));
  }
  const bytes =
    Number(
      store.db.prepare('SELECT sum(octet_length(data)) AS n FROM checkpoint_blocks').get()?.n,
    ) +
    Number(store.db.prepare('SELECT sum(octet_length(data)) AS n FROM run_checkpoints').get()?.n);
  t.diagnostic('logical bytes ' + naive + ' vs manifest+block bytes ' + bytes);
  assert.ok(bytes < naive / 10);
  store.appendCheckpoint('r999', msg('extra'));
  store.close();
  store = new Store(path);
  t.diagnostic('fixture store.put p95 (ms): ' + timings.sort((a, b) => a - b)[949].toFixed(2));
  for (let i = 0; i < 999; i++)
    assert.deepEqual(store.get<Run>('run', 'r' + i).checkpoints, checkpoints.slice(0, i + 2));
  store.put('run', { id: 'other', conversationId: 'b', status: 'completed', checkpoints: [big] });
  assert.equal(
    store.db.prepare('select count(distinct scope) n from checkpoint_blocks').get()?.n,
    2,
  );
  store.remove('run', 'r0');
  assert.deepEqual(store.get<Run>('run', 'r999').checkpoints, [...checkpoints, msg('extra')]);
  store.put('run', {
    id: 'other',
    conversationId: 'b',
    status: 'completed',
    checkpoints: [msg('short')],
  });
  assert.equal(
    store.db.prepare("select count(*) n from checkpoint_blocks where scope='b'").get()?.n,
    0,
  );
  assert.throws(
    () =>
      store.transaction(() => {
        store.db.exec("update checkpoint_blocks set data='[]' where scope='c'");
        store.get('run', 'r1');
      }),
    { code: 'RECORD_CORRUPT' },
  );
  assert.deepEqual(store.get<Run>('run', 'r1').checkpoints, checkpoints.slice(0, 3));
});
test('legacy inline bases, repeated blocks and nested transaction rollback', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('run', { id: 'r', conversationId: 'c', checkpoints: [] });
  store.db.prepare("update run_checkpoints set data=? where id='r'").run(JSON.stringify([big]));
  store.appendCheckpoint('r', big);
  const old = store.get<Run>('run', 'r');
  assert.deepEqual(old.checkpoints, [big, big]);
  assert.throws(
    () =>
      store.transaction(() => {
        store.put('run', old);
        throw Error('abort');
      }),
    /abort/,
  );
  assert.equal(store.db.prepare('select count(*) n from checkpoint_blocks').get()?.n, 0);
  store.put('run', old);
  assert.deepEqual(store.get<Run>('run', 'r').checkpoints, [big, big]);
  assert.equal(store.db.prepare('select count(*) n from checkpoint_blocks').get()?.n, 1);
  store.remove('run', 'r');
  assert.equal(store.db.prepare('select count(*) n from checkpoint_blocks').get()?.n, 0);
});
