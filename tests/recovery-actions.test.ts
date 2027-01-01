import { reconcileReceipts } from '../server/services/recovery.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/storage/store.js';
import { FileScope } from '../server/services/paths.js';
import { inspectRecovery } from '../server/services/recovery-actions.js';
import { initialCognitiveState } from '../server/core/cognitive-policy.js';
import { recoveryProposal } from '../server/core/recovery-planner.js';
import { TaskBoard } from '../server/services/task-board.js';
test('recovery inspection is bounded, run-local, deduplicated and never passing completion evidence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-action-')),
    store = new Store(join(dir, 'db.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = { id: 'r', conversationId: 'c', status: 'running', parentRunId: null } as any;
  store.put('run', run);
  store.put('conversation', { id: 'c', memory: false });
  const files = new FileScope([dir]);
  const proposal = {
    id: 'r',
    runId: 'r',
    proposalId: 'p1',
    step: 4,
    ...recoveryProposal('verify', [], 1),
  };
  store.put('recovery-proposal', proposal);
  store.put('cognitive-state', {
    ...initialCognitiveState(),
    id: 'r',
    step: 4,
    pendingAdvice: { step: 4, action: 'verify', digest: 'x', errors: 0 },
  });
  await assert.rejects(inspectRecovery(store, run, files, 'foreign', 0), /current proposal ID/);
  const [a, b] = await Promise.all([
    inspectRecovery(store, run, files, 'p1', 1),
    inspectRecovery(store, run, files, 'p1', 1),
  ]);
  assert.equal(a.status, 'inspected');
  assert.equal(a.resolved, false);
  assert.equal(b.reused, true);
  assert.equal(store.list('recovery-inspection').length, 1);
  const repeated = await inspectRecovery(store, run, files, 'p1', 1);
  assert.equal(repeated.status, 'inspected');
  assert.equal(repeated.reused, true);
  store.put('cognitive-state', {
    ...initialCognitiveState(),
    id: 'r',
    step: 10,
    pendingAdvice: { step: 4 },
  });
  await assert.rejects(inspectRecovery(store, run, files, 'p1', 0), /expired/);
  store.put('cognitive-state', {
    ...initialCognitiveState(),
    id: 'r',
    step: 4,
    pendingAdvice: { step: 4 },
  });
  store.put('recovery-proposal', {
    ...proposal,
    proposalId: 'p2',
    steps: [{ kind: 'request-scope-decision', requiresApproval: true }],
  });
  await assert.rejects(inspectRecovery(store, run, files, 'p2', 0), /normal task tools/);
  store.put('recovery-proposal', {
    ...proposal,
    proposalId: 'p3',
    steps: [{ kind: 'run_command', requiresApproval: false }],
  });
  await assert.rejects(inspectRecovery(store, run, files, 'p3', 0), /normal task tools/);
  const board = new TaskBoard(store);
  board.create(run, [{ id: 'task', title: 'work', acceptance: 'works', dependsOn: [] }], 0);
  const event = store.event('c', 'r', 'tool.completed', {
    name: 'inspect_recovery_step',
    output: JSON.stringify(a),
  });
  assert.throws(() => board.update(run, 'task', 1, 'done', [event.id], ''), /evidence/i);
});

test('only a complete host-bound legacy activation refusal can clear a pending Windows effect', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-receipt-')),
    store = new Store(join(dir, 'test.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tool = 'computer_action';
  const refusal = 'Tool error: ACTIVATION_DENIED: Windows did not grant foreground; no input sent';
  for (const id of [
    'real',
    'mismatch',
    'partial',
    'other',
    'duplicate',
    'user',
    'missing',
    'wrong-id',
  ]) {
    const run = 'run-' + id;
    store.put('run', {
      id: run,
      conversationId: id,
      status: 'interrupted',
      parentRunId: null,
      createdAt: 10,
    } as any);
    const args = { action: id === 'other' ? 'click' : 'activate', windowId: '943' };
    store.db
      .prepare("INSERT INTO effects(id,run_id,tool,args,state) VALUES(?,?,?,?,'started')")
      .run(id, run, tool, JSON.stringify(args));
    const reason = id === 'partial' ? refusal + ' ...' : refusal;
    store.event(id, run, 'tool.started', {
      name: tool,
      callId: 'c',
      arguments: id === 'mismatch' ? { ...args, windowId: '89' } : args,
    });
    if (id === 'user') store.event(id, run, 'user.message', { text: refusal });
    else store.event(id, run, 'effect.unknown', { effectId: id, tool, reason });
    if (id === 'duplicate') store.event(id, run, 'effect.unknown', { effectId: id, tool, reason });
    if (id !== 'missing')
      store.event(id, run, 'tool.completed', {
        name: tool,
        callId: id === 'wrong-id' ? 'd' : 'c',
        output: reason,
        outcome: { status: 'unknown', code: 'TOOL_FAILED', effectId: id },
      });
    assert.deepEqual(reconcileReceipts(store, id), id === 'real' ? [id] : []);
    assert.deepEqual(reconcileReceipts(store, id), []);
    assert.equal(store.unknownEffects(id).length, id === 'real' ? 0 : 1);
  }
});
