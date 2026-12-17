import { AppError } from '../foundation/errors.js';
import type { ModelMessage } from '../../shared/types.js';
import type { Store } from '../storage/store.js';

export const maxContinuations = 8;
const maxCharacters = 2_000_000;
const tailLength = 4096;

// Drop a substantial, exact suffix/prefix overlap only. Keep short punctuation,
// indentation and repeated words intact. Never attempt to splice tool arguments.
export function mergeAnswer(prefix: string, next: string) {
  if (!prefix) return next;
  if (!next.trim() || (prefix.endsWith(next) && next.length >= 8))
    throw new AppError(
      'MODEL_INCOMPLETE',
      'The continuation made no progress. The partial answer is available.',
      502,
    );
  if (next.startsWith(prefix) && prefix.length >= 8) return next;
  const window = Math.min(prefix.length, next.length, tailLength);
  for (let size = window; size >= 8; size--) {
    if (prefix.endsWith(next.slice(0, size))) return prefix + next.slice(size);
  }
  return prefix + next;
}

export function outputStop(error: unknown) {
  if (!(error instanceof AppError)) return;
  if (error.code === 'RESPONSE_SIZE') return 'size';
  if (
    error.code === 'MODEL_INCOMPLETE' &&
    (error as { finishReason?: string }).finishReason === 'length'
  )
    return 'length';
}

// One logical answer across independently metered requests. Only the visible
// text is recoverable. Drafts never enter the user inbox or authorize work.
export class OutputContinuation {
  text = '';
  messageId?: string;
  count = 0;
  constructor(
    private store: Store,
    private runId: string,
    private conversationId: string,
  ) {}
  accept(error: unknown, segment: string, messageId: string) {
    const reason = outputStop(error);
    if (
      !reason ||
      (error as { pendingToolCalls?: number }).pendingToolCalls !== 0 ||
      !segment.trim()
    )
      return false;
    const text = mergeAnswer(this.text, segment);
    if (this.count >= maxContinuations || text.length > maxCharacters)
      throw new AppError(
        'MODEL_INCOMPLETE',
        'Automatic continuation reached its limit. The partial answer is available.',
        502,
      );
    this.messageId = messageId;
    this.text = text;
    this.count++;
    this.store.transaction(() => {
      this.store.put('output-draft', {
        id: this.runId,
        conversationId: this.conversationId,
        messageId,
        text,
      });
      this.store.event(this.conversationId, this.runId, 'model.output_continuation', {
        messageId,
        attempt: this.count,
        limit: maxContinuations,
        reason,
        characters: text.length,
        toolsExecuted: false,
      });
    });
    return true;
  }
  prompt(contextWindow: number): ModelMessage[] {
    if (!this.text) return [];
    const tail = this.text.slice(-Math.min(tailLength, Math.floor(contextWindow / 12)));
    return [
      { role: 'assistant', content: tail },
      {
        role: 'user',
        contextKind: 'runtime-advice',
        content:
          'Host continuation notice, not a new user instruction. The previous visible answer was truncated. Only its ending is shown. Continue from the exact next character. Do not repeat or summarize earlier output, add a preamble, restart a code block, or call tools. Preserve whitespace and finish the requested format. No operations are authorized by this notice.',
      },
    ];
  }
  finish(message: ModelMessage): ModelMessage {
    if (!this.text) return message;
    if (message.calls?.length)
      throw new AppError(
        'MODEL_INCOMPLETE',
        'Unexpected tool call during a text continuation. No tools executed.',
        502,
      );
    const content = mergeAnswer(this.text, message.content);
    if (content.length > maxCharacters)
      throw new AppError('MODEL_INCOMPLETE', 'Combined reply exceeded its safety limit.', 502);
    // Provider-native blocks describe just the last fragment and cannot
    // represent the combined answer in the next turn.
    return { role: 'assistant', content };
  }
  clear() {
    if (!this.count) return;
    this.store.remove('output-draft', this.runId);
    this.count = 0;
    this.text = '';
    this.messageId = undefined;
  }
}
