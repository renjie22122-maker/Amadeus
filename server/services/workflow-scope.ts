import { createHash } from 'node:crypto';
import { commandPolicy, executionSettings } from '../../shared/execution.js';
import type { Conversation } from '../../shared/types.js';
import type { ToolContext } from '../contracts/tool-context.js';

// A result handle is only a locator. Re-resolve live restrictions before a
// downstream call or a ranged read. Never persist paths in the scope stamp.
export function workflowScope(ctx: ToolContext) {
  const c =
    ctx.store.maybe<Conversation>('conversation', ctx.run.conversationId) ?? ctx.conversation;
  const scope = [
    c.id,
    c.projectId,
    c.isolationId,
    c.permission,
    c.allowedTools,
    c.archived,
    c.remoteChatOnly,
    c.remoteMemoryOnly,
    c.webSearch,
    c.teamStrategy,
    ctx.run.commandMode,
    ctx.run.depth,
    ctx.run.recoveryOnly,
    !!ctx.store.maybe('chat-proactive-run', ctx.run.id),
    ctx.files?.roots,
    ctx.scopes,
    commandPolicy(executionSettings(ctx.config.get(), c)),
  ];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}
