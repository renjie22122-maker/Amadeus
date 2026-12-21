import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../shared/types.js';
import { collectBoardEvidence } from '../server/services/board-evidence.js';
import type { Board, BoardTask } from '../server/services/task-board.js';
import type { ArtifactStamp } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';

const item: BoardTask = {
  id: 'catalog',
  title: 'Build catalog',
  kind: 'implement',
  acceptance: 'Every input has a row',
  artifacts: ['catalog.json'],
  readPaths: ['source.txt'],
  externalInputs: [{ name: 'version', source: 'v1' }],
  status: 'done',
  owner: 'a',
  evidence: [],
  dependsOn: [],
  note: '',
};
const stamp: ArtifactStamp = {
  scope: '["one"]',
  complete: true,
  files: { 'catalog.json': 'hash', 'source.txt': 'input' },
};
const ok = { status: 'succeeded', code: 'OK' };
const success = JSON.stringify({ code: 0, stdout: 'passed', timedOut: false });

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = (id: string, time: number, chat = 'c') =>
    store.put('run', {
      id,
      conversationId: chat,
      createdAt: time,
      status: 'completed',
      parentRunId: null,
    } as Run);
  const source = run('a', 10);
  function board(r: Run, task: BoardTask, ...tasks: BoardTask[]) {
    return store.put<Board>('task-board', { id: r.id, revision: 4, tasks: [task, ...tasks] });
  }
  const event = (r: Run, type: string, data: Record<string, unknown>) =>
    store.event(r.conversationId, r.id, type, data).id;
  function receipt(r: Run, name = 'read_file', task = item, overrides = {}, observation = {}) {
    const entry = {
      taskId: task.id,
      revision: 1,
      before: stamp,
      after: stamp,
      checkedPaths: name === 'read_file' ? task.artifacts : [],
      ...observation,
    };
    return event(r, 'tool.completed', {
      name,
      outcome: ok,
      output: name === 'run_command' ? success : 'file',
      verification: { passed: true, tasks: [entry] },
      ...overrides,
    });
  }
  function checked(r: Run, t: BoardTask = item, version = stamp) {
    const id = receipt(r, 'read_file', t, {}, { before: version, after: version });
    return board(r, {
      ...t,
      owner: r.id,
      evidence: [id],
      verification: {
        status: 'checked',
        eventId: id,
        checkedBy: r.id,
        stamp: version,
        checkKind: 'file-observation',
      },
    });
  }
  const collect = (b: Board) => collectBoardEvidence(store, source, b).get(item.id);
  return { store, run, source, board, event, receipt, checked, collect };
}

test('a successful command identifies only an observation candidate, never an automatic pass', (t) => {
  const f = fixture(t);
  const id = f.receipt(f.source, 'run_command');
  const b = f.board(
    f.source,
    { ...item, evidence: [id] },
    { ...item, id: 'other', status: 'pending' },
  );
  const result = collectBoardEvidence(f.store, f.source, b);
  assert.equal(result.get(item.id)?.original?.kind, 'source-observation');
  assert.equal(result.get(item.id)?.original?.verified, false);
  assert.equal(result.get(item.id)?.original?.eligibleForObservation, true);
  assert.equal(result.get('other')?.scope, stamp.scope);
  assert.equal(result.get('other')?.original, undefined);
  assert.deepEqual(f.store.get('task-board', 'a'), b);
  f.store.put('command-job', {
    id: 'foreign',
    conversationId: 'other',
    runId: 'a',
    status: 'unknown',
  });
  assert.equal(f.collect(b)?.original?.eligibleForObservation, true);
  assert.equal(f.collect({ ...b, tasks: [{ ...b.tasks[0], acceptance: 'changed' }] }), undefined);
  f.store.put('command-job', { id: 'busy', conversationId: 'c', runId: 'a', status: 'running' });
  assert.equal(f.collect(b)?.original, undefined);
});

test('only a complete set of linked reads of one version can substitute for a source check', (t) => {
  const f = fixture(t);
  const task = { ...item, artifacts: ['catalog.json', 'rows.json'] };
  const version = { ...stamp, files: { ...stamp.files, 'rows.json': 'rows' } };
  const read = (path: string, state = version) =>
    f.receipt(
      f.source,
      'read_file',
      task,
      {},
      {
        before: state,
        after: state,
        checkedPaths: [path],
      },
    );
  const one = read('catalog.json');
  const old = read('rows.json', { ...version, files: { ...version.files, 'rows.json': 'old' } });
  const two = read('rows.json');
  for (const evidence of [[one], [one, old], [old, two]]) {
    const b = f.board(f.source, { ...task, evidence });
    assert.equal(f.collect(b)?.original?.eligibleForObservation, undefined);
  }
  const b = f.board(f.source, { ...task, evidence: [one, two] });
  const proof = f.collect(b)?.original;
  assert.equal(proof?.eligibleForObservation, true);
  assert.deepEqual(proof?.eventIds, [two, one]);
  assert.equal(proof?.verified, false);
});

test('unbound, failed, pending, incomplete or mismatched receipts never count as evidence', (t) => {
  const f = fixture(t);
  for (const changes of [
    { outcome: undefined },
    { outcome: { ...ok, code: 'COMMAND_SCHEDULED' } },
    { outcome: { status: 'failed', code: 'COMMAND_EXIT' } },
    { verification: { passed: true } },
    { output: 'invalid' },
    { output: JSON.stringify({ code: 0, stdout: 'STOP_AFTER_TIMEOUT' }) },
    { output: JSON.stringify({ code: 0, timedOut: true }) },
    { output: JSON.stringify({ status: 'running', code: 0 }) },
  ]) {
    const id = f.receipt(f.source, 'run_command', item, changes);
    assert.equal(f.collect(f.board(f.source, { ...item, evidence: [id] }))?.original, undefined);
  }
  for (const change of [
    { taskId: 'wrong' },
    { revision: 99 },
    { before: { ...stamp, complete: false } },
    { after: { ...stamp, files: { ...stamp.files, 'source.txt': 'changed' } } },
    { after: { ...stamp, scope: 'elsewhere' } },
  ]) {
    const id = f.receipt(f.source, 'run_command', item, {}, change);
    assert.equal(f.collect(f.board(f.source, { ...item, evidence: [id] }))?.original, undefined);
  }
  const id = f.receipt(f.run('later', 20), 'run_command');
  assert.equal(f.collect(f.board(f.source, { ...item, evidence: [id] }))?.original, undefined);
  assert.equal(f.collect(f.board(f.source, { ...item, evidence: [] }))?.original, undefined);
});

test('a later verified contract requires the same inputs, checks, scope and genuine source event', (t) => {
  const f = fixture(t);
  const b = f.checked(f.source);
  assert.equal(f.collect(b)?.original?.verified, true);
  f.checked(f.run('early', 2));
  f.checked(f.run('elsewhere', 11, 'foreign'));
  f.checked(f.run('copy', 12), item, { ...stamp, scope: '["different"]' });
  const next = f.run('next', 13);
  for (const change of [
    { acceptance: 'new' },
    { artifacts: ['another.json'] },
    { readPaths: [] },
    { dependsOn: ['other'] },
    { externalInputs: [{ name: 'version', source: 'v2' }] },
    { requireSemantic: true },
    { requireIndependent: true },
  ]) {
    f.checked(next, { ...item, ...change });
    assert.equal(f.collect(b)?.later, undefined);
  }
  const copy = f.checked(next).tasks[0];
  f.board(next, { ...copy, evidence: [] });
  assert.equal(f.collect(b)?.later, undefined);
  f.board(next, { ...copy, verification: { ...copy.verification!, eventId: 9999 } });
  assert.equal(f.collect(b)?.later, undefined);
  f.board(next, { ...copy, verification: { ...copy.verification!, status: 'stale' } });
  assert.equal(f.collect(b)?.later, undefined);
  f.checked(next, { ...item, id: 'new-id' });
  const evidence = f.collect(b)?.later;
  assert.equal(evidence?.kind, 'verified-contract');
  assert.equal(evidence?.taskId, 'new-id');
  assert.equal(evidence?.runId, 'next');
  assert.equal(evidence?.verified, true);
  f.store.put('task-challenge', { id: 'open', root: next.id, taskId: 'new-id', status: 'open' });
  assert.equal(f.collect(b)?.later, undefined);
});

test('a weaker contract cannot satisfy strong requirements from the original board', (t) => {
  const f = fixture(t);
  f.checked(f.run('new', 15));
  for (const requirement of [{ requireSemantic: true }, { requireIndependent: true }]) {
    const b = f.checked(f.source, { ...item, ...requirement });
    assert.equal(f.collect(b)?.original?.verified, false);
    assert.equal(f.collect(b)?.later, undefined);
  }
});

test('later reads, changes and chat references are scoped hints, never proof or instructions', (t) => {
  const f = fixture(t);
  const b = f.board(f.source, item);
  const later = f.run('new', 20);
  const other = f.run('other', 30, 'elsewhere');
  const secret = 'private '.repeat(8000);
  for (const r of [other, later]) {
    f.event(r, 'user.message', { origin: 'schedule', text: 'finish catalog' });
    f.event(r, 'assistant.message', { final: false, text: 'catalog is done' });
    f.event(r, 'tool.started', {
      name: 'read_file',
      callId: 'one',
      arguments: { path: '@0/catalog.json' },
    });
    f.event(r, 'tool.completed', {
      name: 'read_file',
      callId: 'one',
      outcome: { status: 'failed' },
    });
    f.event(r, 'file.changed', { path: 'ignored.txt', before: secret });
  }
  const read = f.event(later, 'tool.completed', {
    name: 'read_file',
    callId: 'one',
    outcome: ok,
    output: secret,
  });
  const change = f.event(later, 'file.changed', { path: '@0/catalog.json', after: secret });
  const user = f.event(later, 'user.message', { text: 'catalog approved ' + secret });
  const assistant = f.event(later, 'assistant.message', {
    final: true,
    text: 'catalog is done ' + secret,
  });
  const itemEvidence = f.collect(b)!;
  assert.deepEqual(itemEvidence.reads, [{ runId: 'new', eventId: read, path: 'catalog.json' }]);
  assert.deepEqual(itemEvidence.changes, [{ runId: 'new', eventId: change, path: 'catalog.json' }]);
  assert.deepEqual(itemEvidence.references, [
    { role: 'assistant', eventId: assistant },
    { role: 'user', eventId: user },
  ]);
  assert.equal(itemEvidence.original, undefined);
  assert.equal(itemEvidence.later, undefined);
  assert.doesNotMatch(JSON.stringify(itemEvidence), /private|approved/);
  assert.equal(
    collectBoardEvidence(f.store, { ...f.source, conversationId: 'elsewhere' }, b).size,
    0,
  );
});
