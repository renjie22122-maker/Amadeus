import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LabInventory } from '../server/services/lab-inventory.js';
import { LabStore } from '../server/services/lab-store.js';
import { Store } from '../server/storage/store.js';

const empty: LabInventory = { assets: [], findings: [], credentials: [], evidence: [] };
function inventory(id = 'A1'): LabInventory {
  return { ...empty, assets: [{ id, ownerAssigned: true, reviewed: false, inScope: true }] };
}
function setup(t: TestContext) {
  const db = new Store(':memory:');
  t.after(() => db.close());
  return { db, lab: new LabStore(db, 'p', 'c') };
}
const input = { code: 'LAB_STORE_INPUT' };
const conflict = { code: 'LAB_STORE_CONFLICT' };
const limit = { code: 'LAB_STORE_LIMIT' };

test('research snapshots stay out of ordinary records and are scoped by project and conversation', (t) => {
  const { db, lab } = setup(t);
  assert.deepEqual(lab.list(), []);
  assert.deepEqual(lab.history('W2'), []);
  assert.equal(lab.get('W2'), undefined);
  const exists = () =>
    db.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='lab_workspace_versions'").get();
  assert.equal(exists(), undefined);
  assert.throws(
    () =>
      db.transaction(() => {
        lab.commit('W1', 0, 'test', 'create', empty, false);
        throw Error('abort');
      }),
    /abort/,
  );
  assert.equal(exists(), undefined);
  lab.commit('W10', 0, 'test', 'create', empty, false);
  lab.commit('W2', 0, 'other', 'import', inventory(), false);
  for (const [project, conversation] of [
    ['p2', 'c'],
    ['p', 'c2'],
  ]) {
    const other = new LabStore(db, project, conversation);
    assert.deepEqual(other.list(), []);
    assert.equal(other.get('W2', 1), undefined);
    assert.deepEqual(other.history('W2'), []);
    other.commit('W2', 0, 'other', 'import', inventory('A2'), false);
  }
  assert.deepEqual(
    lab.list().map((x) => x.key),
    ['W2', 'W10'],
  );
  assert.deepEqual(lab.get('W2')?.data, inventory());
  assert.deepEqual(db.db.prepare('SELECT * FROM records').all(), []);
});

test('separate SQLite clients use compare-and-set and exact run identity after reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-lab-test-'));
  const path = join(dir, 'test.sqlite');
  t.after(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
    rmdirSync(dir);
  });
  const original = new Store(path);
  const first = (() => {
    try {
      return new LabStore(original, 'p', 'c').commit('W1', 0, 'r1', 'create', empty, false);
    } finally {
      original.close();
    }
  })();
  const left = new Store(path);
  const right = new Store(path);
  try {
    const a = new LabStore(left, 'p', 'c'),
      b = new LabStore(right, 'p', 'c');
    assert.deepEqual(a.get('W1'), first);
    assert.deepEqual(b.get('W1'), first);
    const second = a.commit('W1', 1, 'r2', 'asset', inventory(), false);
    assert.throws(() => b.commit('W1', 1, 'r3', 'asset', inventory('A2'), false), conflict);
    assert.deepEqual(b.commit('W1', 0, 'r1', 'create', empty, false), first);
    assert.deepEqual(b.commit('W1', 1, 'r2', 'asset', inventory(), false), second);
    assert.throws(() => b.commit('W2', 0, 'r1', 'create', empty, false), conflict);
    assert.throws(() => b.commit('W1', 2, 'r2', 'asset', inventory(), false), conflict);
    assert.throws(() => b.commit('W1', 1, 'r2', 'asset', inventory('A2'), false), conflict);
    assert.throws(() => b.commit('W1', 1, 'r2', 'update', inventory(), false), conflict);
    assert.deepEqual(b.list(), [second]);
    assert.equal(a.history('W1').length, 2);
  } finally {
    left.close();
    right.close();
  }
});

test('archiving locks edits and rollback creates a new version of this workspace only', (t) => {
  const { lab } = setup(t);
  lab.commit('W2', 0, 'other', 'import', inventory('A2'), false);
  lab.commit('W1', 0, 'r1', 'create', empty, false);
  const second = lab.commit('W1', 1, 'r2', 'asset', inventory(), false);
  assert.throws(() => lab.commit('W1', 2, 'r3', 'archive', inventory('A2'), true), conflict);
  lab.commit('W1', 2, 'r3', 'archive', inventory(), true);
  assert.throws(() => lab.commit('W1', 3, 'r4', 'asset', inventory(), false), {
    code: 'LAB_STORE_ARCHIVED',
  });
  assert.throws(() => lab.commit('W1', 3, 'r4', 'restore', inventory('A2'), false), conflict);
  lab.commit('W1', 3, 'r4', 'restore', inventory(), false);
  assert.throws(() => lab.commit('W1', 4, 'r5', 'rollback', inventory('A2'), false), conflict);
  const rollback = lab.commit('W1', 4, 'r5', 'rollback', empty, false);
  assert.deepEqual(lab.get('W1'), rollback);
  assert.deepEqual(lab.get('W1', 2), second);
  assert.deepEqual(
    lab.history('W1').map((m) => [m.version, 'data' in m]),
    [
      [5, false],
      [4, false],
      [3, false],
      [2, false],
      [1, false],
    ],
  );
});

test('rejects invalid keys, raw content and damaged stored snapshots without leaking text', (t) => {
  const { db, lab } = setup(t);
  assert.throws(() => new LabStore(db, '', 'c'), { code: 'LAB_STORE_SCOPE' });
  for (const key of ['W0', 'W01', 'W10000', 'W1/secret']) {
    assert.throws(() => lab.get(key), input);
    assert.throws(() => lab.history(key), input);
    assert.throws(() => lab.commit(key, 0, 'test', 'create', empty, false), input);
  }
  assert.throws(() => lab.get('W1', 0), input);
  assert.throws(() => lab.commit('W1', -1, 'test', 'create', empty, false), input);
  assert.throws(() => lab.commit('W1', 0, 'test', 'create', empty, true), input);
  assert.throws(() => lab.commit('W1', 0, 'test', 'evidence', inventory(), false), input);
  assert.throws(() => lab.commit('W1', 0, 'test', 'import', empty, false), input);
  for (const data of [
    { ...empty, text: 'private' },
    {
      ...inventory(),
      credentials: [{ asset: 'A1', storage: 'vault', rotated: false, secret: 'private' }],
    },
    inventory('private'),
  ]) {
    assert.throws(() => lab.commit('W1', 0, 'test', 'create', data as LabInventory, false), {
      ...input,
      message: /^(?!.*private)/,
    });
  }
  lab.commit('W9999', 0, 'test', 'import', inventory(), false);
  db.db
    .prepare('UPDATE lab_workspace_versions SET data=?')
    .run(JSON.stringify({ ...inventory(), text: 'private' }));
  const corrupt = { code: 'LAB_STORE_CORRUPT', message: /^(?!.*private)/ };
  assert.throws(() => lab.list(), corrupt);
  assert.throws(() => lab.get('W9999'), corrupt);
  assert.throws(() => lab.commit('W9999', 1, 'next', 'asset', inventory(), false), corrupt);
  db.db.exec("UPDATE lab_workspace_versions SET action='private'");
  assert.throws(() => lab.history('W9999'), corrupt);
});

test('snapshot retention follows deletion of its conversation or project only', (t) => {
  const { db, lab } = setup(t);
  db.put('project', { id: 'p' });
  db.put('conversation', { id: 'c' });
  const other = new LabStore(db, 'p', 'c2');
  lab.commit('W1', 0, 'r1', 'create', empty, false);
  other.commit('W1', 0, 'r1', 'create', empty, false);
  db.remove('conversation', 'c');
  assert.deepEqual(lab.history('W1'), []);
  assert.equal(other.get('W1')?.version, 1);
  db.remove('project', 'p');
  assert.deepEqual(other.list(), []);
});

test('workspace, revision and byte quotas stop further writes without truncating existing history', (t) => {
  const { lab } = setup(t);
  const large = inventory();
  large.assets = Array.from({ length: 500 }, (_, i) => ({
    ...inventory('A' + (i + 1)).assets[0],
    kind: 'application',
  }));
  large.findings = Array.from({ length: 1000 }, (_, i) => ({
    id: 'F' + (i + 1),
    asset: 'A1',
    category: 'dependency',
    severity: 'critical',
    verified: false,
    state: 'accepted',
  }));
  assert.throws(() => lab.commit('W1', 0, 'large', 'import', large, false), limit);
  for (let i = 1; i <= 32; i++) lab.commit('W' + i, 0, 'new' + i, 'create', empty, false);
  assert.throws(() => lab.commit('W33', 0, 'new33', 'create', empty, false), limit);
  for (let i = 1; i < 256; i++) lab.commit('W1', i, 'next' + i, 'update', inventory(), false);
  assert.throws(() => lab.commit('W1', 256, 'last', 'update', inventory(), false), limit);
  assert.equal(lab.history('W1').length, 256);
  assert.equal(lab.list().length, 32);
  assert.equal(lab.get('W1', 1)?.action, 'create');
});
