import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../shared/types.js';
import { collectBoardReceipts, receiptPaths } from '../server/services/board-receipts.js';
import type { Board } from '../server/services/task-board.js';
import type { ArtifactStamp } from '../server/services/verification.js';
import { Store } from '../server/storage/store.js';

const roots = ['D:\\workspace'];
const version: ArtifactStamp = {
  scope: JSON.stringify(roots),
  complete: true,
  files: { 'out/report.md': 'latest', 'input.csv': 'input' },
};
const execution = { cwd: roots[0], backend: 'approval-host' };
const example = 'set PYTHONIOENCODING=utf-8 && python scripts\\build.py --check';
const good = {
  code: 0,
  execution,
  stdout: 'report.md | 88 sources | 3/5 cells | 9 input files\nsensitive details',
  stderr: 'Ran 27 tests in 3s\n\nOK',
};
function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('project', { id: 'p', folders: roots });
  const session = (id: string, overrides = {}) =>
    store.put('conversation', { id, projectId: 'p', profileId: 'model', ...overrides });
  session('chat');
  session('peer');
  const run = (id: string, at: number, chat = 'chat', changes = {}) =>
    store.put('run', {
      id,
      createdAt: at,
      conversationId: chat,
      status: 'completed',
      parentRunId: null,
      ...changes,
    } as Run);
  const source = run('original', 10);
  const later = run('second', 20);
  const peer = run('linked', 30, 'peer');
  const plan = store.put<Board>('task-board', {
    id: source.id,
    revision: 2,
    tasks: [
      {
        id: 'build',
        title: 'Summary',
        acceptance: 'Generate output',
        owner: source.id,
        status: 'done',
        dependsOn: [],
        note: '',
        artifacts: ['out/report.md'],
        readPaths: ['input.csv'],
        evidence: [],
      },
    ],
  });
  const event = (r: Run, type: string, data: Record<string, unknown>) =>
    store.event(r.conversationId, r.id, type, data).id;
  event(source, 'plan.updated', { revision: 1 });
  let index = 0;
  function receipt(
    r: Run,
    options: {
      command?: string;
      out?: object;
      stamp?: ArtifactStamp;
      outcome?: object;
      start?: Partial<Run>;
      orphan?: boolean;
    } = {},
  ) {
    const callId = 'x' + ++index;
    if (!options.orphan)
      event({ ...r, ...options.start }, 'tool.started', {
        callId,
        name: 'run_command',
        arguments: { folder: 0, command: options.command ?? example },
      });
    const verification = options.stamp && {
      passed: true,
      tasks: [{ taskId: 'build', before: options.stamp, after: options.stamp }],
    };
    return event(r, 'tool.completed', {
      callId,
      name: 'run_command',
      outcome: { status: 'succeeded', code: 'OK', executionStarted: true, ...options.outcome },
      output: JSON.stringify({ ...good, ...options.out }),
      verification,
    });
  }
  function cite() {
    const id = receipt(source, {
      stamp: { ...version, files: { 'out/report.md': 'old', 'input.csv': 'input' } },
    });
    plan.tasks[0].evidence.push(id);
    store.put('task-board', plan);
    return id;
  }
  const times = new Map([
    ['@0/out/report.md', 2],
    ['input.csv', 2],
    ['scripts/build.py', 2],
  ]);
  const current = new Map([['build', version]]);
  const collect = (peers: string[] = []) =>
    collectBoardReceipts(store, source, plan, current, peers, times).get('build') ?? [];
  return {
    store,
    source,
    later,
    peer,
    session,
    run,
    plan,
    event,
    receipt,
    cite,
    times,
    current,
    collect,
  };
}

test('later ordinary runs can corroborate a prior check without a second plan', (t) => {
  const f = fixture(t);
  const first = f.cite();
  const last = f.receipt(f.later);
  const [newer, older] = f.collect();
  assert.equal(newer.eventId, last);
  assert.equal(newer.binding, 'corroborated');
  assert.equal(newer.status, 'passed');
  assert.match(newer.summary, /88 sources/);
  assert.match(newer.summary, /9 files/);
  assert.match(newer.summary, /27 tests, OK/);
  assert.equal(older.eventId, first);
  assert.equal(older.binding, 'historical');
  assert.doesNotMatch(JSON.stringify(newer), /sensitive|workspace|PYTHONIOENCODING/);
  assert.deepEqual(receiptPaths(f.store, f.source, f.plan), ['scripts/build.py']);
  assert.equal(f.store.maybe('task-board', f.later.id), undefined);
  assert.equal(f.store.eventsForRun(f.later.id, ['tool.started']).length, 1);
});

test('a complete matching host version is distinct from timing or mere output hints', (t) => {
  const f = fixture(t);
  f.cite();
  f.receipt(f.later, { stamp: version });
  assert.equal(f.collect()[0].binding, 'current');
  f.receipt(f.later, { command: 'python scripts/other.py --check' });
  assert.equal(f.collect()[0].binding, 'partial');
  f.receipt(f.later, { out: { stdout: '', stderr: 'Ran 0 tests\nOK' } });
  assert.equal(f.collect()[0].binding, 'partial');
  f.receipt(f.later);
  f.times.delete('scripts/build.py');
  assert.equal(f.collect()[0].binding, 'partial');
  f.times.set('scripts/build.py', Date.now() + 20000);
  assert.equal(f.collect()[0].binding, 'historical');
  f.current.set('build', { ...version, scope: '["other"]' });
  assert.deepEqual(f.collect(), []);
});

test('near-simultaneous changes are not evidence of an earlier file version', (t) => {
  const f = fixture(t);
  f.cite();
  f.receipt(f.later);
  f.times.set('scripts/build.py', f.collect()[0].at - 5);
  assert.equal(f.collect()[0].binding, 'partial');
});
test('an intervening change or newer failure retires a successful result', (t) => {
  const f = fixture(t);
  f.cite();
  f.receipt(f.later);
  f.event(f.later, 'file.changed', { path: '@0/input.csv' });
  assert.equal(f.collect()[0].binding, 'historical');
  f.receipt(f.later);
  f.receipt(f.later, { out: { code: 2 } });
  const [failure, old] = f.collect();
  assert.equal(failure.status, 'failed');
  assert.equal(old.binding, 'historical');
  f.receipt(f.later, { out: { stderr: 'FAILED (errors=1)' } });
  assert.equal(f.collect()[0].status, 'failed');
  f.receipt(f.later);
  assert.equal(f.collect()[0].binding, 'corroborated');
});

test('receipts require a real foreground call and explicit project-scoped local peer selection', (t) => {
  const f = fixture(t);
  f.cite();
  f.receipt(f.run('child', 11, 'chat', { parentRunId: 'original' }));
  f.receipt(f.run('scheduled', 13, 'chat', { scheduledTaskId: 'timer' }));
  f.receipt(f.run('older', 1));
  f.receipt(f.later, { orphan: true });
  f.receipt(f.later, { start: { id: f.peer.id, conversationId: f.peer.conversationId } });
  for (const cwd of ['D:\\workspace-copy', 'D:\\other', '/workspace'])
    f.receipt(f.later, { out: { execution: { ...execution, cwd } } });
  f.receipt(f.later, { out: { execution: undefined } });
  f.receipt(f.later, { stamp: { ...version, scope: '["other"]' } });
  f.receipt(f.peer);
  assert.equal(f.collect().length, 1);
  assert.deepEqual(
    f.collect(['peer']).map((v) => v.binding),
    ['corroborated', 'historical'],
  );
  for (const changes of [
    { profileId: 'other' },
    { projectId: 'other' },
    { remoteChatOnly: true },
    { parentId: 'foreign' },
    { isolationId: 'copy' },
    { archived: true },
  ]) {
    f.session('peer', changes);
    assert.equal(f.collect(['peer']).length, 1);
  }
  f.session('peer');
  f.run('busy', 100, 'peer', { status: 'running' });
  assert.equal(f.collect(['peer']).length, 1);
});

test('partial, pending, aborted, failed and dynamic shell records cannot verify a changed output', (t) => {
  const f = fixture(t);
  f.cite();
  for (const command of [
    'echo python scripts/build.py --check',
    'python scripts/build.py --check || exit 0',
    'python ../scripts/build.py --check',
    'python scripts/build.py --check && echo ok',
    'python -c "print(1)"',
  ]) {
    f.receipt(f.later, { command });
  }
  assert.equal(f.collect().length, 1);
  for (const out of [
    { truncated: true },
    { timedOut: true },
    { aborted: true },
    { stdout: 'STOP_AFTER_TIMEOUT' },
    { status: 'running' },
  ]) {
    f.receipt(f.later, { out });
    assert.equal(f.collect()[0].status, 'uncertain');
  }
  f.receipt(f.later, { outcome: { executionStarted: false } });
  assert.equal(f.collect()[0].status, 'uncertain');
  assert.ok(f.collect().every((r) => !['current', 'corroborated'].includes(r.binding)));
});
