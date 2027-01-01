'use strict';
// For a newly launched, approved local entry only. Never open a debug socket.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const inspector = require('node:inspector');
const { runMain } = require('node:module');

const start = process.hrtime.bigint();
const cpu = process.cpuUsage();
const session = new inspector.Session();
const hits = new Map();
const breakpoints = new Map();
const scripts = new Set();
const exceptions = [];
const categories = new Set([
  'AssertionError',
  'Error',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
  'EvalError',
]);
let status = 'invalid';
let truncated = false;
let pauses = 0;
let connected = false;
function close() {
  if (!connected) return;
  connected = false;
  session.disconnect();
}
function report(exitCode) {
  close();
  const usage = process.cpuUsage(cpu);
  const data = {
    version: 1,
    runtime: 'node',
    status: status === 'ok' && exitCode ? 'exit' : status,
    exitCode,
    elapsedMs: Number((process.hrtime.bigint() - start) / 1000000n),
    cpuMs: Math.floor((usage.user + usage.system) / 1000),
    peakBytes: process.resourceUsage().maxRSS * 1024,
    memoryKind: 'rss',
    hits: [...hits.values()],
    exceptions,
    truncated,
  };
  fs.writeSync(1, '\nAMADEUS_PROBE=' + JSON.stringify(data) + '\n');
}
function note(kind, frames) {
  const line = frames[0] || 0;
  if (exceptions.some((e) => e.line === line && e.kind === kind)) return;
  if (exceptions.length < 12) exceptions.push({ kind, line, frames });
  else truncated = true;
}
function local(method, args = {}) {
  return new Promise((resolve, reject) => {
    session.post(method, args, (err, value) => (err ? reject(err) : resolve(value)));
  });
}

async function setup() {
  const [, , entry, raw] = process.argv;
  if (
    inspector.url() ||
    process.argv.length !== 4 ||
    !path.isAbsolute(entry) ||
    !/\.(?:mjs|cjs|js)$/i.test(entry) ||
    !/^(?:0|[1-9]\d{0,6}(?:,[1-9]\d{0,6}){0,31})$/.test(raw)
  )
    throw Error();
  const target = fs.realpathSync.native(entry);
  const rel = path.relative(fs.realpathSync.native(process.cwd()), target);
  const info = fs.lstatSync(entry);
  if (
    path.relative(entry, target) ||
    path.isAbsolute(rel) ||
    rel === '..' ||
    rel.startsWith('..' + path.sep) ||
    !info.isFile() ||
    info.nlink !== 1
  )
    throw Error();
  const url = pathToFileURL(target).href;
  if (raw !== '0') {
    for (const line of raw
      .split(',')
      .map(Number)
      .sort((a, b) => a - b)) {
      hits.set(line, { line, count: 0, frames: [] });
    }
  }
  session.connect();
  connected = true;
  session.on('Debugger.scriptParsed', ({ params }) => {
    if (params.url === url) scripts.add(params.scriptId);
  });
  session.on('Debugger.paused', ({ params }) => {
    try {
      const { callFrames, reason, hitBreakpoints = [], data } = params;
      if (!scripts.has(callFrames[0]?.location.scriptId)) return;
      const frames = callFrames
        .filter((f) => scripts.has(f.location.scriptId))
        .slice(0, 5)
        .map((f) => f.location.lineNumber + 1);
      for (const id of hitBreakpoints) {
        const hit = hits.get(breakpoints.get(id));
        if (!hit) continue;
        if (!hit.count) {
          hit.frames = frames;
          // V8 may resolve a blank line to the next executable statement.
          if (hit.line !== frames[0]) hit.resolvedLine = frames[0];
        }
        hit.count++;
      }
      if (reason === 'exception' || reason === 'promiseRejection') {
        note(categories.has(data?.className) ? data.className : 'Error', frames);
      }
    } finally {
      // Same-thread inspector sessions must never wait for an external decision.
      if (++pauses >= 2048) {
        truncated = true;
        session.post('Debugger.disable', {}, () => {});
      } else {
        session.post('Debugger.resume', {}, () => {});
      }
    }
  });
  await local('Debugger.enable');
  await local('Debugger.setPauseOnExceptions', { state: 'all' });
  for (const line of hits.keys()) {
    const { breakpointId } = await local('Debugger.setBreakpointByUrl', {
      lineNumber: line - 1,
      url,
    });
    breakpoints.set(breakpointId, line);
  }
  return target;
}

process.once('exit', report);
setup().then(
  (target) => {
    process.argv.splice(1, process.argv.length - 1, target);
    status = 'ok';
    process.on('uncaughtExceptionMonitor', () => {
      status = 'error';
      if (!exceptions.length) note('Error', []);
    });
    // Keep require.main, import.meta.main and normal process exit semantics.
    setImmediate(() => runMain(target));
  },
  () => {
    process.exitCode = 2;
  },
);
