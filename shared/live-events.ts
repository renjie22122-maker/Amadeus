import type { AgentEvent } from './types.js';

export type StreamDelta = {
  conversationId: string;
  runId: string;
  messageId: string;
  text: string;
  /** UTF-16 length before this chunk. Absent on older services. */
  offset?: number;
};

export type LiveFrame =
  { kind: 'agent'; value: AgentEvent } | { kind: 'delta'; value: StreamDelta };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Tolerate new event kinds while rejecting incomplete envelopes and invalid stream cursors. */
export function decodeFrame(kind: LiveFrame['kind'], text: string): LiveFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!record(value) || typeof value.conversationId !== 'string') return null;
  const { conversationId, runId, messageId, offset } = value;
  if (kind === 'delta') {
    if (
      typeof runId !== 'string' ||
      typeof messageId !== 'string' ||
      typeof value.text !== 'string'
    )
      return null;
    if (
      offset !== undefined &&
      (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    )
      return null;
    return { kind, value: { conversationId, runId, messageId, text: value.text, offset } };
  }
  const { id, type, data, createdAt } = value;
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    (runId !== null && typeof runId !== 'string') ||
    typeof type !== 'string' ||
    !record(data) ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  )
    return null;
  if (type === 'conversation.title' && typeof data.title !== 'string') return null;
  if (type === 'assistant.message' && typeof data.text !== 'string') return null;
  return { kind, value: { id, type, data, createdAt, conversationId, runId } };
}
