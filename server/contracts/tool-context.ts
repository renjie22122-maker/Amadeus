import type { Run, ToolResult, Conversation, Usage, Profile } from '../../shared/types.js';
import type { SourcePolicy } from '../services/source-policy.js';
import type { MediaService } from '../services/media.js';
import type { BackgroundCommands } from '../services/background-commands.js';
import type { Configuration } from '../services/settings.js';
import type { Store } from '../storage/store.js';
import type { Inputs } from '../services/approvals.js';
import type { FileScope } from '../services/paths.js';
import type { Knowledge } from '../services/knowledge.js';
import type { McpHub } from '../services/mcp.js';
export interface TeamPort {
  awaitDiscussion?(
    run: Run,
    signal: AbortSignal,
    afterId?: string,
    seconds?: number,
  ): Promise<unknown>;
  awaitAssignment?(run: Run, signal: AbortSignal): Promise<unknown>;
  spawn(
    parent: Run,
    task: string,
    deliverable: string,
    mode?: 'read-only' | 'isolated',
    controlTicket?: string,
    specialistId?: string,
    profileId?: string,
  ): Promise<string>;
  members?(parent: Run): unknown;
  continueMember?(
    parent: Run,
    key: string,
    message: string,
    ticket?: string,
    profileId?: string,
  ): Promise<unknown>;
  closeMember?(parent: Run, key: string): unknown;
  inspectChanges?(parent: Run, key: string): Promise<any>;
  mergeChanges?(parent: Run, key: string, version: string): Promise<any>;
  wait(parent: Run, keys: string[], signal: AbortSignal): Promise<unknown>;
  message(parent: Run, key: string, message: string): void;
}
export interface ToolContext {
  sourcePolicy?: SourcePolicy;
  disabledHookIds?: string[];
  hookBudget?: { remaining: number };
  invokeHook?: (hookId: string, command: string, timeoutSeconds: number) => Promise<void>;
  invokeTool?: (
    name: string,
    args: Record<string, unknown>,
    index: number,
  ) => Promise<{
    content: string;
    outcome?: import('../../shared/types.js').ToolOutcome;
    eventId: number;
  }>;
  invokeRead?: (
    name: string,
    args: Record<string, unknown>,
    index: number,
  ) => Promise<{
    content: string;
    outcome?: import('../../shared/types.js').ToolOutcome;
    eventId: number;
  }>;
  media: MediaService;
  background: BackgroundCommands;
  callId?: string;
  commitCoordination?: (result: ToolResult) => void;
  bindEffect?: (protocol: 'media-job', jobId: string) => void;
  beforeExecution?: (expectation?: { path: string; sha256: string }) => void;
  auxiliary?: (fn: () => Promise<unknown>) => Promise<unknown>;
  accountWeb?: (usage: Usage, profile: Profile) => void;
  run: Run;
  conversation: Conversation;
  files: FileScope;
  store: Store;
  inputs: Inputs;
  config: Configuration;
  knowledge: Knowledge;
  team: TeamPort;
  mcp: McpHub;
  signal: AbortSignal;
  scopes: string[];
}
