import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskBoardPanel } from '../src/components/TaskBoardPanel.js';
import { TaskProgress } from '../src/components/TaskProgress.js';
import {
  automaticallyVerified,
  complete,
  nextTask,
  reviewLabel,
  verification,
} from '../src/task-board-view.js';
import type { ConversationDetail, TaskBoardView } from '../src/types.js';

type Task = TaskBoardView['tasks'][number];
const task: Task = {
  id: 'report',
  title: 'Report',
  status: 'done',
  owner: null,
  acceptance: 'Both sources covered',
  evidence: [],
  note: '',
  dependsOn: [],
};

test('a model suggestion or a matching artifact cannot replace an outstanding acceptance check', () => {
  const review: NonNullable<Task['autoReview']> = {
    state: 'verified',
    checkedAt: 123,
    model: { verdict: 'supported', reason: 'Looks complete' },
  };
  assert.ok(automaticallyVerified({ ...task, autoReview: review }));
  const dependent = {
    ...task,
    id: 'publish',
    status: 'pending',
    dependsOn: ['report'],
    priority: 9,
  };
  for (const gap of [
    'independent-required',
    'semantic-required',
    'semantic-rejected',
    'dependency',
  ]) {
    const pending = { ...task, autoReview: review, gap };
    assert.equal(complete(pending), false);
    assert.equal(automaticallyVerified(pending), false);
    assert.equal(nextTask([dependent, pending])?.id, 'report');
    assert.doesNotMatch(reviewLabel(pending, true), /通过/);
    assert.doesNotMatch(verification(pending, false), /Automatically verified/);
  }
  for (const state of [
    'missing',
    'changed',
    'candidate',
    'review-required',
    'unavailable',
  ] as const) {
    const pending = { ...task, autoReview: { ...review, state } };
    assert.equal(complete(pending), false);
    assert.ok(reviewLabel(pending, true));
    assert.ok(reviewLabel(pending, false));
  }
});

test('the panel separates later references, evidence and model advice in both languages', () => {
  const board: TaskBoardView = {
    id: 'turn',
    revision: 1,
    modelReviewState: 'limited',
    modelReviewEnabled: false,
    tasks: [
      {
        ...task,
        gap: 'independent-required',
        autoReview: {
          state: 'candidate',
          checkedAt: 123,
          references: [22],
          evidence: [81],
          model: { verdict: 'gap', reason: '<source> missing' },
        },
      },
    ],
  };
  const detail = {
    taskBoard: board,
    conversation: { id: 'chat' },
    events: [],
    inputs: [],
    unknownEffects: [],
    runs: [{ id: 'turn', conversationId: 'chat', status: 'interrupted' }],
  } as unknown as ConversationDetail;
  const panel = (language: string) =>
    renderToStaticMarkup(createElement(TaskBoardPanel, { detail, language }));
  const zh = panel('zh'),
    en = panel('en');
  assert.match(zh, /待独立复核/);
  assert.match(zh, /模型发现缺口/);
  assert.match(zh, /后续提及（仅线索） · 22/);
  assert.match(zh, /核对证据事件 · 81/);
  assert.match(zh, /频率或预算上限/);
  assert.doesNotMatch(zh, /自动核验通过|<source>/);
  assert.match(en, /Independent review needed/);
  assert.match(en, /Model found a gap/);
  assert.match(en, /Charges may apply/);
  assert.match(en, /&lt;source&gt; missing/);
  const progress = renderToStaticMarkup(
    createElement(TaskProgress, { detail, zh: true, onInspect: () => {} }),
  );
  assert.match(progress, /待复核 1/);
  assert.match(progress, /已完成 0/);
  board.modelReviewEnabled = undefined;
  assert.doesNotMatch(panel('zh'), /type="checkbox"/);
});
