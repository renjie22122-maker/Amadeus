import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Runtime } from '../server/core/runtime.js';
import { NotStartedError } from '../server/foundation/errors.js';
import { Configuration } from '../server/services/settings.js';
import { Store } from '../server/storage/store.js';
import { reviewSourceStatus } from '../shared/approval-presentation.js';
import type { Run, Conversation, Settings } from '../shared/types.js';
import { Activity, InputCard } from '../src/components/Message.js';
import { SecurityControl } from '../src/components/SecurityControl.js';

test('unstarted background reviews preserve the job and evidence request for the next model step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-notice-'));
  const store = new Store(':memory:');
  const config = new Configuration(join(dir, 'fixture.json'));
  const runtime = new Runtime(store, config, dir);
  try {
    const run = {
      id: 'run',
      conversationId: 'chat',
      status: 'running',
      checkpoints: [],
    } as unknown as Run;
    store.put('run', run);
    for (const code of [
      'REVIEW_NEEDS_EVIDENCE',
      'REVIEW_SOURCE_CHANGED',
      'APPROVAL_DENIED',
      'REVIEW_DEFERRED',
    ]) {
      const signal = new AbortController().signal;
      const approvalId = 'approval-' + code;
      const message =
        code === 'APPROVAL_DENIED'
          ? 'User declined.'
          : 'Inspect @0/shots/build.py before proposing a change.';
      const original = runtime.background.start(
        run,
        'fixture-only',
        dir,
        1,
        config.get(),
        signal,
        undefined,
        {
          id: approvalId,
          authorize: async () => {
            throw new NotStartedError(code, message);
          },
        },
      );
      assert.equal(original.status, 'waiting_approval');
      const job = await runtime.background.wait('chat', original.id, signal, 1);
      assert.equal(job.errorCode, code);
      assert.equal(job.notStarted, true);
      assert.equal(job.status, code === 'APPROVAL_DENIED' ? 'denied' : 'failed');
      assert.equal(job.effectId, '');
      const notice = store.pendingRuntimeInbox(run.id).find((item) => item.id === original.id)!;
      assert.ok(notice);
      assert.ok(notice.content.includes('"jobId":"' + original.id + '"'));
      assert.ok(notice.content.includes('"approvalId":"' + approvalId + '"'));
      assert.ok(notice.content.includes('"notStarted":true'));
      assert.ok(notice.content.includes('"errorCode":"' + code + '"'));
      assert.ok(notice.content.includes(message));
      if (code === 'APPROVAL_DENIED') {
        assert.doesNotMatch(notice.content, /request a new review/);
        continue;
      }
      if (code === 'REVIEW_DEFERRED') {
        assert.match(notice.content, /Do not repeat the proposal/);
      } else {
        assert.match(notice.content, /independent read-only checks/);
        assert.match(notice.content, /Do not repeat the original command/);
      }
      assert.match(job.guidance || '', /No approval was granted/);
      const event = store.selectedEvents('chat', ['command.background']).at(-1)!;
      assert.equal(event.data.guidance, job.guidance);
      const label = renderToStaticMarkup(
        createElement(Activity, { events: [event], zh: true, t: (key) => key }),
      );
      assert.match(
        label,
        code === 'REVIEW_NEEDS_EVIDENCE'
          ? /未执行，需补充审核依据/
          : code === 'REVIEW_DEFERRED'
            ? /未执行，已暂缓待你核对/
            : /未执行，审核期间文件已变化/,
      );
      assert.ok(label.includes(original.id));
    }
    assert.equal(store.pendingRuntimeInbox(run.id).length, 4);
    assert.equal(store.pendingRuntimeInbox('other').length, 0);
    assert.equal(store.unknownEffects('chat').length, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM effects').get()?.n, 0);
    assert.equal(store.pendingInputs().length, 0);
  } finally {
    await runtime.shutdown();
    store.close();
  }
});

test('manual approval cards explain the source gap in both languages and retain user actions', () => {
  const reasons = ['missing', 'ambiguous', 'too-large', 'outside-scope', 'limit', 'unreadable'];
  const sourceEvidence = reasons.map((reasonCode) => ({
    path: '@0/<script>/build.py',
    status: 'unavailable',
    reasonCode,
  }));
  for (const zh of [true, false]) {
    const html = renderToStaticMarkup(
      createElement(InputCard, {
        input: {
          id: 'request',
          kind: 'approval',
          status: 'pending',
          payload: {
            backend: 'approval-host',
            command: 'python build.py',
            background: true,
            autoReview: { decision: 'ask', sourceEvidence },
          },
        },
        zh,
        t: (key: string) => key,
      }),
    );
    const labels = sourceEvidence.map((source) => reviewSourceStatus(source, zh));
    assert.equal(new Set(labels).size, reasons.length);
    for (const label of labels) assert.ok(html.includes(label));
    assert.match(html, zh ? /未找到文件/ : /File not found/);
    assert.match(html, zh ? /无法确定工作目录/ : /Working directory/);
    assert.match(html, zh ? /仅本次允许/ : /Allow once/);
    assert.match(html, zh ? /换一种方案/ : /Request alternative/);
    assert.match(html, zh ? /允许并记住此范围/ : /Allow and remember scope/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script>|unavailable/);
  }
  assert.equal(reviewSourceStatus({ status: 'unavailable' }, true), '未能读取');
  assert.equal(reviewSourceStatus({ status: 'read', truncated: true }, false), 'Partially read');
});

test('continuous review is visibly active only when explicitly enabled in auto mode', () => {
  function trigger(permission: Conversation['permission'], continuousReview?: boolean, zh = true) {
    return renderToStaticMarkup(
      createElement(SecurityControl, {
        conversation: { permission, continuousReview } as Conversation,
        settings: { commandBackend: 'approval-host' } as Settings,
        disabled: false,
        zh,
        onChange: () => {},
      }),
    );
  }
  assert.match(trigger('auto'), /权限与安全 · 帮我审批/);
  assert.match(trigger('auto', true), /权限与安全 · 持续值守/);
  assert.match(trigger('auto', true, false), /Access · Continuous review/);
  assert.doesNotMatch(trigger('auto', false), /持续值守/);
  for (const mode of ['ask', 'read-only', 'trusted'] as const)
    assert.doesNotMatch(trigger(mode, true), /持续值守/);
});

test('deferred approvals and questions preserve context and have no active controls', () => {
  const card = (kind: 'question' | 'approval', zh = true, resolved = false) =>
    renderToStaticMarkup(
      createElement(InputCard, {
        input: {
          id: 'old',
          kind,
          status: 'deferred',
          answer: null,
          payload:
            kind === 'question'
              ? { question: 'Which setting?', options: ['Forest', 'Lake'] }
              : {
                  backend: 'approval-host',
                  cwd: 'project-a',
                  command: 'python render.py',
                  background: true,
                  autoReview: {
                    decision: 'ask',
                    reason: 'Check render destination.',
                    sourceEvidence: [
                      { path: '@0/render.py', status: 'read', sha256: 'fixture-hash' },
                    ],
                  },
                  clarification: 'Are these files needed?',
                  rememberedGrantId: 'legacy',
                  deferredResolution: resolved
                    ? { kind: 'alternative', jobId: 'proof-42' }
                    : undefined,
                },
        },
        zh,
        t: (key: string) => key,
        resume: async () => {},
      }),
    );
  const approval = card('approval');
  const verified = card('approval', true, true);
  assert.match(verified, /目标已核实/);
  assert.match(verified, /proof-42/);
  assert.doesNotMatch(verified, /<button|<input|<textarea|Are these files needed/);
  for (const phrase of [
    '未获批准，未执行',
    'Check render destination.',
    'python render.py',
    'project-a',
    '@0/render.py',
    'fixture-hash',
    'Are these files needed?',
  ])
    assert.ok(approval.includes(phrase));
  const question = card('question');
  assert.match(question, /问题已保留/);
  assert.match(question, /Which setting\?/);
  assert.match(question, /Forest/);
  for (const html of [approval, question, card('approval', false), card('question', false)]) {
    assert.match(html, /已暂缓|Deferred/);
    assert.match(html, /持续值守|continuous review/);
    assert.doesNotMatch(
      html,
      /<button|<input|<textarea|待审批|仅本次允许|等待你的决定|等待审批|记住|撤销|重试|Allow once|Waiting for|remember|pending|trustedWarning/,
    );
  }
});
