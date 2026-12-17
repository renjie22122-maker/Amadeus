import type { Profile, Run } from '../../shared/types.js';

type AutomaticEffort = 'none' | 'low' | 'high';

// Classify just the user's request, never tool output, attachment text, a
// generated summary, or the size of the accumulated conversation. Bound work
// even when a document was pasted directly into the input.
export function automaticEffort(request: string, hasAttachments = false): AutomaticEffort {
  const text = request.slice(0, 4096).trim();
  if (!text && !hasAttachments) return 'none';
  if (
    /深入分析|深度思考|严谨证明|推导|多步推理|架构设计|根因分析|\b(?:in.depth analysis|reason carefully|prove|derive|root cause analysis)\b/i.test(
      text,
    )
  )
    return 'high';
  const signals = [
    /分析|比较|对比|权衡|推理|评估|计算|解释|为什么|\b(?:analy[sz]e|compare|evaluate|calculate|explain|tradeoffs?)\b/i,
    /排查|定位|诊断|故障|报错|调试|修复|\b(?:debug|diagnose|fix|troubleshoot)\b/i,
    /实现|代码|编写|重构|设计|优化|改进|开发|脚本|算法|函数|\b(?:implement|refactor|design|optimi[sz]e|algorithm|code|script|function)\b/i,
    /测试|验证|回滚|验收|审查|审计|\b(?:test[s]?|verify|validate|rollback|review|audit)\b/i,
    /方案|计划|步骤|规划|约束|分阶段|\b(?:plan|constraints?|steps?|strategy)\b/i,
  ].filter((pattern) => pattern.test(text)).length;
  const multiStep = /先.{1,100}再|然后|最后|(?:^|\n)\s*2[.、)]|\b(?:then|multi-step)\b/i.test(text);
  if (signals >= 3 || (signals >= 2 && (multiStep || hasAttachments || text.length > 240)))
    return 'high';
  return signals || multiStep || hasAttachments || text.length > 240 ? 'low' : 'none';
}

// Keep the selection independent of the concrete profile used for budgeting,
// caching and inference. Live settings compare against the original selection.
export function taskProfile(run: Run, selected: Profile, automatic: AutomaticEffort): Profile {
  if (selected.reasoningFormat !== 'qwen4') {
    delete run.effectiveReasoning;
    return selected;
  }
  const reasoning = selected.reasoning === 'auto' ? automatic : selected.reasoning;
  run.effectiveReasoning = reasoning;
  return { ...selected, reasoning };
}
