import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BackgroundCommands } from '../server/services/background-commands.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import {
  inspectOwnedProcess,
  revalidateOwnedProcess,
  validProcessChain,
} from '../server/services/process-identity.js';

test('identity requires an unbroken creation-ordered chain to this runtime', () => {
  const root = { pid: process.pid + 10, parent: process.pid, born: '638900000000000000' };
  const middle = { pid: root.pid + 1, parent: root.pid, born: '638900000000000001' };
  const target = { pid: middle.pid + 1, parent: middle.pid, born: '638900000000000002' };
  const valid = (chain: (typeof root)[]) => validProcessChain(chain, target.pid, true);
  assert(valid([target, middle, root]));
  assert(!valid([target, root]));
  assert(!valid([target, middle, { ...root, parent: 1 }]));
  assert(!valid([target, middle, { ...root, born: '638900000000000003' }]));
  assert(!valid([target, { ...middle, born: target.born }, root]));
  assert(!valid([target, { ...middle, born: 'NaN' }, root]));
  assert(!valid([{ ...target, parent: target.pid }, target, middle, root]));
  assert(!valid([target, { ...middle, pid: root.pid }, root]));
  assert(!validProcessChain([target, middle, root], root.pid, true));
  assert(!validProcessChain([], target.pid, true));
});

test('a durable running record or a matching PID alone never owns a live process', async () => {
  const store = new Store(':memory:');
  const run = { id: 'run', conversationId: 'chat' };
  try {
    store.put('run', { ...run, status: 'running', checkpoints: [] });
    store.put('command-job', {
      id: 'j',
      runId: run.id,
      conversationId: run.conversationId,
      status: 'running',
      pid: 12345,
      command: 'fake host',
      effectId: 'e',
    });
    for (const pid of [12345, 0, 1, Number.NaN, 2.5, Number.MAX_SAFE_INTEGER, process.pid])
      assert.equal(await inspectOwnedProcess(store, run, pid), undefined);
    const c = new AbortController();
    c.abort();
    await assert.rejects(inspectOwnedProcess(store, run, 12345, c.signal), { name: 'AbortError' });
  } finally {
    store.close();
  }
});

test(
  'a live host child is scoped to its run, rechecked before use and forgotten on exit',
  { skip: !['win32', 'linux'].includes(process.platform), timeout: 45000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'identity-fixture-'));
    const store = new Store(':memory:');
    const background = new BackgroundCommands(store);
    const config = new Configuration(join(cwd, 'settings.json'));
    const settings = { ...config.get(), commandBackend: 'approval-host' as const };
    const runId = 'fixture',
      conversationId = 'chat';
    store.put('run', { id: runId, conversationId, status: 'running', checkpoints: [] });
    const run = store.runHeader(runId);
    const signal = new AbortController().signal;
    // Only inspect the temporary process spawned by this test. It exits by itself.
    await writeFile(
      join(cwd, 'fixture.cjs'),
      "const fs=require('node:fs'); console.log('READY '+process.pid); " +
        "const token=setInterval(()=>{if(fs.existsSync('done'))clearInterval(token)},50); " +
        'setTimeout(()=>clearInterval(token),30000).unref();',
    );
    const job = background.start(
      run,
      '"' + process.execPath + '" fixture.cjs',
      cwd,
      40,
      settings,
      signal,
      'READY ',
    );
    const finish = () => writeFile(join(cwd, 'done'), 'ok');
    t.after(async () => {
      await finish();
      await background.wait(conversationId, job.id, signal, 3);
      await background.shutdown();
      store.close();
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
    });
    const ready = await background.wait(conversationId, job.id, signal, 8, true);
    assert.equal(ready.status, 'running', ready.stderr);
    const pid = Number(ready.stdout.match(/READY (\d+)/)?.[1]);
    assert(pid > 1);
    assert.equal(await inspectOwnedProcess(store, { ...run, id: 'another' }, pid), undefined);
    assert.equal(
      await inspectOwnedProcess(store, { ...run, conversationId: 'another' }, pid),
      undefined,
    );
    const owned = await inspectOwnedProcess(store, run, pid, signal);
    assert(owned, 'the real host process needs current OS creation and ancestry evidence');
    assert.equal(owned.jobId, job.id);
    assert.equal(owned.targetPid, pid);
    assert.equal(owned.fingerprint.length, 64);
    assert(!JSON.stringify(owned).includes(cwd));
    await revalidateOwnedProcess(store, run, owned, signal);
    await assert.rejects(
      revalidateOwnedProcess(store, run, { ...owned, fingerprint: 'x'.repeat(64) }),
      { code: 'PROCESS_IDENTITY_CHANGED' },
    );
    await finish();
    const result = await background.wait(conversationId, job.id, signal, 4);
    assert.equal(result.status, 'completed');
    assert.equal(await inspectOwnedProcess(store, run, pid), undefined);
    await assert.rejects(revalidateOwnedProcess(store, run, owned), {
      code: 'PROCESS_IDENTITY_CHANGED',
    });
  },
);
