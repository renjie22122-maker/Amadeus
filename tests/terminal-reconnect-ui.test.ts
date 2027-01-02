import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import { existsSync } from 'node:fs';
import { NotStartedError } from '../server/foundation/errors.js';
import { chromium, expect } from '@playwright/test';
import { createApp } from '../server/http/app.js';
import { policyDigest } from '../server/services/sandbox-policy.js';
import { TerminalChannel, appendOutput } from '../server/services/terminal.js';
import type { CommandJob } from '../server/contracts/ports.js';

async function setup(t: TestContext, ui = false) {
  const root = await mkdtemp(join(tmpdir(), 'amadeus-terminal-input-'));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const directory = join(root, 'data');
  const session = await createApp({
    directory,
    dist: ui ? resolve(process.env.AMADEUS_TEST_UI_DIST || 'dist') : undefined,
  });
  const { config, store } = session;
  let active = session;
  const restart = async () => {
    await active.app.close();
    active = await createApp({ directory });
    return active;
  };
  t.after(async () => {
    for (const job of active.runtime.background.running('owner'))
      await active.runtime.background.cancel('fixture-chat', job.id);
    await active.app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  config.save({ ...config.get(), commandBackend: 'approval-host' });
  const common = {
    createdAt: Date.now(),
    updatedAt: Date.now(),
    profileId: config.get().defaultProfileId,
    reasoning: 'auto',
  };
  const chat = {
    ...common,
    id: 'fixture-chat',
    title: 'Terminal',
    projectId: 'p',
    permission: 'ask',
    archived: false,
    parentId: null,
    skillIds: [],
    knowledge: false,
    memory: false,
  };
  store.put('project', {
    id: 'p',
    name: 'Test',
    folders: [cwd],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.put('conversation', chat);
  store.put('conversation', { ...chat, id: 'other' });
  const run = {
    ...common,
    id: 'owner',
    conversationId: chat.id,
    status: 'interrupted',
    depth: 0,
    parentRunId: null,
    checkpoints: [],
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    modelCalls: 1,
    estimatedUsd: 0,
    maxSteps: 10,
  };
  store.put('run', run);
  store.event(chat.id, run.id, 'user.message', { text: 'Terminal test' });
  return { ...session, restart, common, cwd, chat, run };
}
async function fixture(t: TestContext, ui = false) {
  const { app, store, config, runtime, common, cwd, chat, run } = await setup(t, ui);
  const command = 'node demo.cjs';
  const digest = policyDigest(config.get());
  const payload = {
    command,
    cwd,
    interactive: true,
    forceManual: true,
    backend: 'approval-host',
    policyDigest: digest,
  };
  store.put('input', {
    id: 'approval',
    conversationId: chat.id,
    runId: run.id,
    kind: 'approval',
    status: 'answered',
    payload,
    answer: 'yes',
    createdAt: Date.now(),
  });
  const effectId = store.beginEffect(run.id, 'background_command', {
    command,
    cwd,
    interactive: true,
  });
  const job: CommandJob = {
    ...common,
    id: 'job',
    conversationId: chat.id,
    runId: run.id,
    effectId,
    approvalId: 'approval',
    command,
    cwd,
    status: 'running',
    timeoutSeconds: 180,
    explicitlyBackground: true,
    terminal: {
      backend: 'approval-host',
      mode: 'stdin',
      inputOpen: true,
      revision: 2,
      reconnectedAt: Date.now(),
      projectId: 'p',
      policyDigest: digest,
    },
    outputEnd: { stdout: 6, stderr: 0 },
    stdout: 'hello>',
    stderr: '',
    readyObserved: true,
  };
  store.put('effect-reference', {
    id: effectId,
    runId: run.id,
    protocol: 'command-job',
    jobId: job.id,
  });
  const save = () => store.put('command-job', job);
  save();
  const sent: string[] = [];
  const channel = new TerminalChannel(job, save, () => {});
  channel.attach(
    new Writable({
      write(chunk, _e, cb) {
        sent.push(chunk.toString());
        cb();
      },
      final(cb) {
        sent.push('[EOF]');
        cb();
      },
    }),
  );
  const bg = runtime.background;
  // This fixture represents an authenticated broker transport. Separate process
  // tests exercise the durable owner and handshake without an HTTP mock.
  bg.reserveRestoredInput = (room, key, position) => {
    assert.equal(room, chat.id);
    assert.equal(key, job.id);
    return channel.reserve(position);
  };
  const init = await app.inject('/api/bootstrap');
  const headers = {
    cookie: String(init.headers['set-cookie']).split(';')[0],
    'x-csrf-token': init.json().csrf,
  };
  const path = '/api/conversations/' + chat.id + '/commands/job/';
  const log = async () => (await app.inject({ url: path + 'log', headers })).json();
  const post = (action: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: path + 'input-' + action, payload, headers });
  const preview = async (line: string | null) => {
    const body = { line, inputPosition: (await log()).inputPosition };
    const res = await post('preview', body);
    assert.equal(res.statusCode, 200, res.body);
    return { ...body, confirmed: true, token: res.json().token };
  };
  return { app, bg, store, config, job, sent, post, preview, log, path, headers, chat, run, save };
}
test('restored terminal accepts one local confirmation per printable line and per EOF', async (t) => {
  const { preview, post, sent, store, job, log } = await fixture(t);
  assert.equal((await log()).reconnectedAt, job.terminal!.reconnectedAt);
  const first = await preview('测试 input');
  assert.deepEqual(sent, []);
  const both = await Promise.all([post('confirm', first), post('confirm', first)]);
  assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 409]);
  assert.deepEqual(sent, ['测试 input\n']);
  assert.equal((await log()).inputPosition.revision, 3);
  const end = await preview(null);
  assert.deepEqual(sent, ['测试 input\n']);
  assert.equal((await post('confirm', end)).statusCode, 200);
  assert.deepEqual(sent, ['测试 input\n', '[EOF]']);
  assert.equal((await log()).inputOpen, false);
  const effects = store.db
    .prepare("SELECT state,args FROM effects WHERE tool='terminal_input'")
    .all();
  assert.equal(effects.length, 2);
  assert.ok(
    effects.every((e) => e.state === 'completed' && !String(e.args).includes('测试 input')),
  );
  assert.equal(store.unknownEffects(job.conversationId).length, 1);
});
test('terminal preview enforces local address, login, CSRF, scope and exact input', async (t) => {
  const { preview, post, sent, app, path, headers, log } = await fixture(t);
  const body = { line: 'ok', inputPosition: (await log()).inputPosition };
  const url = path + 'input-preview';
  const common = { url, payload: body, method: 'POST' as const };
  assert.equal((await app.inject(common)).statusCode, 401);
  assert.equal(
    (await app.inject({ ...common, headers: { cookie: headers.cookie } })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ ...common, headers, remoteAddress: '203.0.113.1' })).statusCode,
    403,
  );
  assert.notEqual(
    (await app.inject({ ...common, headers, url: url.replace('fixture-chat', 'other') }))
      .statusCode,
    200,
  );
  for (const line of ['a\nb', 'bad\u202e', '\0', 'a'.repeat(2049)])
    assert.equal((await post('preview', { ...body, line })).statusCode, 400);
  const intent = await preview('ok');
  assert.equal((await post('confirm', { ...intent, line: 'changed' })).statusCode, 409);
  assert.equal((await post('confirm', intent)).statusCode, 409);
  assert.deepEqual(sent, []);
});
test('terminal input rechecks original process position, project, user messages and policy after preview', async (t) => {
  const { preview, post, sent, job, store, config, chat, save } = await fixture(t);
  const old = await preview('ok');
  appendOutput(job, 'stdout', 'new prompt>');
  save();
  assert.notEqual((await post('confirm', old)).statusCode, 200);
  const steering = await preview('ok');
  store.event(chat.id, 'owner', 'user.message', { text: 'Please stop.' });
  assert.notEqual((await post('confirm', steering)).statusCode, 200);
  const stale = await preview('ok');
  store.put('conversation', { ...chat, permission: 'read-only' });
  assert.equal((await post('confirm', stale)).statusCode, 403);
  store.put('conversation', chat);
  const changed = await preview('ok');
  store.put('project', { ...store.get<any>('project', 'p'), removedAt: Date.now() });
  assert.equal((await post('confirm', changed)).statusCode, 409);
  store.put('project', { ...store.get<any>('project', 'p'), removedAt: null });
  const denied = await preview('ok');
  config.save({ ...config.get(), hostCommandPolicy: 'deny' });
  assert.notEqual((await post('confirm', denied)).statusCode, 200);
  assert.deepEqual(sent, []);
});
test('a changed prompt rejected by the broker before writing leaves no ambiguous input receipt', async (t) => {
  const { bg, post, preview, sent, job, store } = await fixture(t);
  const intent = await preview('ok');
  const reserve = bg.reserveRestoredInput;
  bg.reserveRestoredInput = (chat, key, position) => ({
    ...reserve(chat, key, position),
    commit: async (_line, before) => {
      before();
      throw new NotStartedError('TERMINAL_CHANGED', 'Prompt changed.', 409);
    },
  });
  assert.equal((await post('confirm', intent)).statusCode, 409);
  assert.deepEqual(sent, []);
  assert.equal(store.unknownEffects(job.conversationId).length, 1);
  assert.equal(
    store.db.prepare("SELECT state FROM effects WHERE tool='terminal_input'").get()?.state,
    'not_started',
  );
});
test('an unverified input outcome suspends further sends even after a fresh preview', async (t) => {
  const { post, preview, job, store, sent } = await fixture(t);
  const intent = await preview('ok');
  store.beginEffect(job.runId, 'terminal_input', { id: job.id });
  assert.equal((await post('confirm', intent)).statusCode, 409);
  assert.deepEqual(sent, []);
});

test(
  'real approved command reconnects after app restart and accepts only fresh operator input',
  { timeout: 30000 },
  async (t) => {
    const { cwd, restart, runtime, store, chat, run } = await setup(t);
    await writeFile(
      join(cwd, 'echo.cjs'),
      "const input=require('node:readline').createInterface({input:process.stdin});console.log('ready>');input.on('line',s=>console.log('echo:'+s));input.on('close',()=>console.log('done'));",
    );
    store.put('run', { ...run, status: 'running' });
    const ctx = await runtime.context(store.runHeader(run.id));
    const result = await runtime.registry.invoke(
      'run_command',
      {
        command: 'node echo.cjs',
        interactive: true,
        timeoutSeconds: 22,
        reason: 'synthetic interactive restart test',
      },
      ctx,
    );
    const j = JSON.parse(result.content);
    assert.equal(j.status, 'waiting_approval', result.content);
    for (let n = 0; n < 100 && !store.pendingInputs().length; n++) await delay(50);
    const card = store.pendingInputs()[0];
    assert.ok(card);
    assert.equal(card.payload.forceManual, true);
    runtime.inputs.answer(card.id, 'test approval', true);
    const current = () => runtime.background.get(chat.id, j.id);
    for (let n = 0; n < 100 && !current().stdout.includes('ready>'); n++) await delay(50);
    assert.match(current().stdout, /ready>/, JSON.stringify(current()));
    const restored = await restart();
    const init = await restored.app.inject('/api/bootstrap');
    const headers = {
      cookie: String(init.headers['set-cookie']).split(';')[0],
      'x-csrf-token': init.json().csrf,
    };
    const path = '/api/conversations/' + chat.id + '/commands/' + j.id + '/';
    const read = async () => (await restored.app.inject({ url: path + 'log', headers })).json();
    const send = async (line: string | null) => {
      const input = { line, inputPosition: (await read()).inputPosition };
      const preview = await restored.app.inject({
        method: 'POST',
        url: path + 'input-preview',
        headers,
        payload: input,
      });
      assert.equal(preview.statusCode, 200, preview.body);
      const receipt = await restored.app.inject({
        method: 'POST',
        url: path + 'input-confirm',
        headers,
        payload: { ...input, token: preview.json().token, confirmed: true },
      });
      assert.equal(receipt.statusCode, 200, receipt.body);
      assert.equal(receipt.json().deliveredToPipe, true);
    };
    for (let n = 0; n < 100 && !(await read()).reconnectedAt; n++) await delay(50);
    assert.ok((await read()).reconnectedAt, JSON.stringify(await read()));
    await send('manual');
    for (let n = 0; n < 100 && !(await read()).stdout.includes('echo:manual'); n++) await delay(50);
    await send(null);
    const final = await restored.runtime.background.wait(
      chat.id,
      j.id,
      new AbortController().signal,
      5,
    );
    assert.equal(final.status, 'completed', JSON.stringify(final));
    assert.equal(final.stdout.replaceAll('\r', ''), 'ready>\necho:manual\ndone\n');
    assert.equal(restored.store.unknownEffects(chat.id).length, 0);
  },
);

test(
  'desktop operator reviews a recovered input, cancels, then confirms a line and EOF',
  { skip: process.env.AMADEUS_TEST_WORKBENCH !== '1', timeout: 45000 },
  async (t) => {
    const { app, sent } = await fixture(t, true);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      channel: existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
        ? 'msedge'
        : undefined,
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    await page.addInitScript(() => localStorage.setItem('agentdemo.language', 'zh'));
    await page.goto('http://127.0.0.1:' + (app.server.address() as { port: number }).port);
    await page
      .getByRole('button', { name: '后台任务', exact: true })
      .first()
      .click({ timeout: 10000 });
    await page.getByRole('button', { name: /查看日志.*job/ }).click({ timeout: 8000 });
    const pane = page.locator('.terminal-resume');
    const input = pane.getByRole('textbox');
    await input.fill('echo test');
    await pane.getByRole('button', { name: '预览发送' }).click();
    await expect(pane).toContainText('node demo.cjs');
    await pane.getByRole('button', { name: '取消' }).click();
    assert.equal(sent.length, 0);
    await pane.getByRole('button', { name: '预览发送' }).click();
    await pane.getByRole('button', { name: '确认发送一次' }).click();
    await expect.poll(() => sent.length).toBe(1);
    await pane.getByRole('button', { name: /预览关闭输入/ }).click({ timeout: 7000 });
    await pane.getByRole('button', { name: '确认关闭输入' }).click();
    await expect.poll(() => sent.length).toBe(2);
    assert.deepEqual(sent, ['echo test\n', '[EOF]']);
  },
);
