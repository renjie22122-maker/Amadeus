import test from 'node:test';
import assert from 'node:assert/strict';
import {
  transientModelFailure,
  modelReconnectDelay,
  ModelRecovery,
  longRecoveryEnabled,
  smallerResponse,
} from '../server/core/model-recovery.js';
import { AppError } from '../server/core/errors.js';
import { termination } from '../server/core/termination.js';
test('network recovery excludes credentials, cancellation, coding bugs and content refusals', () => {
  for (const code of ['MODEL_HTTP_401', 'MODEL_HTTP_403', 'MODEL_HTTP_400', 'INVALID_ARGUMENTS'])
    assert.equal(transientModelFailure(new AppError(code, 'no')), false);
  assert.equal(transientModelFailure(new TypeError('programming bug')), false);
  assert.equal(transientModelFailure(new DOMException('stop', 'AbortError')), false);
  assert.equal(
    transientModelFailure(
      Object.assign(new AppError('MODEL_INCOMPLETE', 'no'), { finishReason: 'content_filter' }),
    ),
    false,
  );
  assert.equal(
    transientModelFailure(
      new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }),
    ),
    true,
  );
  assert.equal(transientModelFailure(new AppError('MODEL_STREAM_IDLE', 'idle')), true);
  assert.deepEqual([1, 2, 3, 4, 5].map(modelReconnectDelay), [2000, 4000, 8000, 16000, 30000]);
  assert.equal(termination(new AppError('INVALID_ARGUMENTS', 'bad')).recoverable, true);
  assert.equal(termination(new AppError('MODEL_TIMEOUT', 'timeout')).recoverable, true);
});

import { remainingModelTime, canReconnectModel } from '../server/core/model-recovery.js';
test('model transport retries share one deadline while preserving the five retry cap', () => {
  assert.equal(remainingModelTime(300000, 299000), 1000);
  assert.equal(canReconnectModel(0, 300000, 299000), false);
  assert.equal(canReconnectModel(0, 300000, 10000), true);
  assert.equal(canReconnectModel(5, 300000, 10000), false);
  assert.equal(remainingModelTime(300000, 310000), 0);
});

test('extended recovery applies only to opted-in or established work', () => {
  assert.equal(longRecoveryEnabled(undefined, false, 0, 3600000), false);
  assert.equal(longRecoveryEnabled('long', false, 1, 900000), true);
  assert.equal(longRecoveryEnabled('long', false, 7, 1000), false);
  assert.equal(longRecoveryEnabled('long', false, 8, 1000), true);
  assert.equal(longRecoveryEnabled('long', true, 0, 0), true);
  assert.equal(longRecoveryEnabled('standard', true, 10, 4000000), false);
  assert.equal(longRecoveryEnabled('always', false, 0, 0), true);
});

test('temporary HTTP errors respect the server delay, task deadline and cumulative recovery window', () => {
  const busy = Object.assign(new AppError('MODEL_HTTP_429', 'busy'), { retryAfterMs: 65000 });
  const short = new ModelRecovery();
  short.start(120000, 0);
  assert.equal(short.retry(busy, false, undefined, 0)?.delayMs, 65000);
  assert.equal(short.start(120000, 65000), 55000);
  assert.equal(short.retry(busy, false, undefined, 65000), undefined);
  assert.equal(short.retry(busy, true, 125000, 65000), undefined);
  const long = new ModelRecovery();
  long.start(1000, 0);
  const plan = long.retry(busy, true, undefined, 1000);
  assert.equal(plan?.delayMs, 65000);
  assert.equal(plan?.extended, true);
  assert.equal(long.start(1800000, 66000), 1735000);
  assert.equal(long.retry(busy, true, undefined, 1801000), undefined);
  assert.equal(termination(busy).recoverable, true);
  assert.equal(termination(new AppError('RESPONSE_SIZE', 'large')).category, 'protocol');
});

test('extended attempts are bounded per outage and per run even after success', () => {
  const recovery = new ModelRecovery();
  let now = 100;
  for (let step = 0; step < 3; step++) {
    const delays: number[] = [];
    while (delays.length < 10) {
      recovery.start(1000, now);
      now += 1000;
      const next = recovery.retry(new AppError('MODEL_TIMEOUT', 'busy'), true, undefined, now);
      if (!next) break;
      delays.push(next.delayMs);
      now += next.delayMs;
    }
    assert.deepEqual(delays, step === 2 ? [] : [30000, 90000, 180000, 300000]);
    recovery.success();
  }
  recovery.start(10000, now);
  assert.equal(
    recovery.retry(new AppError('MODEL_HTTP_503', 'busy'), true, undefined, now)?.attempt,
    1,
  );
});

test('overflow repair never increases the allowance or overrides explicit reasoning', () => {
  const p = {
    maxOutputTokens: 512,
    reasoning: 'high',
    reasoningFormat: 'openai',
    efforts: ['low', 'high'],
  } as any;
  assert.equal(smallerResponse(p, 2).maxOutputTokens, 128);
  assert.equal(smallerResponse(p, 2).reasoning, 'high');
  assert.equal(smallerResponse(p, 0), p);
  assert.equal(
    smallerResponse({ ...p, reasoning: 'auto', efforts: ['auto'] }, 1).reasoning,
    'auto',
  );
});
