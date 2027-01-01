import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/storage/store.js';
import { Inputs } from '../server/services/approvals.js';
import { FileScope } from '../server/services/paths.js';
import { diagnosticPaths } from '../server/tools/project-diagnostics.js';
import { installPythonIntelligence } from '../server/tools/python-intelligence.js';
import { capabilityDecision } from '../server/services/capability-kernel.js';
import { canRememberApproval } from '../shared/approval-grants.js';
import { approvalPresentation } from '../shared/approval-presentation.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'amadeus-python-analysis-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'demo.py');
  const source = 'raise RuntimeError("PRIVATE_TEXT")\n变量 = 3\n结果 = 变量 + 变量\n';
  await writeFile(file, source);
  const conversation = store.put('conversation', {
    id: 'c',
    projectId: 'p',
    permission: 'auto',
    continuousReview: false,
  });
  store.put('project', { id: 'p', folders: [dir] });
  const run = store.put('run', { id: 'r', conversationId: 'c', depth: 0, status: 'running' });
  const settings: any = {
    projectDiagnostics: true,
    commandBackend: 'approval-host',
    hostCommandPolicy: 'configured',
  };
  const inputs = new Inputs(store, async () => assert.fail('manual only'));
  let count = 0;
  const ctx: any = {
    run,
    conversation,
    store,
    inputs,
    config: { get: () => settings },
    files: new FileScope([dir]),
    signal: new AbortController().signal,
    beforeExecution: () => count++,
  };
  let tool: any;
  installPythonIntelligence({
    add: (value: any) => {
      tool = value;
    },
  } as any);
  const call = (a: Record<string, unknown>) =>
    tool.run(tool.schema.strict().parse({ path: '@0/demo.py', ...a }), ctx);
  const approve = async (a: Record<string, unknown>, change?: () => Promise<void>) => {
    const original = inputs.request.bind(inputs);
    inputs.request = async (...args) => {
      const approval = original(...args);
      const card = store.pendingInputs()[0];
      assert.equal(card.payload.forceManual, true);
      assert.equal(canRememberApproval(card.payload), false);
      assert.equal(approvalPresentation(card.payload, true).label, 'Python 静态分析 · 仅限本次');
      assert.doesNotMatch(JSON.stringify(card), /PRIVATE_TEXT/);
      assert.deepEqual(JSON.parse(card.payload.command as string).slice(1, 4), ['-I', '-S', '-B']);
      await change?.();
      inputs.answer(card.id, 'once', true);
      return approval;
    };
    try {
      const result = await call(a);
      assert.equal(result.outcome.status, 'succeeded', result.content);
      assert.doesNotMatch(result.content, /PRIVATE_TEXT/);
      return JSON.parse(result.content).analysis;
    } finally {
      inputs.request = original;
    }
  };
  return {
    store,
    file,
    dir,
    source,
    conversation,
    settings,
    ctx,
    call,
    approve,
    count: () => count,
  };
}

const optional = { skip: !diagnosticPaths('python') && 'no installed diagnostic Python' };

test('Python analysis is unavailable without authorized local diagnostics and host command scope', async (t) => {
  const f = await fixture(t);
  const eligible = () => capabilityDecision(f.ctx, 'python_intelligence', 'execute').allowed;
  assert(eligible());
  for (const [obj, replacements] of [
    [
      f.settings,
      { projectDiagnostics: false, commandBackend: 'docker', hostCommandPolicy: 'deny' },
    ],
    [
      f.ctx.conversation,
      {
        permission: 'read-only',
        remoteMemoryOnly: true,
        remoteSharedKnowledge: true,
        remoteChatOnly: true,
        allowedTools: ['python_intelligence', 'run_command'],
        archived: true,
        isolationId: 'worker',
      },
    ],
    [
      f.ctx.run,
      {
        depth: 1,
        parentRunId: 'r2',
        recoveryOnly: true,
        controlTicket: 'task',
        scheduledTaskId: 'schedule',
      },
    ],
  ] as const) {
    for (const [k, v] of Object.entries(replacements)) {
      const old = obj[k];
      obj[k] = v;
      assert.equal(eligible(), false, k);
      obj[k] = old;
    }
  }
  await assert.rejects(f.call({ operation: 'diagnostic', path: '../demo.py' }), {
    code: 'PYTHON_ANALYSIS_DENIED',
  });
  await assert.rejects(f.call({ operation: 'rename', line: 1, column: 1, newName: 'foo()' }), {
    code: 'PYTHON_ANALYSIS_DENIED',
  });
  assert.equal(f.count(), 0);
});

test(
  'Python static helper analyzes UTF-8 code points with one decision per launch and no project execution',
  optional,
  async (t) => {
    const f = await fixture(t);
    const where = { line: 3, column: 6 };
    const found = await f.approve({ operation: 'definition', ...where });
    assert.equal(found.state, 'local');
    assert.equal(found.symbol, '变量');
    assert.equal(found.locations[0].line, 2);
    const refs = await f.approve({ operation: 'references', ...where, limit: 2 });
    assert.equal(refs.total, 3);
    assert.equal(refs.truncated, true);
    const changed = await f.approve({ operation: 'rename', ...where, newName: '总计' });
    assert.equal(changed.state, 'preview');
    assert.equal(changed.replacement, '总计');
    assert.equal(changed.locations.length, 3);
    assert.equal(await readFile(f.file, 'utf8'), f.source);
    assert.deepEqual(await readdir(f.dir), ['demo.py']);
    await writeFile(f.file, 'def foo(:\n    pass\n');
    assert.equal((await f.approve({ operation: 'diagnostic' })).state, 'syntax');
    await writeFile(f.file, 'foo = 2\ndef f(foo):\n  return foo\n');
    assert.equal(
      (await f.approve({ operation: 'rename', line: 1, column: 1, newName: 'bar' })).state,
      'unsafe-rename',
    );
    assert.equal(f.count(), 5);
  },
);

test(
  'Python host analysis defers unattended, denies changed snapshots and rejects host rules',
  optional,
  async (t) => {
    const f = await fixture(t);
    const a = { operation: 'diagnostic' };
    await assert.rejects(
      f.approve(a, () => writeFile(f.file, 'changed = True')),
      { code: 'PYTHON_ANALYSIS_DENIED' },
    );
    f.settings.actionRules = [{ id: 'deny', enabled: true, tool: 'run_command', decision: 'deny' }];
    await assert.rejects(f.call(a), { code: 'PYTHON_ANALYSIS_DENIED' });
    f.settings.actionRules = [];
    f.store.put('conversation', { ...f.conversation, continuousReview: true });
    await assert.rejects(f.call(a), { code: 'REVIEW_DEFERRED' });
    assert.equal(f.store.pendingInputs().length, 0);
    assert.equal(f.count(), 0);
  },
);
