import test from 'node:test';
import assert from 'node:assert/strict';
import { inferredOutputLimit, matchModel } from '../shared/model-metadata.js';
import { profileSchema } from '../server/services/settings.js';
import { discoverModels } from '../server/providers/registry.js';
const p = profileSchema.parse({
  id: 'x',
  name: 'x',
  transport: 'openai-chat',
  baseUrl: 'https://api.deepseek.com',
  model: 'x',
  reasoning: 'medium',
});
test('discovery matches capacity, output ceiling, vision and supported reasoning', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'flash',
              context_window: 1048576,
              max_output_tokens: 393216,
              input_modalities: ['text', 'image'],
              effort: { supported_levels: ['low', 'high', 'max'] },
            },
          ],
        }),
      ),
  );
  const [m] = await discoverModels(p),
    result = matchModel(p, m);
  assert.equal(result.contextWindow, 1048576);
  assert.equal(result.maxOutputTokens, 131072);
  assert.equal(result.outputLimit, 393216);
  assert.equal(result.vision, true);
  assert.equal(result.reasoning, 'auto');
  assert.deepEqual(result.efforts, ['auto', 'none', 'low', 'high', 'max']);
  assert.equal(result.reasoningFormat, 'deepseek');
});
test('profile defaults only apply to recognized models on the correct endpoints', () => {
  for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
    assert.equal(
      inferredOutputLimit({ ...p, model, baseUrl: 'https://api.deepseek.com/v1' }),
      393216,
    );
    assert.equal(
      inferredOutputLimit({ ...p, model, baseUrl: 'https://api.deepseek.com.example' }),
      undefined,
    );
  }
  assert.equal(inferredOutputLimit({ ...p, model: 'deepseek-v4-flash' }), undefined);
  const local = { ...p, model: 'Qwen4-35B-A3B-1M', baseUrl: 'http://localhost:18084/v1' };
  assert.equal(inferredOutputLimit(local), 65536);
  assert.equal(inferredOutputLimit({ ...local, transport: 'anthropic' }), undefined);
  assert.equal(inferredOutputLimit({ ...local, baseUrl: 'https://proxy.invalid' }), undefined);
  assert.equal(inferredOutputLimit({ ...local, model: 'other' }), undefined);
  assert.equal(inferredOutputLimit({ ...local, baseUrl: 'http://' }), undefined);
});
test('rediscovery respects manual output limits and switching models clears stale limits', () => {
  const manual = {
    ...p,
    outputStrategy: 'custom' as const,
    maxOutputTokens: 3100,
    outputLimit: 7000,
  };
  const metadata = { id: p.model, maxOutputTokens: 2048, efforts: ['high'] };
  const same = matchModel(manual, metadata);
  assert.equal(same.outputLimit, 7000);
  assert.equal(same.maxOutputTokens, 3100);
  assert.equal(matchModel(same, { id: p.model }).outputLimit, 7000);
  const next = matchModel(same, { ...metadata, id: 'other' });
  assert.equal(next.outputLimit, 2048);
  assert.equal(next.outputStrategy, 'custom');
  assert.equal(next.maxOutputTokens, 3100);
  assert.equal(matchModel(next, { id: 'unknown' }).outputLimit, undefined);
});
test('discovery keeps output limits independent from context and ignores invalid declarations', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      models: [
        { name: 'models/gemini', inputTokenLimit: 65536, outputTokenLimit: 4096 },
        { id: 'chat', max_completion_tokens: '8192' },
        { id: 'gateway', max_output_tokens: -1, top_provider: { max_completion_tokens: 32768 } },
        { id: 'short', max_output_tokens: 128 },
        { id: 'unknown', context_window: 131072, max_tokens: 65536, max_output_tokens: 0 },
        { id: 'invalid', outputTokenLimit: 10_000_001, max_completion_tokens: 1.5 },
      ],
    }),
  );
  const list = await discoverModels(p);
  assert.equal(list[0].id, 'gemini');
  assert.deepEqual(
    list.map((item: any) => item.maxOutputTokens),
    [4096, 8192, 32768, 128, null, null],
  );
  const short = matchModel(p, list[3]);
  assert.equal(short.outputLimit, 128);
  assert.ok(profileSchema.safeParse(short).success);
});
test('missing metadata keeps manual capabilities; model ceiling clamps output', () => {
  const missing = matchModel(p, { id: 'unknown' });
  assert.equal(missing.contextWindow, p.contextWindow);
  assert.equal(missing.maxOutputTokens, p.maxOutputTokens);
  assert.equal(
    matchModel(p, { id: 'small', contextWindow: 16384, maxOutputTokens: 2048 }).maxOutputTokens,
    2048,
  );
});
