import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Store } from '../server/storage/store.js';
import { eventWindow } from '../server/http/event-window.js';
import { acceptOnce, lookupMessageReceipt } from '../server/core/message-inbox.js';
import { DeliverySummary } from '../src/components/DeliverySummary.js';
import type { ConversationDetail, RunView } from '../src/types.js';
import type { Run } from '../shared/types.js';

test('100k events: a historical decision has bounded neighbors, stable root and no cross-chat jump', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('run', {
    id: 'turn',
    conversationId: 'chat',
    createdAt: 1,
    status: 'completed',
    checkpoints: [],
  });
  const root = store.event('chat', 'turn', 'user.message', { text: 'goal' });
  store.event('chat', 'turn', 'user.message', { text: 'clarify', steering: true });
  const insert = () =>
    store.db.exec(
      "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000) INSERT INTO events(conversation_id,run_id,type,data,created_at) SELECT 'chat','turn','activity','{}',i FROM n",
    );
  insert();
  store.put('input', { id: 'confirm', runId: 'turn', conversationId: 'chat', status: 'answered' });
  const decision = store.event('chat', 'turn', 'input.requested', { id: 'confirm' });
  insert();
  const focus = eventWindow(store, 'chat', 'input-confirm');
  assert.equal(focus.events.length, 120);
  assert.equal(focus.target, decision.id);
  assert.equal(focus.inputs[0].status, 'answered');
  assert.equal(eventWindow(store, 'chat', 'run-turn').target, root.id);
  const prev = eventWindow(store, 'chat', 'previous-' + focus.events[0].id);
  const next = eventWindow(store, 'chat', 'next-' + focus.events.at(-1)!.id);
  assert.equal(prev.events.at(-1)!.id + 1, focus.events[0].id);
  assert.equal(next.events[0].id, focus.events.at(-1)!.id + 1);
  for (const target of ['input-confirm', 'run-turn', 'next-' + decision.id])
    assert.throws(() => eventWindow(store, 'unrelated', target));
});

test('lost send acknowledgement can be checked without resubmission or disclosing run metadata', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const clientMessageId = crypto.randomUUID();
  const run = {
    id: 'r',
    conversationId: 'c',
    checkpoints: [],
    profileId: 'private',
  } as unknown as Run;
  assert.equal(lookupMessageReceipt(store, 'c', clientMessageId), null);
  acceptOnce(store, 'c', 'body', { clientMessageId }, () => ({ run, eventId: 77, queued: true }));
  assert.equal(lookupMessageReceipt(store, 'other', clientMessageId), null);
  assert.deepEqual(lookupMessageReceipt(store, 'c', clientMessageId), {
    conversationId: 'c',
    runId: 'r',
    eventId: 77,
    clientMessageId,
  });
});

test('delivery summary associates only this turn’s files, evidence and decision', () => {
  const run = {
    id: 'r',
    conversationId: 'c',
    status: 'interrupted',
    termination: { code: 'DECISIONS_DEFERRED' },
  } as RunView;
  const detail = {
    conversation: { id: 'c' },
    unknownEffects: [],
    inputs: [{ id: 'decision', runId: 'r', status: 'deferred' }],
    events: [
      { type: 'user.message', data: { text: 'objective' } },
      { type: 'file.changed', data: { path: 'result.md' } },
      { type: 'file.attached', data: { attachment: { id: 'asset' } } },
      { type: 'file.changed', data: { path: 'unrelated.txt' }, runId: 'other' },
    ].map((e) => ({ conversationId: 'c', runId: 'r', ...e })),
    attachments: [{ id: 'asset', conversationId: 'c', name: 'report.pdf' }],
    taskBoard: {
      id: 'r',
      tasks: [{ id: 'verify', title: 'check', evidence: [343], dependsOn: [], status: 'blocked' }],
    },
  } as unknown as ConversationDetail;
  const summary = renderToStaticMarkup(
    createElement(DeliverySummary, { run, detail, zh: true, feedback: () => {}, locate: () => {} }),
  );
  for (const expected of [
    'objective',
    'result.md',
    '/api/attachments/asset',
    '提出修改',
    '343',
    'DECISIONS_DEFERRED',
    '补充决定',
  ])
    assert.ok(summary.includes(expected));
  assert.ok(!summary.includes('unrelated'));
});
