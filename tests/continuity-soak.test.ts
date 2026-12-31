import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Profile, Run, Settings } from '../shared/types.js';
import { TaskBudget } from '../server/core/task-budget.js';
import { goalBudgetSummary } from '../server/services/goal-budget.js';
import { ScheduledWorkService, type ScheduledWork } from '../server/services/scheduled-work.js';
import { Store } from '../server/storage/store.js';

// Deterministic scheduler time, mock provider usage and real on-disk SQLite.
// No host operations, remote models, timers or actual 72-hour wait.
test('72 virtual hours: eight-hour restarts preserve deadlines, reservations and cumulative spending', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-soak-'));
  const db = join(dir, 'database');
  let store = new Store(db);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hour = 3600000;
  const start = Date.now();
  const endAt = start + 72 * hour;
  const requests = 72;
  const settings = () =>
    ({
      taskBudget: { maxRequests: 2 },
      goalBudget: { maxRequests: requests, maxTokens: 5000 },
    }) as Settings;
  const profile = {
    id: 'test',
    model: 'mock',
    baseUrl: 'https://model.invalid',
    prices: { input: 1, cached: 1, output: 1 },
  } as Profile;
  const launches = new Set<string>();
  const task = () => store.get<ScheduledWork>('scheduled-work', 'goal');
  let now = start;
  const scheduler = () =>
    new ScheduledWorkService(store, {
      active: () => false,
      config: { profile: () => profile },
      start: (chat: string, _prompt: string, _step: number, options: { runId: string }) => {
        assert.equal(chat, 'chat');
        assert.ok(now < endAt);
        assert.ok(!launches.has(options.runId));
        launches.add(options.runId);
        const run = store.put('run', {
          id: options.runId,
          conversationId: chat,
          scheduledTaskId: 'goal',
          createdAt: now,
          status: 'running',
        } as Run);
        const budget = new TaskBudget(store, settings);
        budget.initialize(run);
        budget
          .reserveSearch(run, profile, 'progress')!
          .settle({ input: 11, output: 4, cached: 0, measured: true });
        if (launches.size === requests)
          assert.throws(() => budget.reserveSearch(run, profile, 'extra'), {
            code: 'TASK_BUDGET_REQUESTS',
          });
      },
    });
  let service = scheduler();
  const restart = () => {
    service.close();
    store.close();
    store = new Store(db);
    service = scheduler();
  };
  store.put('conversation', { id: 'chat', profileId: 'test', permission: 'read-only' });
  store.put('scheduled-work', {
    id: 'goal',
    conversationId: 'chat',
    enabled: true,
    prompt: 'Inspect progress',
    dueAt: start,
    intervalMs: hour,
    endAt,
    status: 'waiting',
  });
  for (let i = 0; i <= 72; i++) {
    now = start + i * hour;
    const before = task();
    assert.equal(before.dispatchCount ?? 0, i);
    assert.equal(before.dueAt, now);
    if (i % 8 === 0) {
      // Crash after persisting the reservation and before runtime.start.
      store.put('scheduled-work', {
        ...before,
        runId: 'reserved-' + i,
        runConversationId: 'chat',
        dispatchCount: i + 1,
        startedAt: now,
        status: 'dispatching',
      });
      restart();
    }
    service.tick(now);
    if (i === 72) break;
    const runId = task().runId!;
    if (i % 8 === 0) {
      assert.equal(runId, 'reserved-' + i);
      // Second restart after the run exists. It must keep its original ID.
      restart();
    }
    service.tick(now + 1);
    assert.equal(task().runId, runId);
    assert.equal(launches.size, i + 1);
    assert.equal(task().dispatchCount, i + 1);
    const run = store.runHeader(runId);
    store.put('schedule-report', {
      id: runId,
      scheduleId: 'goal',
      outcome: 'update',
      summary: 'Simulated progress',
    });
    store.put('run', { ...run, status: 'completed' });
    service.tick(now + 2);
    service.tick(now + 3);
    const spent = goalBudgetSummary(store, 'goal', 'chat')!;
    assert.equal(spent.requests, i + 1);
    assert.equal(spent.tokens, (i + 1) * 15);
  }
  restart();
  service.tick(endAt + hour);
  assert.equal(launches.size, 72);
  assert.equal(task().status, 'limit_reached');
  assert.equal(task().enabled, false);
  assert.equal(task().runId, undefined);
  assert.equal(goalBudgetSummary(store, 'goal', 'chat')?.remainingRequests, 0);
  assert.equal(store.unknownEffects('chat').length, 0);
  service.close();
});
