import { onDemandDesktop } from '../../shared/command-modes.js';
import { modeAllows } from './command-mode.js';
import { socialChatTools } from './chat-access.js';
import { deferOutcomeReview } from './outcome-review.js';
import type { ToolContext } from '../contracts/tool-context.js';
import type { ToolSpec } from '../../shared/types.js';
import { executionSettings } from '../../shared/execution.js';
import { policyDigest, commandRequirement } from './sandbox-policy.js';
/** Shared admission policy for registered capabilities; never substitutes for backend enforcement. */
export function capabilityDecision(ctx: ToolContext, name: string, effect: ToolSpec['effect']) {
  const settings = executionSettings(ctx.config.get(), ctx.conversation);
  const explicitDesktop =
    process.platform === 'win32' &&
    !!ctx.config.get().desktopAssistant?.enabled &&
    (ctx.run.commandMode === 'guide' || ctx.run.commandMode === 'computer');
  const nativeDesktop =
    explicitDesktop ||
    (process.platform === 'win32' && onDemandDesktop(ctx.run, ctx.config.get().desktopAssistant));
  const requirement = commandRequirement(name);
  const signature = ctx.run.executionBlock && policyDigest(settings);
  const tests: [boolean, string][] = [
    [!modeAllows(ctx.run.commandMode, name, effect), 'command-mode'],
    [
      name === 'terminal_input' &&
        (!['docker', 'approval-host'].includes(settings.commandBackend) ||
          !!ctx.run.controlTicket ||
          !!ctx.run.scheduledTaskId ||
          !!ctx.conversation.archived ||
          !!ctx.conversation.remoteChatOnly ||
          !!ctx.conversation.remoteMemoryOnly ||
          !!ctx.conversation.remoteSharedKnowledge ||
          (!!ctx.conversation.allowedTools &&
            !ctx.conversation.allowedTools.includes('run_command'))),
      'terminal-scope',
    ],
    [
      [
        'research_lab',
        'inspect_debug_setup',
        'inspect_debug_history',
        'debug_project',
        'python_intelligence',
        'workflow_doctor',
      ].includes(name) &&
        (!!ctx.run.controlTicket ||
          !!ctx.conversation.remoteSharedKnowledge ||
          !!ctx.conversation.remoteChatOnly ||
          !!ctx.conversation.remoteMemoryOnly ||
          ctx.run.depth !== 0 ||
          !!ctx.run.parentRunId ||
          !!ctx.conversation.isolationId),
      'local-coordinator-only',
    ],
    [
      (name === 'debug_project' || name === 'python_intelligence') &&
        (!settings.projectDiagnostics ||
          (name === 'python_intelligence' &&
            (!ctx.conversation.projectId ||
              !!ctx.run.scheduledTaskId ||
              (!!ctx.conversation.allowedTools &&
                !ctx.conversation.allowedTools.includes('debug_project')))) ||
          settings.commandBackend !== 'approval-host' ||
          ctx.run.depth !== 0 ||
          !!ctx.run.parentRunId ||
          !!ctx.conversation.archived ||
          !!ctx.conversation.remoteChatOnly ||
          !!ctx.conversation.remoteMemoryOnly ||
          !!ctx.conversation.isolationId ||
          (!!ctx.conversation.allowedTools &&
            !ctx.conversation.allowedTools.includes('run_command'))),
      'project-diagnostics-disabled',
    ],
    [
      name === 'computer_action' &&
        (!nativeDesktop ||
          !!ctx.run.controlTicket ||
          !!ctx.run.scheduledTaskId ||
          !!ctx.conversation.remoteSharedKnowledge ||
          ctx.run.depth !== 0 ||
          !!ctx.run.parentRunId ||
          !!ctx.run.recoveryOnly ||
          !!ctx.conversation.remoteChatOnly ||
          !!ctx.conversation.remoteMemoryOnly ||
          !!ctx.conversation.isolationId ||
          !!ctx.conversation.archived ||
          ctx.conversation.permission === 'read-only'),
      'desktop-scope',
    ],
    [explicitDesktop && name.startsWith('mcp_'), 'native-desktop-only'],
    [
      !!ctx.store?.maybe('chat-proactive-run', ctx.run.id) &&
        ![
          'read_clock',
          'inspect_chat',
          'inspect_chat_notebook',
          'read_spill',
          'list_chat_members',
          'read_chat_media',
          'read_chat_message',
          'inspect_knowledge_status',
          'prepare_chat_reply',
          'retract_chat_message',
          'search_tools',
          'web_search',
          'fetch_url',
          'search_knowledge',
          'list_knowledge_documents',
          'read_knowledge_document',
          'read_image',
          'read_attachment',
          'office_open',
          'office_query',
          'office_read',
        ].includes(name),
      'proactive-read-only',
    ],
    [
      ctx.conversation.remoteChatOnly === true && !socialChatTools.has(name),
      'remote-chat-capability',
    ],
    [
      !!ctx.conversation.allowedTools && !ctx.conversation.allowedTools.includes(name),
      'tool-not-in-allowed-set',
    ],
    [
      name.startsWith('mcp_') &&
        name !== 'mcp_job' &&
        (ctx.run.depth > 0 ||
          !!ctx.run.recoveryOnly ||
          ctx.conversation.permission === 'read-only'),
      'mcp-scope',
    ],
    [
      name === 'bash' && process.platform === 'win32' && settings.commandBackend !== 'docker',
      'bash-backend',
    ],
    [!!requirement?.container && settings.commandBackend !== 'docker', 'isolated-compute-required'],
    [
      !!requirement &&
        settings.commandBackend === 'approval-host' &&
        settings.hostCommandPolicy === 'deny',
      'host-disabled',
    ],
    [
      !!requirement?.persists &&
        (settings.commandBackend === 'mxc' ||
          (settings.commandBackend === 'docker' && settings.dockerWorkspace === 'snapshot')),
      'durable-output-required',
    ],
    [
      !!requirement && !!signature && ctx.run.executionBlock?.signature === signature,
      'execution-blocked',
    ],
    [effect === 'network' && ctx.config.get().web?.enabled === false, 'network-disabled'],
    [name === 'web_search' && ctx.conversation.webSearch === false, 'web-search-disabled'],
    [
      !!ctx.run.recoveryOnly &&
        !['read', 'network'].includes(effect) &&
        name !== 'resolve_effect' &&
        (name !== 'ask_user' || deferOutcomeReview(ctx.run, ctx.conversation)),
      'recovery-read-only',
    ],
    [
      ['spawn_agent', 'continue_agent'].includes(name) && ctx.conversation.teamStrategy === 'off',
      'delegation-disabled',
    ],
    [
      ctx.run.depth > 0 && !ctx.conversation.isolationId && ['write', 'execute'].includes(effect),
      'child-needs-isolation',
    ],
    [
      ctx.run.depth > 0 && effect === 'execute' && settings.commandBackend === 'approval-host',
      'child-host-execution',
    ],
    [
      ctx.conversation.permission === 'read-only' && ['write', 'execute'].includes(effect),
      'read-only',
    ],
    [effect === 'execute' && !ctx.conversation.projectId, 'project-required'],
  ];
  const denied = tests.find(([match]) => match);
  return { allowed: !denied, reason: denied?.[1] ?? 'eligible', effect };
}

/** Recovery guidance only; admission still uses the live capability decision. */
export function admissionGuidance(reason: string) {
  switch (reason) {
    case 'host-disabled':
      return 'Host commands are disabled. Use available project tools and respect the selected isolation policy.';
    case 'durable-output-required':
      return 'Snapshot commands discard all changes. This tool requires a writable, persistent workspace.';
    case 'command-mode':
      return 'This tool is outside the active command. Stay within the selected mode and do not bypass it.';
    case 'recovery-read-only':
      return 'Inspect uncertain operations using read tools. Execution and memory-check dispositions are deferred during recovery. Report unresolved outcomes without retrying or asking for approval.';
    case 'read-only':
      return 'If a change is needed, ask the owner to switch this conversation from read-only to ask-before-execution. Explain the specific change and target. Do not request full access.';
    case 'tool-not-in-allowed-set':
      return 'If necessary, ask the owner to authorize only this tool for this task in the applicable tool settings.';
    case 'network-disabled':
      return 'If online sources are necessary, ask the owner to enable the relevant web access and explain the destination and purpose.';
    case 'delegation-disabled':
      return 'Continue without delegation if possible; ask the owner only if collaboration is necessary.';
    default:
      return 'Use an allowed alternative or report this boundary. Do not request broad permissions or attempt to bypass it.';
  }
}
