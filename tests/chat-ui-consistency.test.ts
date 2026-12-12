import test from 'node:test';
import assert from 'node:assert/strict';
import { createSubmission, draftKey } from '../src/message-submission';
import { appendDelta } from '../src/stream-merge';
import { createRefreshQueue } from '../src/refresh-queue';

test('resume neither consumes draft text nor includes pending attachments', () => {
  const files = [{ id: 'sent', messageEventId: 123 }, { id: 'unsent' }];
  const normal = createSubmission('draft', files, true)!;
  const resume = createSubmission('draft', files, true, 'Continue task')!;
  assert.equal(resume.origin, 'resume');
  assert.equal(resume.text, 'Continue task');
  assert.deepEqual(resume.attachmentIds, []);
  assert.equal(normal.origin, 'user');
  assert.equal(normal.text, 'draft');
  assert.deepEqual(normal.attachmentIds, ['unsent']);
  assert.notEqual(normal.clientMessageId, resume.clientMessageId);
  assert.match(normal.clientMessageId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(createSubmission('', files, true)?.attachmentIds, ['unsent']);
  assert.equal(createSubmission('', [], false), null);
  assert.notEqual(draftKey('a'), draftKey('b'));
});

test('stream uses UTF-16 offsets across duplicate and overlapping snapshots', () => {
  assert.equal(appendDelta('中😊', { offset: 0, text: '中😊' }), '中😊');
  assert.equal(appendDelta('中😊', { offset: 1, text: '😊abc' }), '中😊abc');
  assert.equal(appendDelta('中😊', { offset: 3, text: '!' }), '中😊!');
  assert.equal(appendDelta('abc', { offset: 6, text: 'late' }), null);
  assert.equal(appendDelta('abc', { offset: 1, text: 'zzz' }), null);
  assert.equal(appendDelta('abc', { offset: -1, text: 'invalid' }), null);
  assert.equal(appendDelta('abc', { text: 'legacy' }), 'abclegacy');
});

test('state snapshots are ordered and a change during a read queues one more read', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const refresh = createRefreshQueue(async (view: string) => {
    seen.push(view);
    if (seen.length === 1) await gate;
    return seen.length;
  });
  const initial = refresh('shell');
  assert.equal(refresh('shell'), initial);
  await Promise.resolve();
  const full = refresh('full');
  const trailing = refresh('shell');
  assert.equal(refresh('shell'), trailing);
  assert.deepEqual(seen, ['shell']);
  release();
  assert.deepEqual(await Promise.all([initial, full, trailing]), [1, 2, 3]);
  assert.deepEqual(seen, ['shell', 'full', 'shell']);
});

test('an interrupted refresh does not prevent future reads', async () => {
  let calls = 0;
  const refresh = createRefreshQueue(async () => {
    if (!calls++) throw new Error('offline');
    return 'connected';
  });
  await assert.rejects(refresh('shell'), /offline/);
  assert.equal(await refresh('shell'), 'connected');
});
