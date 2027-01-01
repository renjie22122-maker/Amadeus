import { workspaceIntent, parseLabWorkspace } from '../../shared/lab-workspace.js';
import { parseLabMcp, labMcpIntent } from '../../shared/lab-policy.js';
import { assert } from '../foundation/errors.js';
import { id } from '../storage/store.js';
import { humanInput } from '../services/message-source.js';
import { inventoryReport } from '../services/lab-inventory.js';
import { finalizeRun } from './finalization.js';
import type { ToolExecutor } from './tool-executor.js';
import type { ToolContext } from '../contracts/tool-context.js';
import type { ToolOutcome } from '../../shared/types.js';

// Only aggregates and fixed advice appear in the answer. In particular, never
// relay arbitrary tool error text, output blocks, or command fields.
function summary(raw: string, outcome: ToolOutcome | undefined, sample: boolean) {
  const issues: Record<string, string> = {
    CAPABILITY_CHANGED: '原授权上下文已改变。请核对当前权限，重新选择研究操作。',
    LAB_UNAVAILABLE: '本机离线研究组件缺失，请修复安装后再试。',
    LAB_STORE_MISSING: '未找到工作区或指定历史版本。请先查看工作区列表或时间线。',
    LAB_STORE_CONFLICT: '当前版本与操作不符。请查看最新版本后重新选择。',
    LAB_STORE_ARCHIVED: '归档状态不允许此操作。请先恢复工作区。',
    LAB_STORE_INPUT: '请核对匿名编号、引用、重复关系和记录上限。',
    LAB_STORE_LIMIT: '工作区容量或版本数达到上限。请先导出现有记录。',
    LAB_STORE_CORRUPT: '无法验证已存储版本。未覆盖数据，请检查本机备份。',
    LAB_EXPORT_LIMIT: '报告过大或待下载的报告过多，请稍后再试。',
    LAB_CHANGED: '授权期间输入或版本发生变化，原确认已失效。请重新检查。',
    LAB_WORKSPACE_POLICY: '本机研究工作区未允许此操作。',
    LAB_WORKSPACE_UNVERIFIED: '研究结果或容器清理未能核实。未保存版本或导出。',
  };
  if (outcome && Object.hasOwn(issues, outcome.code)) return issues[outcome.code];
  if (outcome?.code === 'APPROVAL_DENIED') return '已拒绝。没有运行研究 MCP。';
  if (outcome?.code === 'LAB_INPUT')
    return '清单未被接受。请检查匿名字段、引用关系、文件大小和路径。未启动研究 MCP。';
  if (outcome?.code.startsWith('DOCKER_') || outcome?.code === 'LAB_SCOPE')
    return '研究检查未启动。请核对项目权限、本机 Docker 和已安装的 node:24-bookworm-slim 镜像。未切换到宿主执行。';
  if (outcome?.status !== 'succeeded')
    return '未获得可信的研究结果。请检查本轮执行回执。不会自动重试。';
  const result = JSON.parse(raw);
  if (result.check === 'workspace' && typeof result.workspaceText === 'string')
    return result.workspaceText;
  const s = inventoryReport.parse(result.report.inventory);
  return [
    '### 安全研究 · ' + (sample ? '合成样例' : '匿名清单'),
    '已完成单次断网 MCP 检查。本轮使用本地统计，没有调用对话模型。',
    '- 资产 ' +
      s.assets +
      ' 项，缺负责人 ' +
      s.unowned +
      '，超出声明范围 ' +
      s.outsideScope +
      '，未复核 ' +
      s.unreviewed +
      '。',
    '- 发现 ' +
      s.findings +
      ' 项，未关闭 ' +
      s.open +
      '，其中高优先级 ' +
      s.urgent +
      '，修复后未复验 ' +
      s.unverifiedFixes +
      '，缺证据 ' +
      s.missingEvidence +
      '。',
    '- 证据 ' +
      s.evidence +
      ' 条，未脱敏 ' +
      s.notRedacted +
      '，未校验完整性 ' +
      s.unchecked +
      '。',
    '- 凭据管理记录 ' +
      s.credentials +
      ' 条，未确认入库保护 ' +
      s.nonVault +
      '，其中标记明文 ' +
      s.plaintext +
      '，未轮换 ' +
      s.notRotated +
      '。',
    ...(s.notRedacted || s.plaintext
      ? ['优先隔离未脱敏证据，移除明文副本并轮换受影响的凭据。']
      : []),
    ...(s.outsideScope ? ['先确认授权范围，排除范围外的资产。'] : []),
    ...(s.urgent || s.unverifiedFixes || s.missingEvidence
      ? ['优先处理高风险未关闭项，再补证据和修复复验记录。']
      : []),
    '仅核对清单声明，未连接资产、读取真实凭据或验证修复是否有效。',
    ...(result.cleanupWarning ? ['临时文件清理未确认，请检查本机回执。'] : []),
  ].join('\n\n');
}

export async function localLabTurn(c: ToolContext, executor: ToolExecutor) {
  const { run, store, signal } = c;
  const messages = store.eventsForRun(run.id, ['user.message']).filter(humanInput);
  const text = String(messages[0]?.data.text ?? '');
  if (!labMcpIntent(text) && !workspaceIntent(text)) return false;
  const op = parseLabWorkspace(text);
  const selected = op
    ? { check: 'workspace', ...(op.action === 'import' ? { path: op.args[0] } : {}) }
    : parseLabMcp(text);
  const pending = store.pendingUserInbox(run.conversationId);
  assert(
    selected &&
      messages.length === 1 &&
      pending.length === 1 &&
      pending[0].runId === run.id &&
      pending[0].content === text &&
      !pending[0].attachmentIds.length &&
      !pending[0].steering,
    'LAB_SELECTION',
    'Choose a fresh local research check. No previous request will be replayed.',
  );
  const call = { id: id(), name: 'research_lab', arguments: { ...selected } };
  store.transaction(() => {
    run.checkpoints.push(
      { role: 'user', content: text },
      { role: 'assistant', content: '', calls: [call] },
    );
    store.put('run', run);
    store.put('user-inbox', { ...pending[0], state: 'delivered', deliveredRunId: run.id });
    store.event(run.conversationId, run.id, 'user.delivered', {
      eventIds: [Number(pending[0].id)],
    });
  });
  const [raw] = await executor.batch(run, [call], c);
  const outcome = executor.takeOutcomes(run.id)?.[0];
  signal.throwIfAborted();
  const content = summary(raw, outcome, selected.check === 'mcp-sample');
  const status = await finalizeRun(store, run, c.files, {
    signal,
    message: { role: 'assistant', content },
    messageId: id(),
  });
  assert(
    status !== 'input_pending',
    'LAB_INTERRUPTED',
    'Research ended with pending work. Check the receipt before proceeding.',
  );
  return true;
}
