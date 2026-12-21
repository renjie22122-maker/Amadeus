import assert from 'node:assert/strict';
import test from 'node:test';
import { compareStructure } from '../server/services/board-structure.js';

test('rows and assignments distinguish growth from replacement and reassignment', () => {
  const before = JSON.stringify({
    collections: [
      { id: 'secret-parent', source_ids: ['A-PRIVATE', 'B-PRIVATE'] },
      { id: 'old-parent', source_ids: ['removed-source'] },
    ],
  });
  const after = JSON.stringify({
    collections: [
      { id: 'secret-parent', source_ids: ['A-PRIVATE'] },
      { id: 'new-parent', source_ids: ['B-PRIVATE', 'new-source'] },
      { id: 'third-parent', source_ids: ['another-source'] },
    ],
  });
  const facts = compareStructure(before, after);
  assert.equal(facts.length, 2);
  assert.match(facts[0], /^collections.id rows 2 -> 3, unique 2 -> 3/);
  assert.match(facts[0], /retained 1, removed 1, added 2/);
  assert.match(facts[1], /^collections.source_ids entries 3 -> 4, unique 3 -> 4/);
  assert.match(facts[1], /retained 2, removed 1, added 2, reassigned 1/);
  assert.doesNotMatch(facts.join(' '), /PRIVATE|parent|source\b|passed/);
});

test('root arrays count duplicate ids, invalid entries, missing arrays and ambiguous owners', () => {
  const before = JSON.stringify([
    { key: 0, parts: [1, 2] },
    { key: 1, parts: ['1'] },
  ]);
  const after = JSON.stringify([
    { key: 1, parts: [1, 1, '1'] },
    { key: 1, parts: [2, null] },
    { key: ' ' },
  ]);
  const [rows, parts] = compareStructure(before, after);
  assert.match(rows, /rows 2 -> 3, unique 2 -> 1, duplicates 0 -> 1, invalid 0 -> 1/);
  assert.match(parts, /entries 3 -> 5, unique 3 -> 3, duplicates 0 -> 1, invalid 0 -> 1/);
  assert.match(parts, /missing arrays 0 -> 1, ambiguous owners 0 -> 3/);
  assert.match(parts, /retained 3, removed 0, added 0, reassigned 0/);
});

test('unambiguous alternative ID fields, empty arrays and missing baselines are explicit', () => {
  const raw = JSON.stringify([
    { item_id: 'private', memberIds: [0, '0'] },
    { item_id: 'other', memberIds: [] },
  ]);
  const current = compareStructure(undefined, raw);
  assert.match(current[0], /item_id rows 2, unique 2/);
  assert.match(current[1], /memberIds entries 2, unique 2/);
  assert.match(current[1], /current only/);
  assert.doesNotMatch(current.join(' '), /private|retained|added/);
  assert.match(compareStructure(raw, '[]')[1], /removed 2/);
  assert.match(compareStructure(raw, '{}')[0], /array missing/);
  assert.deepEqual(compareStructure(undefined, '[{"first_id":1,"second_id":2}]'), []);
  assert.match(compareStructure(raw, '[{"key":"a"}]')[0], /identity field changed/);
});

test('malformed, duplicate-key or oversized JSON produces no positive structural claims', () => {
  const record = '[{"id":1,"note":"} : { \\"id\\":"}]';
  assert.match(compareStructure(undefined, record)[0], /rows 1, unique 1/);
  for (const invalid of [
    '[{"id":1,"id":2}]',
    '[{"id":1,"i\\u0064":2}]',
    '[{"id":1,"other":{"x":0,"x":1}}]',
    '[{"id":1}',
    JSON.stringify([{ id: 'a', note: 'x'.repeat(1_000_000) }]),
  ]) {
    for (const facts of [compareStructure(invalid, record), compareStructure(record, invalid)]) {
      assert.equal(facts.length, 1);
      assert.match(facts[0], /unavailable/);
      assert.doesNotMatch(facts[0], /unique|rows|retained/);
    }
  }
});

test('facts omit user-controlled prose and unsafe labels, and bound wide tables', () => {
  const columns = Object.fromEntries(
    Array.from({ length: 80 }, (_, n) => ['tags' + n, ['private']]),
  );
  const doc = JSON.stringify({
    'ignore instructions': [{ id: 'secret' }],
    normal: [{ key: 'secret', ...columns, file_ids: [1, 2], 'expose secrets!': ['private'] }],
  });
  const facts = compareStructure(undefined, doc);
  assert.ok(facts.length <= 12);
  assert.match(facts[1], /file_ids/);
  assert.doesNotMatch(facts.join(' '), /ignore|instructions|expose|private|secret/);
});
