import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { matchModel, qwen4Efforts } from '../shared/model-metadata.js';
import { automaticEffort } from '../server/core/task-reasoning.js';
import { chatPayload } from '../server/providers/openai-chat.js';
import { reasoningFields } from '../server/providers/protocol.js';
import { Configuration, profileSchema } from '../server/services/settings.js';

const preset = profileSchema.parse({
  id: 'local-qwen4-35b-a3b-1m',
  name: 'Local',
  transport: 'openai-chat',
  baseUrl: 'http://127.0.0.1:18084/v1',
  model: 'Qwen4-35B-A3B-1M',
});
const profile = profileSchema.parse({ ...preset, reasoningFormat: 'qwen4', reasoning: 'none' });

test('Qwen4 auto uses bounded task signals and keeps background work light', () => {
  for (const text of ['你好', '现在几点了？', '[Background group observation]', 'Thanks!', 'OK']) {
    assert.equal(automaticEffort(text), 'none');
  }
  assert.equal(automaticEffort('解释一下这段函数'), 'low');
  assert.equal(automaticEffort('看一下附件', true), 'low');
  assert.equal(
    automaticEffort('Debug the deadlock, implement a fix and verify with tests'),
    'high',
  );
  assert.equal(automaticEffort('比较两种设计，然后给出建议'), 'high');
  assert.equal(automaticEffort('请深入分析这个问题'), 'high');
  assert.equal(automaticEffort('x'.repeat(1000000)), 'low');
});

test('Qwen4 wire efforts override the server toggle and skip earlier reasoning when off', () => {
  assert.deepEqual(profile.efforts, ['auto', 'none', 'low', 'high', 'max']);
  for (const [reasoning, level] of [
    ['none', 'none'],
    ['auto', 'none'],
    ['low', 'low'],
    ['high', 'high'],
    ['max', 'xhigh'],
  ] as const) {
    const payload = chatPayload({
      profile: { ...profile, reasoning },
      messages: [
        {
          role: 'assistant',
          content: '',
          reasoning: 'prior',
          calls: [{ id: 't', name: 'read', arguments: {} }],
        },
        { role: 'tool', callId: 't', content: 'ok' },
      ],
      tools: [],
      signal: new AbortController().signal,
      onText: () => {},
    });
    const fields = payload as Record<string, any>;
    assert.deepEqual(fields.chat_template_kwargs, { enable_thinking: level !== 'none' });
    assert.equal(fields.reasoning_effort, level);
    assert.equal(payload.messages[0].reasoning_content, level === 'none' ? undefined : 'prior');
    assert.equal(payload.messages[0].tool_calls?.[0].id, 't');
    assert.equal(payload.messages[1].tool_call_id, 't');
  }
  assert.throws(() => reasoningFields({ ...profile, reasoning: 'medium', efforts: ['medium'] }));
  assert.equal(profileSchema.safeParse({ ...profile, reasoning: 'medium' }).success, false);
  assert.equal(
    profileSchema.safeParse({ ...profile, transport: 'openai-responses' }).success,
    false,
  );
  assert.deepEqual(
    reasoningFields({ ...preset, reasoningFormat: 'openai', efforts: ['max'], reasoning: 'max' }),
    { reasoning_effort: 'max' },
  );
  assert.deepEqual(
    reasoningFields({
      ...preset,
      reasoningFormat: 'deepseek',
      efforts: ['none'],
      reasoning: 'none',
    }),
    { thinking: { type: 'disabled' } },
  );
});

test('local Qwen4 discovery keeps the output allowance and never transfers template fields to unrelated models', () => {
  for (const mode of ['128K', '256K', '512K', '1M']) {
    const selected = matchModel(preset, {
      id: 'Qwen4-35B-A3B-' + mode,
      maxOutputTokens: 131072,
      efforts: ['medium', 'high', 'xhigh'],
    });
    assert.deepEqual(selected.efforts, qwen4Efforts);
    assert.equal(selected.reasoningFormat, 'qwen4');
    assert.equal(selected.reasoning, 'none');
    assert.equal(selected.maxOutputTokens, 8192);
  }
  const other = matchModel(profile, { id: 'different-model', reasoningFormat: 'qwen4' });
  assert.deepEqual(other.efforts, ['auto']);
  assert.equal(other.reasoningFormat, 'none');
  assert.deepEqual(reasoningFields(other), {});
  const remote = matchModel({ ...preset, baseUrl: 'https://example.com/v1' }, { id: preset.model });
  assert.equal(remote.reasoningFormat, 'none');
  assert.equal(
    matchModel({ ...profile, reasoning: 'low' }, { id: profile.model }).reasoning,
    'low',
  );
});

test('upgrade only untouched local launcher profiles without writing credentials or settings', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'qwen4-settings-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'settings.json');
  const data = JSON.stringify({
    defaultProfileId: 'custom',
    profiles: [
      preset,
      { ...preset, id: 'custom' },
      { ...profile, id: 'explicit', reasoning: 'auto' },
    ],
  });
  writeFileSync(file, data);
  const config = new Configuration(file);
  assert.equal(config.profile(preset.id).reasoning, 'none');
  assert.deepEqual(config.profile(preset.id).efforts, qwen4Efforts);
  assert.equal(config.profile().reasoningFormat, 'none');
  assert.equal(config.profile('explicit').reasoning, 'auto');
  assert.equal(readFileSync(file, 'utf8'), data);
});
