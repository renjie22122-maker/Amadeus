import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { CommandPolicy } from '../../shared/execution.js';
import type { PendingInput, Profile, Run, Settings } from '../../shared/types.js';
import type { MediaConnection, MediaJob } from '../../shared/media.js';

/** Optional caller-owned evidence boundary. Not a claim to detect all contamination. */
export interface SourcePolicy {
  id: string;
  blockedHosts: string[];
  blockedPatterns: string[];
  contentPatterns: string[];
  discardSynthesis: boolean;
}

export interface CommandGuard {
  policyDigest: string;
  validate: () => void;
  validateSources?: (snapshotRoot?: string) => Promise<void>;
}
export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted?: boolean;
  truncated: boolean;
  execution?: {
    backend: string;
    shell: string;
    cwd: string;
    policy?: CommandPolicy;
    policyDigest?: string;
    imageId?: string;
    snapshot?: { files: number; bytes: number; excluded: number; discarded: true };
  };
}

export interface TerminalCursor {
  stdout: number;
  stderr: number;
}
export interface TerminalPosition extends TerminalCursor {
  revision: number;
}
export interface TerminalPage {
  id: string;
  runId: string;
  status: CommandJob['status'];
  stdout: string;
  stderr: string;
  dropped: TerminalCursor;
  next: TerminalCursor;
  more: boolean;
  inputPosition?: TerminalPosition;
  inputOpen: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  error?: string;
}
export interface TerminalLease {
  signal: AbortSignal;
  commit(data: string | null, before: () => void): Promise<void>;
  release(): void;
}
export interface CommandJob {
  id: string;
  runId: string;
  conversationId: string;
  command: string;
  cwd: string;
  status:
    'waiting_approval' | 'running' | 'completed' | 'failed' | 'denied' | 'cancelled' | 'unknown';
  createdAt: number;
  updatedAt: number;
  timeoutSeconds: number;
  effectId: string;
  approvalId?: string;
  explicitlyBackground?: boolean;
  outputEnd?: TerminalCursor;
  terminal?: {
    backend: 'docker' | 'approval-host';
    inputOpen: boolean;
    revision: number;
    mode: 'stdin';
    projectId?: string;
    policyDigest?: string;
    reconnectedAt?: number;
  };
  stdout: string;
  stderr: string;
  result?: CommandResult;
  error?: string;
  errorCode?: string;
  notStarted?: boolean;
  readyText?: string;
  readyObserved: boolean;
}

type MediaReceipt = Pick<
  MediaJob,
  'id' | 'kind' | 'model' | 'status' | 'createdAt' | 'outputs' | 'text' | 'error'
>;
type TaskUpdate = { taskId: string; status: string };

export interface FilePort {
  readonly roots: string[];
  resolve(name: string, write?: boolean): Promise<string>;
  read(name: string, maxBytes?: number): Promise<string>;
  readChunks(name: string, signal?: AbortSignal): AsyncIterable<Buffer>;
  readBytes(name: string, maxBytes?: number): Promise<Buffer>;
  write(name: string, content: string): Promise<string>;
  writeBytes(name: string, content: Buffer): Promise<string>;
  writeChunks(name: string, chunks: AsyncIterable<Uint8Array>): Promise<string>;
  list(name?: string): Promise<{ name: string; type: string }[]>;
}

export interface InputPort {
  request(
    run: Run,
    kind: PendingInput['kind'],
    payload: Record<string, unknown>,
    signal: AbortSignal,
    options?: { id?: string; background?: boolean },
  ): Promise<string>;
}

export interface ConfigurationPort {
  get(): Settings;
  profile(key?: string): Profile;
}

export interface BackgroundPort {
  get(conversationId: string, key: string): CommandJob;
  view(job: CommandJob): CommandJob;
  list(conversationId: string): CommandJob[];
  start(
    run: Run,
    command: string,
    cwd: string,
    seconds: number,
    settings: Settings,
    signal: AbortSignal,
    readyText?: string,
    approval?: { id: string; authorize: (signal: AbortSignal) => Promise<void> },
    delivery?: { detached: boolean },
    guard?: CommandGuard,
    interactive?: { checkAccess: () => void },
  ): CommandJob;
  output(
    conversationId: string,
    key: string,
    cursor: TerminalCursor,
    limit: number,
    signal: AbortSignal,
    seconds?: number,
  ): Promise<TerminalPage>;
  reserveInput(run: Run, key: string, position: TerminalPosition): TerminalLease;
  wait(
    conversationId: string,
    key: string,
    signal: AbortSignal,
    seconds?: number,
    untilReady?: boolean,
  ): Promise<CommandJob>;
  cancel(conversationId: string, key: string): Promise<CommandJob>;
}

export interface KnowledgePort {
  search(
    scopes: string[],
    query: string,
    limit?: number,
    asOf?: number,
    documentIds?: string[],
  ): unknown[];
  diagnosticsAsync(scopes: string[], asOf?: number): Promise<unknown>;
  statisticsAsync(scopes: string[], asOf?: number, memoryBudgetMiB?: number): Promise<unknown>;
  queryReport(
    scopes: string[],
    query: string,
    limit?: number,
    signal?: AbortSignal,
    asOf?: number,
    bypassPolicy?: boolean,
    documentIds?: string[],
    mode?: 'hybrid' | 'lexical',
  ): Promise<{
    results: unknown[];
    retrievalTraceId: string;
    retrievalDiagnostics: Record<string, unknown>;
  }>;
  investigate(
    scopes: string[],
    queries: string[],
    limit?: number,
    signal?: AbortSignal,
    asOf?: number,
    documentIds?: string[],
    requestedBudgetMs?: number,
  ): Promise<{ results: unknown[]; investigationId: string; budget: { stopReason: string } }>;
}

export interface MediaPort {
  get(key: string, conversationId: string): MediaJob;
  connections(): Omit<MediaConnection, 'apiKey'>[];
  connection(key: string): MediaConnection;
  list(conversationId: string): MediaReceipt[];
  public(j: MediaJob): MediaReceipt;
  importLocal(
    source: Buffer | AsyncIterable<Uint8Array>,
    name: string,
    conversationId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<{ reference: string; name: string; mime: string; bytes: number }>;
  submit(args: {
    connectionId: string;
    conversationId: string;
    run?: Run;
    operationKey: string;
    prepared?: (jobId: string) => void;
    prompt: string;
    options?: Record<string, unknown>;
    references?: Record<string, string[]>;
    expectedConnection?: string;
    audio?: { bytes: Buffer; mime: string; name: string };
  }): Promise<MediaReceipt>;
  cancel(key: string, conversationId: string): Promise<MediaReceipt>;
  streamOutput(
    reference: string,
    conversationId: string,
    signal?: AbortSignal,
  ): {
    metadata: { name: string; mime: string; bytes: number; sha256: string };
    chunks: AsyncIterable<Buffer>;
  };
  output(
    reference: string,
    conversationId: string,
  ): Promise<{ bytes: Buffer; mime: string; name: string; sha256: string }>;
}

export interface McpJobPort {
  start(
    run: Run,
    serverId: string,
    tool: string,
    call: (signal: AbortSignal, update: (task: TaskUpdate) => void) => Promise<unknown>,
    signal: AbortSignal,
  ): unknown;
  get(scope: string, key: string): unknown;
  list(scope: string): unknown[];
  resume(scope: string, key: string): Promise<unknown>;
  cancel(scope: string, key: string): Promise<unknown>;
  wait(scope: string, key: string, seconds: number, signal: AbortSignal): Promise<unknown>;
}

export interface McpPort {
  readonly jobs?: McpJobPort;
  list(server: Settings['mcp'][number], scope?: string, signal?: AbortSignal): Promise<Tool[]>;
  call(
    server: Settings['mcp'][number],
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    scope?: string,
    onTask?: (task: TaskUpdate) => void,
  ): Promise<unknown>;
  readResource(
    server: Settings['mcp'][number],
    uri: string,
    scope: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  getPrompt(
    server: Settings['mcp'][number],
    name: string,
    args: Record<string, string>,
    scope: string,
    signal: AbortSignal,
  ): Promise<unknown>;
  catalog(
    server: Settings['mcp'][number],
    kind: 'resources' | 'templates' | 'prompts',
    cursor: string | undefined,
    scope: string,
    signal: AbortSignal,
  ): Promise<unknown>;
}
