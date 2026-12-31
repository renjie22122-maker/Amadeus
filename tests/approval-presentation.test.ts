import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { approvalPresentation as view } from '../shared/approval-presentation.js';
import { approvalRisk } from '../shared/approval-risk.js';
import { InputCard } from '../src/components/Message.js';

const assessment = {
  risk: 'low',
  authorization: 'explicit',
  bounded: true,
  effectsKnown: true,
  sensitiveData: false,
  securityChange: false,
  reason: '只运行已核对的算术脚本。',
};
test('completed assessment replaces initial unknown label without changing enforcement', () => {
  const payload = { command: 'python check.py', autoReview: { assessment } };
  assert.equal(approvalRisk(payload).level, 'unknown');
  assert.equal(view(payload, true).label, '低风险');
  assert.equal(view(payload, true).detail, assessment.reason);
});
test('a manual follow-up has its own label and cannot conceal recursive removal', () => {
  const payload = { command: 'python inventory.py', forceManual: true, followupReview: true };
  assert.equal(view(payload, true).level, 'unknown');
  assert.equal(view(payload, true).label, '需重新确认');
  assert.equal(view(payload, false).label, 'Fresh review needed');
  assert.equal(approvalRisk(payload).automatic, false);
  assert.equal(
    view({ ...payload, command: 'python -c "shutil.rmtree(path)"' }, true).level,
    'high',
  );
});
test('manual host settings explain the prompt and preserve independent danger signals', () => {
  const payload = {
    command: 'python report.py',
    backend: 'approval-host',
    hostCommandPolicy: 'manual',
    forceManual: true,
  };
  assert.equal(view(payload, true).level, 'unknown');
  assert.match(view(payload, true).detail, /逐条确认/);
  assert.match(view(payload, false).detail, /remembered approvals/);
  assert.equal(view({ ...payload, command: 'git push' }, true).level, 'high');
  assert.equal(approvalRisk({ ...payload, command: 'cd' }).automatic, false);
  assert.equal(view({ ...payload, followupReview: true }, true).label, '需重新确认');
});
test('review failures distinguish capacity, provider and response from action danger', () => {
  for (const code of [
    'REVIEW_TIMEOUT',
    'REVIEW_CANCELLED',
    'REVIEW_PROVIDER_FAILED',
    'REVIEW_INVALID_RESPONSE',
    'REVIEW_PREPARATION_FAILED',
  ]) {
    const v = view({ command: 'python check.py', autoReview: { failureCode: code } }, true);
    assert.notEqual(v.label, '风险未明');
    assert.notEqual(v.level, 'high');
  }
  assert.match(
    view({ autoReview: { failureCode: 'REVIEW_TIMEOUT', failurePhase: 'queue' } }, true).detail,
    /模型空位/,
  );
  assert.equal(
    view({ autoReview: { failureCode: 'REVIEW_TIMEOUT' } }, false).label,
    'Review timed out',
  );
});
test('broad process termination names missing ownership evidence', () => {
  const v = view({ autoReview: { failureCode: 'UNSCOPED_PROCESS_TERMINATION' } }, true);
  assert.equal(v.level, 'high');
  assert.match(v.detail, /属于本任务/);
});
test('missing authorization and incomplete sources are explicit', () => {
  const v = view(
    {
      autoReview: {
        assessment: {
          ...assessment,
          authorization: 'unknown',
          bounded: false,
          effectsKnown: false,
        },
        sourceEvidence: [
          { path: '@0/main.py', status: 'unavailable' },
          { path: '@0/test.py', status: 'read', truncated: true },
        ],
      },
    },
    true,
  );
  assert.equal(v.label, '需要确认授权');
  assert.equal(v.gaps.length, 5);
  assert.ok(v.gaps.some((s) => s.includes('@0/main.py')));
});
test('model cannot downgrade destructive command or erase mandatory human confirmation', () => {
  assert.equal(view({ command: 'git push', autoReview: { assessment } }, true).level, 'high');
  assert.equal(view({ forceHuman: true, autoReview: { assessment } }, true).label, '需要人工确认');
  assert.equal(
    view({ autoReview: { assessment: { ...assessment, risk: 'critical' } } }, true).level,
    'high',
  );
});
test('manual and legacy requests get concrete prompts rather than invented findings', () => {
  assert.equal(
    view({ command: 'python task.py', risk: { level: 'unknown' } }, true).label,
    '命令影响待核对',
  );
  assert.equal(view({ path: 'README.md' }, true).label, '核对文件改动');
  assert.equal(view({}, false).label, 'Review operation');
});

function renderReview(autoReview: object, zh: boolean, status = 'deferred') {
  return renderToStaticMarkup(
    createElement(InputCard, {
      input: {
        id: 'review',
        kind: 'approval',
        status,
        payload: { command: 'python check.py', autoReview, clarification: 'Old clarification' },
      },
      zh,
      t: (key: string) => key,
    }),
  );
}

test('cards distinguish messages included during preparation from automatic rechecks', () => {
  const current = {
    assessment,
    decision: 'allow',
    messageUpdates: 1,
    usage: { input: 30, output: 15 },
  };
  const prepared = renderReview(current, true, 'answered');
  assert.match(prepared, /审核已纳入 1 条新消息/);
  assert.doesNotMatch(prepared, /自动复核/);
  assert.match(prepared, /低风险/);
  assert.match(prepared, /只运行已核对的算术脚本/);
  const refreshed = { ...current, refreshCount: 2, humanMessages: [{ text: 'PRIVATE_MESSAGE' }] };
  const html = renderReview(refreshed, false, 'answered');
  assert.match(html, /1 new message included in this review · 2 automatic rechecks · 45 tokens/);
  assert.doesNotMatch(html, /PRIVATE_MESSAGE|<button/);
  assert.match(renderReview(refreshed, true, 'answered'), /自动复核 2 轮/);
  assert.doesNotMatch(renderReview({ assessment }, true, 'answered'), /新消息|自动复核/);
});

test('superseded reviews hide stale approval details but preserve deterministic warnings', () => {
  for (const [failureCode, cn, en] of [
    ['REVIEW_MESSAGES_CHANGED', '新消息待核对', 'New messages need review'],
    ['REVIEW_AUTHORITY_CHANGED', '审核依据已变化', 'Review context changed'],
    ['REVIEW_USER_STOP', '已按要求停止审批', 'Review stopped at your request'],
  ]) {
    const review = { decision: 'ask', failureCode, assessment, reason: 'Stale decision' };
    const zh = renderReview(review, true);
    const english = renderReview(review, false);
    assert.ok(zh.includes(cn) && zh.includes('未获自动批准'));
    assert.ok(english.includes(en) && english.includes('no automatic approval'));
    assert.doesNotMatch(
      zh + english,
      /低风险|Low risk|Stale decision|只运行已核对|Old clarification|<button/,
    );
    assert.equal(view({ command: 'git push', autoReview: review }, true).level, 'high');
    assert.equal(view({ command: 'cd', autoReview: review }, true).level, 'unknown');
  }
  const legacy = renderReview(
    {
      assessment,
      decision: 'ask',
      reason:
        'Authorization context or action changed during review; review again with current evidence.',
    },
    true,
  );
  assert.match(legacy, /审核依据已变化/);
  assert.doesNotMatch(legacy, /低风险|只运行已核对|Authorization context/);
});
