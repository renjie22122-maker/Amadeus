export interface ContextCheck {
  checkedAt: number;
  tokens: number;
  method: string;
  required: boolean;
  threshold: number;
  softLimit?: number;
  warm?: boolean;
  capacity?: number;
  profileId?: string;
  beforeTokens?: number;
}

export interface ContextReading {
  phase: 'pending' | 'changed' | 'compacting' | 'unresolved' | 'ready';
  budget: { tokens: number; method: string } | null;
  capacity?: number;
  compressionThresholdTokens?: number;
  softLimit?: number;
  beforeTokens?: number;
  compactionCount: number;
}
