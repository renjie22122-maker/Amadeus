import { literalBody, onlySearchTerms } from './search-arguments.js';

const systemChange =
  /\b(?:format(?!-(?:table|list|wide|custom|hex)\b)|diskpart|shutdown|reg\s+(?:add|delete)|remove-item|rm\s+-\S+|del(?=\s)|rmdir|rmtree(?=\s*\()|git\s+push)\b/i;
const external = /\b(install|download|curl|wget|pip|npm|npx)\b/i;
function actionable(command: string, pattern: RegExp) {
  if (!pattern.test(command)) return false;
  const body = literalBody(command);
  return !body || !onlySearchTerms(body, pattern);
}

export function approvalRisk(payload: Record<string, any>) {
  const command = typeof payload.command === 'string' ? payload.command.trim() : '';
  if (payload.forceHuman || payload.forceManual)
    return {
      level: 'high',
      reason: 'Explicit human approval required',
      zh: '此操作要求人工确认',
      automatic: false,
    };
  if (actionable(command, systemChange))
    return {
      level: 'high',
      reason: 'Deletion, system changes or publishing detected',
      zh: '涉及删除、系统修改或发布，请核对范围',
      automatic: false,
    };
  if (/^cd$/i.test(command))
    return {
      level: 'low',
      reason: 'Exact built-in environment query; no arguments',
      zh: '无参数的内置环境查询',
      automatic: true,
    };
  if (actionable(command, external) || payload.serviceId)
    return {
      level: 'medium',
      reason: 'Network, dependency or paid-service operation',
      zh: '可能涉及网络、安装依赖或付费服务',
      automatic: false,
    };
  return {
    level: 'unknown',
    reason: 'Effects require inspection; unknown is not low risk',
    zh: '影响尚不明确；未知不等于低风险',
    automatic: false,
  };
}
