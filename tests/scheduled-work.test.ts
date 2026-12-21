import { nextWindowTime, executionWindowSchema } from '../server/services/schedule-window.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../server/storage/store.js';
import {
  ScheduledWorkService,
  scheduleFields,
  scheduledPlanContext,
} from '../server/services/scheduled-work.js';
import { scheduledWorkRoutes } from '../server/http/scheduled-work.js';
import { installScheduledTools } from '../server/tools/scheduled-tools.js';
import { NotStartedError } from '../server/foundation/errors.js';
function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'scheduled-work-'));
  const store = new Store(join(dir, 'db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.put('project', { id: 'p' });
  store.put('conversation', {
    id: 'c',
    title: 'source',
    projectId: 'p',
    profileId: 'm',
    permission: 'read-only',
    execution: { backend: 'docker', network: 'deny' },
    parentId: null,
    skillIds: ['s'],
    memory: true,
  });
  const calls: any[] = [];
  const runtime: any = {
    config: { profile: () => ({ id: 'm', baseUrl: 'https://example.test' }) },
    active: () => false,
    start: (chat: string, prompt: string, _n: number, options: any) => {
      calls.push({ chat, prompt, ...options });
      store.put('run', { id: options.runId, conversationId: chat, status: 'running' });
    },
  };
  const scheduler = new ScheduledWorkService(store, runtime);
  const save = (extra: any = {}) =>
    store.put('scheduled-work', {
      id: 's',
      conversationId: 'c',
      name: 'Check',
      prompt: 'inspect',
      enabled: true,
      dueAt: 0,
      status: 'waiting',
      ...extra,
    });
  return { store, runtime, scheduler, calls, save };
}
test('new chat inherits scope/security but not conversation history; restart does not duplicate', (t) => {
  const f = fixture(t);
  f.save({ destination: 'new-chat', intervalMs: 60000 });
  f.scheduler.tick(1);
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.calls[0].chat, 'c');
  const c = f.store.get<any>('conversation', f.calls[0].chat);
  assert.equal(c.permission, 'read-only');
  assert.equal(c.projectId, 'p');
  assert.deepEqual(c.execution, { backend: 'docker', network: 'deny' });
  assert.equal(c.parentId, null);
  assert.equal(c.forkEvent, null);
  new ScheduledWorkService(f.store, f.runtime).tick(2);
  assert.equal(f.calls.length, 1);
  f.store.put('run', { id: f.calls[0].runId, status: 'completed' });
  f.scheduler.tick(180001);
  assert.equal(f.store.get<any>('scheduled-work', 's').dueAt, 240000);
  f.scheduler.tick(239999);
  assert.equal(f.calls.length, 1);
  f.scheduler.tick(240000);
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[1].chat, c.id);
});
test('paused dispatched run settles once and cannot schedule more work', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000 });
  f.scheduler.tick(1);
  f.store.put('scheduled-work', { ...f.store.get<any>('scheduled-work', 's'), enabled: false });
  f.store.put('run', { id: f.calls[0].runId, status: 'completed' });
  f.scheduler.tick(2);
  f.scheduler.tick(999999);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'paused');
  assert.equal(f.store.list('schedule-result').length, 1);
});
test('meaningful notifications suppress unchanged, completion stops repeat, missing report not silent', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000, notifications: 'meaningful' });
  f.scheduler.tick(1);
  const finish = (outcome?: string) => {
    const runId = f.calls.at(-1).runId;
    if (outcome) f.store.put('schedule-report', { id: runId, outcome, summary: 'observed' });
    f.store.put('run', { id: runId, status: 'completed' });
  };
  finish('unchanged');
  f.scheduler.tick(2);
  assert.equal(f.store.list<any>('schedule-result')[0].unread, false);
  f.scheduler.tick(60000);
  finish();
  f.scheduler.tick(60001);
  assert.equal(f.store.list<any>('schedule-result').filter((r) => r.unread).length, 1);
  f.scheduler.tick(120000);
  finish('complete');
  f.scheduler.tick(120001);
  f.scheduler.tick(999999);
  assert.equal(f.calls.length, 3);
  assert.equal(f.store.get<any>('scheduled-work', 's').enabled, false);
});
test('failure notifies once, survives restart, and does not replay', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000, notifications: 'failures' });
  f.scheduler.tick(1);
  f.store.put('run', { id: f.calls[0].runId, status: 'interrupted' });
  f.scheduler.tick(2);
  new ScheduledWorkService(f.store, f.runtime).tick(999999);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.list('schedule-result').length, 1);
  assert.equal(f.store.list<any>('schedule-result')[0].unread, true);
});
test('archived source, removed project and changed provider are blocked', (t) => {
  const f = fixture(t);
  f.save({ target: 'different' });
  f.scheduler.tick(1);
  assert.equal(f.calls.length, 0);
  f.save();
  f.store.put('project', { id: 'p', removedAt: 1 });
  f.scheduler.tick(2);
  assert.equal(f.calls.length, 0);
  f.store.put('project', { id: 'p' });
  f.store.put('conversation', { ...f.store.get<any>('conversation', 'c'), archived: true });
  f.save();
  f.scheduler.tick(3);
  assert.equal(f.calls.length, 0);
});
test('result reporting cannot alter another schedule', async (t) => {
  const f = fixture(t);
  f.save();
  f.scheduler.tick(1);
  const tools: any[] = [];
  installScheduledTools({ add: (v: any) => tools.push(v) } as any);
  const report = tools.find((x) => x.name === 'report_scheduled_result');
  const c: any = { store: f.store, run: { id: 'other' }, conversation: { id: 'c' } };
  await assert.rejects(() => report.run({ outcome: 'complete', summary: 'done' }, c));
  assert.equal(f.store.list('schedule-report').length, 0);
  c.run.id = f.calls[0].runId;
  await report.run({ outcome: 'complete', summary: 'done' }, c);
  assert.equal(f.store.list('schedule-report').length, 1);
});
test('batch continuation rejects plans and consumed receipts; a concrete blocker pauses once', async (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000, maxRuns: 4, verifyExternalOutputs: true, continueBatches: true });
  f.scheduler.tick(1);
  const runId = f.calls[0].runId;
  const tools: any[] = [];
  installScheduledTools({ add: (v: any) => tools.push(v) } as any);
  const report = tools.find((t) => t.name === 'report_scheduled_result');
  const ctx = { store: f.store, run: { id: runId }, conversation: { id: 'c' } };
  const message = { outcome: 'update', summary: 'planned' };
  await assert.rejects(report.run(message, ctx), /submit the next/);
  const externalJobIds = ['12345678-1234-1234-1234-123456789abc'];
  await report.run({ ...message, externalJobIds }, ctx);
  const watch = f.store.list<any>('output-watch')[0];
  f.store.put('output-watch', { ...watch, state: 'consumed' });
  await assert.rejects(report.run({ ...message, externalJobIds }, ctx), /already consumed/);
  await report.run({ ...message, blocker: 'Input project is missing' }, ctx);
  f.store.put('run', { id: runId, status: 'completed', conversationId: 'c' });
  f.scheduler.tick(2);
  f.scheduler.tick(60001);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.get<any>('scheduled-work', 's').error, 'Input project is missing');
});
test('HTTP distinguishes a project timer from queue work and keeps invalid legacy timers pausable', async (t) => {
  const f = fixture(t);
  const app = Fastify();
  scheduledWorkRoutes(app, f.store, f.runtime.config);
  t.after(() => app.close());
  const timer = {
    conversationId: 'c',
    prompt: 'Continue the project',
    dueAt: 1000,
    intervalMs: 1200000,
    maxRuns: 24,
    endAt: 30000000,
  };
  const url = '/api/scheduled-work';
  const rejected = await app.inject({
    method: 'POST',
    url,
    payload: { ...timer, continueBatches: true },
  });
  assert.match(rejected.json().message, /omit continueBatches/);
  assert.equal(f.store.list('scheduled-work').length, 0);
  const created = await app.inject({ method: 'POST', url, payload: timer });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().verifyExternalOutputs, undefined);
  f.save({ ...timer, continueBatches: true });
  const paused = await app.inject({
    method: 'PATCH',
    url: url + '/s',
    payload: { enabled: false },
  });
  assert.equal(paused.statusCode, 200);
  assert.equal(paused.json().enabled, false);
  const resumed = await app.inject({
    method: 'PATCH',
    url: url + '/s',
    payload: { enabled: true },
  });
  assert.match(resumed.json().message, /omit continueBatches/);
  assert.equal(f.store.get<any>('scheduled-work', 's').enabled, false);
});

test('HTTP edit preserves omitted fields; running edit denied, pause accepted; history can be acknowledged', async (t) => {
  const f = fixture(t);
  const app = Fastify();
  scheduledWorkRoutes(app, f.store, f.runtime.config);
  t.after(() => app.close());
  let res = await app.inject({
    method: 'POST',
    url: '/api/scheduled-work',
    payload: {
      conversationId: 'c',
      prompt: 'check',
      dueAt: 0,
      intervalMs: 60000,
      notifications: 'failures',
    },
  });
  assert.equal(res.statusCode, 200);
  const s = res.json();
  res = await app.inject({
    method: 'PATCH',
    url: '/api/scheduled-work/' + s.id,
    payload: { name: 'Renamed', intervalMs: null },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().notifications, 'failures');
  assert.equal(res.json().intervalMs, null);
  f.scheduler.tick(1);
  res = await app.inject({
    method: 'PATCH',
    url: '/api/scheduled-work/' + s.id,
    payload: { prompt: 'change' },
  });
  assert.notEqual(res.statusCode, 200);
  res = await app.inject({
    method: 'PATCH',
    url: '/api/scheduled-work/' + s.id,
    payload: { enabled: false },
  });
  assert.equal(res.statusCode, 200);
  f.store.put('run', { id: f.calls[0].runId, status: 'completed' });
  f.scheduler.tick(2);
  const results = (await app.inject({ method: 'GET', url: '/api/schedule-results' })).json();
  assert.equal(results.length, 1);
  res = await app.inject({
    method: 'PATCH',
    url: '/api/schedule-results/' + encodeURIComponent(results[0].id),
    payload: {},
  });
  assert.equal(res.json().unread, false);
});
test('interval validation rejects zero, fraction and excessive values', () => {
  for (const intervalMs of [0, 1, 60000.5, Infinity, 367 * 86400000])
    assert.equal(scheduleFields.safeParse({ prompt: 'x', dueAt: 0, intervalMs }).success, false);
});

test('launch limits survive restart and do not mark pending work verified complete', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000, maxRuns: 1 });
  f.scheduler.tick(1);
  assert.equal(f.store.get<any>('scheduled-work', 's').dispatchCount, 1);
  f.store.put('run', { id: f.calls[0].runId, status: 'completed' });
  f.scheduler.tick(2);
  new ScheduledWorkService(f.store, f.runtime).tick(60001);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'limit_reached');
  assert.equal(f.store.get<any>('scheduled-work', 's').enabled, false);
});
test('deadline stops new work but does not interrupt an active scheduled run', (t) => {
  const f = fixture(t);
  f.save({ endAt: 10 });
  f.scheduler.tick(10);
  assert.equal(f.calls.length, 0);
  f.save({ endAt: 10 });
  f.scheduler.tick(1);
  f.scheduler.tick(11);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'running');
});
test('schedule discovery never exposes another conversation task', (t) => {
  const f = fixture(t);
  f.save();
  f.store.put('scheduled-work', { id: 'private', conversationId: 'other', prompt: 'private' });
  const defs: any[] = [];
  installScheduledTools({ add: (x: any) => defs.push(x) } as any);
  const result = JSON.parse(
    defs
      .find((x) => x.name === 'inspect_schedules')
      .run({}, { store: f.store, conversation: { id: 'c' } }).content,
  );
  assert.deepEqual(
    result.schedules.map((x: any) => x.id),
    ['s'],
  );
  assert.equal(result.capabilities.afterBackgroundCommand, true);
});

test('agent pause stops new launches without interrupting active work or crossing scope', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000 });
  f.scheduler.tick(1);
  const defs: any[] = [];
  installScheduledTools({ add: (x: any) => defs.push(x) } as any);
  const tool = defs.find((x) => x.name === 'pause_scheduled_followup');
  assert.throws(
    () => tool.run({ id: 's' }, { store: f.store, conversation: { id: 'other' } }),
    /another conversation/,
  );
  tool.run({ id: 's' }, { store: f.store, conversation: { id: 'c' } });
  assert.equal(f.store.get<any>('run', f.calls[0].runId).status, 'running');
  f.scheduler.tick(999999);
  assert.equal(f.calls.length, 1);
});

test('conversation cards return only scoped schedules, commands and cross-chat results', async (t) => {
  const f = fixture(t);
  f.save();
  f.store.put('scheduled-work', { id: 'other', conversationId: 'elsewhere' });
  f.store.put('command-job', { id: 'ours', conversationId: 'c', status: 'completed' });
  f.store.put('command-job', { id: 'theirs', conversationId: 'elsewhere', status: 'running' });
  f.store.put('schedule-result', {
    id: 'r1',
    scheduleId: 's',
    conversationId: 'generated-chat',
    finishedAt: 2,
  });
  f.store.put('schedule-result', {
    id: 'r2',
    scheduleId: 'other',
    conversationId: 'elsewhere',
    finishedAt: 3,
  });
  const app = Fastify();
  scheduledWorkRoutes(app, f.store, f.runtime.config);
  t.after(() => app.close());
  const response = await app.inject('/api/conversation-schedules?conversationId=c');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(
    response.json().schedules.map((s: any) => s.id),
    ['s'],
  );
  assert.deepEqual(
    response.json().commands.map((s: any) => s.id),
    ['ours'],
  );
  const results = await app.inject('/api/schedule-results?conversationId=c');
  assert.deepEqual(
    results.json().map((s: any) => s.id),
    ['r1'],
  );
  f.scheduler.tick(1);
  assert.deepEqual(f.calls[0].scheduledTrigger, { id: 's', name: 'Check' });
});

test('interrupted schedule clears active pointers but retains inspection link and stays paused', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000 });
  f.scheduler.tick(1);
  const runId = f.calls[0].runId;
  f.store.put('run', { id: runId, status: 'interrupted' });
  f.scheduler.tick(2);
  const task = f.store.get<any>('scheduled-work', 's');
  assert.equal(task.status, 'needs_attention');
  assert.equal(task.enabled, false);
  assert.equal(task.lastRunId, runId);
  assert.equal(task.runId, undefined);
  assert.equal(task.startedAt, undefined);
  f.scheduler.tick(999999);
  assert.equal(f.calls.length, 1);
});

test('legacy failed schedule pointers repair silently without replay', (t) => {
  const f = fixture(t);
  f.store.put('run', { id: 'old', status: 'interrupted' });
  f.save({ status: 'needs_attention', enabled: false, runId: 'old', startedAt: 1 });
  f.scheduler.tick(100);
  assert.equal(f.store.get<any>('scheduled-work', 's').runId, undefined);
  assert.equal(f.store.get<any>('scheduled-work', 's').lastRunId, 'old');
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.list('schedule-result').length, 0);
});

const dailyWindow = {
  timeZone: 'Asia/Shanghai',
  start: '08:00',
  end: '23:30',
  weekdays: [0, 1, 2, 3, 4, 5, 6],
};
test('host window defers overnight without model, run count or notifications; restart coalesces', (t) => {
  const f = fixture(t),
    night = Date.parse('2026-10-28T15:48:00Z'),
    morning = Date.parse('2026-10-29T00:00:00Z');
  f.save({ dueAt: night, intervalMs: 1800000, maxRuns: 3, executionWindow: dailyWindow });
  f.scheduler.tick(night);
  assert.equal(f.calls.length, 0);
  const task = f.store.get<any>('scheduled-work', 's');
  assert.equal(task.deferredUntil, morning);
  assert.equal(task.status, 'waiting_window');
  assert.equal(task.dispatchCount || 0, 0);
  assert.equal(f.store.list('schedule-result').length, 0);
  new ScheduledWorkService(f.store, f.runtime).tick(morning - 1);
  assert.equal(f.calls.length, 0);
  f.scheduler.tick(morning);
  f.scheduler.tick(morning);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.get<any>('scheduled-work', 's').dispatchCount, 1);
});
test('window boundaries, overnight weekdays and DST use the configured zone', () => {
  const at = Date.parse('2026-10-28T15:30:00Z');
  assert.equal(nextWindowTime(dailyWindow, at - 1), at - 1);
  assert.equal(nextWindowTime(dailyWindow, at), Date.parse('2026-10-29T00:00:00Z'));
  const overnight = { timeZone: 'UTC', start: '22:00', end: '02:00', weekdays: [5] };
  const saturday = Date.parse('2026-10-31T01:00:00Z');
  assert.equal(nextWindowTime(overnight, saturday), saturday);
  assert.equal(
    nextWindowTime(overnight, Date.parse('2026-10-31T02:00:00Z')),
    Date.parse('2026-11-06T22:00:00Z'),
  );
  const dst = { timeZone: 'America/New_York', start: '03:00', end: '04:00', weekdays: [0] };
  assert.equal(
    nextWindowTime(dst, Date.parse('2026-03-08T06:59:00Z')),
    Date.parse('2026-03-08T07:00:00Z'),
  );
  assert(!executionWindowSchema.safeParse({ ...dailyWindow, timeZone: 'invalid' }).success);
  assert(!executionWindowSchema.safeParse({ ...dailyWindow, weekdays: [] }).success);
  assert(!executionWindowSchema.safeParse({ ...dailyWindow, start: '24:00' }).success);
});
test('deadline still stops a host-deferred task without an API call', (t) => {
  const f = fixture(t),
    night = Date.parse('2026-10-28T16:00:00Z');
  f.save({ dueAt: night, endAt: night + 60000, executionWindow: dailyWindow });
  f.scheduler.tick(night);
  f.scheduler.tick(night + 60000);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'limit_reached');
});
test('model deferral only slows approved cadence and does not reset launch bounds', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000, maxRuns: 2 });
  f.scheduler.tick(1);
  const runId = f.calls[0].runId;
  f.store.put('schedule-report', { id: runId, outcome: 'unchanged', nextCheckAt: 240000 });
  f.store.put('run', { id: runId, status: 'completed' });
  f.scheduler.tick(2);
  assert.equal(f.store.get<any>('scheduled-work', 's').dueAt, 240000);
  f.scheduler.tick(239999);
  assert.equal(f.calls.length, 1);
  f.scheduler.tick(240000);
  assert.equal(f.calls.length, 2);
});
test('schedule validation never starts effects, but post-write loss is not reclassified as a rejection', async (t) => {
  const f = fixture(t);
  const defs: any[] = [];
  installScheduledTools({ add: (d: any) => defs.push(d) } as any);
  const create = defs.find((d) => d.name === 'schedule_followup');
  const phases: string[] = [];
  const ctx: any = {
    store: f.store,
    run: { id: 'r', conversationId: 'c' },
    conversation: f.store.get('conversation', 'c'),
    config: f.runtime.config,
    beforeExecution: () => phases.push('effect'),
    inputs: {
      request: async () => {
        phases.push('approval');
      },
    },
  };
  const timer = {
    dueAt: Date.now() + 60000,
    prompt: 'ordinary work',
    intervalMs: 1200000,
    maxRuns: 24,
  };
  for (const extra of [
    { continueCurrentPlan: true },
    { continueBatches: true },
    { externalQueuePort: 1234 },
    { waitFor: [{ kind: 'run', id: 'missing' }] },
    { jobId: 'missing' },
    { wakeOnOwnJobs: true, destination: 'new-chat' },
  ]) {
    await assert.rejects(
      () => create.run({ ...timer, ...extra }, ctx),
      (e: any) => e instanceof NotStartedError,
    );
  }
  assert.equal(phases.length, 0);
  ctx.inputs.request = async () => {
    f.store.event('c', 'r', 'user.message', { origin: 'user', text: 'stop' });
  };
  await assert.rejects(
    () => create.run(timer, ctx),
    (e: any) => e.code === 'REVIEW_INSTRUCTIONS_CHANGED',
  );
  assert.equal(phases.length, 0);
  assert.equal(f.store.list('scheduled-work').length, 0);
  ctx.inputs.request = async () => phases.push('approval');
  const put = f.store.put.bind(f.store);
  f.store.put = ((kind: string, data: any) => {
    const v = put(kind, data);
    if (kind === 'scheduled-work') {
      phases.push('stored');
      throw Error('lost acknowledgement');
    }
    return v;
  }) as typeof f.store.put;
  await assert.rejects(
    () => create.run(timer, ctx),
    (e: any) => !(e instanceof NotStartedError) && e.message === 'lost acknowledgement',
  );
  assert.deepEqual(phases, ['approval', 'effect', 'stored']);
  assert.equal(f.store.list('scheduled-work').length, 1);
});

test('a bounded local timer uses at most one ordinary interval after a pre-tool network failure', (t) => {
  for (const reason of [
    'network',
    'tool',
    'child',
    'cancelled',
    'unbounded',
    'late',
    'new-chat',
    'expired',
    'unknown',
    'paused',
  ]) {
    const f = fixture(t);
    f.save({
      intervalMs: 60000,
      ...(reason !== 'unbounded' ? { maxRuns: 3 } : {}),
      ...(reason === 'new-chat' ? { destination: 'new-chat' } : {}),
      ...(reason === 'expired' ? { endAt: 5000 } : {}),
    });
    f.scheduler.tick(1);
    const fail = (id: string) =>
      f.store.put('run', {
        ...f.store.runHeader(id),
        scheduledTaskId: 's',
        status: 'interrupted',
        termination: {
          code: 'MODEL_NETWORK',
          category: reason === 'cancelled' ? 'cancelled' : 'execution',
          recoverable: true,
        },
      });
    const first = f.calls[0].runId;
    fail(first);
    if (reason === 'tool') f.store.event('c', first, 'tool.started', { name: 'run_command' });
    if (reason === 'child')
      f.store.put('run', {
        id: 'child',
        parentRunId: first,
        conversationId: 'peer',
        status: 'running',
      });
    if (reason === 'unknown') f.store.beginEffect(first, 'write_file', {});
    if (reason === 'paused')
      f.store.put('scheduled-work', { ...f.store.get<any>('scheduled-work', 's'), enabled: false });
    f.scheduler.tick(2);
    if (reason === 'late')
      f.store.put('input', { id: 'approval', runId: first, status: 'pending' });
    const scheduler = new ScheduledWorkService(f.store, f.runtime);
    scheduler.tick(60001);
    assert.equal(f.calls.length, 1);
    scheduler.tick(60002);
    assert.equal(f.calls.length, reason === 'network' ? 2 : 1, reason);
    if (reason === 'network') {
      assert.match(f.calls[1].prompt, /before using tools/);
      fail(f.calls[1].runId);
      scheduler.tick(60003);
      scheduler.tick(180010);
      assert.equal(f.calls.length, 2);
      assert.equal(f.store.get<any>('scheduled-work', 's').status, 'needs_attention');
    }
    scheduler.close();
  }
});
test('model update preserves task identity and refuses changes during approval', async (t) => {
  const f = fixture(t);
  f.save();
  const tools: any[] = [];
  installScheduledTools({ add: (tool: any) => tools.push(tool) } as any);
  const update = tools.find((tool) => tool.name === 'update_scheduled_followup');
  const c: any = {
    store: f.store,
    conversation: { id: 'c' },
    run: { id: 'caller' },
    inputs: { request: async () => {} },
  };
  await update.run({ id: 's', changes: { executionWindow: dailyWindow } }, c);
  assert.equal(f.store.list('scheduled-work').length, 1);
  assert.deepEqual(f.store.get<any>('scheduled-work', 's').executionWindow, dailyWindow);
  c.inputs.request = async () => assert.fail('An unchanged schedule needs no new permission');
  assert.equal(
    JSON.parse(
      (await update.run({ id: 's', changes: { executionWindow: dailyWindow } }, c)).content,
    ).unchanged,
    true,
  );
  c.inputs.request = async () => {
    f.store.put('scheduled-work', { ...f.store.get<any>('scheduled-work', 's'), runId: 'active' });
  };
  await assert.rejects(() => update.run({ id: 's', changes: { prompt: 'new' } }, c));
  assert.equal(f.store.get<any>('scheduled-work', 's').prompt, 'inspect');
  await assert.rejects(() =>
    update.run({ id: 's', changes: {} }, { ...c, conversation: { id: 'other' } }),
  );
});

test('paused schedules resume in place, retain history and enforce exhausted limits', async (t) => {
  const f = fixture(t);
  f.save({ enabled: false, status: 'paused', dispatchCount: 2, maxRuns: 3 });
  f.store.put('schedule-result', { id: 'history', scheduleId: 's' });
  const tools: any[] = [];
  installScheduledTools({ add: (tool: any) => tools.push(tool) } as any);
  const update = tools.find((tool) => tool.name === 'update_scheduled_followup');
  const c: any = {
    store: f.store,
    conversation: { id: 'c' },
    run: { id: 'caller' },
    inputs: { request: async () => {} },
  };
  await update.run(update.schema.parse({ id: 's', changes: { dueAt: 100 } }), c);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'paused');
  await update.run(update.schema.parse({ id: 's', changes: { enabled: true } }), c);
  const task = f.store.get<any>('scheduled-work', 's');
  assert.equal(task.status, 'waiting');
  assert.equal(task.dispatchCount, 2);
  assert.equal(f.store.list('scheduled-work').length, 1);
  assert.equal(f.store.list('schedule-result').length, 1);
  await assert.rejects(
    () => update.run({ id: 's', changes: { enabled: true, maxRuns: 2 } }, c),
    /limit exhausted/,
  );
  await assert.rejects(
    () => update.run({ id: 's', changes: { enabled: true, endAt: 1 } }, c),
    /deadline/,
  );
});

test('schedule deletion preserves results and rejects foreign, active and changed tasks', async (t) => {
  const f = fixture(t);
  f.save();
  f.store.put('schedule-result', { id: 'history', scheduleId: 's' });
  const tools: any[] = [];
  installScheduledTools({ add: (tool: any) => tools.push(tool) } as any);
  const remove = tools.find((tool) => tool.name === 'delete_scheduled_followup');
  const c: any = {
    store: f.store,
    conversation: { id: 'c' },
    run: { id: 'caller' },
    inputs: { request: async () => {} },
  };
  await assert.rejects(() => remove.run({ id: 's' }, { ...c, conversation: { id: 'other' } }));
  c.inputs.request = async () =>
    f.store.put('scheduled-work', { ...f.store.get<any>('scheduled-work', 's'), runId: 'active' });
  await assert.rejects(() => remove.run({ id: 's' }, c));
  await assert.rejects(() => remove.run({ id: 's' }, c));
  f.save();
  c.inputs.request = async () => {};
  await remove.run({ id: 's' }, c);
  assert.equal(f.store.list('scheduled-work').length, 0);
  assert.equal(f.store.list('schedule-result').length, 1);
});
test('authorized same-chat interval retries its own unfinished plan once, including across ticks', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 60000, maxRuns: 4 });
  f.scheduler.tick(1);
  const interrupt = (id: string) => {
    f.store.put('run', {
      id,
      conversationId: 'c',
      status: 'interrupted',
      termination: { code: 'PLAN_INCOMPLETE' },
    });
    f.store.put('task-board', {
      id,
      revision: 2,
      tasks: [{ id: 's1', title: 'Inspect', note: 'checkpoint', status: 'running' }],
    });
  };
  interrupt(f.calls[0].runId);
  f.scheduler.tick(2);
  f.scheduler.tick(3);
  assert.equal(f.calls.length, 1);
  f.scheduler.tick(60001);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].prompt, /checkpoint/);
  interrupt(f.calls[1].runId);
  f.scheduler.tick(60002);
  f.scheduler.tick(120001);
  assert.equal(f.calls.length, 2);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'needs_attention');
});

test('linked snapshots prioritize independent work and retain bounded verification gaps', (t) => {
  const f = fixture(t);
  const schedule = f.save({ planSourceRunId: 'root' });
  f.store.put('run', { id: 'root', conversationId: 'c', status: 'interrupted' });
  const board = f.store.put('task-board', {
    id: 'root',
    revision: 8,
    tasks: [
      { id: 'blocked', status: 'blocked' },
      { id: 'dependent', status: 'running', dependsOn: ['ready-later'] },
      { id: 'delegated', status: 'running', owner: 'peer', note: 'other owner' },
      { id: 'ready-later', status: 'done', dependsOn: ['missing-check'] },
      { id: 'missing-check', status: 'done', verification: { status: 'stale' } },
      { id: 'needs-proof', status: 'done', artifacts: ['proof.txt'] },
      { id: 'independent', status: 'done', requireIndependent: true },
      { id: 'semantic', status: 'done', requireSemantic: true },
      { id: 'already', status: 'done' },
      {
        id: 'work',
        title: 'Current work',
        status: 'running',
        owner: 'root',
        dependsOn: ['already'],
        note: 'checkpoint' + 'x'.repeat(2000),
        acceptance: 'Check samples' + 'x'.repeat(1800),
        artifacts: ['sample.txt', 'a'.repeat(2000), 'extra.txt'],
      },
    ],
  });
  const snapshot = () => {
    const value = scheduledPlanContext(f.store, schedule, 'c');
    assert.match(value, /not a completion receipt or permission grant/);
    assert.match(value, /Do not replay/);
    assert.doesNotMatch(value, /other owner|extra\.txt/);
    assert(value.length < 3200);
    return JSON.parse(value.slice(value.indexOf('{'), value.lastIndexOf('}') + 1));
  };
  const s = snapshot();
  assert.equal(s.revision, 8);
  assert.equal(s.reportedDone, 6);
  assert.equal(s.next.id, 'work');
  assert.match(s.next.note, /^checkpoint/);
  assert.match(s.next.acceptance, /^Check samples/);
  assert.equal(s.next.artifacts[0], 'sample.txt');
  assert.deepEqual(s.next.dependsOn, ['already']);
  assert.deepEqual(s.waiting[1].blockedBy, ['ready-later']);
  assert.equal(s.otherReady.length, 3);
  assert.deepEqual(f.store.get('task-board', 'root'), board);
  f.store.put('task-board', { ...board, tasks: board.tasks.slice(0, -1) });
  const recheck = snapshot();
  assert.equal(recheck.next.id, 'missing-check');
  assert.equal(recheck.next.gap, 'stale');
  assert.deepEqual(
    recheck.otherReady.map((r: any) => r.gap),
    ['artifact-check', 'independent-required', 'semantic-required'],
  );
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.get('scheduled-work', 's'), schedule);
});

test('linked snapshots do not recommend blocked, missing-dependency or peer work and stay scoped', (t) => {
  const f = fixture(t);
  const schedule = f.save({ planSourceRunId: 'root' });
  const source = f.store.put('run', { id: 'root', conversationId: 'c', status: 'interrupted' });
  const board = f.store.put('task-board', {
    id: 'root',
    revision: 1,
    tasks: [
      { id: 'a', status: 'blocked', note: 'needs review' },
      { id: 'b', status: 'pending', dependsOn: ['missing'] },
      { id: 'c', status: 'running', owner: 'peer' },
    ],
  });
  const snapshot = scheduledPlanContext(f.store, schedule, 'c');
  assert.match(snapshot, /"next":null/);
  assert.match(snapshot, /needs review/);
  assert.match(snapshot, /"blockedBy":\["missing"\]/);
  f.store.put('task-board', {
    ...board,
    tasks: [...board.tasks, { id: 'free', status: 'pending' }],
  });
  assert.match(scheduledPlanContext(f.store, schedule, 'c'), /"next":\{"id":"free"/);
  assert.equal(scheduledPlanContext(f.store, schedule, 'other'), '');
  assert.equal(scheduledPlanContext(f.store, { ...schedule, destination: 'new-chat' }, 'c'), '');
  f.store.put('run', { ...source, parentRunId: 'peer' });
  assert.equal(scheduledPlanContext(f.store, schedule, 'c'), '');
  f.store.put('run', { ...source, conversationId: 'other' });
  assert.equal(scheduledPlanContext(f.store, schedule, 'c'), '');
});

test('one-shot dependencies gate model use across restart and reject other chats', (t) => {
  const f = fixture(t);
  f.save({
    waitFor: [
      { kind: 'mcp-job', id: 'a' },
      { kind: 'command-job', id: 'b' },
    ],
  });
  const job = (kind: string, id: string, status: string, conversationId = 'c') =>
    f.store.put(kind, { id, conversationId, status });
  job('mcp-job', 'a', 'completed');
  job('command-job', 'b', 'waiting_approval');
  f.scheduler.tick(10);
  assert.equal(f.calls.length, 0);
  job('command-job', 'b', 'completed');
  new ScheduledWorkService(f.store, f.runtime).tick(20);
  f.scheduler.tick(21);
  assert.equal(f.calls.length, 1);
  f.save({ waitFor: [{ kind: 'command-job', id: 'b' }] });
  job('command-job', 'b', 'completed', 'elsewhere');
  f.scheduler.tick(30);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'needs_attention');
});

test('a scoped batch event coalesces across ticks and preserves the next timed fallback', (t) => {
  const f = fixture(t);
  f.save({ intervalMs: 3600000, maxRuns: 3, wakeOnOwnJobs: true });
  f.scheduler.tick(0);
  const runId = f.calls[0].runId;
  const job = { id: 'owned', conversationId: 'c', runId, explicitlyBackground: true };
  f.store.put('command-job', { ...job, status: 'running' });
  f.store.put('command-job', { ...job, id: 'other', runId: 'unrelated', status: 'running' });
  f.store.put('run', { id: runId, conversationId: 'c', status: 'completed' });
  f.scheduler.tick(10);
  f.scheduler.tick(20);
  assert.equal(f.calls.length, 1);
  f.store.put('command-job', { ...job, status: 'completed' });
  new ScheduledWorkService(f.store, f.runtime).tick(30);
  f.scheduler.tick(31);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].prompt, /owned/);
  f.store.put('run', { id: f.calls[1].runId, conversationId: 'c', status: 'completed' });
  f.scheduler.tick(40);
  assert.equal(f.store.get<any>('scheduled-work', 's').dueAt, 3600000);
  f.scheduler.tick(41);
  assert.equal(f.calls.length, 2);
});

test('media receipt and run must both succeed, failures leave the schedule inspectable', (t) => {
  const f = fixture(t);
  f.save({
    waitFor: [
      { kind: 'media-job', id: 'render' },
      { kind: 'run', id: 'review' },
    ],
  });
  f.store.put('run', { id: 'review', conversationId: 'c', status: 'completed' });
  f.store.put('media-job', { id: 'render', conversationId: 'c', status: 'queued' });
  f.scheduler.tick(2);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'waiting_dependencies');
  f.store.put('media-job', { id: 'render', conversationId: 'c', status: 'unknown' });
  f.scheduler.tick(3);
  f.scheduler.tick(4);
  assert.equal(f.calls.length, 0);
  assert.match(f.store.get<any>('scheduled-work', 's').error, /media-job render.*unknown/);
});

test('external receipt blocks the timer then wakes exactly once for review with output evidence', (t) => {
  const f = fixture(t);
  f.save({ verifyExternalOutputs: true, intervalMs: 60000, maxRuns: 3 });
  const watch = {
    id: 's:receipt',
    scheduleId: 's',
    conversationId: 'c',
    prompt: 'receipt',
    next: 99999999,
    tries: 0,
  };
  f.store.put('output-watch', { ...watch, state: 'pending' });
  f.scheduler.tick(1);
  f.scheduler.tick(70000);
  assert.equal(f.calls.length, 0);
  f.store.put('output-watch', { ...watch, state: 'ready', files: ['scene.png'] });
  new ScheduledWorkService(f.store, f.runtime).tick(70001);
  f.scheduler.tick(70002);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].prompt, /scene.png/);
  assert.equal(f.store.get<any>('output-watch', watch.id).state, 'consumed');
});

test('scheduling accepts only a finished job bound to the original operation and chat', (t) => {
  for (const owner of ['c', 'unrelated']) {
    const f = fixture(t);
    f.save();
    f.store.put('run', { id: 'past', conversationId: 'c', status: 'interrupted' });
    const effectId = f.store.beginEffect('past', 'background_command', { command: 'once' });
    f.store.put('effect-reference', {
      id: effectId,
      runId: 'past',
      protocol: 'command-job',
      jobId: 'original',
    });
    f.store.put('command-job', {
      id: 'original',
      runId: 'past',
      effectId,
      conversationId: owner,
      status: 'completed',
      result: { code: 0, timedOut: false },
    });
    f.scheduler.tick(1);
    f.scheduler.tick(2);
    assert.equal(f.calls.length, owner === 'c' ? 1 : 0);
    assert.equal(f.store.unknownEffects('c').length, owner === 'c' ? 0 : 1);
    assert.equal(f.store.list('command-job').length, 1);
  }
});

test('scheduling reconciles only a documented pre-write guard from legacy runs', (t) => {
  const f = fixture(t);
  f.save();
  f.store.put('run', { id: 'past', conversationId: 'c', status: 'interrupted' });
  const known = f.store.beginEffect('past', 'update_scheduled_followup', { id: 's' });
  const invalid = f.store.beginEffect('past', 'update_scheduled_followup', { id: 's' });
  f.store.event('c', 'past', 'effect.unknown', {
    effectId: invalid,
    reason:
      'Tool error: [SCHEDULE_LIMIT] Job completion wakes require a bounded recurring local same-chat schedule.',
  });
  const unresolved = f.store.beginEffect('past', 'update_scheduled_followup', { id: 's' });
  f.store.event('c', 'past', 'effect.unknown', {
    effectId: known,
    reason: 'Tool error: [RUN_ACTIVE] Wait for the active run before editing.',
  });
  f.scheduler.tick(1);
  assert.deepEqual(
    f.store.unknownEffects('c').map((e) => e.id),
    [unresolved],
  );
  assert.equal(f.calls.length, 0);
});

test('a batch with local checks retains its output and retries once on the authorized cadence', (t) => {
  const f = fixture(t);
  f.save({ verifyExternalOutputs: true, continueBatches: true, intervalMs: 60000, maxRuns: 5 });
  f.scheduler.tick(1);
  const rid = f.calls[0].runId;
  const task = f.store.get<any>('scheduled-work', 's');
  f.store.put('scheduled-work', {
    ...task,
    outputReceipt: [{ prompt: 'prior', files: ['output.png'] }],
  });
  const fail = (id: string) =>
    f.store.put('run', {
      id,
      conversationId: 'c',
      scheduledTaskId: 's',
      status: 'failed',
      termination: { code: 'SCHEDULE_REPORT_MISSING' },
    });
  f.store.event('c', rid, 'tool.started', { name: 'inspect_operations' });
  f.store.event('c', rid, 'tool.started', {
    name: 'read_image',
    arguments: { path: 'output.png' },
  });
  fail(rid);
  f.scheduler.tick(2);
  f.scheduler.tick(60001);
  assert.equal(f.calls.length, 1);
  f.scheduler.tick(60002);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].prompt, /output.png/);
  fail(f.calls[1].runId);
  f.scheduler.tick(60003);
  assert.equal(f.store.get<any>('scheduled-work', 's').status, 'needs_attention');
});

test('idle recovery rejects submissions, uncertain effects, manual decisions and other failures', (t) => {
  const cases: Record<string, (store: Store, runId: string) => void> = {
    network: (s, id) => s.event('c', id, 'tool.started', { name: 'fetch_url' }),
    remoteImage: (s, id) =>
      s.event('c', id, 'tool.started', {
        name: 'read_image',
        arguments: { url: 'https://example.org' },
      }),
    command: (s, id) => s.event('c', id, 'tool.started', { name: 'run_command' }),
    workflow: (s, id) => s.event('c', id, 'tool.started', { name: 'tool_workflow' }),
    queued: (s, id) => s.put('media-job', { id: 'job', runId: id, status: 'queued' }),
    receipt: (s, id) => s.put('schedule-report', { id, scheduleId: 's', outcome: 'update' }),
    submitted: (s, id) => s.endEffect(s.beginEffect(id, 'submit', {}), 'done'),
    unknown: (s, id) => s.beginEffect(id, 'submit', {}),
    approval: (s, id) =>
      s.put('input', { id: 'a', runId: id, kind: 'approval', status: 'pending' }),
    question: (s, id) =>
      s.put('input', { id: 'q', runId: id, kind: 'question', status: 'pending' }),
    stopped: (s, id) => s.put('team-member-held', { id }),
    restarted: (s, id) =>
      s.put('run', {
        ...s.runHeader(id),
        status: 'interrupted',
        termination: { code: 'SERVICE_RESTARTED' },
      }),
  };
  for (const [name, condition] of Object.entries(cases)) {
    const f = fixture(t);
    f.save({ verifyExternalOutputs: true, continueBatches: true, intervalMs: 60000, maxRuns: 2 });
    f.scheduler.tick(1);
    const id = f.calls[0].runId;
    f.store.event('c', id, 'tool.started', { name: 'read_file' });
    f.store.put('run', {
      id,
      conversationId: 'c',
      scheduledTaskId: 's',
      status: 'failed',
      termination: { code: 'SCHEDULE_REPORT_MISSING' },
    });
    condition(f.store, id);
    f.scheduler.tick(2);
    f.scheduler.tick(60002);
    assert.equal(f.calls.length, 1, name);
    assert.equal(f.store.get<any>('scheduled-work', 's').status, 'needs_attention', name);
  }
});

test('idle recovery rechecks the previous wake, allowed hours and launch quota', (t) => {
  const start = Date.parse('2026-10-28T15:29:00Z');
  const morning = Date.parse('2026-10-29T00:00:00Z');
  for (const mode of ['allowed', 'late-approval', 'limit']) {
    const f = fixture(t);
    f.save({
      dueAt: start,
      intervalMs: 60000,
      executionWindow: dailyWindow,
      maxRuns: mode === 'limit' ? 1 : 2,
      verifyExternalOutputs: true,
      continueBatches: true,
    });
    f.scheduler.tick(start);
    const id = f.calls[0].runId;
    f.store.event('c', id, 'tool.started', { name: 'list_files' });
    f.store.put('run', {
      id,
      conversationId: 'c',
      scheduledTaskId: 's',
      status: 'interrupted',
      termination: { code: 'SCHEDULE_REPORT_MISSING' },
    });
    f.scheduler.tick(start + 1);
    f.scheduler.tick(start + 60001);
    assert.equal(f.calls.length, 1);
    if (mode === 'late-approval')
      f.store.put('input', { id: 'a', runId: id, kind: 'approval', status: 'pending' });
    new ScheduledWorkService(f.store, f.runtime).tick(morning);
    assert.equal(f.calls.length, mode === 'allowed' ? 2 : 1, mode);
    assert.equal(f.store.get<any>('scheduled-work', 's').dispatchCount, f.calls.length);
  }
});
