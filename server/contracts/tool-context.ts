import type {
  SourcePolicy,
  MediaPort,
  BackgroundPort,
  ConfigurationPort,
  InputPort,
  FilePort,
  KnowledgePort,
  McpPort,
} from './ports.js';
import type { Run, ToolResult, Conversation, Usage, Profile } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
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
export interface WorkflowTransfer {
  /** Only the current host workflow can consume full text. Never persist it in a preview. */
  workflowSpill?: { id: string; bytes: number; full?: string };
  imageDelivery?: { indices: number[]; omitted: number; reason?: 'WORKFLOW_IMAGE_LIMIT' };
}
export interface ToolContext {
  /** Host-only snapshot for a direct read of a declared task artifact. */
  artifactRead?: { path: string; hash?: string };
  sourcePolicy?: SourcePolicy;
  disabledHookIds?: string[];
  hookBudget?: { remaining: number };
  invokeHook?: (hookId: string, command: string, timeoutSeconds: number) => Promise<void>;
  invokeTool?: (
    name: string,
    args: Record<string, unknown>,
    index: number,
  ) => Promise<
    WorkflowTransfer & {
      content: string;
      outcome?: import('../../shared/types.js').ToolOutcome;
      eventId: number;
    }
  >;
  invokeRead?: (
    name: string,
    args: Record<string, unknown>,
    index: number,
  ) => Promise<{
    content: string;
    outcome?: import('../../shared/types.js').ToolOutcome;
    eventId: number;
  }>;
  media: MediaPort;
  background: BackgroundPort;
  callId?: string;
  commitCoordination?: (result: ToolResult) => void;
  bindEffect?: (protocol: 'media-job', jobId: string) => void;
  beforeExecution?: (expectation?: { path: string; sha256: string }) => void;
  auxiliary?: (fn: () => Promise<unknown>, endpoint?: string) => Promise<unknown>;
  reserveSearch?: (
    profile: Profile,
    query: string,
  ) =>
    | {
        maxOutputTokens: number;
        settle(usage: Usage): void;
      }
    | undefined;
  accountWeb?: (usage: Usage, profile: Profile) => void;
  run: Run;
  conversation: Conversation;
  files: FilePort;
  store: Store;
  inputs: InputPort;
  config: ConfigurationPort;
  knowledge: KnowledgePort;
  team: TeamPort;
  mcp: McpPort;
  signal: AbortSignal;
  scopes: string[];
}
