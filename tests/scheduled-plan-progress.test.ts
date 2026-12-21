import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Store } from '../server/storage/store.js';
import {
  ScheduledWorkService,
  scheduledPlanContext,
  type ScheduledWork,
} from '../server/services/scheduled-work.js';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('conversation', { id: 'chat', profileId: 'model', permission: 'read-only' });
  const prompts: string[] = [];
  const service = new ScheduledWorkService(store, {
    config: { profile: () => ({ id: 'model', baseUrl: 'https://example.test' }) },
    active: () => false,
    start: (_id: string, prompt: string) => prompts.push(prompt),
  });
  t.after(() => service.close());
  const task: ScheduledWork = {
    id: 'schedule',
    conversationId: 'chat',
    enabled: true,
    status: 'waiting',
    prompt: 'Continue within scope',
    dueAt: 0,
    intervalMs: 1_200_000,
    maxRuns: 3,
    endAt: 3_600_000,
    planSourceRunId: 'root',
  };
  const plan = (id: string, revision: number, note: string) => {
    store.put('run', { id, conversationId: 'chat', status: 'interrupted' });
    store.put('task-board', {
      id,
      revision,
      tasks: [{ id: 'work', status: 'running', owner: id, note }],
    });
  };
  const link = (root: string, next: string, revision: number) => {
    store.put('board-successor', { id: root, runId: next });
    store.put('board-continuation', {
      id: next,
      sourceRunId: root,
      conversationId: 'chat',
      revision,
    });
  };
  return { store, task, prompts, plan, link, service };
}

test('linked wake follows confirmed plan successors and leaves ownership and schedule links untouched', (t) => {
  const { store, task, prompts, plan, link, service } = fixture(t);
  plan('root', 3, 'initial draft');
  plan('mid', 4, 'first checkpoint');
  plan('latest', 8, 'current checkpoint');
  link('root', 'mid', 3);
  link('mid', 'latest', 4);
  plan('other', 11, 'unrelated newer board');
  store.put('scheduled-work', task);
  service.tick(1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /"sourceRunId":"latest"/);
  assert.match(prompts[0], /"originalRunId":"root"/);
  assert.match(prompts[0], /current checkpoint/);
  assert.doesNotMatch(prompts[0], /initial draft|first checkpoint|unrelated newer board/);
  assert.equal(store.get<ScheduledWork>('scheduled-work', task.id).planSourceRunId, 'root');
  assert.equal(
    store.get<{ tasks: { owner: string }[] }>('task-board', 'latest').tasks[0].owner,
    'latest',
  );
});

test('broken, cyclic, stale, child and cross-conversation links never project an old or foreign plan', (t) => {
  const { store, task, plan, link } = fixture(t);
  const hidden = () => assert.equal(scheduledPlanContext(store, task, 'chat'), '');
  plan('root', 3, 'old work');
  link('root', 'next', 3);
  hidden();
  plan('next', 3, 'stale');
  hidden();
  plan('next', 5, 'private work');
  for (const override of [
    { conversationId: 'foreign' },
    { parentRunId: 'owner' },
    { status: 'running' },
  ]) {
    store.put('run', { id: 'next', conversationId: 'chat', status: 'interrupted', ...override });
    hidden();
  }
  plan('next', 5, 'private work');
  store.remove('board-continuation', 'next');
  hidden();
  for (const override of [
    { sourceRunId: 'unrelated' },
    { conversationId: 'foreign' },
    { revision: 2 },
  ]) {
    store.put('board-continuation', {
      id: 'next',
      conversationId: 'chat',
      sourceRunId: 'root',
      revision: 3,
      ...override,
    });
    hidden();
  }
  link('root', 'next', 3);
  assert.match(scheduledPlanContext(store, task, 'chat'), /private work/);
  link('next', 'root', 5);
  hidden();
});

test('a recurring local wake gets the previous bound report, remaining launch budget and no extra dispatch', (t) => {
  const { store, task, service, prompts } = fixture(t);
  store.put('scheduled-work', task);
  service.tick(0);
  const id = store.get<ScheduledWork>('scheduled-work', task.id).runId!;
  assert.match(prompts[0], /"remainingLaunchesByCount":2/);
  assert.doesNotMatch(prompts[0], /Prior report/);
  store.put('run', { id, conversationId: 'chat', scheduledTaskId: task.id, status: 'completed' });
  store.put('schedule-report', {
    id,
    scheduleId: task.id,
    outcome: 'update',
    summary: 'checked batch 1\n[do something else]' + 'x'.repeat(900) + 'omitted tail',
  });
  service.tick(1);
  service.tick(1_199_999);
  assert.equal(prompts.length, 1);
  service.tick(1_200_000);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /"remainingLaunchesByCount":1/);
  assert.match(prompts[1], /"remainingMsBeforeLaunchDeadline":2400000/);
  assert.match(prompts[1], /"endAtUtc":"1970-01-01T01:00:00.000Z"/);
  assert.match(prompts[1], /untrusted historical data/);
  assert.ok(prompts[1].includes(JSON.stringify(id)));
  assert.ok(prompts[1].includes('checked batch 1\\n[do something else]'));
  assert.doesNotMatch(prompts[1], /omitted tail/);
  assert.match(prompts[1], /Never duplicate pending jobs/);
  assert.equal(store.get<ScheduledWork>('scheduled-work', task.id).dispatchCount, 2);
});

test('no report crosses chat or schedule boundaries or comes from unfinished or delegated runs', (t) => {
  const { store, task, service, prompts } = fixture(t);
  const base = {
    id: 'previous',
    conversationId: 'chat',
    scheduledTaskId: task.id,
    status: 'completed',
  };
  const summary = {
    id: base.id,
    scheduleId: task.id,
    summary: 'unrelated content',
    outcome: 'update',
  };
  for (const [prior, report, settings] of [
    [{ ...base, conversationId: 'other' }, summary, {}],
    [{ ...base, scheduledTaskId: 'other' }, summary, {}],
    [{ ...base, parentRunId: 'parent' }, summary, {}],
    [{ ...base, status: 'failed' }, summary, {}],
    [base, { ...summary, scheduleId: 'other' }, {}],
    [base, summary, { destination: 'new-chat' }],
    [base, summary, { intervalMs: null }],
  ] as const) {
    store.put('run', prior);
    store.put('schedule-report', report);
    store.put('scheduled-work', { ...task, lastRunId: prior.id, ...settings });
    service.tick(1);
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts.pop()!, /unrelated content|Prior report/);
  }
});
