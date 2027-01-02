import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../server/storage/store.js';
import { BackgroundCommands, type CommandJob } from '../server/services/background-commands.js';
import { policyDigest } from '../server/services/sandbox-policy.js';
import type { Run, Settings } from '../shared/types.js';

const settings = { commandBackend: 'approval-host' } as Settings;
const run = {
  id: 'run',
  conversationId: 'chat',
  status: 'running',
  checkpoints: [],
  depth: 0,
} as unknown as Run;
const setup = (store: Store, root: string) => {
  store.put('conversation', { id: 'chat', projectId: 'project', permission: 'ask' });
  store.put('project', { id: 'project', folders: [root] });
  store.put('run', run);
};
const start = (bg: BackgroundCommands, root: string, signal: AbortSignal, seconds = 15) =>
  bg.start(
    run,
    'node echo.cjs',
    root,
    seconds,
    settings,
    signal,
    undefined,
    { id: 'approval', authorize: async () => {} },
    undefined,
    { policyDigest: policyDigest(settings), validate: () => {} },
    { checkAccess: () => {} },
  );
async function fixture(t: TestContext, script?: string) {
  const root = await mkdtemp(join(tmpdir(), 'amadeus-terminal-broker-'));
  const path = join(root, 'isolated.sqlite');
  await writeFile(
    join(root, 'echo.cjs'),
    script ??
      `
 const fs=require('node:fs');
 fs.appendFileSync('starts.txt','started\\n');
 console.log('ready');
 let count=0;
 const input=require('node:readline').createInterface({input:process.stdin});
 input.on('line',line=>console.log(++count+':'+line));
 input.on('close',()=>console.log('bye'));`,
  );
  const sessions = new Set<{ store: Store; bg: BackgroundCommands }>();
  const open = (recover = false) => {
    const store = new Store(path);
    if (recover) store.recover();
    else setup(store, root);
    const session = { store, bg: new BackgroundCommands(store) };
    sessions.add(session);
    return session;
  };
  const close = async (session: ReturnType<typeof open>) => {
    await session.bg.shutdown();
    session.store.close();
    sessions.delete(session);
  };
  t.after(async () => {
    for (const session of sessions) {
      for (const job of session.bg.running(run.id)) await session.bg.cancel('chat', job.id);
      await close(session);
    }
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  return { root, path, open, close };
}
async function until(bg: BackgroundCommands, id: string, check: (j: CommandJob) => boolean) {
  for (let n = 0; n < 100; n++) {
    const job = bg.get('chat', id);
    if (check(job)) return job;
    if (job.status !== 'running' && job.status !== 'waiting_approval')
      assert.fail(JSON.stringify(job));
    await delay(60);
  }
  assert.fail('Missing live terminal: ' + JSON.stringify(bg.get('chat', id)));
}
const position = (j: CommandJob) => ({ ...j.outputEnd!, revision: j.terminal!.revision });

test(
  'detached terminal survives backend process loss and a second graceful restart without replay',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const script = `
 import {Store} from './server/storage/store.ts';
 import {BackgroundCommands} from './server/services/background-commands.ts';
 import {policyDigest} from './server/services/sandbox-policy.ts';
 const root=process.argv[1], store=new Store(process.argv[2]);
 store.put('conversation',{id:'chat',projectId:'project',permission:'ask'});
 store.put('project',{id:'project',folders:[root]});
 const run=store.put('run',{id:'run',conversationId:'chat',status:'running',checkpoints:[],depth:0});
 const bg=new BackgroundCommands(store);
 const settings={commandBackend:'approval-host'};
 const {id}=bg.start(run,'node echo.cjs',root,22,settings,new AbortController().signal,undefined,
 {id:'approval',authorize:async()=>{}},undefined,
 {policyDigest:policyDigest(settings),validate:()=>{}},{checkAccess:()=>{}});
 const wait=async text=>{
   for(let n=0;n<100;n++){
     const job=bg.get('chat',id);
     if(job.status==='failed'||job.status==='unknown')throw Error(JSON.stringify(job));
     if(job.stdout.includes(text))return job;
     await new Promise(r=>setTimeout(r,55));
   }
   throw Error('no output');
 };
 const job=await wait('ready');
 const lease=bg.reserveInput(run,id,{...job.outputEnd,revision:job.terminal.revision});
 await lease.commit('first\\n',()=>{});
 lease.release();
 await wait('1:first');
 process.exit(0);`;
    await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, f.root, f.path],
      { windowsHide: true, timeout: 11000 },
    );
    const original = f.open(true);
    const [old] = original.store.list<CommandJob>('command-job');
    assert.equal(old.terminal?.inputOpen, false);
    const resumed = await until(
      original.bg,
      old.id,
      (j) => !!j.terminal?.reconnectedAt && j.terminal.inputOpen,
    );
    assert.equal(original.store.runHeader('run').status, 'interrupted');
    assert.equal('ticket' in resumed, false);
    assert.equal(original.store.unknownEffects('chat').length, 1);
    assert.throws(() => original.bg.reserveRestoredInput('other', old.id, position(resumed)), {
      code: 'COMMAND_SCOPE',
    });
    assert.throws(() => original.bg.reserveInput(run, old.id, position(resumed)), {
      code: 'TERMINAL_CLOSED',
    });
    assert.throws(() => original.bg.reserveRestoredInput('chat', old.id, position(old)), {
      code: 'TERMINAL_CHANGED',
    });
    const lease = original.bg.reserveRestoredInput('chat', old.id, position(resumed));
    await lease.commit('second\n', () => {});
    await assert.rejects(
      lease.commit('second\n', () => {}),
      { code: 'TERMINAL_CHANGED' },
    );
    lease.release();
    const next = await until(original.bg, old.id, (j) => j.stdout.includes('2:second'));
    const pending = original.bg.reserveRestoredInput('chat', old.id, position(next));
    await f.close(original);
    assert.equal(pending.signal.aborted, true);
    pending.release();
    const again = f.open(true);
    const final = await until(
      again.bg,
      old.id,
      (j) => !!j.terminal?.reconnectedAt && j.terminal.inputOpen,
    );
    assert.ok(final.terminal!.revision > next.terminal!.revision);
    const close = again.bg.reserveRestoredInput('chat', old.id, position(final));
    await close.commit(null, () => {});
    close.release();
    const finished = await again.bg.wait('chat', old.id, new AbortController().signal, 5);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.stdout.replaceAll('\r', ''), 'ready\n1:first\n2:second\nbye\n');
    assert.equal(await readFile(join(f.root, 'starts.txt'), 'utf8'), 'started\n');
    assert.equal(again.store.unknownEffects('chat').length, 0);
    assert.equal(again.store.db.prepare('SELECT 1 FROM terminal_sessions').get(), undefined);
  },
);
test(
  'a terminal finishing offline yields a receipt without a second launch',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t, "console.log('ready');setTimeout(()=>console.log('done'),900);");
    const first = f.open();
    const job = start(first.bg, f.root, new AbortController().signal);
    await until(first.bg, job.id, (j) => j.stdout.includes('ready'));
    await f.close(first);
    await delay(1400);
    const again = f.open(true);
    const done = await again.bg.wait('chat', job.id, new AbortController().signal, 5);
    assert.equal(done.status, 'completed');
    assert.match(done.stdout, /done/);
    assert.equal(again.store.unknownEffects('chat').length, 0);
  },
);
test(
  'offline host command still expires at its original timeout',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const first = f.open();
    const job = start(first.bg, f.root, new AbortController().signal, 2);
    await until(first.bg, job.id, (j) => j.stdout.includes('ready'));
    await f.close(first);
    await delay(2800);
    const next = f.open(true);
    const finished = await next.bg.wait('chat', job.id, new AbortController().signal, 6);
    assert.equal(finished.status, 'failed');
    assert.equal(finished.result?.timedOut, true);
    assert.equal(finished.terminal?.inputOpen, false);
    assert.equal(next.store.unknownEffects('chat').length, 0);
  },
);

test(
  'a launch refused at the live guard has no terminal or process to resume',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const first = f.open();
    const job = first.bg.start(
      run,
      'node echo.cjs',
      f.root,
      8,
      settings,
      new AbortController().signal,
      undefined,
      { id: 'approval', authorize: async () => {} },
      undefined,
      {
        policyDigest: policyDigest(settings),
        validate() {
          throw Error('scope changed');
        },
      },
      { checkAccess: () => {} },
    );
    const finished = await first.bg.wait('chat', job.id, new AbortController().signal, 7);
    assert.equal(finished.status, 'failed');
    assert.equal(finished.notStarted, true);
    assert.equal(first.store.unknownEffects('chat').length, 0);
    assert.equal(first.store.db.prepare('SELECT 1 FROM terminal_sessions').get(), undefined);
    await assert.rejects(readFile(join(f.root, 'starts.txt')), { code: 'ENOENT' });
  },
);

test(
  'a recovered Docker snapshot keeps its original isolated command and discards the workspace on exit',
  { skip: process.env.AMADEUS_TERMINAL_DOCKER_TEST !== '1', timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const first = f.open();
    const project = join(f.root, 'project');
    await mkdir(project);
    first.store.put('project', { id: 'project', folders: [project] });
    const isolated = {
      commandBackend: 'docker',
      dockerWorkspace: 'snapshot',
      dockerImage: 'node:24-bookworm-slim',
    } as Settings;
    const signal = new AbortController().signal;
    const { prepareCommand } = await import('../server/services/process.js');
    const prepared = await prepareCommand(isolated, project, signal);
    let revalidated = false;
    const job = first.bg.start(
      run,
      'echo ready; read -r value; echo "$value"; echo discarded > isolated.txt',
      project,
      18,
      isolated,
      signal,
      undefined,
      { id: 'approval', authorize: async () => {} },
      undefined,
      {
        policyDigest: prepared.policyDigest,
        validate() {
          assert.ok(revalidated);
        },
        validateSources: async (path) => {
          assert.ok(path && path !== project);
          revalidated = true;
        },
      },
      { checkAccess: () => {} },
    );
    await until(first.bg, job.id, (j) => j.stdout.includes('ready'));
    await f.close(first);
    const again = f.open(true);
    const active = await until(
      again.bg,
      job.id,
      (j) => !!j.terminal?.reconnectedAt && j.terminal.inputOpen,
    );
    const lease = again.bg.reserveRestoredInput('chat', active.id, position(active));
    await lease.commit('isolated-line\n', () => {});
    lease.release();
    const finished = await again.bg.wait('chat', job.id, signal, 8);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.result?.execution?.policyDigest, prepared.policyDigest);
    assert.equal(finished.result?.execution?.backend, 'docker');
    assert.equal(finished.result?.execution?.snapshot?.discarded, true);
    assert.match(finished.stdout, /isolated-line/);
    await assert.rejects(readFile(join(project, 'isolated.txt')), { code: 'ENOENT' });
  },
);

test(
  'manual stop after recovery still cancels the original process and rejects stale input',
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const first = f.open(),
      controller = new AbortController();
    const job = start(first.bg, f.root, controller.signal);
    await until(first.bg, job.id, (j) => j.stdout.includes('ready'));
    await first.bg.parkTerminals();
    controller.abort();
    await first.bg.stopRun('run');
    await f.close(first);
    const again = f.open(true);
    const active = await until(
      again.bg,
      job.id,
      (j) => !!j.terminal?.reconnectedAt && j.terminal.inputOpen,
    );
    const lease = again.bg.reserveRestoredInput('chat', active.id, position(active));
    again.store.put('conversation', { id: 'chat', projectId: 'other' });
    await assert.rejects(
      lease.commit('invalid\n', () => assert.fail('cannot send')),
      { code: 'TERMINAL_CHANGED' },
    );
    lease.release();
    const stopped = await again.bg.cancel('chat', job.id);
    assert.equal(stopped.status, 'cancelled');
    assert.equal(stopped.result?.aborted, true);
    assert.equal(stopped.terminal?.inputOpen, false);
    assert.doesNotMatch(stopped.stdout, /invalid/);
  },
);
