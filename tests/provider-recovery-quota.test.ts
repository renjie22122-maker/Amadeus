import assert from 'node:assert/strict';
import test from 'node:test';
import type { Profile } from '../shared/types.js';
import { transientModelFailure } from '../server/core/model-recovery.js';
import { modelQuotaBlocked, providerFailureDiagnostic } from '../server/providers/failure.js';
import { request } from '../server/providers/protocol.js';

const profile = { timeoutMs: 5000 } as Profile;
const call = (managedRetries: boolean, signal = new AbortController().signal) =>
  request(profile, 'https://model.invalid', {}, signal, {}, true, managedRetries);

test('billing decisions use explicit provider codes, never error messages or nested user data', () => {
  for (const body of [
    { code: 'INSUFFICIENT_BALANCE' },
    { error: { type: 'insufficient_quota' } },
    { error: { code: 'billing_hard_limit_reached' } },
    { error: { status: 'BILLING_DISABLED' } },
  ])
    assert.equal(modelQuotaBlocked(body), true);
  for (const body of [
    null,
    { code: 'quota_exceeded' },
    { error: { status: 'RESOURCE_EXHAUSTED' } },
    { error: { type: 'rate_limit_exceeded', message: 'insufficient_quota' } },
    { metadata: { code: 'insufficient_balance' } },
    { error: { code: ['insufficient_quota'] } },
    { error: { code: 'billing_gateway_busy' } },
  ])
    assert.equal(modelQuotaBlocked(body), false);
});

test('fragmented billing 429 stops after one request in managed and standalone clients', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('{"error":{"message":"private data","code":"insuff'));
        controller.enqueue(Buffer.from('icient_quota"}}'));
        controller.close();
      },
    });
    return new Response(body, { status: 429, headers: { 'Retry-After': '0.001' } });
  });
  for (const managed of [false, true]) {
    await assert.rejects(call(managed), (error: Error) => {
      const diagnostic = providerFailureDiagnostic(error);
      assert.equal(diagnostic.code, 'MODEL_QUOTA');
      assert.equal(diagnostic.retryable, false);
      assert.equal(diagnostic.retryAfterMs, undefined);
      assert.equal(transientModelFailure(error), false);
      assert.ok(!error.message.includes('private'));
      assert.ok(!JSON.stringify(diagnostic).includes('private'));
      return true;
    });
  }
  assert.equal(mock.mock.callCount(), 2);
});

test('ordinary throttling keeps Retry-After, even for incomplete or oversized bodies', async (t) => {
  for (const body of [
    '{"error":{"type":"rate_limit_exceeded"}}',
    '{"error":',
    JSON.stringify({ message: 'x'.repeat(4096), code: 'insufficient_quota' }),
  ]) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(body, { status: 429, headers: { 'Retry-After': '61' } }),
    );
    await assert.rejects(call(false), { code: 'MODEL_HTTP_429', retryAfterMs: 61000 });
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }
});

test('standalone temporary 429 still retries and can succeed', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++attempts === 1
      ? new Response('{}', { status: 429, headers: { 'Retry-After': '0.001' } })
      : new Response('ok'),
  );
  assert.equal((await call(false)).status, 200);
  assert.equal(attempts, 2);
});

test('cancellation while inspecting a 429 body prevents retries', async (t) => {
  const controller = new AbortController();
  const mock = t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start() {
            setTimeout(() => controller.abort(), 1);
          },
        }),
        { status: 429 },
      ),
  );
  await assert.rejects(call(false, controller.signal), { name: 'AbortError' });
  assert.equal(mock.mock.callCount(), 1);
});
