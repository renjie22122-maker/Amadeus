import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { canRememberApproval } from '../shared/approval-grants.js';
import type { CommandJob, TerminalCursor, TerminalPage } from '../server/contracts/ports.js';
import { Inputs } from '../server/services/approvals.js';
import { BackgroundCommands } from '../server/services/background-commands.js';
import { FileScope } from '../server/services/paths.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import { tools, type ToolContext } from '../server/tools/registry.js';
import { PassThrough } from 'node:stream';
import { appendOutput, outputPage, TerminalChannel } from '../server/services/terminal.js';
import { dockerArguments } from '../server/services/docker-command.js';
import { validatePolicy } from '../server/services/sandbox-policy.js';
import { cognitivePolicy, initialCognitiveState } from '../server/core/cognitive-policy.js';

async function fixture(t: TestContext, continuous = false) {
  const root = await mkdtemp(join(tmpdir(), 'amadeus-terminal-'));
  const store = new Store(':memory:');
  const bg = new BackgroundCommands(store);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await bg.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const config = new Configuration(join(root, 'settings.json'));
  config.save({ ...config.get(), commandBackend: 'approval-host' });
  const conversation = store.put('conversation', {
    id: 'chat',
    projectId: 'test-project',
    permission: continuous ? 'auto' : 'trusted',
    continuousReview: continuous,
  });
  const run = store.put('run', {
    id: 'run',
    conversationId: conversation.id,
    status: 'running',
    depth: 0,
    checkpoints: [],
  });
  let auto = 0,
    attempts = 0;
  const inputs = new Inputs(store, async () => {
    auto++;
    return { decision: 'allow' };
  });
  const ctx = {
    run,
    conversation,
    config,
    inputs,
    signal: controller.signal,
    store,
    files: new FileScope([root]),
    background: bg,
    beforeExecution: () => {
      attempts++;
    },
  } as unknown as ToolContext;
  await writeFile(
    join(root, 'echo.cjs'),
    "const readline=require('node:readline').createInterface({input:process.stdin});let i=0;console.log('hello');readline.on('line',l=>console.log(++i+':'+l));readline.on('close',()=>console.log('bye'));",
  );
  const invoke = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await tools().invoke(name, args, ctx)).content);
  const start = async (command = 'node echo.cjs') =>
    invoke('run_command', {
      command,
      interactive: true,
      reason: 'synthetic test',
      timeoutSeconds: 20,
    });
  const answer = async (allow = true) => {
    const deadline = Date.now() + 5000;
    while (!store.pendingInputs().length && Date.now() < deadline) await delay(10);
    const card = store.pendingInputs()[0];
    assert.ok(card, 'missing fresh approval request');
    assert.equal(card.payload.forceManual, true);
    assert.equal(canRememberApproval(card.payload), false);
    inputs.answer(card.id, 'synthetic decision', allow);
    return card.payload;
  };
  const read = async (id: string, cursor?: TerminalCursor, seconds = 0): Promise<TerminalPage> =>
    invoke('terminal_output', { id, cursor, seconds });
  const launch = async () => {
    const job = await start();
    assert.equal(job.status, 'waiting_approval');
    assert.equal(job.terminal.inputOpen, false);
    assert.equal((await answer()).interactive, true);
    for (let i = 0; i < 8; i++) {
      const page = await read(job.id, undefined, 1);
      if (page.stdout.includes('hello')) {
        assert.ok(page.inputPosition);
        return page;
      }
      assert.ok(['running', 'waiting_approval'].includes(page.status), JSON.stringify(page));
    }
    throw Error('missing child prompt');
  };
  const send = (page: TerminalPage, line?: string) =>
    invoke('terminal_input', {
      id: page.id,
      inputPosition: page.inputPosition,
      ...(line === undefined ? { eof: true } : { line }),
      reason: 'fixture',
    });
  return {
    ctx,
    config,
    store,
    bg,
    start,
    launch,
    answer,
    read,
    send,
    auto: () => auto,
    attempts: () => attempts,
  };
}

test('local log viewer reconnects with a scoped cursor and cannot write to a command', async (t) => {
  const { createApp } = await import('../server/http/app.js');
  const directory = await mkdtemp(join(tmpdir(), 'amadeus-terminal-reader-'));
  const { app, store } = await createApp({ directory });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  store.put('conversation', { id: 'chat', permission: 'ask' });
  store.put('conversation', { id: 'other', permission: 'ask' });
  const job = {
    id: 'job',
    runId: 'run',
    conversationId: 'chat',
    status: 'completed',
    stdout: 'before',
    stderr: '',
    outputEnd: { stdout: 6, stderr: 0 },
    terminal: { inputOpen: false, mode: 'stdin', revision: 1, backend: 'approval-host' },
  };
  store.put('command-job', job);
  const url = '/api/conversations/chat/commands/job/log';
  assert.equal((await app.inject(url)).statusCode, 401);
  const read = async (path: string) => {
    const bootstrap = await app.inject('/api/bootstrap');
    const headers = { cookie: String(bootstrap.headers['set-cookie']).split(';')[0] };
    return app.inject({ url: path, headers });
  };
  const initial = await read(url);
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.equal(initial.json().stdout, 'before');
  const summary = await read('/api/background');
  assert.equal(summary.json().commands[0].interactive, true);
  assert.equal(summary.json().commands[0].stdout, undefined);
  store.put('command-job', {
    ...job,
    stdout: 'before-after',
    outputEnd: { stdout: 12, stderr: 0 },
  });
  const next = await read(url + '?stdout=' + initial.json().next.stdout);
  assert.equal(next.json().stdout, '-after');
  assert.equal((await read(url + '?stdout=999')).statusCode, 400);
  assert.equal((await read(url.replace('/chat/', '/other/'))).statusCode, 400);
  assert.equal((await read(url + '?line=ignored')).statusCode, 400);
  assert.equal(store.list('command-job').length, 1);
  assert.equal(store.list('input').length, 0);
});

test('interactive job survives client reconnect, each input is separately approved and non-replayable', async (t) => {
  const f = await fixture(t);
  const prompt = await f.launch();
  const id = prompt.id;
  const again = await f.read(id, prompt.next);
  assert.equal(again.stdout, '');
  assert.deepEqual(again.inputPosition, prompt.inputPosition);
  const pending = f.send(again, 'a value');
  const payload = await f.answer();
  assert.equal(payload.action, 'terminal-input');
  assert.equal(JSON.parse(payload.command).line, 'a value');
  assert.equal((await pending).deliveredToPipe, true);
  const page = await f.read(id, again.next, 4);
  assert.equal(page.stdout.trim(), '1:a value');
  assert.equal(page.inputPosition?.revision, 1);
  await assert.rejects(f.send(again, 'stale'), { code: 'TERMINAL_CHANGED' });
  assert.equal(f.attempts(), 1);
  const end = f.send(page);
  assert.equal(JSON.parse((await f.answer()).command).eof, true);
  await end;
  const finished = await f.bg.wait('chat', id, f.ctx.signal, 5);
  assert.equal(finished.status, 'completed');
  const tail = await f.read(id, page.next);
  assert.equal(tail.stdout.trim(), 'bye');
  assert.equal(tail.inputOpen, false);
  assert.equal(tail.inputPosition, undefined);
  assert.equal(f.attempts(), 2);
  assert.equal(f.auto(), 0);
  await assert.rejects(f.send(page, 'again'), { code: 'TERMINAL_CLOSED' });
  assert.equal(f.store.list('command-job').length, 1);
  assert.equal(f.store.list('input').length, 3);
});

test('no foreign, hidden, stale-policy, or denied terminal input reaches the process', async (t) => {
  const f = await fixture(t);
  const p = await f.launch();
  await assert.rejects(f.bg.output('other', p.id, p.next, 100, f.ctx.signal), {
    code: 'COMMAND_SCOPE',
  });
  assert.throws(() => f.bg.reserveInput({ ...f.ctx.run, id: 'other' }, p.id, p.inputPosition!), {
    code: 'TERMINAL_CLOSED',
  });
  for (const value of ['foo\nbar', 'foo\rbar', '\u001b[2J', 'foo\u202enext', '\ud800'])
    await assert.rejects(f.send(p, value), { code: 'TERMINAL_LINE' });
  const denied = assert.rejects(f.send(p, 'one'), { code: 'APPROVAL_DENIED' });
  await f.answer(false);
  await denied;
  const changed = assert.rejects(f.send(p, 'two'), { code: 'CAPABILITY_CHANGED' });
  const deadline = Date.now() + 5000;
  while (!f.store.pendingInputs().length && Date.now() < deadline) await delay(10);
  assert.ok(f.store.pendingInputs().length);
  f.config.save({ ...f.config.get(), hostCommandPolicy: 'deny' });
  await f.answer();
  await changed;
  assert.equal(f.attempts(), 0);
  assert.equal(f.auto(), 0);
  assert.equal((await f.read(p.id, p.next)).stdout, '');
});

test('unattended mode defers interactive launch without auto-approval or executing anything', async (t) => {
  const f = await fixture(t, true);
  const job = await f.start();
  const result = await f.bg.wait('chat', job.id, f.ctx.signal, 1);
  assert.equal(result.errorCode, 'REVIEW_DEFERRED');
  assert.equal(result.effectId, '');
  assert.equal(result.terminal?.inputOpen, false);
  assert.equal(f.auto(), 0);
  assert.equal(f.store.pendingInputs().length, 0);
});

test('independent bounded log cursors detect gaps and avoid splitting Unicode', () => {
  const job = { id: 'x', runId: 'y', stdout: '', stderr: '', status: 'running' } as CommandJob;
  appendOutput(job, 'stdout', 'x'.repeat(64001) + '🎼z');
  appendOutput(job, 'stderr', 'a🎼b');
  const page = outputPage(job, { stdout: 0, stderr: 0 }, 2);
  assert.equal(page.stderr, 'a');
  assert.deepEqual(page.dropped, { stdout: 4, stderr: 0 });
  assert.equal(page.more, true);
  assert.equal(outputPage(job, page.next, 2).stderr, '🎼');
  assert.throws(() => outputPage(job, { stdout: 1, stderr: 2 }, 2), { code: 'TERMINAL_CURSOR' });
  assert.throws(() => outputPage(job, { stdout: 99999, stderr: 2 }, 2), {
    code: 'TERMINAL_CURSOR',
  });
  const last = outputPage(job, { stdout: 64001, stderr: 3 }, 5);
  assert.equal(last.stdout, '🎼z');
  assert.equal(last.more, false);
});

test('recovery preserves logs but a stale PID or receipt cannot reopen an input stream', async (t) => {
  const f = await fixture(t);
  const job = {
    id: 'old',
    runId: 'run',
    conversationId: 'chat',
    stdout: 'old',
    stderr: '',
    status: 'running',
    outputEnd: { stdout: 64003, stderr: 0 },
    terminal: { mode: 'stdin', backend: 'approval-host', revision: 3, inputOpen: true },
  } as CommandJob;
  f.store.put('command-job', job);
  const restored = new BackgroundCommands(f.store);
  const page = await restored.output(
    'chat',
    job.id,
    { stdout: 64000, stderr: 0 },
    10,
    f.ctx.signal,
  );
  assert.equal(page.status, 'unknown');
  assert.equal(page.stdout, 'old');
  assert.equal(page.inputOpen, false);
  assert.throws(() => restored.reserveInput(f.ctx.run, job.id, { ...page.next, revision: 3 }), {
    code: 'TERMINAL_CLOSED',
  });
});

test('unsupported backend, delegated host, and missing controls all fail before launch', async (t) => {
  const f = await fixture(t);
  f.config.save({ ...f.config.get(), commandBackend: 'mxc' });
  await assert.rejects(f.start(), { code: 'TERMINAL_SCOPE' });
  f.config.save({ ...f.config.get(), commandBackend: 'approval-host' });
  f.ctx.run.depth = 1;
  await assert.rejects(f.start(), { code: 'TOOL_DENIED' });
  f.ctx.run.depth = 0;
  f.ctx.store.put('conversation', { ...f.ctx.conversation, allowedTools: ['run_command'] });
  await assert.rejects(f.start(), { code: 'TERMINAL_SCOPE' });
  assert.equal(f.store.list('command-job').length, 0);
  assert.equal(f.store.list('input').length, 0);
});

test('event waits remain productive without exempting polling or stale calls', () => {
  let state = initialCognitiveState();
  for (let i = 0; i < 22; i++) {
    const result = cognitivePolicy(state, {
      tasks: [],
      calls: [['terminal_output', { id: 'job', seconds: 1 }]],
      outputs: ['no changes'],
      outcomes: [{ status: 'succeeded', code: 'TERMINAL_WAITED' }],
    });
    assert.equal(result.action, 'none');
    state = result.state;
  }
  assert.equal(state.window.length, 0);
  const polled = cognitivePolicy(state, {
    tasks: [],
    calls: [['terminal_output', { id: 'job', seconds: 1 }]],
    outputs: ['cached'],
    outcomes: [{ status: 'succeeded', code: 'OK' }],
  });
  assert.equal(polled.state.window.length, 1);
});

test('a prompt change during review invalidates the outstanding input', async () => {
  const stream = new PassThrough();
  const job = {
    id: 'a',
    runId: 'b',
    status: 'running',
    terminal: { mode: 'stdin', revision: 0, inputOpen: false, backend: 'approval-host' },
    stdout: '',
    stderr: '',
    outputEnd: { stdout: 0, stderr: 0 },
  } as CommandJob;
  const channel = new TerminalChannel(
    job,
    () => {},
    () => {},
  );
  channel.attach(stream);
  const expected = { revision: 0, stdout: 0, stderr: 0 };
  const lease = channel.reserve(expected);
  assert.throws(() => channel.reserve(expected), { code: 'TERMINAL_BUSY' });
  appendOutput(job, 'stderr', 'prompt changed');
  await assert.rejects(
    lease.commit('a\n', () => assert.fail('must not write')),
    { code: 'TERMINAL_CHANGED' },
  );
  assert.equal(stream.readableLength, 0);
  lease.release();
  channel.close();
});

test('Docker interactive flag adds stdin only and retains isolation', async (t) => {
  const f = await fixture(t);
  const target = {
    cli: 'docker',
    endpoint: 'unix:///var/run/docker.sock',
    imageId: 'sha256:' + 'a'.repeat(64),
  };
  const policy = validatePolicy({
    ...f.config.get(),
    commandBackend: 'docker',
    dockerWorkspace: 'snapshot',
  });
  const create = (interactive: boolean) =>
    dockerArguments(
      target,
      policy,
      f.ctx.files.roots[0],
      f.ctx.files.roots[0],
      'echo test',
      f.ctx.signal,
      interactive,
    );
  const normal = await create(false),
    attached = await create(true);
  assert.deepEqual(
    attached.filter((s) => s !== '--interactive'),
    normal,
  );
  assert.ok(attached.includes('--interactive'));
  assert.ok(attached.includes('--network=none'));
  assert.ok(attached.includes('--pull=never'));
  assert.ok(!attached.includes('--tty'));
});

test(
  'Python REPL keeps variables through multiple independently approved lines',
  { skip: process.env.AMADEUS_TERMINAL_PYTHON_TEST !== '1', timeout: 25000 },
  async (t) => {
    const f = await fixture(t);
    const job = await f.start('python -I -S -q -u -i');
    await f.answer();
    const waitPrompt = async (cursor?: TerminalCursor) => {
      for (let i = 0; i < 15; i++) {
        const page = await f.read(job.id, cursor, 1);
        if (page.stderr.includes('>>> ')) return page;
        assert.ok(['running', 'waiting_approval'].includes(page.status), JSON.stringify(page));
        await delay(100);
      }
      throw Error('prompt not received');
    };
    const first = await waitPrompt();
    const init = f.send(first, 'value = 21');
    await f.answer();
    await init;
    const second = await waitPrompt(first.next);
    const use = f.send(second, 'print(value * 2)');
    await f.answer();
    await use;
    const result = await waitPrompt(second.next);
    assert.equal(result.stdout.trim(), '42');
    const close = f.send(result);
    await f.answer();
    await close;
    assert.equal((await f.bg.wait('chat', job.id, f.ctx.signal, 5)).status, 'completed');
  },
);

test(
  'Docker snapshot communicates through a persistent input pipe without host fallback',
  { skip: process.env.AMADEUS_TERMINAL_DOCKER_TEST !== '1', timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    f.config.save({ ...f.config.get(), commandBackend: 'docker', dockerWorkspace: 'snapshot' });
    const job = await f.start('echo hello && read -r value && echo "$value"');
    await f.answer();
    let first = await f.read(job.id);
    for (let i = 0; i < 14 && !first.stdout.includes('hello'); i++) {
      assert.ok(['running', 'waiting_approval'].includes(first.status), JSON.stringify(first));
      first = await f.read(job.id, undefined, 1);
    }
    assert.ok(first.stdout.includes('hello'));
    const use = f.send(first, 'isolated-line');
    await f.answer();
    await use;
    const result = await f.bg.wait('chat', job.id, f.ctx.signal, 5);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.result?.execution?.backend, 'docker');
    assert.equal(result.result?.execution?.snapshot?.discarded, true);
    assert.match(result.stdout, /isolated-line/);
  },
);
