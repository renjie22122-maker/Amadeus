import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Store } from '../server/storage/store.js';

function report(path: string, ...options: string[]) {
  return spawnSync(process.execPath, ['scripts/runtime-report.mjs', path, ...options], {
    encoding: 'utf8',
  });
}

test('read-only reporting separates terminal root tasks, ledger coverage and privacy', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'private-filename.sqlite');
  const store = new Store(path);
  const at = Date.parse('2026-03-01T00:00:00Z');
  try {
    for (const [id, status] of [
      ['a', 'completed'],
      ['b', 'failed'],
      ['c', 'running'],
      ['child', 'completed'],
      ['fork', 'completed'],
    ]) {
      store.put('run', {
        id,
        conversationId: 'private-chat',
        status,
        createdAt: at,
        parentRunId: id === 'child' ? 'a' : null,
      });
      if (id !== 'fork') store.event('private-chat', id, 'user.message', { text: 'secret-prompt' });
    }
    const insert = store.db.prepare('INSERT INTO ledger(request_id,run_id,data) VALUES(?,?,?)');
    for (const [i, row] of [
      {
        usage: { measured: true, input: 100, output: 10, cached: 25 },
        timing: { outcome: 'returned', elapsedMs: 100, firstTextMs: 10 },
        pricing: { prices: { input: 1, output: 2, cached: 0.2 } },
      },
      {
        usage: { measured: false },
        timing: { outcome: 'failed', elapsedMs: 350, firstTextMs: null },
      },
      { usage: { measured: true, input: 20, output: 1, cached: 0 } },
      { at: at + 86400000 },
    ].entries())
      insert.run(
        String(i),
        i === 2 ? 'child' : 'a',
        JSON.stringify({ at, model: 'secret-model', ...row }),
      );
  } finally {
    store.close();
  }
  const command = report(path, '--days', '1', '--until', '2026-03-02T00:00:00Z');
  assert.equal(command.status, 0, command.stderr);
  assert.doesNotMatch(command.stdout + command.stderr, /private-|secret-/);
  const data = JSON.parse(command.stdout);
  assert.equal(data.tasks.started, 3);
  assert.equal(data.tasks.active, 1);
  assert.equal(data.tasks.completionRateAmongTerminal, 0.5);
  assert.equal(data.requests.total, 3);
  assert.equal(data.requests.missingCost, 2);
  assert.equal(data.requests.missingUsage, 1);
  assert.equal(data.requests.missingOutcome, 1);
  assert.equal(data.tokens.measuredTotal, 131);
  assert.equal(data.cost.knownSubtotalUsd, 0.0001);
  assert.equal(data.cost.estimatedTotalUsd, null);
  assert.deepEqual(data.latencyMs.request, { samples: 2, p50: 100, p95: 350 });
  assert.deepEqual(data.latencyMs.firstText, { samples: 1, p50: 10, p95: 10 });
  const empty = JSON.parse(report(path, '--days', '1', '--until', '2026-03-01T00:00:00Z').stdout);
  assert.equal(empty.tasks.completionRateAmongTerminal, null);
  assert.equal(empty.latencyMs.request.p95, null);
});

test('invalid flags and missing databases fail without creating files or exposing paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'private-filename.sqlite');
  const missing = report(path);
  assert.equal(missing.status, 1);
  assert.doesNotMatch(missing.stderr, /private-filename/);
  assert.equal(report(path, '--days', '-1').status, 2);
  assert(!existsSync(path));
});
