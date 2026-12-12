import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';

const usage = 'node scripts/runtime-report.mjs [database] [--days 7] [--until ISO-UTC]';
function options(args) {
  let database,
    days = 7,
    until = Date.now();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--days') days = Number(args[++i]);
    else if (arg === '--until') {
      const stamp = args[++i] || '';
      until = stamp.endsWith('Z') ? Date.parse(stamp) : NaN;
    } else if (!database && !arg.startsWith('-')) database = resolve(arg);
    else return;
  }
  if (!Number.isInteger(days) || days < 1 || days > 3650 || !Number.isFinite(until)) return;
  return {
    database:
      database ||
      join(
        process.env.AGENTDEMO_DATA_DIR || resolve(import.meta.dirname, '../.data'),
        'agent.sqlite',
      ),
    start: until - days * 86400000,
    end: until,
  };
}

const ratio = (n, total) => (total ? Number((n / total).toFixed(4)) : null);
function timings(samples) {
  samples.sort((a, b) => a - b);
  const percentile = (p) => samples[Math.ceil(samples.length * p) - 1] ?? null;
  return { samples: samples.length, p50: percentile(0.5), p95: percentile(0.95) };
}

function readReport(db, start, end) {
  // Include root starts only. Synthetic fork checkpoints have no matching run-bound input.
  const tasks = db
    .prepare(
      `
    SELECT count(*) AS started,
      count(*) FILTER (WHERE json_extract(r.data,'$.status')='completed') AS completed,
      count(*) FILTER (WHERE json_extract(r.data,'$.status')='failed') AS failed,
      count(*) FILTER (WHERE json_extract(r.data,'$.status')='interrupted') AS interrupted
    FROM run_metadata r
    WHERE r.created_at >= ? AND r.created_at < ? AND json_extract(r.data,'$.parentRunId') IS NULL
      AND EXISTS (SELECT 1 FROM events e WHERE e.run_id=r.id AND e.type='user.message')
  `,
    )
    .get(start, end);
  const terminal = tasks.completed + tasks.failed + tasks.interrupted;
  const requests = {
    total: 0,
    returned: 0,
    failed: 0,
    missingOutcome: 0,
    missingUsage: 0,
    missingCost: 0,
  };
  const tokens = { input: 0, output: 0, cachedInput: 0 };
  const elapsed = [],
    firstText = [];
  let knownUsd = 0;
  // Deliberately select only numerical fields and enum comparisons. No prompts, user
  // identifiers, paths, raw errors, endpoint names, tool arguments or model IDs.
  const rows = db.prepare(`
    SELECT json_extract(data,'$.timing.outcome')='returned' AS ok,
      json_extract(data,'$.timing.outcome')='failed' AS failed,
      json_extract(data,'$.timing.elapsedMs') AS duration,
      json_extract(data,'$.timing.firstTextMs') AS firstText,
      json_extract(data,'$.usage.measured') AS measured,
      json_extract(data,'$.usage.input') AS input,
      json_extract(data,'$.usage.output') AS output,
      json_extract(data,'$.usage.cached') AS cached,
      json_extract(data,'$.pricing.prices.input') AS inputPrice,
      json_extract(data,'$.pricing.prices.output') AS outputPrice,
      json_extract(data,'$.pricing.prices.cached') AS cachedPrice
    FROM ledger WHERE json_extract(data,'$.at') >= ? AND json_extract(data,'$.at') < ?
  `);
  const valid = (x) => Number.isFinite(x) && x >= 0;
  for (const r of rows.iterate(start, end)) {
    requests.total++;
    if (r.ok) requests.returned++;
    else if (r.failed) requests.failed++;
    else requests.missingOutcome++;
    if (valid(r.duration)) elapsed.push(r.duration);
    if (valid(r.firstText)) firstText.push(r.firstText);
    if (r.measured !== 1 || ![r.input, r.output, r.cached].every(valid) || r.cached > r.input) {
      requests.missingUsage++;
      requests.missingCost++;
      continue;
    }
    tokens.input += r.input;
    tokens.output += r.output;
    tokens.cachedInput += r.cached;
    if (![r.inputPrice, r.outputPrice, r.cachedPrice].every(valid)) {
      requests.missingCost++;
      continue;
    }
    knownUsd +=
      ((r.input - r.cached) * r.inputPrice + r.cached * r.cachedPrice + r.output * r.outputPrice) /
      1e6;
  }
  const subtotal = Number(knownUsd.toFixed(10));
  return {
    version: 1,
    window: {
      startInclusive: new Date(start).toISOString(),
      endExclusive: new Date(end).toISOString(),
    },
    tasks: {
      ...tasks,
      active: tasks.started - terminal,
      completionRateAmongTerminal: ratio(tasks.completed, terminal),
    },
    requests,
    tokens: {
      ...tokens,
      measuredTotal: tokens.input + tokens.output,
      cacheRate: ratio(tokens.cachedInput, tokens.input),
    },
    cost: { knownSubtotalUsd: subtotal, estimatedTotalUsd: requests.missingCost ? null : subtotal },
    latencyMs: { request: timings(elapsed), firstText: timings(firstText) },
  };
}

const args = process.argv.slice(2);
if (args.includes('--help')) console.log(usage);
else {
  const config = options(args);
  if (!config) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    let db;
    try {
      db = new DatabaseSync(config.database, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN');
      const report = readReport(db, config.start, config.end);
      db.exec('COMMIT');
      console.log(JSON.stringify(report, null, 2));
    } catch {
      console.error(
        'Unable to read the runtime report. Check the existing database, access and schema.',
      );
      process.exitCode = 1;
    } finally {
      db?.close();
    }
  }
}
