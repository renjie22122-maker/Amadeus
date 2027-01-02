import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { AppError } from '../server/foundation/errors.js';
import {
  pluginScope,
  RecoveryPolicy,
  waitForModel,
  networkReturn,
} from '../server/core/recovery-plugin.js';
import { ModelRecovery } from '../server/core/model-recovery.js';
import type { Run, Conversation } from '../shared/types.js';

const settings = {
  mode: 'all' as const,
  retryMax: 8,
  continueMax: 2,
  windowMinutes: 90,
  resumeOnRestart: true,
};
const failure = new AppError('MODEL_HTTP_503', 'test');
test('a network interface returning can advance a budgeted connection probe only', () => {
  let active = ['a'];
  const online = networkReturn(() => active);
  assert.equal(online(0), false);
  assert.equal(online(16000), false);
  active = [];
  assert.equal(online(32000), false);
  active = ['a'];
  assert.equal(online(48000), true);
  const p = new RecoveryPolicy();
  for (const code of ['MODEL_NETWORK', 'MODEL_HTTP_429']) {
    const error = Object.assign(new AppError(code, 'failed'), { retryAfterMs: 90000 });
    const plan = p.plan(error, settings, 'model', 'transport', undefined, 10)!;
    assert.equal(!!plan.offline, code === 'MODEL_NETWORK');
    assert.equal(plan.notBefore, 90010);
  }
});
test('long outages retain early probes and reach the end of the selected window without extending it', () => {
  for (const [windowMinutes, retryMax] of [
    [720, 20],
    [4320, 36],
  ]) {
    const p = new RecoveryPolicy();
    const options = { ...settings, windowMinutes, retryMax };
    let now = 0;
    for (let i = 1; i <= retryMax; i++) {
      const probe = p.plan(failure, options, 'model', 'transport', undefined, now)!;
      assert.equal(probe.attempt, i);
      if (i === 1) assert.equal(probe.delayMs, 15000);
      now = probe.retryAt;
      assert.ok(now < windowMinutes * 60000);
      assert.equal(p.state.until, windowMinutes * 60000);
    }
    assert.ok(now > windowMinutes * 60000 * 0.95);
    assert.equal(p.plan(failure, options, 'model', 'transport', undefined, now), undefined);
  }
});
test('a quick retry never reconstructs partial tool calls', () => {
  const model = new ModelRecovery();
  model.start(30000);
  assert.equal(
    model.retry(
      Object.assign(new AppError('MODEL_NETWORK', 'offline'), { pendingToolCalls: 1 }),
      true,
    ),
    undefined,
  );
});
test('extension selection is per task, legacy installs are not opted in', () => {
  const r = {} as Run,
    c = { permission: 'ask' } as Conversation;
  assert.equal(pluginScope(undefined, r, c), undefined);
  assert.equal(pluginScope({ ...settings, mode: 'unattended' }, r, c), undefined);
  assert.equal(pluginScope(settings, r, c)?.retryMax, 2);
  assert.equal(pluginScope(settings, r, c)?.windowMinutes, 5);
  assert.equal(pluginScope(settings, { ...r, scheduledTaskId: 's' }, c)?.retryMax, 8);
  assert.equal(
    pluginScope(settings, r, { ...c, permission: 'auto', continuousReview: true })?.retryMax,
    8,
  );
  assert.equal(pluginScope(settings, { ...r, recoveryOnly: true }, c), undefined);
});
test('plugin recovery budgets survive progress and never reset quick-retry attempts within one outage', () => {
  const p = new RecoveryPolicy(),
    opts = { ...settings, retryMax: 2 };
  const first = p.plan(failure, opts, 'model', 'transport', undefined, 1000)!;
  assert.equal(first.retryAt, 16000);
  const ceiling = p.state.until;
  const r = new ModelRecovery();
  r.handoff(ceiling);
  assert.equal(r.start(30000, 16000), 30000);
  assert.equal(r.retry(failure, false, undefined, 16020), undefined);
  const second = p.plan(failure, opts, 'model', 'transport', undefined, 20000)!;
  assert.equal(second.delayMs, 45000);
  assert.equal(p.state.until, ceiling);
  p.progress();
  assert.equal(p.plan(failure, opts, 'model', 'transport', undefined, 70000), undefined);
  assert.equal(
    p.plan(new AppError('EMPTY_RESPONSE', ''), opts, 'model', 'empty', undefined, 70000)?.attempt,
    1,
  );
});
test('plugin refuses permanent, malformed, ambiguous, cancelled and budget-limited retries', () => {
  const p = new RecoveryPolicy();
  for (const code of [
    'MODEL_HTTP_403',
    'MODEL_QUOTA',
    'MODEL_TLS',
    'INVALID_STREAM',
    'INVALID_ARGUMENTS',
    'CANCELLED',
    'TASK_BUDGET_TIME',
    'MODEL_PROTOCOL',
    'MODEL_INCOMPLETE',
    'OUTPUT_FORMAT',
    'PLAN_INCOMPLETE',
    'STAGNATION',
    'SCHEDULE_LIMIT',
  ]) {
    assert.equal(p.plan(new AppError(code, ''), settings, 'model', 'transport'), undefined, code);
  }
  assert.equal(
    p.plan(
      Object.assign(new AppError('EMPTY_RESPONSE', ''), { pendingToolCalls: 1 }),
      settings,
      'model',
      'empty',
    ),
    undefined,
  );
  assert.equal(p.plan(failure, settings, 'model', 'transport', 10001, 1000), undefined);
  const throttled = Object.assign(new AppError('MODEL_HTTP_429', ''), { retryAfterMs: 120000 });
  assert.equal(p.plan(throttled, settings, 'compaction', 'transport'), undefined);
  assert.equal(
    p.plan(throttled, { ...settings, windowMinutes: 1 }, 'model', 'transport'),
    undefined,
  );
  assert.equal(p.state.transport, 0);
  assert.equal(p.plan(throttled, settings, 'model', 'transport')?.delayMs, 120000);
});
test('a pending message respects Retry-After, a new model can take over, stop clears timers', async () => {
  const bus = new EventEmitter(),
    ctrl = new AbortController();
  const r = { id: 'run', conversationId: 'chat' } as Run;
  const plan = { retryAt: Date.now() + 60000, notBefore: Date.now() + 30000 };
  let cause: 'input' | 'profile' = 'input';
  const wake = waitForModel(bus, r, ctrl.signal, plan, () => cause);
  assert.equal(bus.listenerCount('event'), 1);
  cause = 'profile';
  bus.emit('event', { type: 'user.message', conversationId: 'chat', runId: 'run' });
  assert.equal(await wake, 'profile');
  assert.equal(bus.listenerCount('event'), 0);
  const wait = waitForModel(bus, r, ctrl.signal, plan, () => undefined);
  ctrl.abort();
  await assert.rejects(wait, { name: 'AbortError' });
  assert.equal(bus.listenerCount('event'), 0);
});
