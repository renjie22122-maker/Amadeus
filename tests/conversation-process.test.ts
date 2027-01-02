import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collapsibleProcess,
  processIsOpen,
  swarmRestartNotice,
} from '../src/conversation-process.js';
import type { AgentEvent } from '../shared/types.js';
const event = (id: number, type: string, data: any = {}): AgentEvent => ({
  id,
  type,
  data,
  runId: 'r',
  conversationId: 'c',
  createdAt: id,
});
test('activity can be folded at any stage without hiding user steering, questions, files or run errors', () => {
  const events = [
    event(1, 'user.message'),
    event(2, 'assistant.message', { final: false }),
    event(3, 'tool.started'),
    event(4, 'user.message', { steering: true }),
    event(5, 'input.requested'),
    event(6, 'file.attached'),
    event(7, 'tool.completed', { outcome: { status: 'failed' } }),
    event(8, 'assistant.message', { final: true }),
    event(9, 'run.status'),
  ];
  for (const status of ['running', 'failed', 'interrupted', 'completed', 'waiting_user'])
    assert.deepEqual([...collapsibleProcess(events, [{ id: 'r', status }])], [2, 3, 7]);
  assert.deepEqual(
    [
      ...collapsibleProcess(
        events.filter((e) => e.id !== 8),
        [{ id: 'r', status: 'completed' }],
      ),
    ],
    [2, 3, 7],
  );
  assert.equal(collapsibleProcess(events, []).size, 0);
});
test('incomplete output and latest final remain visible', () => {
  const events = [
    event(1, 'assistant.message', { incomplete: true }),
    event(2, 'assistant.message', { final: true }),
    event(3, 'assistant.message', { final: true }),
  ];
  assert.deepEqual([...collapsibleProcess(events, [{ id: 'r', status: 'completed' }])], [2]);
});
test('automatic continuations can be folded before and after delivery', () => {
  const events = [
    event(1, 'model.output_continuation', { attempt: 1, limit: 8, reason: 'length' }),
    event(2, 'plan.autocontinue', { action: 'verify', taskId: 'asset' }),
    event(3, 'plan.resumed', { phase: 'ready', attempt: 1, remaining: 3, checked: 2, steps: 6 }),
    event(4, 'plan.resumed', { phase: 'waiting', team: { members: 3, waiting: 2 } }),
    { ...event(5, 'plan.resumed', { phase: 'queued', member: true }), runId: 'child' },
    event(6, 'assistant.message', { final: true }),
  ];
  for (const status of ['running', 'waiting_children', 'interrupted', 'completed']) {
    assert.deepEqual([...collapsibleProcess(events, [{ id: 'r', status }])], [1, 2, 3, 4]);
    assert.deepEqual([...collapsibleProcess(events, [{ id: 'child', status }])], [5]);
  }
});

test('a blocked Swarm stays visible with specific guidance, and does not affect unrelated event types', () => {
  const blocked = event(2, 'plan.restart-blocked', { reason: 'incomplete-swarm-checkpoint' });
  const previous = event(1, 'plan.resumed', { phase: 'queued', member: true });
  assert.equal(swarmRestartNotice(previous, true), undefined);
  assert.match(swarmRestartNotice(blocked, true) ?? '', /未自动接续.*协作中心/);
  assert.match(swarmRestartNotice(blocked, false) ?? '', /Swarm recovery paused/);
  assert.deepEqual(
    [...collapsibleProcess([previous, blocked], [{ id: 'r', status: 'interrupted' }])],
    [1],
  );
});

test('completed run folds approval cards including pending ones, preserving questions and user chronology', () => {
  const events = [
    event(1, 'user.message'),
    event(2, 'input.requested', { id: 'a', kind: 'approval', status: 'pending' }),
    event(3, 'user.message', { steering: true }),
    event(4, 'input.requested', { id: 'b' }),
    event(5, 'input.requested', { id: 'q', kind: 'question' }),
    event(6, 'assistant.message', { final: true }),
  ];
  const before = JSON.stringify(events);
  const inputs = [
    { id: 'a', kind: 'approval', status: 'answered' },
    { id: 'b', kind: 'approval', status: 'pending' },
  ];
  assert.deepEqual(
    [...collapsibleProcess(events, [{ id: 'r', status: 'completed' }], inputs)],
    [2, 4],
  );
  assert.deepEqual(
    [...collapsibleProcess(events, [{ id: 'r', status: 'waiting_approval' }], inputs)],
    [2],
  );
  assert.equal(JSON.stringify(events), before);
});
test('explicit disclosure choice persists while activity grows and after delivery', () => {
  assert.equal(processIsOpen(undefined, false), true);
  assert.equal(processIsOpen(undefined, true), false);
  for (const delivered of [false, true]) {
    assert.equal(processIsOpen(false, delivered), false);
    assert.equal(processIsOpen(true, delivered), true);
  }
});
test('same-run resume groups earlier and later steps while retaining outstanding decisions', () => {
  const events = [
    event(1, 'model.started'),
    event(2, 'unattended.wait'),
    event(3, 'run.status', { status: 'interrupted', error: 'Stopped' }),
    event(4, 'user.message', { steering: true }),
    event(5, 'run.status', { status: 'running' }),
    event(6, 'unattended.wake'),
    event(7, 'input.requested', { kind: 'approval', status: 'deferred' }),
    event(8, 'input.requested', { kind: 'approval', status: 'pending' }),
    event(9, 'input.requested', { kind: 'approval' }),
    event(10, 'deferred.checked'),
    event(11, 'assistant.message', { incomplete: true }),
  ];
  const runs = [{ id: 'r', status: 'running' }];
  assert.deepEqual([...collapsibleProcess(events.slice(4), runs)], [6, 10]);
  assert.deepEqual([...collapsibleProcess(events, runs)], [1, 2, 6, 10]);
});
