import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { securityRoutes } from '../server/http/security.js';
import type { Runtime } from '../server/core/runtime.js';
import { reportSummary } from '../src/security-report.js';

test('local security overview uses projected counts and hides secrets and expired grants', async (t) => {
  const key = 'private-canary';
  const record = { name: key, tokenHash: key, command: key, label: key, enabled: true };
  const writes = {
    ...record,
    expiresAt: Date.now() + 50000,
    remaining: 2,
    conversationId: 'chat',
    id: 'one',
  };
  const entries: Record<string, unknown[]> = {
    'approval-grant': [
      writes,
      { ...writes, remaining: 0 },
      { ...writes, revoked: true },
      { ...writes, expiresAt: 0 },
    ],
    'paired-device': [
      { ...record, scopes: ['control'] },
      { ...record, revokedAt: 1 },
    ],
    'chat-connection': [{ ...record, remoteApprovals: true }],
  };
  const runtime = {
    store: {
      list: (k: string) => entries[k],
      conversations: () => [
        { title: key, permission: 'trusted' },
        { archived: true, permission: 'trusted' },
      ],
      pendingInputs: () => [{ kind: 'approval', payload: record }],
    },
    config: {
      get: () => ({
        commandBackend: 'docker',
        mcp: [{ ...record, transport: 'http', url: key }],
        hooks: [{ ...record, action: 'command' }],
      }),
    },
  } as unknown as Runtime;
  const app = Fastify();
  t.after(() => app.close());
  let checks = 0;
  securityRoutes(app, runtime, async () => {
    checks++;
    return { status: 'unavailable' as const };
  });
  const r = await app.inject({ url: '/api/security/overview' });
  assert.equal(r.statusCode, 200);
  assert.ok(!r.body.includes(key));
  const v = r.json();
  for (const name of [
    'grantCount',
    'trusted',
    'liveApprovals',
    'devices',
    'control',
    'remoteApprovals',
    'channels',
    'external',
    'http',
    'commandHooks',
  ])
    assert.equal(v[name], 1, name);
  assert.equal(v.network, 'deny');
  assert.deepEqual(Object.keys(v.grants[0]).sort(), [
    'conversationId',
    'expiresAt',
    'id',
    'remaining',
  ]);
  const results = await Promise.all(
    [1, 2].map(() => app.inject({ url: '/api/security/protection' })),
  );
  assert.equal(checks, 1);
  for (const response of results) assert.equal(response.json().status, 'unavailable');
});

test('SARIF preview is a bounded local summary and never returns raw findings, fixes or locations', () => {
  const run = {
    tool: { driver: { name: 'Example' } },
    results: [
      { level: 'note', fixes: ['private'], message: { text: 'private' } },
      { level: '__proto__' },
      { level: 'error', locations: ['private'] },
    ],
  };
  const data = {
    version: '2.1.0',
    runs: [run, { tool: run.tool, invocations: [{ executionSuccessful: false }] }],
  };
  const result = reportSummary(data);
  assert.deepEqual(result.counts, { error: 1, warning: 0, note: 1, none: 0, unspecified: 1 });
  assert.equal(result.failed, 1);
  assert.equal(result.missing, 1);
  assert.ok(!JSON.stringify(result).includes('private'));
  for (const input of [
    null,
    {},
    { ...data, version: 'other' },
    { ...data, runs: [{}] },
    { ...data, runs: [{ ...run, results: new Array(50001).fill({}) }] },
  ])
    assert.throws(() => reportSummary(input));
});
