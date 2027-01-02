import type { ToolSpec } from '../../shared/types.js';
import type { ToolContext } from '../contracts/tool-context.js';
import { textUnits } from '../core/context-budget.js';
import { isLoopbackEndpoint } from '../providers/protocol.js';
export const coreTools = new Set([
  'read_clock',
  'paired_devices',
  'inspect_personal_goals',
  'update_personal_goal_progress',
  'inspect_work_capabilities',
  'schedule_followup',
  'inspect_schedules',
  'pause_scheduled_followup',
  'update_scheduled_followup',
  'delete_scheduled_followup',
  'report_scheduled_result',
  'resolve_memory_check',
  'inspect_tool_plan',
  'set_response_contract',
  'glob',
  'grep',
  'inspect_chat',
  'browse_conversation_history',
  'inspect_chat_notebook',
  'update_chat_notebook',
  'list_chat_members',
  'read_chat_media',
  'list_chat_stickers',
  'save_chat_sticker',
  'read_chat_message',
  'inspect_knowledge_status',
  'prepare_chat_reply',
  'retract_chat_message',
  'search_tools',
  'inspect_retrieval_status',
  'search_capabilities',
  'interaction_capabilities',
  'batch_read_tools',
  'list_files',
  'read_file',
  'read_attachment',
  'office_open',
  'office_query',
  'office_read',
  'read_json',
  'write_file',
  'register_artifact',
  'create_document',
  'edit_file',
  'apply_patch',
  'inspect_file_version',
  'run_command',
  'background_commands',
  'wait_background_command',
  'ask_user',
  'read_image',
  'media_status',
  'list_media',
  'web_search',
  'fetch_url',
  'video_probe',
  'video_storyboard',
  'read_video_transcript',
  'extract_video_audio',
  'read_video_social',
  'read_web_evidence',
  'find_skills',
  'read_skill',
  'search_knowledge',
  'send_knowledge_file',
  'read_spill',
  'inspect_operations',
  'resolve_effect',
  'create_plan',
  'extend_plan',
  'inspect_plan',
  'spawn_agent',
  'list_agents',
  'continue_agent',
  'wait_agents',
]);
export function findTools(specs: ToolSpec[], query: string, offset: number, limit: number) {
  const aliases: Record<string, string> = {
    定时: 'schedule followup',
    调试: 'debug_project inspect_debug_setup inspect_debug_history',
    调用栈: 'debug_project diagnose mcp',
    断点: 'debug_project workflow_doctor',
    性能: 'debug_project profile mcp',
    值守: 'workflow_doctor',
    接续: 'workflow_doctor inspect_plan',
    卡住: 'workflow_doctor inspect_operations',
    唤醒: 'schedule followup',
    提醒: 'schedule followup',
    手机: 'paired_devices device_action device_action_status',
    短信: 'device_action sms',
    录音: 'device_action recording attachment audio',
    团队: 'team agent discussion',
    辩论: 'team discussion limits challenge',
    通讯: 'message agent team',
    浏览器: 'browser mcp',
    资源: 'mcp resource',
    提示模板: 'mcp prompt',
    后台: 'background mcp job',
    桌面: 'computer mcp',
    截图: 'screenshot image mcp',
    网页: 'web fetch',
    搜索: 'search grep',
    文件: 'file glob',
    下载: 'register_artifact download',
    文档: 'office_open office_read office_edit office_create document artifact',
    幻灯片: 'create_document pptx',
    PPT: 'office_open office_read office_edit office_create pptx',
    Excel: 'office_open office_query office_edit office_create xlsx',
    技能: 'skill',
    记忆: 'memory',
    历史: 'conversation history',
    知识库: 'knowledge',
    假说: 'research hypothesis',
    长程阅读: 'knowledge context',
    取证: 'research evidence',
    工作流: 'workflow',
    批量: 'batch',
    终端: 'terminal command bash',
    接管: 'terminal output input',
    交互式: 'terminal input',
    代码语义: 'code_intelligence python_intelligence',
    跳转: 'code_intelligence python_intelligence',
    重命名: 'code_intelligence python_intelligence rename',
    检查点: 'workflow_doctor',
    引用: 'code_intelligence references',
    重构: 'code_intelligence rename',
    定义: 'code_intelligence definition',
    诊断: 'code_intelligence diagnostics',
    合并请求: 'github_inspect pull',
    工作流失败: 'github_inspect',
    持续集成: 'github_inspect github_job_logs',
    CI: 'github_inspect github_job_logs',
    失败日志: 'diagnose_ci_log github_inspect github_job_logs',
    代码审查: 'inspect_git_diff code_intelligence',
    视口: 'browser_viewport mcp_tools',
    工具目录: 'search_capabilities mcp_tools',
    录制: 'browser_record browser_acceptance mcp_tools',
    验收报告: 'browser_acceptance mcp_tools',
    回滚: 'workflow_doctor',
    工单: 'github_inspect issues',
    图片: 'image',
    视频: 'video media',
    音频: 'audio media transcribe',
    计算: 'python transform',
    表格: 'document python',
    转录: 'transcribe',
    抽帧: 'extract media frames',
    音乐: 'audio music media',
    展示: 'import media',
  };
  const expanded =
    query +
    ' ' +
    Object.entries(aliases)
      .filter(([k]) => query.includes(k))
      .map(([, v]) => v)
      .join(' ');
  const terms = expanded
    .toLowerCase()
    .split(/[\s_\-]+/)
    .filter(Boolean);
  const ranked = specs
    .map((tool) => {
      const name = tool.name.toLowerCase(),
        hay = (name + ' ' + tool.description + ' ' + tool.effect).toLowerCase();
      return {
        tool,
        score:
          (name === query.trim().toLowerCase() ? 1000 : 0) +
          terms.reduce(
            (n, t) => n + (name === t ? 20 : name.includes(t) ? 5 : hay.includes(t) ? 1 : 0),
            0,
          ),
      };
    })
    .filter((x) => !terms.length || x.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return { total: ranked.length, results: ranked.slice(offset, offset + limit).map((x) => x.tool) };
}

// Discover a workflow's adjacent tools together; availability is still filtered by specs().
const toolFamilies = [
  ['code_intelligence', 'python_intelligence'],
  ['terminal_output', 'terminal_input'],
  [
    'inspect_git_state',
    'inspect_git_diff',
    'github_inspect',
    'github_job_logs',
    'github_mcp_read',
    'diagnose_ci_log',
  ],
  ['office_open', 'office_query', 'office_read', 'office_export', 'office_edit', 'office_create'],
  ['mcp_tools', 'mcp_call', 'mcp_content', 'mcp_job', 'mcp_cancel_job'],
  ['inspect_problem_frame', 'update_problem_frame'],
  [
    'run_python',
    'extract_media_audio',
    'extract_media_frames',
    'read_image',
    'background_commands',
    'wait_background_command',
  ],
  ['read_document', 'read_attachment'],
  [
    'read_skill',
    'list_skill_files',
    'read_skill_file',
    'inspect_skill_readiness',
    'materialize_skill_file',
    'prepare_skill_environment',
  ],
  [
    'create_research_case',
    'inspect_research_case',
    'update_research_case',
    'investigate_research_gap',
    'read_knowledge_context',
    'read_knowledge_document',
    'send_knowledge_file',
  ],
  [
    'media_services',
    'generate_media',
    'media_status',
    'list_media',
    'import_media',
    'inspect_media',
    'export_media',
    'transcribe_media',
    'extract_media_audio',
    'extract_media_frames',
    'cancel_media',
  ],
];
export function relatedToolNames(names: string[]) {
  const selected = new Set(names);
  for (const family of toolFamilies)
    if (family.some((name) => selected.has(name))) for (const name of family) selected.add(name);
  return [...selected];
}

// Store only direct discoveries and used tools. Families are computed from the
// current approved catalog; browsing a page does not opt in to its schemas.
const recentLimit = 18;
export function rememberTools(ctx: ToolContext, names: string[]) {
  if (!names.length) return;
  const prior = ctx.store.maybe<{ names: string[] }>('tool-selection', ctx.run.id)?.names || [];
  const current = [
    ...new Set([...prior.filter((n) => !names.includes(n)), ...names.slice().reverse()]),
  ].slice(-recentLimit);
  if (current.length === prior.length && current.every((n, i) => prior[i] === n)) return;
  ctx.store.put('tool-selection', { id: ctx.run.id, names: current });
}
export function rememberInvocation(ctx: ToolContext, name: string) {
  if (name === 'search_tools' || name === 'search_capabilities') return;
  if (common.includes(name) && !toolFamilies.some((family) => family.includes(name))) return;
  rememberTools(ctx, [name]);
}

export function toolDefinitionBudget(ctx: ToolContext) {
  const settings = ctx.config.get();
  const profile = settings.profiles?.find(
    (p) => p.id === (ctx.run.profileId || ctx.conversation.profileId || settings.defaultProfileId),
  );
  const max = profile && isLoopbackEndpoint(profile.baseUrl) ? 8192 : 14336;
  if (!profile) return max;
  const reserve = Math.min(profile.maxOutputTokens, Math.floor(profile.contextWindow / 4));
  // Use the same conservative units as the context manager. Leave room for
  // protected instructions, pending inputs and a reply even on a cold start.
  return Math.max(768, Math.min(max, Math.floor((profile.contextWindow - reserve) / 4)));
}
const common = [
  'read_clock',
  'ask_user',
  'list_files',
  'read_file',
  'run_command',
  'write_file',
  'edit_file',
  'apply_patch',
  'grep',
  'glob',
  'read_attachment',
  'read_image',
  'find_skills',
  'read_skill',
  'inspect_operations',
  'resolve_effect',
  'read_spill',
  'background_commands',
  'wait_background_command',
  'create_plan',
  'inspect_plan',
  'web_search',
  'fetch_url',
  'batch_read_tools',
  'register_artifact',
  'create_document',
  'search_knowledge',
  'media_status',
  'inspect_retrieval_status',
  'resolve_memory_check',
  'schedule_followup',
  'inspect_schedules',
  'browse_conversation_history',
  'search_capabilities',
  'inspect_work_capabilities',
];
const plans = [
  'inspect_plan',
  'workflow_doctor',
  'update_task',
  'record_verification',
  'record_task_acceptance',
  'inspect_delivery_evidence',
  'extend_plan',
];
const collaboration = [
  'spawn_agent',
  'list_agents',
  'wait_agents',
  'continue_agent',
  'message_agent',
];

/** Priority determines admission, not order on the wire. A stable core prefix
 * avoids invalidating the entire prompt cache when the active skill changes. */
export function selectModelTools(
  all: ToolSpec[],
  ctx: ToolContext,
  selected: string[],
  planned: boolean,
  team: string[],
) {
  const byName = new Map(all.map((t) => [t.name, t]));
  const chosen = new Set<string>();
  let remaining = toolDefinitionBudget(ctx) - 2;
  const take = (names: Iterable<string>) => {
    for (const name of names) {
      if (chosen.has(name)) continue;
      const tool = byName.get(name);
      if (!tool) continue;
      const cost = textUnits(JSON.stringify(tool)) + 1;
      if (cost > remaining && name !== 'search_tools') continue;
      chosen.add(name);
      remaining -= cost;
    }
  };
  const recent = selected
    .slice(-recentLimit)
    .reverse()
    .filter((n) => byName.has(n));
  take(['search_tools']);
  if (ctx.run.scheduledTaskId) take(['report_scheduled_result']);
  if (ctx.run.recoveryOnly) take(['inspect_operations', 'resolve_effect']);
  if (
    !planned &&
    (ctx.run.recoveryOnly || ctx.run.scheduledTaskId || ctx.conversation.continuousReview)
  )
    take(['workflow_doctor']);
  if (ctx.run.commandMode === 'lab') take(['research_lab']);
  if (ctx.run.desktopAccess) take(['computer_action']);
  if (ctx.run.commandMode) take(['computer_action', 'mcp_call', 'mcp_tools']);
  if (ctx.conversation.remoteChatOnly)
    take(['inspect_chat', 'prepare_chat_reply', 'read_chat_message']);
  take(recent.slice(0, 1));
  if (planned) take(plans);
  if (planned && team.length && ctx.conversation.continuousReview) take(['handoff_task']);
  if (team.length) take(team.slice(0, 2));
  take(common.slice(0, 6));
  take(recent.slice(0, 6));
  if (team.length) take(collaboration);
  take(common);
  take(team);
  take(relatedToolNames(recent.slice(0, 6)));
  take(recent);
  if (all.length <= 32) take(byName.keys());
  else take(coreTools);
  const stable = new Set(['search_tools', ...common]);
  return [
    ...all.filter((t) => chosen.has(t.name) && stable.has(t.name)),
    ...all.filter((t) => chosen.has(t.name) && !stable.has(t.name)),
  ];
}
