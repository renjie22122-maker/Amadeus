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

test('a previous verification count never claims completion of the current version', () => {
  const previous: TaskBoardView = {
    id: 'old',
    revision: 1,
    previousVerified: 1,
    tasks: [
      { ...task, gap: 'artifact-check' },
      { ...task, id: 'publish', status: 'pending', gap: 'unfinished', dependsOn: ['report'] },
    ],
  };
  const detail = {
    previousTaskBoards: [previous],
    conversation: { id: 'chat' },
    events: [],
    inputs: [],
    runs: [
      { id: 'old', conversationId: 'chat', status: 'interrupted' },
      { id: 'new', conversationId: 'chat', status: 'running' },
    ],
  } as unknown as ConversationDetail;
  for (const language of ['zh', 'en']) {
    const zh = language === 'zh';
    for (const html of [
      renderToStaticMarkup(createElement(TaskBoardPanel, { detail, language })),
      renderToStaticMarkup(createElement(TaskProgress, { detail, zh, onInspect: () => {} })),
    ]) {
      assert.match(
        html,
        zh
          ? /上次产物核验通过 1\/2 · 当前版本和依赖待复核/
          : /Last artifact check passed 1\/2 · Current version and dependencies need review/,
      );
      assert.doesNotMatch(html, /已完成 [01]\/2|[01]\/2 项已完成|[01]\/2 done|Done [01]\/2/);
    }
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
  board.modelReviewEnabled = true;
  assert.doesNotMatch(panel('zh'), /task-board-sharing-notice/);
  board.shareProjectChecks = false;
  assert.match(panel('zh'), /同一项目、使用相同模型且双方都开启共享/);
  assert.match(panel('en'), /Only redacted check receipts are shared/);
  board.modelReviewEnabled = false;
  assert.doesNotMatch(panel('zh'), /task-board-sharing-notice/);
  board.modelReviewEnabled = undefined;
  assert.doesNotMatch(panel('zh'), /type="checkbox"/);
  board.canRecheck = true;
  board.modelReviewEnabled = true;
  const manual = (language: string) =>
    renderToStaticMarkup(
      createElement(TaskBoardPanel, {
        detail,
        language,
        onRecheck: async () => assert.fail('Rendering must not invoke the reviewer'),
      }),
    );
  assert.doesNotMatch(manual('zh'), /补充核验一次/);
  board.canSupplement = true;
  assert.match(manual('zh'), /补充核验一次 · 可能计费/);
  assert.match(manual('zh'), /不占用自动复核额度/);
  assert.match(manual('en'), /separately billed check/);
  board.canSupplement = false;
  assert.doesNotMatch(manual('zh'), /补充核验一次/);
});

test('a new version counts only after the host rechecks it and all acceptance gates clear', () => {
  const verified: NonNullable<Task['autoReview']> = {
    state: 'verified',
    checkedAt: 123,
    matched: 0,
    total: 2,
    model: { verdict: 'supported', reason: 'Potentially reusable' },
    recheck: {
      state: 'passed',
      reason: 'The current inputs match the later receipt.',
      files: 2,
      bytes: 7_999_857,
      segmented: 1,
      receipts: [912],
      checkedPaths: ['@0/input.txt', '@0/<script>.html'],
    },
  };
  const board: TaskBoardView = {
    id: 'turn',
    revision: 2,
    tasks: [{ ...task, autoReview: verified }],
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
  assert.match(zh, /新版核验通过/);
  assert.match(zh, /自动计入完成进度/);
  assert.match(zh, /其中自动核验 1/);
  assert.match(zh, /核验回执 · 912/);
  assert.match(zh, /分段读取 1 个/);
  assert.match(zh, /&lt;script&gt;\.html/);
  assert.match(en, /Current version verified/);
  assert.match(en, /Read in chunks · 1/);
  assert.match(en, /Verification receipts · 912/);
  assert.doesNotMatch(zh, /匹配 0\/2|<script>/);
  assert.doesNotMatch(en, /Matched 0\/2/);
  for (const gap of [
    'dependency',
    'independent-required',
    'semantic-required',
    'semantic-rejected',
  ]) {
    board.tasks[0] = { ...task, gap, autoReview: verified };
    const waiting = panel('zh');
    assert.doesNotMatch(waiting, /新版核验通过|自动计入完成进度|其中自动核验/);
    assert.match(waiting, /尚未计入完成进度/);
    assert.match(waiting, /全部 1 项待复核/);
    assert.match(waiting, new RegExp(verification(board.tasks[0], true)));
    assert.equal(automaticallyVerified(board.tasks[0]), false);
  }
  for (const state of ['blocked', 'incomplete'] as const) {
    const autoReview = {
      ...verified,
      recheck: { ...verified.recheck!, state, reason: 'Missing check <report>' },
    };
    board.tasks[0] = { ...task, autoReview };
    assert.equal(complete(board.tasks[0]), false);
    assert.match(panel('zh'), /Missing check &lt;report&gt;/);
    assert.match(panel('zh'), state === 'blocked' ? /核验受阻/ : /证据不足/);
    assert.doesNotMatch(panel('zh'), /自动计入完成进度|新版核验通过/);
  }
  const large = { ...task, autoReview: { state: 'oversize' as const, checkedAt: 123 } };
  assert.match(reviewLabel(large, true), /读取上限/);
  assert.doesNotMatch(reviewLabel(large, false), /4 MB/);
});
