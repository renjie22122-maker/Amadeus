import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { approvalPresentation } from '../shared/approval-presentation.js';
import { InputCard, InterruptedOperation } from '../src/components/Message.js';

const legacy = {
  action: 'resolve-effect',
  effectId: 'entry-123',
  evidence: 'An artifact exists. <script>alert(1)</script>',
  reason: 'Confirm the inspected outcome; this does not retry execution.',
};
function card(payload: object, zh = true, status = 'pending') {
  return renderToStaticMarkup(
    createElement(InputCard, {
      input: {
        id: 'request-42',
        kind: 'approval',
        status,
        payload,
        answer: status === 'pending' ? null : 'Approved once for the exact operation shown.',
      },
      zh,
      t: (key: string) => key,
      resume: async () => {},
    }),
  );
}

test('outcome verification shows the actual evidence as text without offering execution', () => {
  const payload = { ...legacy, tool: 'run_command' };
  const html = card(payload);
  assert.match(html, /核对中断操作结果/);
  assert.match(html, /待核对/);
  assert.match(html, /entry-123/);
  assert.match(html, /run_command/);
  assert.match(html, /原任务日志、输出文件和进程状态/);
  assert.match(html, /尚未经系统验证/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /不会执行操作或授权重试/);
  assert.match(html, /保留待核对/);
  assert.match(html, /确认并记录结果/);
  assert.doesNotMatch(
    html,
    /仅本次允许|允许并记住|执行时限|trustedWarning|pending|<script>|<input|Confirm the inspected/,
  );
  assert.equal(approvalPresentation(payload, false).label, 'Check interrupted operation');
});

test('legacy inspection cards work without a tool name and refuse blind confirmation', () => {
  assert.match(card({ ...legacy, hostReconciled: true }, true, 'answered'), /系统已核对/);
  const html = card(legacy, false);
  assert.match(html, /Needs verification/);
  assert.match(html, /entry-123/);
  assert.match(html, /An artifact exists/);
  assert.match(html, /without executing the operation or authorizing a retry/);
  assert.match(html, /Leave unconfirmed/);
  assert.match(html, /<button class="primary">Confirm and record/);
  assert.doesNotMatch(html, /undefined|Allow once|trustedWarning|Confirm the inspected/);
  for (const missing of [{ effectId: undefined }, { evidence: '  ' }]) {
    const incomplete = card({ ...legacy, ...missing });
    assert.match(incomplete, /缺少操作编号或核对依据/);
    assert.match(incomplete, /<button class="primary" disabled=""[^>]*>确认并记录结果/);
  }
});

test('interrupted and historical cards distinguish outcome decisions from permission', () => {
  for (const [status, expected] of [
    ['answered', '已确认'],
    ['denied', '未确认'],
    ['cancelled', '已中断'],
  ]) {
    const html = card(legacy, true, status);
    assert.ok(html.includes(expected));
    assert.doesNotMatch(html, /Approved once|确认并记录结果|仅本次允许/);
    if (status === 'cancelled') assert.match(html, /核对并继续任务/);
  }
  const command = card({ command: 'echo test', backend: 'approval-host' });
  assert.match(command, /仅本次允许/);
  assert.match(command, /宿主执行/);
  assert.doesNotMatch(command, /核对中断操作结果/);
});

test('command approvals use the recorded workspace and never imply desktop isolation', () => {
  const command = { command: 'test command' };
  assert.match(card({ ...command, backend: 'approval-host' }), /宿主执行 · 无沙箱/);
  assert.match(card({ ...command, backend: 'windows-native' }), /不受命令沙箱限制/);
  assert.match(
    card({ ...command, backend: 'document-renderer' }, false),
    /outside command sandbox/,
  );
  const docker = {
    ...command,
    backend: 'docker',
    policyDigest: '0123456789abcdef',
    imageId: 'sha256:' + 'b'.repeat(64),
    policy: {
      backend: 'docker',
      image: 'test-image',
      workspace: 'snapshot',
      network: 'deny',
      limits: { memoryMiB: 256, pids: 32, cpus: 1 },
    },
  };
  const html = card(docker);
  assert.match(html, /改动不会写回/);
  assert.match(html, /策略指纹 · 0123456789ab/);
  assert.match(html, /256 MiB/);
  assert.match(html, /sha256:bbbbbbbbbbbb/);
  assert.match(
    card({ ...docker, policy: { ...docker.policy, workspace: 'project' } }, false),
    /directly in the mounted project/,
  );
});

function panel(extra: object, running = false, zh = true) {
  return renderToStaticMarkup(
    createElement(InterruptedOperation, {
      effect: { id: legacy.effectId, tool: 'run_command', args: '{"command":"echo hi"}', ...extra },
      running,
      zh,
      onDecision: async () => {},
    }),
  );
}
test('a live background job cannot be closed or authorized for retry even after the run stops', () => {
  const job = { waitingFor: { jobId: 'job-456', tool: 'render_video' } };
  const html = panel(job);
  assert.match(html, /后台任务仍在执行/);
  assert.match(html, /render_video/);
  assert.match(html, /job-456/);
  assert.match(panel(job, false, false), /Background job still running/);
  assert.doesNotMatch(html, /<button|<textarea/);
});

test('separate recovery panel keeps manual conclusions distinct from authorizing another attempt', () => {
  const evidence = { reviewEvidence: legacy.evidence };
  const html = panel(evidence);
  assert.match(html, /entry-123/);
  assert.match(html, /An artifact exists/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<textarea/);
  assert.match(html, /<button class="primary" disabled=""[^>]*>保存核对结果/);
  assert.match(html, /允许下次重新尝试/);
  assert.match(panel({}, false, false), /Record inspected outcome/);
  const active = panel(evidence, true);
  assert.match(active, /当前任务仍在进行/);
  assert.match(active, /An artifact exists/);
  assert.doesNotMatch(active, /<button|<textarea/);
});
