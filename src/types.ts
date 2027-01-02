import type {
  AgentEvent,
  Attachment,
  Conversation,
  Memory,
  PendingInput,
  Project,
  PublicProfile,
  Run,
  Settings,
  Skill,
} from '../shared/types';
export type RunView = Omit<Run, 'checkpoints'>;
export interface UiState {
  serviceBuild?: {
    version: string;
    commit: string | null;
    dirty: boolean | null;
    builtAt: string | null;
  };
  conversations: Conversation[];
  projects: Project[];
  runs: RunView[];
  skills: Omit<Skill, 'source' | 'content'>[];
  memories: Memory[];
  documents: {
    id: string;
    name: string;
    scope: string;
    characters: number;
    createdAt: number;
    hash: string;
  }[];
  settings: Omit<Settings, 'profiles' | 'embedding'> & {
    editVersion?: string;
    desktopAvailable?: boolean;
    profiles: PublicProfile[];
    embedding: Omit<Settings['embedding'], 'apiKey'> & { hasKey: boolean };
  };
}
export interface TaskBoardView {
  id: string;
  revision: number;
  canContinue?: boolean;
  canRecheck?: boolean;
  superseded?: {
    task: Pick<
      TaskBoardView['tasks'][number],
      'id' | 'title' | 'status' | 'acceptance' | 'note' | 'evidence'
    > & {
      verification?: { eventId: number };
    };
    userEventId: number;
    reason: string;
    replacementIds: string[];
    revision: number;
  }[];
  canSupplement?: boolean;
  previousVerified?: number;
  modelReviewEnabled?: boolean;
  shareProjectChecks?: boolean;
  modelReviewState?: 'pending' | 'complete' | 'failed' | 'limited';
  continuation?: { sourceRunId: string; reportedDone?: number };
  tasks: {
    id: string;
    title: string;
    acceptance: string;
    weight?: number;
    priority?: number;
    status: string;
    gap?: string;
    owner: string | null;
    dependsOn: string[];
    evidence: number[];
    note: string;
    verification?: { status: string; eventId: number; checkedBy: string; independent?: boolean };
    autoReview?: {
      state:
        | 'verified'
        | 'changed'
        | 'missing'
        | 'candidate'
        | 'review-required'
        | 'unavailable'
        | 'oversize';
      checkedAt: number;
      laterRunId?: string;
      evidence?: number[];
      references?: number[];
      matched?: number;
      total?: number;
      reason?: string;
      model?: { verdict: 'supported' | 'gap' | 'uncertain'; reason: string };
      recheck?: {
        state: 'passed' | 'incomplete' | 'blocked';
        reason: string;
        files: number;
        bytes: number;
        receipts: number[];
        segmented: number;
        checkedPaths?: string[];
      };
    };
  }[];
}
export interface ConversationDetail {
  runs?: RunView[];
  hasOlderEvents?: boolean;
  teamAutomation?: any;
  teamRecovery?: any[];
  teamControlEvents?: any[];
  teamSpace?: {
    id: string;
    mode: 'host' | 'creative';
    status: string;
    revision: number;
    maxMessages: number;
    autoEnroll?: boolean;
    reviewRequired?: boolean;
    collaboration?: {
      required: boolean;
      missing: boolean;
      open: number;
      retained: number;
      withdrawn: number;
      items: {
        id: string;
        title: string;
        version: number;
        revision: number;
        state: string;
        author: string;
        reviewers: string[];
        reason?: string;
      }[];
    };
    groups?: { id: string; title: string; purpose: string; members: string[] }[];
    selection?: { by: 'agent' | 'user'; reason: string };
    discussionBudget?: { limit: number; used: number; remaining: number; unit: string };
    roles: Record<string, string>;
    blockers: string[];
    closed: Record<string, string>;
    messages: { id: string; sender: string; recipients?: string[]; text: string; at?: number }[];
  } | null;
  teamScheduling?: {
    enabled: boolean;
    workers: string[];
    maxLoad: number;
    blocked?: { taskId: string; reason: string }[];
    loads?: { runId: string; load: number }[];
  } | null;
  teamMembers?: {
    runId: string;
    name?: string;
    status: string;
    role: string;
    depth: number;
    tasks: string[];
    unresolvedEffects: number;
  }[];
  taskBoard?: TaskBoardView | null;
  previousTaskBoards?: TaskBoardView[];
  nextTaskBoardCursor?: string | null;
  conversation: Conversation;
  events: AgentEvent[];
  inputs: PendingInput[];
  attachments: Omit<Attachment, 'path' | 'text'>[];
  unknownEffects: {
    id: string;
    waitingFor?: { jobId: string; tool: string };
    reviewEvidence?: string;
    run_id: string;
    tool: string;
    args: string;
    state: string;
    result: string | null;
  }[];
  streams: { runId: string; conversationId: string; messageId: string; text: string }[];
}
export type Action = (fn: () => Promise<unknown>) => Promise<unknown>;
