import { outputCeiling } from '../../shared/output-budget.js';
import type { Profile } from '../../shared/types.js';
import { providerFailureDiagnostic } from '../providers/failure.js';
import {
  emptyUsage,
  type ModelProvider,
  type ModelRequest,
  type ModelResult,
} from '../providers/protocol.js';

// A review needs a short JSON object, even when the main conversation uses the
// model's full output capacity. Only length and reasoning-only failures need
// more room. Never shorten the evidence to make space for an answer.
export function reviewOutputTokens(
  profile: Profile,
  prompt: string,
  content: string,
  extend: boolean,
) {
  const input = Math.ceil((Buffer.byteLength(prompt) + Buffer.byteLength(content)) / 3);
  const available =
    profile.contextWindow - input - Math.max(256, Math.ceil(profile.contextWindow * 0.02));
  // The estimate can exceed the true token count for a small context window.
  // Keep room for a minimal object, subject to the actual model and user caps.
  return Math.min(outputCeiling(profile), extend ? 8192 : 4096, Math.max(256, available));
}

// This is a veto only. Fragments can never supply authorizing facts. Do not
// turn an existing restriction into a fresh chance to obtain a different answer
// just because a different field is missing or the JSON is unfinished.
export function blocksReviewRepair(text: string) {
  return (
    /"(?:decision|allow)"\s*:/i.test(text) ||
    /"clarification"\s*:\s*"\s*[^"\s]/i.test(text) ||
    /"(?:authorization|risk)"\s*:\s*"(?:none|unknown|critical|high)(?:"|$)/i.test(text) ||
    /"(?:bounded|effectsKnown)"\s*:\s*"?false|"(?:sensitiveData|securityChange)"\s*:\s*"?true/i.test(
      text,
    )
  );
}

function repairableFailure(error: unknown, text: string) {
  if (!(error instanceof Error)) return;
  const failure = providerFailureDiagnostic(error);
  const progress = error as {
    answerCharacters?: number;
    reasoningCharacters?: number;
    pendingToolCalls?: number;
    finishReason?: string;
  };
  if (
    progress.pendingToolCalls ||
    (progress.answerCharacters && progress.answerCharacters !== text.length)
  )
    return;
  if (
    failure.code === 'MODEL_INCOMPLETE' &&
    (failure.finishReason === 'length' || failure.finishReason === 'max_tokens')
  ) {
    if (blocksReviewRepair(text)) return;
    return { code: failure.code, extend: true };
  }
  // Connect/HTTP retries belong to the provider. Never replay a partial
  // transport failure or a safety/content-filter finish as an empty answer.
  if (text.trim() || failure.stream?.eventCount) return;
  if (failure.code === 'EMPTY_RESPONSE')
    return { code: failure.code, extend: !!progress.reasoningCharacters };
  if (progress.reasoningCharacters) return;
  if (
    (failure.code === 'MODEL_INCOMPLETE' && progress.finishReason === '') ||
    (failure.phase === 'stream' &&
      failure.stream?.eventCount === 0 &&
      ['MODEL_NETWORK', 'MODEL_STREAM_IDLE', 'TRUNCATED_STREAM', 'INVALID_STREAM'].includes(
        failure.code,
      ))
  )
    return { code: failure.code, extend: false };
}

export type ReviewResponse =
  | ModelResult
  | {
      failure: { code: string; extend: boolean };
      usage: ModelResult['usage'];
    };

// Classify once inside the shared flight, where streamed deltas are observable.
// Never pass partial output into the next prompt, the log or the approval record.
export async function completeReview(
  provider: ModelProvider,
  request: Omit<ModelRequest, 'onText'>,
  canRepair: boolean,
): Promise<ReviewResponse> {
  let text = '';
  const limit = 32768;
  try {
    const result = await provider.complete({
      ...request,
      onText: (delta) => {
        if (canRepair && text.length <= limit) text += delta.slice(0, limit + 1 - text.length);
      },
    });
    if (
      canRepair &&
      !result.message.calls?.length &&
      !result.message.content.trim() &&
      !text.trim()
    )
      return {
        failure: {
          code: 'EMPTY_RESPONSE',
          extend: !!(result.usage.reasoning || result.message.reasoning),
        },
        usage: result.usage,
      };
    return result;
  } catch (error) {
    if (!canRepair || request.signal.aborted || text.length > limit) throw error;
    const failure = repairableFailure(error, text);
    if (!failure) throw error;
    const usage = (error as { usage?: ModelResult['usage'] }).usage ?? emptyUsage();
    return { failure, usage };
  }
}
