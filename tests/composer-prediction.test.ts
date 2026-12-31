import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { composerPredictionRoute } from '../server/http/composer-prediction.js';
import {
  familiarEnding,
  readPrediction,
  writingStyle,
} from '../server/services/composer-prediction.js';
import { PersonalAgent } from '../server/services/personal-agent.js';
import { sourceKey } from '../server/services/memory-lifecycle.js';
import { rememberPrefill } from '../server/services/local-inference.js';
import { Store } from '../server/storage/store.js';

function setup(t: TestContext) {
  const store = new Store(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    store.close();
  });
  const c = store.put('conversation', { id: 'c', profileId: 'p', projectId: null });
  const profile = {
    id: 'p',
    model: 'fixture',
    transport: 'openai-chat',
    baseUrl: 'https://model.test',
    efforts: ['none'],
    reasoning: 'high',
    maxOutputTokens: 3000,
  };
  const calls: any[] = [];
  const mock = {
    busy: false,
    output: '{"next":"那剩下的呢？"}',
    before: () => {},
    after: () => {},
    tools: false,
  };
  const runtime = {
    config: { profile: () => ({ ...profile }) },
    active: () => mock.busy,
    reviewBoard: async (id: string, req: any, validate: () => void) => {
      mock.before();
      validate();
      calls.push({ id, ...req });
      mock.after();
      return { message: { content: mock.output, calls: mock.tools ? [{}] : [] } };
    },
  };
  composerPredictionRoute(app, new PersonalAgent(store, runtime as any));
  let i = 0;
  function turn(text: string, answer = '第一部分已经核对', key = 'r', details = {}, run = {}) {
    store.put('run', {
      id: key,
      conversationId: c.id,
      createdAt: ++i,
      status: 'completed',
      profileId: 'p',
      ...run,
    });
    const event = store.event(c.id, key, 'user.message', {
      text,
      origin: 'user',
      clientMessageId: 'message-' + i,
      ...details,
    });
    store.event(c.id, key, 'assistant.message', { text: answer, final: true });
    return event;
  }
  async function predict(draft = '', extra: Record<string, unknown> = {}, status = 200) {
    const { baseUrl, model, transport } = profile;
    const res = await app.inject({
      url: '/api/composer/next-prompt',
      method: 'POST',
      payload: {
        conversationId: c.id,
        sourceRunId: 'r',
        sourceEventId: store.selectedEvents('c', ['assistant.message', 'user.message'], 1)[0]?.id,
        profileId: c.profileId,
        destination: { baseUrl, model, transport },
        draft,
        mode: draft ? 'completion' : 'followup',
        ...extra,
      },
    });
    assert.equal(res.statusCode, status);
    return res.json().suggestion;
  }
  return { store, c, profile, calls, mock, turn, predict };
}
test('a completed reply can suggest a short user follow-up, without tools or writing a message', async (t) => {
  const { store, turn, predict, calls } = setup(t);
  turn('帮我看看进度', '完成了前半段' + '甲'.repeat(1800) + '还没测后半段');
  const n = store.events('c').length;
  assert.equal(await predict(), '那剩下的呢？');
  assert.equal(store.events('c').length, n);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  assert.equal(calls[0].profile.reasoning, 'none');
  assert.equal(calls[0].profile.maxOutputTokens, 180);
  const input = JSON.parse(calls[0].messages[1].content);
  assert.equal(input.userRequest, '帮我看看进度');
  assert.ok(input.answerExcerpt.length <= 480 && input.answerExcerpt.endsWith('还没测后半段'));
  assert.equal(input.draft, undefined);
});
test('draft completion sees only style cues and the literal draft, never the assistant argument', async (t) => {
  const { turn, predict, calls, mock } = setup(t);
  turn('你再看看颜色什么的', '样本答案', 'one');
  turn('你再看看布局什么的', '旧答复与用户观点相反');
  const draft = '这个说法不对，我自己就试过';
  mock.output = '{"suffix":"，其实你理解错了"}';
  assert.equal(await predict(draft), '');
  const input = JSON.parse(calls[0].messages[1].content);
  assert.deepEqual(Object.keys(input).sort(), ['draft', 'style']);
  assert.equal(input.draft, draft);
  assert.ok(input.style.commonStarts.includes('你再看看'));
  assert.ok(input.style.commonEndings.includes('什么的'));
  assert.doesNotMatch(JSON.stringify(input), /颜色|布局|观点|样本/u);
  mock.output = '{"suffix":"，你再查一下依据"}';
  assert.equal(await predict(draft), '，你再查一下依据');
});
test('familiar endings use distinct human events, avoid ambiguous phrases and can stay local', async (t) => {
  const { turn, predict, calls } = setup(t);
  assert.equal(writingStyle(['你看看，你看看，你看看']), undefined);
  const style = writingStyle(['帮我看一下预算，你看着改吧', '帮我看一下布局，你看着改吧'])!;
  assert.equal(familiarEnding('你看着', { ...style, commonStarts: ['你看着办吧'] }), '');
  assert.equal(familiarEnding('还有，你看着', style), '改吧');
  turn('帮我看一下预算，你看着改吧', 'a', 'a');
  turn('帮我看一下布局，你看着改吧');
  assert.equal(await predict('间距也一样，你看着'), '改吧');
  assert.equal(calls.length, 0);
});
test('style sample isolation excludes automation, chat, forgotten, pending, pasted and private text', async (t) => {
  const { turn, predict, calls, store } = setup(t);
  const sample = '你帮我看看价格';
  turn(sample, '', 'schedule', {}, { scheduledTaskId: 's' });
  turn(sample, '', 'resume', { origin: 'resume' });
  turn(sample, '', 'chat');
  store.event('c', 'chat', 'chat.origin', { senderId: 'other' });
  turn(sample, '', 'attachment', { attachments: [{ name: 'note' }] });
  turn(sample, '', 'legacy', { clientMessageId: undefined });
  const pending = turn(sample, '', 'pending');
  store.put('user-inbox', { id: String(pending.id), state: 'pending' });
  const forgotten = turn(sample, '', 'forgotten');
  store.put('memory-source-forgotten', { id: sourceKey('user', 'c', forgotten.id) });
  turn(sample + '，验证码是 543210', '', 'private');
  turn(sample + '\n助手：可以', '', 'paste');
  store.event('different', 'r', 'user.message', { text: sample, clientMessageId: 'other' });
  turn('你帮我看看表格');
  await predict();
  assert.equal(JSON.parse(calls[0].messages[1].content).style, undefined);
});
test('skip stale, mixed-mode, sensitive and automated requests before any provider call', async (t) => {
  const { store, c, mock, turn, predict, calls } = setup(t);
  turn('还有几项');
  for (const draft of [
    '我的验证码为 543210',
    '/review',
    '写完了。',
    'A complete thought.',
    'mail to user@example.org',
    '示例\n下一行',
    '请用 C:\\Users\\example\\file',
    '给手机号13800000000',
  ]) {
    assert.equal(await predict(draft), '');
  }
  assert.equal(await predict('还没写完', { mode: 'followup' }), '');
  assert.equal(await predict('', { mode: 'completion' }), '');
  for (const change of [
    { sourceRunId: undefined },
    { sourceEventId: 1 },
    { sourceRunId: 'other' },
    { profileId: 'q' },
    { destination: undefined },
    { destination: { baseUrl: 'https://old.test', model: 'fixture', transport: 'openai-chat' } },
  ]) {
    assert.equal(await predict('', change), '');
  }
  mock.busy = true;
  assert.equal(await predict(), '');
  mock.busy = false;
  store.put('conversation', { ...c, remoteSharedKnowledge: true });
  await predict('', {}, 403);
  store.put('conversation', c);
  store.event('c', 'r', 'assistant.message', { text: 'part', final: false });
  assert.equal(await predict(), '');
  store.event('c', 'r', 'chat.origin', { senderId: 'other' });
  assert.equal(await predict('不要转发这段'), '');
  assert.equal(calls.length, 0);
});
test('recheck the destination in queue and the source again after inference', async (t) => {
  const { profile, mock, turn, predict, calls } = setup(t);
  turn('进度呢');
  mock.before = () => {
    profile.baseUrl = 'https://changed.test';
  };
  assert.equal(await predict(), '');
  assert.equal(calls.length, 0);
  mock.before = () => {};
  mock.tools = true;
  assert.equal(await predict(), '');
  mock.tools = false;
  mock.after = () => {
    turn('新的话题', '', 'new');
  };
  assert.equal(await predict(), '');
  assert.equal(calls.length, 2);
});
test('do not evict the local foreground model cache to predict a followup', async (t) => {
  const { store, profile, calls, turn, predict } = setup(t);
  turn('还有几项');
  profile.baseUrl = 'http://127.0.0.1:1234/v1';
  rememberPrefill(store, profile as any, {
    conversationId: 'c',
    route: 'local',
    at: Date.now(),
    input: 31000,
    cached: 29000,
  });
  assert.equal(await predict(), '');
  assert.equal(calls.length, 0);
});
test('refuse assistant voice, model chatter, echoes, actions and uncontrolled length in both languages', () => {
  const data = { draft: '这个结果不对，我刚试过' };
  for (const suffix of [
    '。我说的是另一种情况',
    '，我来解释一下',
    '，你理解错了',
    '好的，我会处理',
    '，请帮我删除文件',
    '\n另一行',
    '，有800种情况',
    '，其实你误会了',
    '很长'.repeat(12),
    data.draft,
  ]) {
    assert.equal(readPrediction('completion', data, JSON.stringify({ suffix })), '', suffix);
  }
  for (const suggestion of [
    '{}',
    'bad',
    '{"suffix":"next"}',
    '{"next":"a","more":true}',
    '{"next":"Actually, you misunderstood."}',
    '{"next":"Here is how."}',
    '{"next":"OK. Try this."}',
    '{"next":"I approve."}',
    '{"next":"keep checking"}',
  ]) {
    assert.equal(
      readPrediction('followup', { userRequest: 'keep checking' }, suggestion),
      '',
      suggestion,
    );
  }
  assert.equal(
    readPrediction('completion', { draft: 'Could you check' }, '{"suffix":" the last section?"}'),
    ' the last section?',
  );
});
