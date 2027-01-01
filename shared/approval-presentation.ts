import { approvalRisk } from './approval-risk.js';

export function reviewSourceStatus(
  source: { status?: string; reasonCode?: string; truncated?: boolean },
  zh: boolean,
) {
  if (source.status === 'read') {
    if (source.truncated) return zh ? '仅读取了部分内容' : 'Partially read';
    return zh ? '已读取' : 'Read';
  }
  switch (source.reasonCode) {
    case 'missing':
      return zh ? '未找到文件' : 'File not found';
    case 'ambiguous':
      return zh ? '无法确定工作目录或脚本路径' : 'Working directory or script path is ambiguous';
    case 'outside-scope':
      return zh ? '超出可读取范围' : 'Outside permitted scope';
    case 'too-large':
      return zh ? '文件超过审核大小上限' : 'File exceeds review size limit';
    case 'limit':
      return zh ? '已达本次审核资料上限' : 'Review evidence limit reached';
    case 'unreadable':
      return zh ? '文件无法读取' : 'File is unreadable';
    default:
      return zh ? '未能读取' : 'Could not read';
  }
}

function reviewUpdates(review: { messageUpdates?: number; refreshCount?: number }, zh: boolean) {
  const { messageUpdates = 0, refreshCount = 0 } = review;
  const parts: string[] = [];
  if (Number.isSafeInteger(messageUpdates) && messageUpdates > 0)
    parts.push(
      zh
        ? `审核已纳入 ${messageUpdates} 条新消息`
        : `${messageUpdates} new message${messageUpdates === 1 ? '' : 's'} included in this review`,
    );
  if (Number.isSafeInteger(refreshCount) && refreshCount > 0)
    parts.push(
      zh
        ? `自动复核 ${refreshCount} 轮`
        : `${refreshCount} automatic recheck${refreshCount === 1 ? '' : 's'}`,
    );
  return parts.join(' · ');
}

// Presentation only: never use these labels to authorize execution.
export function approvalPresentation(payload: Record<string, any>, zh: boolean) {
  // A fresh manual decision is an approval requirement, not a risk assessment.
  // Leave the enforcement payload intact and keep independent danger signals.
  const manualHost = payload.backend === 'approval-host' && payload.hostCommandPolicy === 'manual';
  const manualMcp = payload.backend === 'external MCP tool' && payload.mcpManualApproval === true;
  const risk = approvalRisk(
    payload.followupReview || manualHost || manualMcp
      ? { ...payload, forceManual: false }
      : payload,
  );
  const review = payload.autoReview;
  const a = review?.assessment;
  const pick = (cn: string, en: string) => (zh ? cn : en);
  if (
    payload.action === 'python-intelligence' &&
    payload.forceManual &&
    payload.backend === 'approval-host'
  ) {
    return {
      level: risk.level,
      label: pick('Python 静态分析 · 仅限本次', 'Python static analysis · once'),
      detail: pick(
        '将在宿主机启动本地 Python 帮助程序，仅解析所选文件的快照。不会导入项目模块或修改源文件。请核对文件、解释器及其版本。',
        'Starts the local Python helper on the host for one source snapshot. No project imports or edits. Check the file, interpreter and hashes.',
      ),
      gaps: [],
    };
  }
  if (
    payload.action === 'debug-project' &&
    payload.forceManual &&
    payload.backend === 'approval-host'
  ) {
    return {
      level: risk.level,
      label: pick('调试项目 · 仅限本次', 'Debug project · one launch'),
      detail: pick(
        '在宿主机启动入口及其依赖，可读写本机文件和访问网络。只跟踪新程序，不接受已有进程编号。核对入口、版本、目录和运行时后决定。',
        'Runs the entry and dependencies with host file and network access. Only the new process is profiled. Check the entry, revision, directory and runtime before approving.',
      ),
      gaps: [],
    };
  }
  if (payload.action === 'resolve-effect') {
    return {
      level: risk.level,
      label: pick('核对中断操作结果', 'Check interrupted operation'),
      detail: pick(
        '请对照实际结果核实下方依据。确认后只会将这段依据记为核对结论，不会执行操作或授权重试。',
        'Check the evidence against the actual outcome. Confirming records this evidence as the outcome without executing the operation or authorizing a retry.',
      ),
      gaps: [],
    };
  }
  let level = risk.level;
  let label = pick('待核对操作', 'Review operation');
  let detail = pick(
    '请核对下方操作的对象、读写范围和外部影响；目前没有完整的审核结论。',
    'Check the target, read/write scope and external effects below; no complete assessment is available.',
  );
  const gaps: string[] = [];
  // Older records have only this host-generated explanation and may retain a stale assessment.
  const failureCode =
    review?.failureCode ||
    (review?.decision === 'ask' &&
    review.reason ===
      'Authorization context or action changed during review; review again with current evidence.'
      ? 'REVIEW_AUTHORITY_CHANGED'
      : undefined);
  const superseded = [
    'REVIEW_MESSAGES_CHANGED',
    'REVIEW_AUTHORITY_CHANGED',
    'REVIEW_USER_STOP',
  ].includes(failureCode);
  const failures: Record<string, [string, string, string, string]> = {
    REVIEW_MESSAGES_CHANGED: [
      '新消息待核对',
      'New messages need review',
      '审核未能涵盖全部新消息。旧结论已失效，此操作未获自动批准。',
      'The review could not cover all new messages. The previous assessment expired and no automatic approval was granted.',
    ],
    REVIEW_AUTHORITY_CHANGED: [
      '审核依据已变化',
      'Review context changed',
      '审核期间，授权依据、设置或操作内容发生变化。旧结论已失效，此操作未获自动批准。',
      'Authorization, settings or the action changed during review. The previous assessment expired and no automatic approval was granted.',
    ],
    REVIEW_USER_STOP: [
      '已按要求停止审批',
      'Review stopped at your request',
      '你已要求停止。旧结论已失效，此操作未获自动批准。',
      'You requested a stop. The previous assessment expired and no automatic approval was granted.',
    ],
    UNVERIFIED_PROCESS_OWNER: [
      '进程归属待确认',
      'Process ownership unverified',
      '已定位单个进程，但无法核实它是本任务启动的进程。保持现有服务运行，优先使用不打断服务的方案。',
      'A single process was identified, but this task could not prove ownership. Keep it running and prefer an alternative that preserves the service.',
    ],
    UNSCOPED_PROCESS_TERMINATION: [
      '进程范围过宽',
      'Process scope too broad',
      '进程名或 --test 筛选不能证明进程属于本任务；应先核实本任务拥有的进程身份。',
      'A process name or --test filter does not prove task ownership. Identify task-owned processes first.',
    ],
    REVIEW_TIMEOUT: [
      '审核超时',
      'Review timed out',
      review?.failurePhase === 'queue'
        ? '审核等待模型空位超时，尚未得到模型判断。'
        : '未在审核时限内取得完整结论；这不是命令执行超时，也不表示操作已被判为高风险。',
      review?.failurePhase === 'queue'
        ? 'The review timed out waiting for model capacity; no assessment was obtained.'
        : 'No complete assessment arrived before the review deadline. This is not a command timeout or a high-risk verdict.',
    ],
    REVIEW_CANCELLED: [
      '审核中断',
      'Review interrupted',
      '审核已中断，未形成有效结论。',
      'The review was interrupted without a valid conclusion.',
    ],
    REVIEW_INVALID_RESPONSE: [
      '审核结果无效',
      'Invalid assessment',
      '审核响应未满足所需格式，无法据此自动批准。',
      'The review response did not meet the required format and cannot authorize execution.',
    ],
    REVIEW_PROVIDER_FAILED: [
      '审核连接失败',
      'Review connection failed',
      '审核服务请求失败，尚未取得有效判断。',
      'The review service request failed without a valid assessment.',
    ],
    REVIEW_PREPARATION_FAILED: [
      '审核资料准备失败',
      'Evidence preparation failed',
      '审核资料准备失败；请核对下方资料状态和操作范围。',
      'Evidence preparation failed. Check the source status and operation scope below.',
    ],
  };
  const failure = failures[failureCode];
  if (failure) {
    label = pick(failure[0], failure[1]);
    detail = pick(failure[2], failure[3]);
    if (superseded && level === 'low') level = 'unknown';
    if (['UNSCOPED_PROCESS_TERMINATION', 'UNVERIFIED_PROCESS_OWNER'].includes(review.failureCode))
      level = 'high';
  } else if (a) {
    level = ['low', 'medium', 'high', 'critical', 'unknown'].includes(a.risk)
      ? a.risk === 'critical'
        ? 'high'
        : a.risk
      : 'unknown';
    label = pick(
      (
        {
          low: '低风险',
          medium: '注意范围',
          high: '高风险',
          critical: '高风险',
          unknown: '影响待核实',
        } as any
      )[a.risk] || '待核对操作',
      (
        {
          low: 'Low risk',
          medium: 'Review scope',
          high: 'High risk',
          critical: 'High risk',
          unknown: 'Effects need checking',
        } as any
      )[a.risk] || 'Review operation',
    );
    detail = typeof a.reason === 'string' ? a.reason : detail;
    if (a.authorization === 'none' || a.authorization === 'unknown') {
      gaps.push(
        pick('缺少该操作与范围的明确授权。', 'Authorization for this action and scope is missing.'),
      );
      if (!['high', 'critical'].includes(a.risk))
        label = pick('需要确认授权', 'Confirm authorization');
    }
    if (a.bounded === false)
      gaps.push(pick('操作影响范围尚未界定。', 'The action scope has not been bounded.'));
    if (a.effectsKnown === false)
      gaps.push(
        pick(
          '尚未核实完整副作用；请查看审核理由和资料缺口。',
          'Full effects have not been established; see the assessment and evidence gaps.',
        ),
      );
    if (a.sensitiveData)
      gaps.push(
        pick(
          '涉及敏感资料，需要核对读取或发送范围。',
          'Sensitive data is involved; review its access or transmission scope.',
        ),
      );
    if (a.securityChange)
      gaps.push(
        pick(
          '涉及安全设置变更，需要人工核对。',
          'Security settings may change; human review is required.',
        ),
      );
  } else if (payload.forceHuman) {
    label = pick('需要人工确认', 'Human confirmation required');
    detail = pick(
      '当前规则要求人工确认；这本身不是高风险判定。',
      'The current policy requires human confirmation; this alone is not a high-risk finding.',
    );
  } else if (payload.followupReview && risk.level !== 'high') {
    if (level === 'low') level = 'unknown';
    label = pick('需重新确认', 'Fresh review needed');
    detail = pick(
      '这次申请需要你重新确认。请核对当前操作和影响范围，之前的暂缓记录没有授权执行。',
      'Review the current action and its scope. The deferred request did not grant permission.',
    );
  } else if (manualMcp) {
    label = pick('MCP 工具需逐次确认', 'Individual MCP approval required');
    detail = pick(
      '该连接要求你逐次确认此工具的调用。请核对工具名、参数和影响范围。此次确认仅对本次调用生效。',
      'This connection requires a fresh decision for this tool. Check the tool name, arguments and effects. Approval applies to this call only.',
    );
  } else if (manualHost) {
    label = pick('宿主命令需逐条确认', 'Host command needs individual approval');
    detail = pick(
      '全局设置要求你逐条确认宿主命令。自动审批和已记住的授权均不适用。',
      'Global settings require your approval for each host command. Automatic and remembered approvals do not apply.',
    );
  } else if (risk.level !== 'unknown') {
    label = pick(
      ({ low: '低风险', medium: '注意范围', high: '高风险' } as any)[risk.level],
      ({ low: 'Low risk', medium: 'Review scope', high: 'High risk' } as any)[risk.level],
    );
    detail = zh ? risk.zh : risk.reason;
  } else if (payload.command) {
    label = pick('命令影响待核对', 'Check command effects');
    detail = pick(
      '仅凭命令文本尚不能确认被调用脚本、依赖及外部影响；请核对命令和审核资料。',
      'Command text alone does not establish invoked scripts, dependencies or external effects. Review the command and evidence.',
    );
  } else if (payload.path || payload.files) {
    label = pick('核对文件改动', 'Review file changes');
    detail = pick(
      '请核对目标路径与前后差异，以及是否允许覆盖现有内容。',
      'Review target paths, before/after changes and permission to overwrite existing content.',
    );
  }
  // An assessor cannot erase a deterministic danger signal.
  if (risk.level === 'high' && !payload.forceHuman) {
    level = 'high';
    label = pick('高风险', 'High risk');
    gaps.unshift(zh ? risk.zh : risk.reason);
  }
  if (payload.forceHuman && !failure && a && !['high', 'critical'].includes(a.risk))
    label = pick('需要人工确认', 'Human confirmation required');
  for (const source of Array.isArray(review?.sourceEvidence) ? review.sourceEvidence : []) {
    if (source.status === 'unavailable' || source.truncated)
      gaps.push([reviewSourceStatus(source, zh), source.path].filter(Boolean).join(' · '));
  }
  return {
    level,
    label,
    detail,
    gaps: [...new Set(gaps)],
    superseded,
    updates: review && reviewUpdates(review, zh),
  };
}
