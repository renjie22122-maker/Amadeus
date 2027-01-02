import type { MediaConnection } from './media.js';
export type Reasoning = 'auto' | 'none' | 'low' | 'medium' | 'high' | 'max';
export type PermissionMode = 'read-only' | 'ask' | 'auto' | 'trusted';
export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'waiting_approval'
  | 'waiting_children'
  | 'completed'
  | 'failed'
  | 'interrupted';
export type Transport = 'openai-chat' | 'anthropic' | 'openai-responses' | 'gemini';
export interface Usage {
  inputReported?: boolean;
  outputReported?: boolean;
  missingReason?: string;
  input: number;
  output: number;
  cached: number;
  /** Provider-reported cache misses, when explicitly supplied. */
  uncached?: number;
  reasoning?: number;
  measured: boolean;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}
export interface ModelMessage {
  /** Host-only markers. Never parse an attachment boundary out of new user text. */
  attachmentPreviewAt?: number;
  attachmentIds?: string[];
  sourceWarnings?: string[];
  contextKind?:
    | 'chat-snapshot'
    | 'runtime-snapshot'
    | 'runtime-advice'
    | 'workflow-guidance'
    | 'task-snapshot'
    | 'skill-snapshot'
    | 'plan-focus'
    | 'source-ledger'
    | 'history-handoff'
    | 'trust-ledger';
  contextSourceCallId?: string;
  contextPatch?: string;
  contextResultHash?: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  calls?: ToolCall[];
  callId?: string;
  reasoning?: string;
  native?: unknown[];
  images?: string[];
}
export type OutputStrategy = 'adaptive' | 'maximum' | 'custom';
export interface Profile {
  id: string;
  name: string;
  transport: Transport;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoning: Reasoning;
  reasoningFormat: 'none' | 'openai' | 'deepseek' | 'anthropic' | 'gemini' | 'qwen4';
  efforts: Reasoning[];
  contextWindow: number;
  outputStrategy?: OutputStrategy;
  outputLimit?: number;
  maxOutputTokens: number;
  timeoutMs: number;
  vision: boolean;
  prices: { input: number | null; output: number | null; cached: number | null };
}
export type PublicProfile = Omit<Profile, 'apiKey'> & { hasKey: boolean };
export interface ToolHook {
  id: string;
  enabled: boolean;
  stage:
    | 'beforeTool'
    | 'afterTool'
    | 'beforeCommand'
    | 'afterCommand'
    | 'beforeCompaction'
    | 'afterCompaction'
    | 'beforeTaskComplete'
    | 'afterTaskComplete'
    | 'beforeMemoryWrite'
    | 'afterMemoryWrite';
  tool: string;
  action: 'deny' | 'notify' | 'command';
  command?: string;
  timeoutSeconds?: number;
  message: string;
  projectId?: string;
}
export interface AgentSpecialist {
  id: string;
  name: string;
  instructions: string;
  skillIds: string[];
  allowedTools: string[];
}
export interface ActionRule {
  id: string;
  enabled: boolean;
  tool: string;
  decision: 'deny' | 'ask';
  projectId?: string;
  pathGlob?: string;
  commandEquals?: string;
  backend?: string;
  reason: string;
}
export interface Settings {
  desktopAssistant?: {
    onDemand?: boolean;
    enabled: boolean;
    speed: 'careful' | 'balanced' | 'quick';
    instructions: string;
  };
  specialists?: AgentSpecialist[];
  actionRules?: ActionRule[];
  hooks?: ToolHook[];

  agentName?: string;
  autoReview?: { profileId: string; timeoutMs: number };
  media?: {
    connections: MediaConnection[];
    transcriptionId: string;
    autoApproveMaxUsd: number | null;
  };
  web?: {
    enabled: boolean;
    searchProfileId: string;
    searchBaseUrl: string;
    searchModel: string;
    timeoutMs: number;
  };
  profiles: Profile[];
  defaultProfileId: string;
  maxParallelRuns: number;
  /** Concurrent model requests across all conversations at the same endpoint. */
  maxEndpointRequests?: number;
  /** Per root run and all its descendants. Zero or omitted means no cap. */
  taskBudget?: {
    maxRequests?: number;
    maxTokens?: number;
    maxUsd?: number;
    maxSeconds?: number;
  };
  /** Cumulative per local same-conversation schedule, across wakes and descendants. */
  goalBudget?: Settings['taskBudget'];
  maxAgentDepth: number;
  maxChildren: number;
  compactionRatio: number;
  dockerImage: string;
  dockerUser?: string;
  dockerLimits?: { memoryMiB: number; pids: number; cpus: number };
  memberWorkspace?: 'copy' | 'git';
  dockerWorkspace?: 'project' | 'snapshot';
  labWorkspacePolicy?: import('./lab-workspace.js').LabWorkspacePolicy;
  hostCommandPolicy?: 'configured' | 'manual' | 'deny';
  collaborativeInterpretation?: boolean;
  modelRecovery?: 'standard' | 'long' | 'always';
  projectDiagnostics?: boolean;
  /** Native, model-boundary recovery plugin. Missing on older installations. */
  recoveryPlugin?: {
    mode: 'off' | 'unattended' | 'all';
    retryMax: number;
    continueMax: number;
    windowMinutes: number;
    resumeOnRestart: boolean;
    resumePlans?: boolean;
  };
  approveFileWrites?: boolean;
  commandBackend: 'approval-host' | 'docker' | 'native-windows' | 'mxc';
  nativePython?: string;
  nativeNetwork?: 'deny' | 'host';
  retrieval?: import('./retrieval.js').RetrievalSettings;
  embedding: { baseUrl: string; apiKey: string; model: string; backend?: 'remote' | 'local' };
  mcp: {
    id: string;
    name: string;
    command: string;
    args: string[];
    transport?: 'stdio' | 'http';
    oauth?: {
      enabled: boolean;
      clientId?: string;
      clientSecretEnv?: string;
      issuer?: string;
      scopes?: string[];
    };
    url?: string;
    bearerTokenEnv?: string;
    headersFromHost?: Record<string, string>;
    envFromHost?: Record<string, string>;
    allowedTools?: string[];
    manualApprovalTools?: string[];
    cwd?: string;
    startupTimeoutSeconds?: number;
    toolTimeoutSeconds?: number;
    enabled: boolean;
    /** Quarantined host adapter. Offline research uses only the bundled Docker service. */
    labOnly?: boolean;
    capability?: 'general' | 'browser' | 'computer';
    builtin?: 'browser' | 'computer';
    browser?: { allowedHosts: string[]; persistSession: boolean };
  }[];
}
export interface Project {
  removedAt?: number | null;
  id: string;
  name: string;
  folders: string[];
  createdAt: number;
}
export interface SubagentModels {
  defaultProfileId: string | null;
  allowedProfileIds: string[];
}
export interface Conversation {
  remoteChatOnly?: boolean;
  /** External chat memory is always isolated to this conversation. */
  remoteMemoryOnly?: boolean;
  remoteSharedKnowledge?: boolean;
  subagentModels?: SubagentModels | null;
  titleGeneration?: { runId: string; state: 'pending' | 'attempted' | 'done' | 'manual' };
  allowedTools?: string[];
  specialistId?: string;
  execution?: { backend: Settings['commandBackend']; network: 'host' | 'deny' } | null;
  isolationId?: string;
  teamMode?: 'auto' | 'hierarchy' | 'host' | 'creative';
  teamStrategy?: 'off' | 'auto' | 'prefer';
  id: string;
  title: string;
  projectId: string | null;
  profileId: string;
  reasoning: Reasoning;
  webSearch?: boolean;
  permission: PermissionMode;
  continuousReview?: boolean;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  archived: boolean;
  parentId: string | null;
  forkEvent: number | null;
  skillIds: string[];
  knowledge: boolean;
  memory: boolean;
  includeUserMemory?: boolean;
  generateMemory?: boolean;
  automaticMemory?: boolean;
  memoryPolicy?: 'inherit' | 'override';
  memoryGenerationTarget?: string;
}
export interface ContextSample {
  fingerprint: string;
  digest: string;
  units: number;
  tokens: number;
  messageCount: number;
  toolsDigest: string;
}
export interface Run {
  desktopAccess?: boolean;
  commandMode?: import('./command-modes.js').CommandMode;
  scheduledTaskId?: string;
  termination?: {
    code: string;
    category: 'limit' | 'stagnation' | 'cancelled' | 'protocol' | 'execution' | 'plan';
    recoverable: boolean;
  };
  recoveredFrom?: string;
  controlTicket?: string;
  recoveryOnly?: boolean;
  executionBlock?: { signature: string; reason: string };
  contextSample?: ContextSample;
  /** Unsummarized prefix from an earlier turn, before accepting new input. */
  historyBoundary?: { count: number; switched: boolean };
  lastContextInputTokens?: number;
  lastContextMeasuredAt?: number;
  id: string;
  conversationId: string;
  status: RunStatus;
  parentRunId: string | null;
  depth: number;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  checkpoints: ModelMessage[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  modelCalls: number;
  estimatedUsd: number | null;
  priceBands?: string[];
  maxSteps: number;
  profileId: string;
  reasoning: Reasoning;
  /** Concrete effort for the current request when Amadeus resolves the selected policy. */
  effectiveReasoning?: Reasoning;
  outputBudget?: { strategy: OutputStrategy; tokens: number; ceiling: number };
  providerFingerprint?: string;
  usageComplete?: boolean;
  unreportedUsageReasons?: Record<string, number>;
}
export interface AgentEvent {
  id: number;
  conversationId: string;
  runId: string | null;
  type: string;
  data: Record<string, any>;
  createdAt: number;
}
export interface PendingInput {
  id: string;
  runId: string;
  conversationId: string;
  kind: 'approval' | 'question';
  payload: Record<string, any>;
  status: 'pending' | 'answered' | 'denied' | 'cancelled' | 'deferred';
  answer: string | null;
  createdAt: number;
}
export interface Attachment {
  sha256?: string;
  messageEventId?: number;
  id: string;
  conversationId: string;
  name: string;
  mime: string;
  size: number;
  path: string;
  text: string;
  createdAt: number;
}
export interface SkillSourceStatus {
  id: string;
  name: string;
  importedVersion?: string;
  localVersion?: string;
  status: 'current' | 'changed' | 'unavailable' | 'invalid' | 'unverified';
  digest?: string;
}
export interface Skill {
  entryHash?: string;
  entryBytes?: number;
  manifest?: {
    version?: string;
    anyBins?: string[];
    requires: string[];
    tools: string[];
    verification: string[];
    hasHooks: boolean;
  };
  categories?: Array<{ id: string; labelEn: string; labelZh: string }>;
  sourceGroup?: string;
  id: string;
  name: string;
  description: string;
  content: string;
  source: string;
  enabled: boolean;
  createdAt: number;
}
export interface Memory {
  reorganization?: { status: string; action?: string; reason?: string; at: number };
  /** Read-only UI projection of the separate source-review audit. */
  relationReview?: {
    status: string;
    outcome?: string;
    at: number;
    relations: Array<{
      id: string;
      relation: string;
      reason: string;
      quote: string;
      otherQuote: string;
    }>;
  };
  basis?: 'self-report' | 'direct-request' | 'agreement' | 'observation' | 'proposal';
  revisionIntent?: 'replace' | 'coexist' | 'uncertain';
  /** Subject within an isolated external chat; not a wider storage scope. */
  chatSubject?: 'participant' | 'conversation' | 'assistant';
  candidateReview?: { status: 'enabled' | 'needs_review' | 'blocked'; reason: string; at: number };
  decayPolicy?: 'auto' | 'stable' | 'time' | 'turns' | 'time-and-turns';
  halfLifeDays?: number;
  halfLifeTurns?: number;
  recallScope?: 'auto' | 'conversation' | 'scope';
  applicability?: 'conversation' | 'scope' | 'uncertain';
  stability?: 'stable' | 'evolving' | 'temporary';
  observedAt?: number;
  experienceOutcome?: 'success' | 'failure';
  reinforcementCount?: number;
  reinforcedAt?: number;
  reinforcedEventId?: number;
  topic?: string;
  automatic?: boolean;
  kind?: 'preference' | 'fact' | 'goal' | 'decision' | 'episode' | 'experience';
  status?: 'candidate' | 'inactive' | 'active' | 'superseded' | 'disputed' | 'forgotten';
  recordedAt?: number;
  validFrom?: number;
  validUntil?: number | null;
  supersedes?: string[];
  sourceRefs?: string[];
  duplicateOf?: string;
  conflictsWith?: string[];
  conflictReviewRequired?: boolean;
  entityId?: string;
  attribute?: string;
  factCardinality?: 'single' | 'multiple';
  value?: string;
  conditions?: string;
  evidence?: { conversationId: string; eventId: number; quote?: string }[];
  sourceConversationId?: string;
  sourceEventId?: number;
  id: string;
  scope: string;
  content: string;
  source: string;
  active: boolean;
  expiresAt: number | null;
  revision: number;
  createdAt: number;
}
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, any>;
  effect: 'read' | 'write' | 'execute' | 'network' | 'coordinate';
}
export interface ToolOutcome {
  status: 'succeeded' | 'denied' | 'not_started' | 'failed' | 'unknown';
  code: string;
  executionStarted?: boolean;
  effectId?: string;
}
export interface ToolResult {
  outcome?: ToolOutcome;
  images?: string[];
  content: string;
  metadata?: Record<string, any>;
}
