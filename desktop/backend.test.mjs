import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopBackend, AttachedDesktopBackend } from './backend.mjs';

test('concurrent starts share one child, stop drains it, and restart uses a new child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-desktop-'));
  mkdirSync(join(root, 'build/server'), { recursive: true });
  writeFileSync(
    join(root, 'build/server/main.js'),
    `
    process.send({ type: 'amadeus:ready', url: 'http://127.0.0.1:12345' });
    process.on('message', m => { if (m.type === 'amadeus:shutdown') setTimeout(() => process.exit(0), 40); });
    process.on('disconnect', () => process.exit(0));
  `,
  );
  const backend = new DesktopBackend({
    node: process.execPath,
    root,
    directory: join(root, 'data'),
  });
  try {
    const first = backend.start();
    assert.equal(backend.start(), first);
    assert.equal(await first, 'http://127.0.0.1:12345');
    const pid = backend.child.pid;
    assert.equal(await backend.start(), backend.url);
    assert.equal(backend.child.pid, pid);
    const stop = backend.stop();
    assert.equal(backend.stop(), stop);
    await assert.rejects(backend.start(), /stopping/);
    await stop;
    assert.equal(backend.child, undefined);
    await backend.start();
    assert.notEqual(backend.child.pid, pid);
  } finally {
    await backend.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing entrypoint emits a single startup error, never a second stopped notification', async () => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-desktop-'));
  const backend = new DesktopBackend({
    node: process.execPath,
    root,
    directory: join(root, 'data'),
  });
  try {
    const stopped = [];
    backend.on('stopped', (event) => stopped.push(event));
    await assert.rejects(backend.start(), {
      code: 'DESKTOP_MODULE_MISSING',
      message: /build\/server\/main\.js/,
    });
    assert.equal(backend.child, undefined);
    assert.deepEqual(stopped, []);
  } finally {
    await backend.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an incomplete install identifies only the missing module in this launch and can start after repair', async () => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus private-'));
  const directory = join(root, 'data');
  const services = join(root, 'build/server/services');
  mkdirSync(services, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  const main = join(root, 'build/server/main.js');
  writeFileSync(main, "import './services/review-evidence.js';");
  writeFileSync(join(services, 'review-evidence.js'), "import './review-command.js';");
  const backend = new DesktopBackend({ node: process.execPath, root, directory });
  const stopped = [];
  backend.on('stopped', (event) => stopped.push(event));
  try {
    await assert.rejects(backend.start(), (error) => {
      assert.equal(error.code, 'DESKTOP_MODULE_MISSING');
      assert.match(error.message, /build\/server\/services\/review-command\.js/);
      assert.match(error.message, /重新安装/);
      assert.match(error.message, /保留个人数据/);
      assert.ok(!error.message.includes(root));
      assert.doesNotMatch(error.message, /review-evidence|node:internal|amadeus private/);
      return true;
    });
    assert.equal(backend.child, undefined);
    const log = readFileSync(join(directory, 'logs', 'desktop-server-errors.log'), 'utf8');
    assert.equal(log.match(/^Error \[ERR_MODULE_NOT_FOUND\]/gm)?.length, 1);
    // A previous missing file must not be blamed for an unrelated new exit.
    writeFileSync(join(services, 'review-command.js'), 'process.exit(7)');
    await assert.rejects(backend.start(), /Service exited before/);
    assert.deepEqual(stopped, []);
    writeFileSync(
      join(services, 'review-command.js'),
      "process.send({type:'amadeus:ready',url:'http://127.0.0.1:12345'}); process.on('message',()=>process.exit(0));",
    );
    assert.equal(await backend.start(), 'http://127.0.0.1:12345');
    await backend.stop();
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].expected, true);
  } finally {
    await backend.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('attached desktop only accepts a ready local service and never stops its owner', async (t) => {
  for (const url of ['https://remote.example', 'http://127.0.0.1/path', 'http://user@localhost'])
    assert.throws(() => new AttachedDesktopBackend(url));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    return Response.json({ application: 'Amadeus', ready: true });
  });
  const backend = new AttachedDesktopBackend('http://127.0.0.1:8810');
  assert.equal(await backend.start(), 'http://127.0.0.1:8810');
  await backend.stop();
  assert.deepEqual(calls, ['http://127.0.0.1:8810/api/health']);
  assert.equal(backend.child, undefined);
});
