import { createHash } from 'node:crypto';
import type { ToolSpec, Settings } from '../../shared/types.js';
import type { ToolContext } from '../contracts/tool-context.js';
import { isQuarantinedMcp } from '../../shared/lab-policy.js';
import { interactionTarget } from '../../shared/command-modes.js';
import { workflowScope } from '../services/workflow-scope.js';
import { browserManual } from '../services/browser-policy.js';
import { capabilityDecision } from '../services/capability-kernel.js';

type Server = Settings['mcp'][number];
interface Entry extends ToolSpec {
  external: {
    serverId: string;
    tool: string;
    manualApprovalRequired: boolean;
    schemaOmitted: boolean;
  };
}
type Page = { expires: number; specs: Entry[]; limited: boolean };
const scopes = new WeakMap<object, Map<string, Page>>();
export function catalogScope(c: ToolContext, s: Server) {
  const live = c.store.maybe<typeof c.conversation>('conversation', c.conversation.id);
  const config = c.config.get();
  const target = (id: string | undefined) => {
    const p = config.profiles?.find((x) => x.id === (id || config.defaultProfileId));
    return [id, p?.id, p?.baseUrl, p?.model];
  };
  return createHash('sha256')
    .update(
      JSON.stringify([
        c.run.id,
        workflowScope(
          c.run.conversationId ? c : { ...c, run: { ...c.run, conversationId: c.conversation.id } },
        ),
        target(c.run.profileId),
        target(live?.profileId),
        live?.remoteSharedKnowledge,
        live?.archived,
        c.run.desktopAccess,
        c.run.controlTicket,
        s,
      ]),
    )
    .digest('hex');
}
function visible(c: ToolContext, s: Server) {
  const conversation =
    c.store.maybe<typeof c.conversation>('conversation', c.conversation.id) || c.conversation;
  const live = { ...c, conversation };
  const target = interactionTarget(c.run.commandMode);
  return (
    !!c.run.id &&
    c.run.conversationId === c.conversation.id &&
    s.enabled &&
    !isQuarantinedMcp(s) &&
    (!target || s.builtin === target) &&
    !conversation.archived &&
    !conversation.remoteChatOnly &&
    !conversation.remoteMemoryOnly &&
    !conversation.remoteSharedKnowledge &&
    c.run.depth === 0 &&
    !c.run.parentRunId &&
    !c.run.recoveryOnly &&
    c.run.commandMode !== 'lab' &&
    !(c.run.desktopAccess && s.builtin === 'computer') &&
    capabilityDecision(live, 'mcp_tools', 'coordinate').allowed &&
    capabilityDecision(live, 'mcp_call', 'coordinate').allowed
  );
}
// Only approved mcp_tools results populate this short-lived cache. No subprocess,
// OAuth, remote embedding request or durable catalog is created by a search.
export function indexMcp(
  c: ToolContext,
  s: Server,
  tools: ReadonlyArray<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>,
) {
  if (!visible(c, s)) return;
  const key = catalogScope(c, s);
  const cache = scopes.get(c.store) || new Map<string, Page>();
  scopes.set(c.store, cache);
  cache.delete(key);
  if (cache.size >= 24) cache.delete(cache.keys().next().value!);
  const page: Page = { specs: [], limited: false, expires: Date.now() + 15 * 60000 };
  const names = new Set<string>();
  let bytes = 0;
  for (const tool of tools) {
    if (s.allowedTools && !s.allowedTools.includes(tool.name)) continue;
    if (names.has(tool.name)) continue;
    names.add(tool.name);
    if (page.specs.length >= 200 || bytes >= 256 * 1024) {
      page.limited = true;
      break;
    }
    if (
      !tool.name ||
      /[\uD800-\uDFFF]/u.test(tool.name) ||
      tool.name.length > 160 ||
      /[\x00-\x1f]/.test(tool.name)
    )
      continue;
    const schema = JSON.stringify(tool.inputSchema || {});
    const schemaOmitted = Buffer.byteLength(schema) > 8192;
    const item: Entry = {
      name: 'mcp:' + encodeURIComponent(s.id) + ':' + encodeURIComponent(tool.name),
      description: (
        s.name.slice(0, 80) +
        ' ' +
        tool.name +
        ' ' +
        (tool.description || '').slice(0, 400)
      ).replace(/[\x00-\x1f]/g, ' '),
      effect: 'coordinate',
      parameters: schemaOmitted ? {} : JSON.parse(schema),
      external: {
        serverId: s.id,
        tool: tool.name,
        schemaOmitted,
        manualApprovalRequired:
          !!s.manualApprovalTools?.includes(tool.name) ||
          browserManual(s.builtin, tool.name) ||
          !!(c.run.desktopAccess && s.capability === 'computer'),
      },
    };
    page.specs.push(item);
    bytes += Buffer.byteLength(JSON.stringify(item));
  }
  cache.set(key, page);
}
export function approvedMcp(c: ToolContext) {
  const cache = scopes.get(c.store);
  const specs: Entry[] = [];
  let limited = false;
  if (cache)
    for (const s of c.config.get().mcp || []) {
      if (!visible(c, s)) continue;
      const key = catalogScope(c, s);
      const page = cache.get(key);
      if (!page) continue;
      if (page.expires <= Date.now()) {
        cache.delete(key);
        continue;
      }
      if (page.limited) limited = true;
      const available = 400 - specs.length;
      if (available < page.specs.length) limited = true;
      specs.push(...page.specs.slice(0, available));
    }
  return { specs, limited };
}
