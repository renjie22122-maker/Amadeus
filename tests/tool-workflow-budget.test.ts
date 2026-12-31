import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { tools } from '../server/tools/registry.js';
import { ToolExecutor } from '../server/core/tool-executor.js';
import { Store } from '../server/storage/store.js';
import { FileScope } from '../server/services/paths.js';
import { Configuration, profileSchema } from '../server/services/settings.js';
import { restrictionKeys } from '../server/services/deferred-followup.js';
import { textUnits } from '../server/core/context-budget.js';
import { toolDefinitionBudget } from '../server/tools/discovery.js';

function fixture(t: TestContext, window = 65536) {
  const dir = mkdtempSync(join(tmpdir(), 'tool-budget-'));
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = new Configuration(join(dir, 'settings.json'));
  const profile = profileSchema.parse({
    id: 'local',
    name: 'local',
    model: 'fixture',
    baseUrl: 'http://127.0.0.1:19999/v1',
    transport: 'openai-chat',
    contextWindow: window,
    maxOutputTokens: 1024,
    vision: true,
  });
  config.save({
    ...config.get(),
    profiles: [profile],
    defaultProfileId: profile.id,
    commandBackend: 'docker',
    dockerImage: 'fixture-not-installed:local',
  });
  const conversation: any = {
    id: 'c',
    permission: 'trusted',
    teamStrategy: 'off',
    projectId: 'p',
    profileId: 'local',
  };
  const run: any = {
    id: 'r',
    conversationId: 'c',
    depth: 0,
    checkpoints: [],
    profileId: 'local',
    status: 'running',
  };
  store.put('run', run);
  store.put('conversation', conversation);
  const ctx: any = {
    run,
    store,
    config,
    conversation,
    signal: new AbortController().signal,
    files: new FileScope([dir]),
  };
  const registry = tools(),
    executor = new ToolExecutor(store, registry, dir);
  const workflow = async (steps: any[]) =>
    JSON.parse(
      (
        await executor.batch(
          run,
          [{ id: 'flow', name: 'tool_workflow', arguments: { steps } }],
          ctx,
        )
      )[0],
    );
  return { dir, store, config, run, conversation, ctx, registry, executor, workflow };
}
test('skipped commands are refused before any backend preflight or working directory access', async (t) => {
  const f = fixture(t);
  const command = 'echo test';
  f.store.put('deferred-followup', {
    id: 'r',
    sourceRunId: 'old',
    conversationId: 'c',
    skipped: restrictionKeys('approval', { command, cwd: f.dir, backend: 'docker' }),
    review: [],
  });
  let attempts = 0;
  f.ctx.files.resolve = async () => {
    attempts++;
    throw Error('preflight ran');
  };
  await assert.rejects(f.registry.invoke('run_command', { command, reason: 'fixture' }, f.ctx), {
    code: 'APPROVAL_DENIED',
  });
  assert.equal(attempts, 0);
  assert.equal(f.run.executionBlock, undefined);
});

for (const size of [30000, 990000])
  test('workflow uses entire ' + size + ' byte JSON despite bounded model previews', async (t) => {
    const f = fixture(t);
    const source = JSON.stringify({
      padding: 'x'.repeat(size),
      follow: { path: 'tail.txt', go: true },
    });
    writeFileSync(join(f.dir, 'manifest.json'), source);
    writeFileSync(join(f.dir, 'tail.txt'), 'read-ok');
    const result = await f.workflow([
      { name: 'read_json', arguments: { path: 'manifest.json' } },
      {
        name: 'read_file',
        when: { $ref: '0.data.follow.go' },
        arguments: { path: { $ref: '0.data.follow.path' } },
      },
    ]);
    assert.match(result.results[1].content, /read-ok/);
    assert.ok(result.results[0].spillId);
    assert.ok(JSON.stringify(result).length < 5000);
    const spill = f.store.get<any>('spill', result.results[0].spillId);
    assert.equal(spill.conversationId, f.run.conversationId);
    assert.equal(spill.text, source);
    const read = () =>
      f.registry.invoke('read_spill', { id: spill.id, offset: source.length - 15 }, f.ctx);
    assert.equal((await read()).content, source.slice(-15));
    f.store.put('conversation', { ...f.conversation, permission: 'read-only' });
    await assert.rejects(read(), { code: 'SPILL_SCOPE' });
  });

test('a live scope change stops the workflow before data can be forwarded', async (t) => {
  const f = fixture(t);
  const source = JSON.stringify({ data: 'x'.repeat(30000) });
  f.ctx.files.read = async () => {
    f.store.put('conversation', { ...f.conversation, permission: 'read-only' });
    return source;
  };
  const result = await f.workflow([
    { name: 'read_json', arguments: { path: 'manifest.json' } },
    {
      name: 'write_file',
      arguments: { path: 'not-started.txt', content: { $ref: '0.data.data' } },
    },
  ]);
  assert.match(result.error, /access changed/i);
  assert.equal(result.completedCalls, 1);
  assert.equal(existsSync(join(f.dir, 'not-started.txt')), false);
});

test('a large workflow returns parseable receipts even when the combined previews spill', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, 'manifest.json'), JSON.stringify({ data: 'x'.repeat(3200) }));
  const result = await f.workflow([
    { name: 'read_json', forEach: [1, 2, 3, 4, 5, 6], arguments: { path: 'manifest.json' } },
  ]);
  assert.equal(result.truncated, true);
  assert.equal(result.results[0].data.length, 6);
  assert.ok(
    result.results[0].data.every((r: any) => !!r.eventId && r.outcome.status === 'succeeded'),
  );
  assert.ok(f.store.get<any>('spill', result.spillId).text.length > 24000);
});

test('workflow exceeding aggregate data limit stops without starting later writes', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, 'manifest.json'), JSON.stringify({ data: 'x'.repeat(820000) }));
  const result = await f.workflow([
    { name: 'read_json', forEach: [1, 2, 3, 4, 5], arguments: { path: 'manifest.json' } },
    { name: 'write_file', arguments: { path: 'not-started.txt', content: 'bad' } },
  ]);
  assert.equal(f.executor.takeOutcomes('r')?.[0].code, 'WORKFLOW_DATA_LIMIT');
  assert.equal(result.failedStep, 0);
  assert.equal(result.members.length, 5);
  assert.equal(result.notStarted, 1);
  assert.equal(existsSync(join(f.dir, 'not-started.txt')), false);
});

test('workflow image receipts report actual parent positions and omitted pixels', async (t) => {
  const f = fixture(t);
  const names = Array.from({ length: 6 }, (_, i) => i + '.png');
  for (const [i, name] of names.entries()) {
    await sharp({
      create: { width: 2, height: 2, channels: 3, background: { r: i * 40, g: 0, b: 0 } },
    })
      .png()
      .toFile(join(f.dir, name));
  }
  const result = await f.workflow([
    { name: 'read_image', forEach: names, arguments: { path: { $ref: 'item' } } },
  ]);
  const rows = result.results[0].data;
  assert.deepEqual(
    rows.map((row: any) => row.imageDelivery.indices),
    [[0], [1], [2], [3], [], []],
  );
  assert.equal(f.run.checkpoints.at(-1).images.length, 4);
  for (const row of rows.slice(4)) {
    assert.equal(row.imageDelivery.omitted, 1);
    assert.equal(row.imageDelivery.reason, 'WORKFLOW_IMAGE_LIMIT');
    assert.doesNotMatch(row.content, /Image pixels attached/);
  }
});

test('browsing and activation use separate states and bounded schemas on small profiles', async (t) => {
  const { registry, ctx, store, run } = fixture(t, 8192);
  const previous = registry.modelSpecs(ctx);
  const search = async (args: any) =>
    JSON.parse((await registry.invoke('search_tools', args, ctx)).content);
  for (let offset = 0; offset < 120; offset += 12)
    assert.equal((await search({ offset, limit: 12 })).mode, 'browse');
  const name = 'materialize_skill_file';
  await search({ query: name, activate: false });
  assert.equal(store.maybe('tool-selection', run.id), undefined);
  assert.deepEqual(registry.modelSpecs(ctx), previous);
  const result = await search({ query: name, limit: 1 });
  assert.equal(result.results[0].name, name);
  assert.equal(result.results[0].loaded, true);
  assert.equal(result.permissionsGranted, false);
  assert.equal(result.results[0].parameters, undefined);
  for (const spec of registry.specs(ctx).slice(0, 24)) await search({ query: spec.name, limit: 1 });
  assert.equal(store.get<any>('tool-selection', run.id).names.length, 18);
  const tools = registry.modelSpecs(ctx);
  assert.ok(tools.some((t) => t.name === 'search_tools'));
  assert.ok(textUnits(JSON.stringify(tools)) <= toolDefinitionBudget(ctx));
});

test('long local and API contexts bound schema costs and prioritize recovery over stale requests', async (t) => {
  const { registry, ctx, config, run } = fixture(t, 1048576);
  await registry.invoke('search_tools', { query: 'run_command' }, ctx);
  const local = config.get();
  const profile = local.profiles[0];
  for (const [baseUrl, budget] of [
    [profile.baseUrl, 8192],
    ['https://fixture.example.com/v1', 14336],
  ] as const) {
    config.save({ ...local, profiles: [{ ...profile, baseUrl }] });
    run.recoveryOnly = false;
    const normal = registry.modelSpecs(ctx);
    assert.equal(toolDefinitionBudget(ctx), budget);
    assert.ok(textUnits(JSON.stringify(normal)) <= budget);
    assert.ok(normal.some((t) => t.name === 'run_command'));
    run.recoveryOnly = true;
    const active = registry.modelSpecs(ctx).map((t) => t.name);
    assert.ok(active.includes('inspect_operations') && active.includes('resolve_effect'));
    assert.ok(!active.includes('run_command'));
  }
});
