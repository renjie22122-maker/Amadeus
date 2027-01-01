import { labPathPattern } from './lab-policy.js';
export const workspaceLevels = {
  status: 'read',
  list: 'read',
  show: 'read',
  timeline: 'read',
  compare: 'read',
  score: 'read',
  assets: 'read',
  findings: 'read',
  graph: 'read',
  evidence: 'read',
  credentials: 'read',
  report: 'read',
  create: 'write',
  import: 'write',
  archive: 'write',
  restore: 'write',
  rollback: 'write',
  asset: 'write',
  finding: 'write',
  update: 'write',
  link: 'write',
  attest: 'write',
  credential: 'write',
  export: 'export',
} as const;
export type WorkspaceAction = keyof typeof workspaceLevels;
export type WorkspaceLevel = (typeof workspaceLevels)[WorkspaceAction];
export type WorkspaceCommand = {
  action: WorkspaceAction;
  key?: string;
  args: string[];
  level: WorkspaceLevel;
};
export type LabWorkspacePolicy = 'disabled' | 'inspect' | 'manage' | 'confirm-all';

export function workspaceAllowed(
  policy: LabWorkspacePolicy = 'confirm-all',
  level: WorkspaceLevel,
) {
  return (
    policy === 'confirm-all' ||
    (policy === 'inspect' && level === 'read') ||
    (policy === 'manage' && level !== 'export')
  );
}
export const workspaceIntent = (text: string) => /^\/lab\s+workspace\b/i.test(text.trim());
const asset = /^A[1-9]\d{0,5}$/;
const finding = /^F[1-9]\d{0,5}$/;
const choice = /^(yes|no)$/;
const state = /^(open|fixed|accepted)$/;
const version = /^[1-9]\d{0,2}$/;
const page = /^([1-9]\d?|100)$/;
const schema: Partial<Record<WorkspaceAction, RegExp[]>> = {
  compare: [version, version],
  rollback: [version],
  export: [/^(json|md|csv)$/],
  asset: [asset, choice, choice, choice, /^(service|library|device|application|other)$/],
  finding: [
    finding,
    asset,
    /^(low|medium|high|critical)$/,
    state,
    choice,
    /^(config|dependency|identity|data|process|other)$/,
  ],
  update: [finding, state, choice],
  link: [asset, asset, /^(depends-on|related|contains)$/],
  attest: [finding, choice, choice],
  credential: [asset, /^(vault|plaintext|unknown)$/, choice],
};

export function parseLabWorkspace(text: string): WorkspaceCommand | undefined {
  if (text.length > 400 || /[\r\n\0]/.test(text)) return;
  const [prefix, group, verb, key, ...args] = text
    .trim()
    .replaceAll('\\', '/')
    .split(/[ \t]+/);
  if (prefix !== '/lab' || group !== 'workspace' || !Object.hasOwn(workspaceLevels, verb)) return;
  const action = verb as WorkspaceAction;
  const level = workspaceLevels[action];
  if (action === 'list' || action === 'status')
    return key === undefined ? { action, level, args } : undefined;
  if (!key || !/^W[1-9]\d{0,3}$/.test(key)) return;
  if (action === 'import') {
    if (
      args.length !== 1 ||
      args[0].length > 256 ||
      !labPathPattern.test(args[0]) ||
      !args[0].endsWith('lab-inventory.json')
    )
      return;
  } else if (['assets', 'graph', 'credentials', 'findings', 'evidence'].includes(action)) {
    const alias = action === 'findings' || action === 'evidence' ? finding : asset;
    if (
      args.length > 2 ||
      (args.length === 2 && !(alias.test(args[0]) && page.test(args[1]))) ||
      (args.length === 1 && !alias.test(args[0]) && !page.test(args[0]))
    )
      return;
  } else {
    const rules = schema[action] ?? [];
    const minimum = rules.length - Number(action === 'asset' || action === 'finding');
    if (
      args.length < minimum ||
      args.length > rules.length ||
      args.some((v, i) => !rules[i].test(v))
    )
      return;
  }
  return { action, key, level, args };
}
