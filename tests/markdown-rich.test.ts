import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import Markdown from 'react-markdown';
import { renderToStaticMarkup } from 'react-dom/server';
import { richMarkdown, localMediaKind, previewDocument } from '../src/markdown-rich.js';
import { linkedMedia, mediaTimeline } from '../src/media-timeline.js';
const render = (s: string) =>
  renderToStaticMarkup(
    React.createElement(Markdown, { remarkPlugins: [richMarkdown], children: s }),
  );
test('CJK punctuation bold compatibility preserves escapes, code and unfinished streaming text', () => {
  assert.match(
    render('**工具收在闸门上，归看闸的管。**贺叔对外说。'),
    /<strong>工具收在闸门上，归看闸的管。<\/strong>/,
  );
  assert.match(render('**那年雨季前第十七天，信到了。**四个人来了。'), /<strong>/);
  assert.doesNotMatch(render('\\*\\*中文\\*\\*'), /<strong>/);
  assert.doesNotMatch(render('`**中文。**接续`'), /<strong>/);
  assert.doesNotMatch(render('~~~txt\n**中文。**接续\n~~~'), /<strong>/);
  assert.doesNotMatch(render('**未完成'), /<strong>/);
  assert.match(render('**English**'), /<strong>English<\/strong>/);
});
test('speaker quotes use explicit stable labels without inferring speaker identity', () => {
  const a = render('> [speaker: Analyst]\n> A claim.');
  assert.match(a, /data-speaker="Analyst"/);
  assert.match(a, /speaker-color-/);
  assert.doesNotMatch(render('> Ordinary quotation'), /speaker-color-/);
  assert.doesNotMatch(a, /\[speaker:/);
  assert.match(render('> [角色: 贺叔]\n> 台词'), /data-speaker="贺叔"/);
  assert.doesNotMatch(render('<script>alert(1)</script>'), /<script>/);
});
test('media classification does not auto-embed remote URLs and preview denies host access', () => {
  assert.equal(localMediaKind('https://example.com/x.mp4'), null);
  assert.equal(localMediaKind('/api/conversations/a/media/x.mp4'), 'video');
  assert.equal(localMediaKind('/api/conversations/a/media/x.mp3'), 'audio');
  const html = previewDocument('<button>Simulate</button>');
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /form-action 'none'/);
});
test('only resolve media links backed by matching receipts, excluding unrelated and remote links', () => {
  const events: any[] = [
    {
      type: 'user.message',
      data: {
        attachments: [
          { id: 'a', name: 'still.png', mime: 'image/png' },
          { id: 'b', name: 'text.md', mime: 'text/markdown' },
        ],
      },
    },
    {
      type: 'media.updated',
      conversationId: 'chat',
      data: { job: { id: 'job', outputs: [{ id: '0', name: 'clip.webm', mime: 'video/webm' }] } },
    },
  ];
  assert.equal(
    linkedMedia('/api/attachments/a?preview=1', events)?.src,
    '/api/attachments/a?inline=1',
  );
  assert.equal(linkedMedia('/api/conversations/chat/media/job/files/0', events)?.kind, 'video');
  for (const href of [
    '/api/attachments/b',
    '/api/attachments/missing',
    'https://example.com/api/attachments/a',
    '/api/conversations/other/media/job/files/0',
    '/api/attachments/a/../b',
  ]) {
    assert.equal(linkedMedia(href, events), undefined);
  }
});
test('media updates retain original position even after a later user turn', () => {
  const events: any[] = [
    { id: 1, type: 'media.updated', data: { job: { id: 'm', status: 'running' } } },
    { id: 2, type: 'user.message', data: { text: 'next' } },
    { id: 3, type: 'media.updated', data: { job: { id: 'm', status: 'completed' } } },
  ];
  const timeline = mediaTimeline(events);
  assert.equal(timeline.get(1)?.status, 'completed');
  assert.equal(timeline.has(3), false);
});

test('preview sizing bridge is separate from optional result submission and keeps CSP', () => {
  const html = previewDocument('<div>Content</div>', undefined, 'layout-token');
  assert.match(html, /amadeus.preview.size/);
  assert.match(html, /ResizeObserver/);
  assert.doesNotMatch(html, /submitResult/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(
    previewDocument('text', undefined, 'invalid<script>'),
    /amadeus.preview.size/,
  );
});
