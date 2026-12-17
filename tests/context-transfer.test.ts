import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage, Profile, Run } from '../shared/types.js';
import { ContextManager } from '../server/core/context-manager.js';
import { beginForeground, deferMaintenance } from '../server/services/local-inference.js';
import { recordPrefill, workingBudget } from '../server/core/context-policy.js';
import { portableHistory, priorContext } from '../server/core/portable-history.js';
import { prefixObservation } from '../server/core/cache-observation.js';
import { contextBudget } from '../server/core/context-budget.js';
import { ModelPool } from '../server/core/pool.js';
import {
  requestSources,
  sourceLedger,
  archivedSourceLedger,
} from '../server/core/source-ledger.js';
import { Store } from '../server/storage/store.js';

const profile = {
  id: 'local',
  baseUrl: 'http://127.0.0.1:9000/v1',
  model: 'm',
  transport: 'openai-chat',
  contextWindow: 1048576,
  maxOutputTokens: 8192,
  timeoutMs: 600000,
  efforts: ['auto'],
  reasoning: 'auto',
} as Profile;

test('manual cancellation during preflight restores only the preceding committed turn', (t) => {
  const { store, run } = fixture(t, [handoff]);
  const previous = { ...run, id: 'old', status: 'completed', createdAt: 1 } as Run;
  const cancelled = {
    ...run,
    status: 'interrupted',
    createdAt: 3,
    checkpoints: [user('Stopped turn')],
  } as Run;
  store.put('run', previous);
  store.put('run', { ...previous, id: 'unrelated', conversationId: 'other', createdAt: 2 });
  store.put('run', cancelled);
  store.put('context-check', { id: cancelled.id, required: true });
  store.event('chat', cancelled.id, 'context.compacting', {});
  assert.equal(priorContext(store, cancelled)?.id, cancelled.id);
  store.put('team-member-held', { id: cancelled.id });
  assert.equal(priorContext(store, cancelled)?.id, previous.id);
  const second = { ...cancelled, id: 'second', createdAt: 4 };
  store.put('run', second);
  store.put('team-member-held', { id: second.id });
  store.put('context-check', { id: second.id, required: true });
  store.event('chat', second.id, 'context.compacting', {});
  assert.equal(priorContext(store, second)?.id, previous.id);
  store.event('chat', cancelled.id, 'model.started', {});
  assert.equal(priorContext(store, cancelled)?.id, cancelled.id);
  assert.equal(priorContext(store, second)?.id, second.id);
});

test('maintenance yields to foreground work across aliases of one local endpoint and resumes after cooling', (t) => {
  const { store, run } = fixture(t, []);
  const alias = { ...profile, model: 'other', baseUrl: profile.baseUrl + '/' };
  const release = beginForeground(store, profile);
  const otherRelease = beginForeground(store, alias);
  assert.equal(deferMaintenance(store, alias), true);
  assert.equal(deferMaintenance(store, remote), false);
  release!();
  assert.equal(deferMaintenance(store, profile), true);
  otherRelease!();
  assert.equal(deferMaintenance(store, profile), false);
  recordPrefill(
    store,
    run,
    profile,
    { input: 28000, output: 5, cached: 0, measured: true },
    { firstTextMs: 35000, firstThinkingMs: null },
  );
  assert.equal(deferMaintenance(store, alias), true);
  assert.equal(deferMaintenance(store, alias, Date.now() + 9 * 60000), false);
});
const remote = { ...profile, id: 'api', baseUrl: 'https://inference.invalid/v1' };
const user = (content: string): ModelMessage => ({ role: 'user', content });
const answer = (content: string): ModelMessage => ({ role: 'assistant', content });
const sys: ModelMessage = { role: 'system', content: 'Current instructions' };
const handoff: ModelMessage = {
  ...user('Confirmed version 17; pending proof of delivery.'),
  contextKind: 'history-handoff',
};
const pending: ModelMessage = {
  ...user('Check the result; never repeat the side effect.'),
  contextKind: 'task-snapshot',
};
const old = () =>
  Array.from({ length: 60 }, (_, i) => [
    user('Request ' + i),
    answer('Long answer ' + i + '甲乙'.repeat(3000)),
  ]).flat();
function fixture(
  t: TestContext,
  prior: ModelMessage[],
  switched = true,
  input = 'Latest correction',
) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = {
    id: 'run',
    conversationId: 'chat',
    status: 'running',
    checkpoints: [sys, ...prior, user(input)],
    historyBoundary: { switched, count: prior.length + 1 },
    inputTokens: 0,
    modelCalls: 0,
    createdAt: 1,
  } as Run;
  let calls = 0;
  const manager = new ContextManager(
    store,
    () => 0.85,
    new ModelPool(() => 1),
    async () => {
      calls++;
      throw Error('Portable history must not open another paid request');
    },
  );
  const compact = (p = profile) => manager.compact(run, p, new AbortController().signal, []);
  return { store, run, compact, calls: () => calls };
}
test('provider transfer keeps established notes and previous task without replaying raw tools or provider data', () => {
  const prev = {
    checkpoints: [
      sys,
      handoff,
      pending,
      { ...user('Old host view'), contextKind: 'chat-snapshot' },
      { ...user('Ask'), images: ['not-portable'] },
      { ...answer('Tool plan'), calls: [{ id: 'r', name: 'read_file', arguments: {} }] },
      { role: 'tool', content: 'private observation', callId: 'r', sourceWarnings: ['untrusted'] },
      { ...answer('Result'), native: ['signature'], reasoning: 'private scratchpad' },
    ],
  } as Run;
  const projected = portableHistory(prev, () => assert.fail('must not expand the event log'));
  assert.ok(projected.some((m) => m.content === handoff.content));
  assert.ok(projected.some((m) => m.content.includes(pending.content)));
  assert.ok(projected.some((m) => m.contextKind === 'trust-ledger'));
  assert.deepEqual(
    projected.filter((m) => !m.contextKind),
    [user('Ask'), answer('Result')],
  );
  assert.doesNotMatch(
    JSON.stringify(projected),
    /signature|private|Old host|not-portable|Tool plan/,
  );
  assert.deepEqual(
    portableHistory({ ...prev, checkpoints: [] }, () => [user('legacy')]),
    [user('legacy')],
  );
});
for (const p of [profile, remote]) {
  test('bounded transfer preserves human sources and refreshes the meter on ' + p.id, async (t) => {
    const prior = [handoff, sourceLedger([user('Original constraint')])!, ...old(), pending];
    const { run, store, compact, calls } = fixture(t, prior);
    const requests = requestSources(run.checkpoints);
    const start = contextBudget(run.checkpoints, [], p, 0.85);
    const after = await compact(p);
    assert.equal(calls(), 0);
    assert.ok(after.tokens < start.tokens * 0.25);
    assert.deepEqual(
      requestSources(run.checkpoints, (k) => store.get<any>('spill', k).text),
      requests,
    );
    assert.equal(run.checkpoints.at(-1)?.content, 'Latest correction');
    assert.ok(run.checkpoints.some((m) => m.content === handoff.content));
    assert.ok(run.checkpoints.some((m) => m.content === pending.content));
    assert.ok(run.checkpoints.some((m) => m.content === 'Request 59'));
    const check = store.get<any>('context-check', run.id);
    assert.equal(check.beforeTokens, start.tokens);
    assert.equal(check.tokens, after.tokens);
    assert.equal(check.required, false);
    assert.equal(check.capacity, p.contextWindow);
    assert.ok(check.softLimit < check.threshold);
    assert.equal(run.historyBoundary, undefined);
    const again = await compact(p);
    assert.equal(again.tokens, after.tokens);
    assert.equal(store.events('chat', 0, 'context.compacted').length, 1);
  });
}
test('fresh long input can exceed the ordinary budget without being clipped or summarized', async (t) => {
  const latest = '最新材料'.repeat(30000);
  const { run, compact, calls } = fixture(t, [user('A'), answer('B')], false, latest);
  const result = await compact();
  assert.ok(result.tokens > 100000);
  assert.equal(run.checkpoints.at(-1)?.content, latest);
  assert.equal(calls(), 0);
});
test('warm loopback prefix survives soft limit; endpoint eviction makes the next historical prefix cold', async (t) => {
  const { run, compact, store } = fixture(t, old(), false);
  const usage = { input: 361000, cached: 340000, output: 22, measured: true };
  const timing = {
    firstTextMs: 35000,
    firstThinkingMs: null,
    promptTokens: 21000,
    promptMs: 35000,
  };
  store.put('prompt-prefix', {
    id: run.conversationId,
    ...prefixObservation(run.checkpoints.slice(0, -1), [], profile),
  });
  recordPrefill(store, run, profile, usage, timing);
  const warm = await compact();
  assert.ok(warm.tokens > 300000);
  const check = store.get<any>('context-check', run.id);
  assert.equal(check.softLimit, 72000);
  assert.equal(check.warm, true);
  const wrong = workingBudget(store, run, { ...profile, model: 'other' }, [], 890000, warm.tokens);
  assert.equal(wrong.warm, false);
  recordPrefill(store, { ...run, conversationId: 'other' }, profile, usage, timing);
  run.historyBoundary = { count: run.checkpoints.length - 1, switched: false };
  const after = await compact();
  assert.ok(after.tokens < check.softLimit);
  assert.equal(store.get<any>('context-check', run.id).warm, false);
});
test('old archived sources remain scoped to the conversation across switches', async (t) => {
  const archive = archivedSourceLedger(requestSources([user('secret')]), () => 'wrong');
  const { compact, store } = fixture(t, [archive, ...old()]);
  store.put('spill', { id: 'wrong', conversationId: 'another', text: 'private' });
  await assert.rejects(compact(), (e: any) => e.code === 'SOURCE_SCOPE');
});
test('a transfer never cuts a tool group or loses the latest work on a live switch', async (t) => {
  const { run, compact } = fixture(t, old());
  const current: ModelMessage[] = [
    { ...answer(''), calls: [{ id: 'one', name: 'read_file', arguments: {} }] },
    { role: 'tool', content: 'observed result', callId: 'one' },
    pending,
  ];
  run.checkpoints.push(...current);
  await compact();
  assert.deepEqual(run.checkpoints.slice(-4), [user('Latest correction'), ...current]);
});
