import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store } from '../server/storage/store.js';
import { Inputs } from '../server/services/approvals.js';
import { FileScope } from '../server/services/paths.js';
import { installProjectDiagnostics, readProbe } from '../server/tools/project-diagnostics.js';
import { capabilityDecision } from '../server/services/capability-kernel.js';
import { canRememberApproval } from '../shared/approval-grants.js';
import { approvalPresentation } from '../shared/approval-presentation.js';

async function setup(t: TestContext, continuousReview = false) {
  const root = await mkdtemp(join(tmpdir(), 'Amadeus sample '));
  const entry = join(root, 'entry sample.cjs');
  const store = new Store(':memory:');
  const ctl = new AbortController();
  const inputs = new Inputs(store, async () => {
    throw Error('must not use automatic reviewer');
  });
  const conversation = store.put('conversation', {
    id: 'test',
    permission: 'auto',
    projectId: 'project',
    continuousReview,
  });
  const run = store.put('run', { id: 'run', conversationId: 'test', status: 'running', depth: 0 });
  const options = {
    commandBackend: 'approval-host',
    hostCommandPolicy: 'configured',
    projectDiagnostics: true,
  };
  let launched = 0;
  const ctx: any = {
    store,
    inputs,
    files: new FileScope([root]),
    conversation,
    run,
    signal: ctl.signal,
    config: { get: () => options },
    beforeExecution: () => launched++,
  };
  const tools = new Map<string, any>();
  installProjectDiagnostics({ add: (d: any) => tools.set(d.name, d) } as any);
  const tool = tools.get('debug_project');
  const source = 'const answer=2;\nconsole.log("private-example",answer);';
  await writeFile(entry, source);
  const start = (path = '@0/entry sample.cjs', lines = [2], timeoutSeconds = 15) =>
    tool.run(
      tool.schema.strict().parse({ path, lines, timeoutSeconds, reason: 'debug fixture' }),
      ctx,
    );
  const wait = async () => {
    for (let i = 0; i < 500; i++) {
      const [card] = store.pendingInputs();
      if (card) return card;
      await sleep(10);
    }
    throw Error('missing approval');
  };
  const runOnce = async (path: string, lines: number[]) => {
    const promise = start(path, lines);
    const card = await wait();
    assert.equal(card.payload.forceManual, true);
    assert.equal(canRememberApproval(card.payload), false);
    assert.equal(approvalPresentation(card.payload, true).label, '调试项目 · 仅限本次');
    inputs.answer(card.id, 'once', true);
    const result = await promise;
    assert.doesNotMatch(result.content, /private-example/);
    return { body: JSON.parse(result.content), outcome: result.outcome };
  };
  t.after(async () => {
    ctl.abort();
    store.close();
    for (const name of ['entry sample.cjs', 'demo.py', 'Example.java'])
      await unlink(join(root, name)).catch(() => {});
    await rmdir(root);
  });
  return {
    ctx,
    entry,
    options,
    inputs,
    store,
    root,
    tool,
    history: async () =>
      JSON.parse(
        (await tools.get('inspect_debug_history').run({ path: 'entry sample.cjs', limit: 4 }, ctx))
          .content,
      ),
    start,
    wait,
    runOnce,
    launched: () => launched,
    available: JSON.parse(tools.get('inspect_debug_setup').run({}, ctx).content).installed,
  };
}
test('host debugger is absent outside opted-in local project scope', async (t) => {
  const { ctx, options, tool } = await setup(t);
  const ok = () => capabilityDecision(ctx, 'debug_project', 'execute').allowed;
  assert(ok());
  for (const [obj, updates] of [
    [options, { commandBackend: 'docker', projectDiagnostics: false, hostCommandPolicy: 'deny' }],
    [
      ctx.conversation,
      {
        permission: 'read-only',
        remoteChatOnly: true,
        remoteSharedKnowledge: true,
        archived: true,
        isolationId: 'x',
        allowedTools: ['debug_project'],
      },
    ],
    [ctx.run, { parentRunId: 'r', depth: 1, recoveryOnly: true, commandMode: 'plan' }],
  ] as const) {
    for (const [k, v] of Object.entries(updates)) {
      const old = (obj as any)[k];
      (obj as any)[k] = v;
      assert.equal(ok(), false, k);
      (obj as any)[k] = old;
    }
  }
  for (const bad of [{ pid: 1 }, { port: 12 }, { command: 'other' }, { lines: [0] }])
    assert(!tool.schema.strict().safeParse({ path: 'main.py', reason: 'test', ...bad }).success);
});
test('continuous review defers a diagnostic launch and never dispatches automatically', async (t) => {
  const { start, store, launched } = await setup(t, true);
  await assert.rejects(start(), { code: 'REVIEW_DEFERRED' });
  assert.equal(launched(), 0);
  assert.equal(store.pendingInputs().length, 0);
  assert.equal(store.eventsForRun('run', ['input.deferred']).length, 1);
});
test('each diagnostic launch is a new one-time decision and line hits exclude raw stdout', async (t) => {
  const { start, wait, inputs, runOnce, launched } = await setup(t);
  const { body, outcome } = await runOnce('@0/entry sample.cjs', [2]);
  assert.equal(outcome.status, 'succeeded');
  assert.equal(body.report.hits[0].count, 1);
  const denied = start();
  inputs.answer((await wait()).id, 'no', false);
  await assert.rejects(denied, { code: 'APPROVAL_DENIED' });
  assert.equal(launched(), 1);
});
test('source and settings edits invalidate even a confirmed request', async (t) => {
  const { entry, options, start, inputs, wait, launched } = await setup(t);
  const first = start();
  const card = await wait();
  await writeFile(entry, (await readFile(entry, 'utf8')) + '\n// change');
  inputs.answer(card.id, 'once', true);
  await assert.rejects(first, { code: 'DEBUG_SCOPE' });
  const second = start();
  const next = await wait();
  options.projectDiagnostics = false;
  inputs.answer(next.id, 'once', true);
  await assert.rejects(second, { code: 'CAPABILITY_CHANGED' });
  assert.equal(launched(), 0);
});
test('malformed, repeated, or unrelated probe rows cannot be accepted as evidence', () => {
  assert.equal(readProbe('AMADEUS_PROBE={bad', 'java'), null);
  assert.equal(readProbe('AMADEUS_PROBE={}\nAMADEUS_PROBE={}', 'node'), null);
  assert.equal(readProbe('plain console output', 'node'), null);
});
test('read-only history reuses matching receipts and detects changed sources without relaunch', async (t) => {
  const { history, store, entry, launched, runOnce } = await setup(t);
  const { body } = await runOnce('entry sample.cjs', [2]);
  const record = (out: unknown) =>
    store.event('test', 'run', 'tool.completed', {
      name: 'debug_project',
      output: JSON.stringify(out),
    });
  record(body);
  record({ ...body, report: { ...body.report, elapsedMs: body.report.elapsedMs + 2 } });
  record({ ...body, sourceKey: 'other' });
  const x = await history();
  assert.equal(x.recentFirst.length, 2);
  assert.equal(x.recentFirst[0].sameEntryBytes, true);
  assert.equal(x.change.elapsedMs, 2);
  await writeFile(entry, '// changed');
  assert.equal((await history()).recentFirst[0].sameEntryBytes, false);
  assert.equal(launched(), 1);
});
test('local Python trace reports failure while preserving the process result', async (t) => {
  const f = await setup(t);
  if (!f.available.python) return t.skip('no configured Python');
  await writeFile(
    join(f.root, 'demo.py'),
    "print('private-example')\nraise ValueError('private-example')",
  );
  const { body, outcome } = await f.runOnce('demo.py', [2]);
  assert.equal(body.report.hits[0].count, 1);
  assert.equal(body.report.exceptions[0].line, 2);
  assert.equal(outcome.status, 'failed');
});
test('JDK single source run measures a user entry, no external process selection', async (t) => {
  const f = await setup(t);
  if (!f.available.java) return t.skip('no configured Java');
  await writeFile(
    join(f.root, 'Example.java'),
    'public class Example { public static void main(String[] a){ System.out.println("private-example"); } }',
  );
  const { body, outcome } = await f.runOnce('Example.java', []);
  assert.equal(body.report?.runtime, 'java', JSON.stringify(body));
  assert.equal(outcome.status, 'succeeded');
});
