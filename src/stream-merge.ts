import type { ConversationDetail } from './types';

export type Stream = ConversationDetail['streams'][number];
import type { StreamDelta } from '../shared/live-events.js';
export type { StreamDelta };

/** Offsets count JS UTF-16 units, just like String.slice on both ends. */
export function appendDelta(
  text: string,
  part: Pick<StreamDelta, 'offset' | 'text'>,
): string | null {
  if (part.offset === undefined) return text + part.text;
  const offset = part.offset;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return null;
  const overlap = Math.min(part.text.length, text.length - offset);
  if (text.slice(offset, offset + overlap) !== part.text.slice(0, overlap)) return null;
  return text + part.text.slice(overlap);
}
