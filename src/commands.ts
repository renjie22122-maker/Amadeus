import { commandModes, type CommandMode } from '../shared/command-modes';
import type { UiState } from './types';

const catalogue = [
  [
    'swarm',
    '并行协作',
    'Swarm',
    '查看成员，或加任务让成员分工并交叉复核',
    'Inspect members or add a task to divide and verify',
  ],
  [
    'computer',
    '电脑操作',
    'Computer',
    '查看操作台，或加任务让助手操作指定窗口',
    'Open the console or add a task in a specific window',
  ],
  [
    'guide',
    '屏幕指引',
    'Guide',
    '观察并标记位置，由你完成操作',
    'Point out targets without taking control',
  ],
  [
    'plan',
    '制定计划',
    'Plan',
    '只读分析，列出步骤、依赖和验收条件',
    'Inspect and propose steps and acceptance checks',
  ],
  [
    'goal',
    '持续推进',
    'Goal',
    '按批次执行与核验，沿用当前预算和权限',
    'Work in verified batches under current limits',
  ],
  [
    'review',
    '审查改动',
    'Review',
    '只读检查代码和产物，报告具体问题',
    'Read-only inspection of code and artifacts',
  ],
  [
    'lab',
    '安全研究',
    'Defensive lab',
    '离线自检、配置检查、内置防御 MCP 和研究工作区',
    'Offline checks, project configuration, defensive MCP and lab workspaces',
  ],
  [
    'browser',
    '浏览器任务',
    'Browser',
    '使用内置浏览器，按原权限申请操作',
    'Use the built-in browser under existing approvals',
  ],
  [
    'board',
    '任务板',
    'Task board',
    '定位当前或此前未完成的计划',
    'Inspect the current or previous plan',
  ],
  [
    'agents',
    '协作成员',
    'Agents',
    '查看分工、消息、进度和阻塞项',
    'Inspect roles, messages and blockers',
  ],
  [
    'summary',
    '交接摘要',
    'Handoff',
    '整理进度、证据和待办，保留历史',
    'Summarize evidence, progress and next steps',
  ],
  ['skill', '使用技能', 'Use a skill', '输入技能名称和任务', 'Add a skill name and task'],
  ['skills', '技能库', 'Skills', '查看和管理已导入技能', 'Manage installed skills'],
  ['model', '切换模型', 'Model', '选择主模型或子任务模型', 'Choose main and worker models'],
  [
    'permissions',
    '权限与安全',
    'Permissions',
    '查看审批与持续值守设置',
    'Inspect approval and unattended settings',
  ],
  [
    'context',
    '上下文',
    'Context',
    '查看本轮用量、压缩与预算',
    'Inspect usage, compaction and budget',
  ],
  ['files', '工作区文件', 'Files', '查看会话产物与项目文件', 'Browse artifacts and project files'],
  [
    'automation',
    '定时与后台任务',
    'Automations',
    '查看唤醒、日程和运行状态',
    'Manage schedules and background work',
  ],
  ['memory', '记忆', 'Memory', '查看与管理长期记忆', 'Manage persistent memory'],
  ['mcp', '工具连接', 'MCP', '配置浏览器、电脑与外部工具', 'Manage adapters and tool connections'],
  [
    'new',
    '新对话',
    'New chat',
    '沿用当前项目，保留原有记录',
    'Start another conversation in this project',
  ],
  [
    'fork',
    '创建分支',
    'Fork',
    '从最近一次完整答复分支，仍共享项目文件',
    'Branch from the latest complete response',
  ],
  ['settings', '设置', 'Settings', '打开应用设置', 'Open application settings'],
  [
    'help',
    '全部指令',
    'All commands',
    '浏览可用命令和已启用技能',
    'Browse commands and enabled skills',
  ],
  [
    'approve',
    '复核审批',
    'Review approvals',
    '定位待审批或已暂缓操作，逐项确认',
    'Open the actual review request',
  ],
  [
    'archive',
    '归档或恢复',
    'Archive or restore',
    '切换当前对话的归档状态',
    'Keep the conversation and files',
  ],
  ['chat', '普通对话', 'New standalone chat', '不关联项目', 'Start without a project'],
  [
    'compact',
    '压缩上下文',
    'Compact history',
    '本地整理下一轮上下文，保留原始历史',
    'Reduce next-turn context locally',
  ],
  ['feedback', '反馈', 'Feedback', '评价最近答复，仅保存在本机', 'Save feedback locally'],
  [
    'init',
    '初始化项目说明',
    'Initialize instructions',
    '在指定目录新建 AGENTS.md，已有文件不覆盖',
    'Create AGENTS.md without overwriting',
  ],
  ['local', '本地项目', 'Local project', '选择已有本地工作区开始对话', 'Start in a workspace'],
  ['memories', '记忆设置', 'Memories', '管理长期记忆', 'Manage saved memories'],
  [
    'persistent',
    '持续目标',
    'Persistent goal',
    '填写持续推进指令，保留预算与审批',
    'Draft a goal under current limits',
  ],
  ['pet', '桌面伙伴', 'Companion', '显示或隐藏本轮状态伙伴', 'Toggle a small activity companion'],
  ['pin', '置顶或取消置顶', 'Pin or unpin', '切换当前对话置顶状态', 'Toggle this chat’s pin'],
  ['project', '选择项目', 'Choose project', '选择工作区开始新对话', 'Start in a project'],
  [
    'reasoning',
    '推理强度',
    'Reasoning effort',
    '调整当前模型支持的思考强度',
    'Choose a supported reasoning level',
  ],
  ['rename', '重命名', 'Rename', '输入新标题或直接使用 /rename 标题', 'Rename this chat'],
  ['side', '临时旁聊', 'Side chat', '不打断主任务，关闭后清空', 'Ask separately without tools'],
  [
    'status',
    '会话状态',
    'Session status',
    '查看会话 ID、模型、权限和用量',
    'Inspect this chat and its limits',
  ],
  [
    'usage',
    '用量与费用',
    'Usage',
    '汇总本会话的模型调用及已知费用',
    'Show recorded usage and costs',
  ],
  [
    'worktree',
    '新建 Git 工作树',
    'New worktree',
    '从本地 HEAD 新建隔离项目',
    'Create a separate checkout from HEAD',
  ],
  [
    'presets',
    '提示词模板',
    'Prompt presets',
    '本机保存和填入常用提示词',
    'Store and reuse local drafts',
  ],
  ['hooks', '工具钩子', 'Hooks', '配置工具执行前后的钩子', 'Manage tool hooks'],
  [
    'import',
    '导入技能',
    'Import skills',
    '从本地导入 Amadeus 技能',
    'Import a local Amadeus skill',
  ],
  ['delete', '删除对话', 'Delete chat', '核对标题后才能删除', 'Requires title confirmation'],
  ['resume', '查找对话', 'Resume', '选择历史会话并打开，不重放操作', 'Find and open a saved chat'],
  ['config', '配置', 'Configuration', '打开应用设置', 'Open settings'],
  [
    'recap',
    '回顾',
    'Recap',
    '本地查看最近问答、进度及遗留事项',
    'Review recent turns and pending work',
  ],
  ['voice', '语音输入', 'Voice', '选择听写或手动转写', 'Open voice controls'],
  ['btw', '顺便问一句', 'Quick question', '开启临时旁聊', 'Ask a separate question'],
  ['copy', '复制最近答复', 'Copy answer', '复制最近一条完整答复', 'Copy the last complete answer'],
  [
    'export',
    '导出对话',
    'Export chat',
    '导出 Markdown，包含执行记录',
    'Save chat and activity as Markdown',
  ],
  ['raw', '原始文本', 'Raw text', '查看可复制的 Markdown 对话记录', 'Inspect Markdown'],
  ['diff', '改动比较', 'Changes', '查看本对话记录的文件差异', 'Inspect recorded file changes'],
  [
    'mention',
    '引用文件',
    'Mention file',
    '选择工作区文件，将路径加入草稿',
    'Add a scoped file reference',
  ],
  ['daemon', '服务状态', 'Server', '查看本机后台及调度状态', 'Inspect this server'],
  ['rc', '远程控制', 'Remote control', '查看配对设备和远程访问', 'Manage paired devices'],
  [
    'warnings',
    '诊断与警告',
    'Warnings',
    '查看运行错误和未决操作',
    'Review errors and unresolved actions',
  ],
  [
    'cd',
    '切换工作区',
    'Change workspace',
    '在选定项目新开对话，不移动文件',
    'Start another project chat',
  ],
  [
    'pwd',
    '当前工作目录',
    'Working directories',
    '列出当前已授权的项目文件夹',
    'List workspace roots',
  ],
  [
    'debug-config',
    '配置诊断',
    'Config details',
    '仅显示非敏感设置和生效来源',
    'Inspect effective settings without secrets',
  ],
  ['title', '窗口标题', 'Window title', '配置标签页标题', 'Choose the tab title'],
  ['statusline', '状态栏', 'Status line', '切换对话信息和用量显示', 'Select status details'],
  ['theme', '切换主题', 'Theme', '切换浅色或深色', 'Toggle dark and light'],
  ['apps', '应用集成', 'Apps', '查看可用连接和插件', 'Browse connections'],
  ['plugins', '插件', 'Plugins', '管理工具和技能', 'Manage integrations'],
  [
    'quit',
    '关闭窗口',
    'Close window',
    '确认后关闭当前窗口，后台任务继续',
    'Close this window, keep tasks',
  ],
  [
    'exit',
    '退出窗口',
    'Exit window',
    '确认后关闭当前窗口，后台任务继续',
    'Close this window, keep tasks',
  ],
  ['rollout', '会话记录', 'Session log', '查看事件序号、时间和类型', 'Inspect event metadata'],
  [
    'ps',
    '后台命令',
    'Background commands',
    '列出本对话命令和状态',
    'Inspect commands for this chat',
  ],
  [
    'stop',
    '停止后台命令',
    'Stop commands',
    '确认后停止本对话选中的命令',
    'Confirm command cancellation',
  ],
  [
    'clear',
    '清屏新建',
    'Clear view',
    '保留旧记录，开始同项目新对话',
    'Start fresh without deleting',
  ],
  ['subagents', '子任务', 'Subagents', '查看协作成员的执行情况', 'Open the agent center'],
  ['app', '桌面助手', 'Desktop app', '打开桌面操作台', 'Open the desktop console'],
  ['keymap', '快捷键', 'Shortcuts', '查看输入、操作与接管快捷键', 'View keyboard shortcuts'],
  ['queue', '待处理', 'Queue', '查看排队消息与后台任务', 'Inspect pending work'],
  [
    'experimental',
    '实验功能',
    'Experimental features',
    '查看已接入的操作与工具',
    'Browse available features',
  ],
  [
    'setup-default-sandbox',
    '执行环境',
    'Execution sandbox',
    '检查权限与隔离设置',
    'Review execution permissions',
  ],
  ['daybreak', '安全工具', 'Security', '查看安全能力与接入条件', 'Inspect security integrations'],
  ['run', '运行模板', 'Run preset', '选择或填写提示词模板，不会自动发送', 'Draft a saved prompt'],
  ['prompts', '自定义指令', 'Custom prompts', '/prompts:名称 填入保存的模板', 'Use /prompts:name'],
  [
    'fast',
    '快速服务档位',
    'Fast tier',
    '查看当前模型的服务档位支持',
    'Check provider availability',
  ],
  ['cloud', '云端执行', 'Cloud execution', '查看云端运行可用性', 'Check remote execution support'],
  [
    'cloud-environment',
    '云端环境',
    'Cloud environment',
    '查看云工作区支持',
    'Inspect cloud availability',
  ],
  [
    'ide-context',
    '编辑器上下文',
    'IDE context',
    '检查编辑器连接，按需引用文件',
    'Check editor support and attach files',
  ],
  ['ide', '连接编辑器', 'IDE integration', '查看编辑器接入状态', 'Check editor availability'],
  [
    'logout',
    '账号状态',
    'Account sign-out',
    '查看本机登录与凭据管理方式',
    'Inspect account controls',
  ],
  ['tui', '终端界面', 'Terminal UI', '查看终端模式支持', 'Check terminal availability'],
  [
    'dot',
    '悬浮助手',
    'Floating personal agent',
    '唤起 Amadeus Dot · Ctrl+Alt+Shift+D',
    'Show Dot · Ctrl+Alt+Shift+D',
  ],
  ['vim', '模态编辑', 'Vim navigation', '开关输入框简易模态移动', 'Toggle modal cursor navigation'],
  ['disable', '停用模板', 'Disable preset', '管理已保存的模板', 'Manage saved presets'],
  [
    'security',
    '安全集成',
    'Security center',
    '查看本机防护、连接、授权及安全报告',
    'Check local protection, grants and reports',
  ],
] as const;
export type CommandId = (typeof catalogue)[number][0];
export interface Choice {
  id: CommandId;
  label: string;
  hint: string;
  skill?: string;
}
export const isMode = (id: string): id is CommandMode =>
  (commandModes as readonly string[]).includes(id);

export const argumentCommands = new Set<CommandId>([
  'rename',
  'btw',
  'side',
  'persistent',
  'run',
  'prompts',
  'resume',
  'cd',
  'project',
  'local',
  'mention',
  'voice',
  'theme',
  'export',
  'mcp',
  'model',
  'permissions',
  'reasoning',
  'new',
  'clear',
  'fork',
  'ide',
  'title',
  'statusline',
  'keymap',
  'presets',
  'cloud',
  'cloud-environment',
  'fast',
]);
// Do not send a malformed Lab request as an ordinary conversation message.
export const startsLabCommand = (text: string) => /^\s*\/lab(?:\s|$)/i.test(text);
export function parseCommand(text: string) {
  const prompt = /^\/prompts:([^\s/]{1,60})\s*$/u.exec(text);
  if (prompt) return { id: 'prompts' as const, task: prompt[1] };
  const match = /^\/([a-z][a-z0-9-]*)(?=\s|$)/.exec(text);
  const id = catalogue.find((row) => row[0] === match?.[1])?.[0];
  if (!id) return;
  const task = text.slice(id.length + 1).trim();
  if (task && !isMode(id) && !argumentCommands.has(id)) return;
  return { id, task };
}
export function choicesFor(term: string, zh: boolean, skills: UiState['skills'] = []): Choice[] {
  const q = term.toLowerCase().trim();
  const rows: Choice[] = catalogue
    .filter((r) => r.slice(0, 3).some((t) => t.toLowerCase().includes(q)))
    .map(([id, cn, en, hint, help]) => ({ id, label: zh ? cn : en, hint: zh ? hint : help }));
  rows.sort(
    (a, b) =>
      Number(b.id === q) - Number(a.id === q) ||
      Number(b.id.startsWith(q)) - Number(a.id.startsWith(q)),
  );
  for (const s of skills) {
    if (!s.enabled || !s.name.trim() || s.name.length > 120 || /[\r\n]/.test(s.name)) continue;
    if (q && !s.name.toLowerCase().includes(q) && !('skill ' + s.name.toLowerCase()).includes(q))
      continue;
    rows.push({
      id: 'skill',
      skill: s.name,
      label: s.name,
      hint: (s.description || '').slice(0, 100),
    });
  }
  return rows.slice(0, 180);
}
