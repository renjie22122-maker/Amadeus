/** Ephemeral, numeric-only telemetry. Never relay raw provider frames or generated text. */
export interface InferenceProgress {
  phase:
    'queued' | 'waiting' | 'loading' | 'prefill' | 'thinking' | 'generating' | 'tools' | 'done';
  total?: number;
  cached?: number;
  processed?: number;
  promptMs?: number;
  promptTokens?: number;
  predictedMs?: number;
  predictedTokens?: number;
  charactersPerSecond?: number;
}
export interface InferenceFrame extends InferenceProgress {
  conversationId: string;
  runId: string;
  messageId: string;
  compaction?: boolean;
}

/** A late completion from an obsolete attempt must not hide its replacement. */
export function updateInference(active: Map<string, InferenceFrame>, frame: InferenceFrame) {
  if (frame.phase === 'done') {
    if (active.get(frame.runId)?.messageId !== frame.messageId) return false;
    active.delete(frame.runId);
  } else active.set(frame.runId, frame);
  return true;
}
