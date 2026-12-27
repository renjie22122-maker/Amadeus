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

export function parseCommand(text: string) {
  const match = /^\/([a-z]+)(?=\s|$)/.exec(text);
  const id = catalogue.find((row) => row[0] === match?.[1])?.[0];
  if (!id) return;
  const task = text.slice(id.length + 1).trim();
  if (task && !isMode(id)) return;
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
  return rows.slice(0, 80);
}
