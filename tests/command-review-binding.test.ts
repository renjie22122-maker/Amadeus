import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canRememberApproval } from '../shared/approval-grants.js';
import type { BackgroundPort, InputPort } from '../server/contracts/ports.js';
import { createRuntimeServices } from '../server/core/runtime-services.js';
import { NotStartedError } from '../server/foundation/errors.js';
import { Inputs } from '../server/services/approvals.js';
import { commandSourceBinding } from '../server/services/command-review-binding.js';
import { FileScope } from '../server/services/paths.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import { tools, type ToolContext } from '../server/tools/registry.js';

async function fixture(t: TestContext, permission = 'ask') {
  const root = await mkdtemp(join(tmpdir(), 'command-review-'));
  const store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const config = new Configuration(join(root, 'settings.json'));
  config.save({ ...config.get(), commandBackend: 'approval-host' });
  const conversation = store.put('conversation', { id: 'chat', projectId: 'project', permission });
  const run = store.put('run', {
    id: 'run',
    conversationId: 'chat',
    status: 'running',
    depth: 0,
    checkpoints: [],
  });
  const files = new FileScope([root]);
  const signal = new AbortController().signal;
  const inputs = new Inputs(store);
  let launches = 0;
  let preflight: (() => Promise<void>) | undefined;
  // No process is started. Exercise the real foreground gate and the deferred
  // background authorization callback before counting a simulated launch.
  const background = {
    start(...args: Parameters<BackgroundPort['start']>) {
      const approval = args[7];
      if (approval)
        preflight = async () => {
          await approval.authorize(signal);
          launches++;
        };
      else launches++;
      return { id: 'job' };
    },
    wait: async () => ({ result: { code: 0, timedOut: false } }),
  };
  const ctx = {
    store,
    config,
    files,
    conversation,
    run,
    signal,
    inputs,
    background,
  } as unknown as ToolContext;
  const registry = tools();
  const command = 'python -X utf8 check.py';
  const invoke = async (detached = false, request = command) => {
    preflight = undefined;
    await registry.invoke(
      'run_command',
      { command: request, background: detached, reason: 'fixture' },
      ctx,
    );
    if (preflight) await (preflight as () => Promise<void>)();
  };
  const write = (body: string) => writeFile(join(root, 'check.py'), body);
  return { root, store, inputs, ctx, command, invoke, write, launches: () => launches };
}

test('cancellation is limited to an owned command from this run', async (t) => {
  const { ctx } = await fixture(t, 'auto');
  let owner = 'prior-run';
  const cancelled: string[] = [];
  ctx.background = {
    get: (conversationId: string, id: string) => ({ conversationId, id, runId: owner }),
    cancel: async (_conversationId: string, id: string) => {
      cancelled.push(id);
      return { id, status: 'cancelled' };
    },
  } as unknown as BackgroundPort;
  const cancel = () => tools().invoke('cancel_background_command', { id: 'fixture-job' }, ctx);
  await assert.rejects(cancel(), { code: 'COMMAND_SCOPE' });
  assert.deepEqual(cancelled, []);
  owner = ctx.run.id;
  await cancel();
  assert.deepEqual(cancelled, ['fixture-job']);
});

test('source digests cover path and full hash, omit contents and cannot grant incomplete evidence', () => {
  const row = {
    path: '@0/internal.py',
    status: 'read',
    sha256: 'a'.repeat(64),
    content: 'private fixture text',
  };
  const command = { command: 'python check.py', backend: 'approval-host' };
  const binding = commandSourceBinding([row]);
  assert.equal(commandSourceBinding([]), undefined);
  assert.deepEqual(Object.keys(binding!).sort(), ['complete', 'fingerprint']);
  assert.equal(canRememberApproval({ ...command, commandSourceBinding: binding }), true);
  for (const change of [{ path: '@1/internal.py' }, { sha256: 'b'.repeat(64) }])
    assert.notEqual(
      commandSourceBinding([{ ...row, ...change }])!.fingerprint,
      binding!.fingerprint,
    );
  for (const change of [{ truncated: true }, { status: 'unavailable' }, { sha256: '' }])
    assert.equal(
      canRememberApproval({
        ...command,
        commandSourceBinding: commandSourceBinding([{ ...row, ...change }]),
      }),
      false,
    );
});

test('a changed script invalidates foreground and background approval before either launches', async (t) => {
  for (const detached of [false, true]) {
    const f = await fixture(t, 'auto');
    await f.write('print("private fixture text")');
    f.ctx.inputs = new Inputs(f.store, async () => {
      await f.write('print("changed")');
      return { decision: 'allow', reason: 'synthetic approval' };
    });
    await assert.rejects(
      f.invoke(detached),
      (error: unknown) =>
        error instanceof NotStartedError && error.code === 'REVIEW_SOURCE_CHANGED',
    );
    assert.equal(f.launches(), 0);
    const input = f.store.list<any>('input')[0];
    assert.equal(input.payload.background, detached);
    assert.equal(input.payload.commandSourceBinding.complete, true);
    assert(!JSON.stringify(input.payload).includes('private fixture text'));
    assert.equal(f.store.unknownEffects('chat').length, 0);
  }
});

test('steering between approval and source revalidation blocks both launch paths', async (t) => {
  for (const background of [false, true]) {
    const f = await fixture(t, 'auto');
    await f.write('# test');
    const read = f.ctx.files.readBytes.bind(f.ctx.files);
    f.ctx.inputs = new Inputs(f.store, async () => {
      f.ctx.files.readBytes = async (...args) => {
        f.store.event('chat', 'run', 'user.message', {
          origin: 'user',
          text: 'Stop',
          steering: true,
        });
        return read(...args);
      };
      return { decision: 'allow', reason: 'synthetic' };
    });
    await assert.rejects(f.invoke(background), { code: 'REVIEW_INSTRUCTIONS_CHANGED' });
    assert.equal(f.launches(), 0);
  }
});

test('legacy command grants cannot skip the first script review, and a changed script needs fresh consent', async (t) => {
  const f = await fixture(t);
  await f.write('print(1)');
  const legacy = f.inputs.grants.create('chat', {
    command: f.command,
    backend: 'approval-host',
    cwd: f.root,
    background: false,
    timeoutSeconds: 120,
    repeatableBinding: f.inputs.grants.binding('chat'),
  });
  const prompts: string[] = [];
  let changeAfterReuse = false;
  const request: InputPort['request'] = async (...args) => {
    const pending = f.inputs.request(...args);
    const q = f.store.pendingInputs()[0];
    if (q) {
      prompts.push(q.payload.commandSourceBinding.fingerprint);
      f.inputs.answer(q.id, 'approved fixture', true, true);
    } else if (changeAfterReuse) await f.write('print(3)');
    return pending;
  };
  f.ctx.inputs = { request };
  await f.invoke();
  await f.invoke();
  assert.equal(f.store.get<any>('approval-grant', legacy.id).remaining, 100);
  assert.equal(prompts.length, 1);
  await f.write('print(2)');
  await f.invoke();
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], prompts[1]);
  changeAfterReuse = true;
  await assert.rejects(f.invoke(), { code: 'REVIEW_SOURCE_CHANGED' });
  assert.equal(prompts.length, 2);
  assert.equal(f.launches(), 3);
});

test('a missing source disables remembered scope, permits one manual decision and detects a new file', async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  f.ctx.inputs = {
    request: async (...args) => {
      const pending = f.inputs.request(...args);
      const q = f.store.pendingInputs()[0];
      assert.equal(canRememberApproval(q.payload), false);
      assert.throws(() => f.inputs.answer(q.id, 'remember', true, true), /reusable approval scope/);
      if (++attempts === 2) await f.write('print(2)');
      f.inputs.answer(q.id, 'once', true);
      return pending;
    },
  };
  await f.invoke();
  await assert.rejects(f.invoke(true), { code: 'REVIEW_SOURCE_CHANGED' });
  assert.equal(f.inputs.grants.list('chat').length, 0);
  assert.equal(f.launches(), 1);
});

test('plain commands keep their exact approval scope and trusted commands skip source approval', async (t) => {
  const f = await fixture(t);
  f.ctx.inputs = {
    request: async (_run, _kind, payload) => {
      assert(!('commandSourceBinding' in payload));
      assert.equal(canRememberApproval(payload), true);
      return 'once';
    },
  };
  await f.invoke(false, 'echo hello');
  assert.equal(f.launches(), 1);
  const trusted = await fixture(t, 'trusted');
  trusted.ctx.inputs = { request: async () => assert.fail('no approval expected') };
  await trusted.invoke();
  assert.equal(trusted.launches(), 1);
});

test('the global host guard still asks once per command in a trusted chat, including detached jobs', async (t) => {
  const f = await fixture(t, 'trusted');
  const config = f.ctx.config as Configuration;
  const { inputs } = createRuntimeServices(
    f.store,
    config,
    f.root,
    () => assert.fail('manual host commands cannot use the reviewer'),
    async () => new FileScope([f.root]),
  );
  config.save({ ...config.get(), hostCommandPolicy: 'manual' });
  let prompts = 0;
  f.ctx.inputs = {
    request: async (...args) => {
      const pending = inputs.request(...args);
      const q = f.store.pendingInputs()[0];
      assert.equal(q.payload.forceManual, true);
      assert.equal(q.payload.policy.hostCommandPolicy, 'manual');
      assert.equal(canRememberApproval(q.payload), false);
      assert.equal(f.launches(), prompts);
      prompts++;
      inputs.answer(q.id, 'approved once', true);
      return pending;
    },
  };
  await f.invoke(false, 'echo fixture');
  await f.invoke(true, 'echo fixture');
  assert.equal(prompts, 2);
  assert.equal(f.launches(), 2);
});
