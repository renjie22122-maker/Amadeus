import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage } from '../shared/types.js';
import {
  chatHistory,
  recipientText,
  preparedReply,
} from '../server/services/chat-delivery-text.js';
import { chatPlainText } from '../server/services/chat-format.js';

test('old dispatch notes and private control markers stay out of recipient text', () => {
  for (const text of [
    '回复已排好，等发送结果',
    '关于《示例》“章节名称”的回复已经排好，等发送结果',
    '已把说明排好，共 7 条，等发送结果',
    '两句话已经排好，等发送结果',
    '回复已经排好了，就等发送结果了。',
    '**回复已排好**，正在等待平台发送回执！',
    '回复已加入发送队列。',
    '消息已入队',
    'Reply queued. Waiting for delivery.',
    'Response has been queued for delivery.',
    preparedReply,
    '[NO_REPLY]',
  ])
    assert.equal(recipientText(chatPlainText(text)), '', text);
  assert.equal(recipientText('回复已排好，等发送结果\n\n晚上好！\n[CHAT_PREPARED]'), '晚上好！');
  for (const text of [
    '他说的是“回复已排好，等发送结果”。',
    '回复已排好，等发送结果？',
    '我要怎么删除排队的消息？',
    '等待发送结果时需要检查网络连接。',
    '关于这个话题的回复已经排好，等发送结果时出了什么问题？',
    '还在等快递。',
    'Waiting for delivery.',
    'Reply queued? Is that a bug?',
    '这是一段代码\n[NO_REPLY]\n表示沉默。',
    '发送失败，请重试。',
  ])
    assert.equal(recipientText(text), text);
});

test('only previous chat preparation receipts are compacted, without rewriting source data or call pairs', () => {
  const note = '回复已经排好了，等发送结果';
  const result = JSON.stringify({
    prepared: true,
    note: 'Prepared is not delivered.',
    delivery: 'queued-after-run-completes',
  });
  const source: ModelMessage[] = [
    { role: 'user', content: 'old chat', contextKind: 'chat-snapshot' },
    { role: 'user', content: note },
    {
      role: 'assistant',
      content: '',
      calls: [
        { id: 'p', name: 'prepare_chat_reply', arguments: { messages: ['actual reply'] } },
        { id: 'k', name: 'lookup', arguments: {} },
      ],
    },
    { role: 'tool', callId: 'k', content: result },
    { role: 'tool', callId: 'p', content: result },
    { role: 'user', content: 'task', contextKind: 'task-snapshot' },
    { role: 'assistant', content: note, reasoning: 'private', native: [note] },
    { role: 'user', content: 'new question' },
    { role: 'assistant', content: 'ordinary answer' },
    { role: 'assistant', content: preparedReply },
    {
      role: 'assistant',
      content: '',
      calls: [{ id: 'err', name: 'prepare_chat_reply', arguments: {} }],
    },
    { role: 'tool', callId: 'err', content: 'tool error' },
  ];
  const before = structuredClone(source);
  const history = chatHistory(source);
  assert.deepEqual(history, [
    source[1],
    source[2],
    source[3],
    { role: 'tool', callId: 'p', content: '{"prepared":true}' },
    source[5],
    source[7],
    source[8],
    source[10],
    source[11],
  ]);
  assert.deepEqual(chatHistory(history), history);
  assert.deepEqual(source, before);
});

test('a prepared reply hides a local final in any language but metadata-only turns retain their answers', () => {
  const transcript = (finalTextWillBeSent: boolean): ModelMessage[] => [
    {
      role: 'assistant',
      content: '',
      calls: [{ id: 'c', name: 'prepare_chat_reply', arguments: {} }],
    },
    { role: 'tool', callId: 'c', content: JSON.stringify({ prepared: true, finalTextWillBeSent }) },
    { role: 'user', contextKind: 'task-snapshot', content: 'host snapshot' },
    { role: 'assistant', content: 'unrelated text' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hey' },
  ];
  assert.deepEqual(
    chatHistory(transcript(false))
      .filter((m) => m.role === 'assistant' && !m.calls)
      .map((m) => m.content),
    ['hey'],
  );
  assert.deepEqual(
    chatHistory(transcript(true))
      .filter((m) => m.role === 'assistant' && !m.calls)
      .map((m) => m.content),
    ['unrelated text', 'hey'],
  );
});
