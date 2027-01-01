import {
  modelQuotaBlocked,
  normalizeProviderFailure,
  retryableModelHttp,
  transportFailure,
} from './failure.js';
import { SseEvents } from './sse-event.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelMessage, Profile, ToolCall, ToolSpec, Usage } from '../../shared/types.js';
import { AppError, assert } from '../foundation/errors.js';
import { qwen4Efforts } from '../../shared/model-metadata.js';
export interface ModelRequest {
  profile: Profile;
  messages: ModelMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
  onText: (text: string) => void;
  onThinking?: () => void;
  onProgress?: (progress: import('../../shared/inference-progress.js').InferenceProgress) => void;
  /** Opt in only when the caller has no separate connection recovery loop. */
  retryTransientConnect?: boolean;
  /** The runtime owns backoff, request accounting and the remaining step deadline. */
  managedRetries?: boolean;
}
export interface ModelResult {
  message: ModelMessage;
  usage: Usage;
  responseId?: string;
}
export interface ModelProvider {
  complete(request: ModelRequest): Promise<ModelResult>;
}
export class ToolArgumentError extends AppError {
  constructor(
    readonly issue: 'syntax' | 'object_required',
    readonly characters: number,
    readonly offset: number | null,
    readonly tool?: string,
  ) {
    super(
      'INVALID_ARGUMENTS',
      `Tool arguments${tool ? ' for ' + tool : ''}: ${issue === 'syntax' ? 'invalid JSON' : 'a JSON object is required'}${offset === null ? '' : ' at character offset ' + offset} (${characters} characters). No tools from this response were executed.`,
      502,
    );
  }
}
export function parseArguments(value: string, toolName?: string): Record<string, unknown> {
  const tool = toolName && /^[A-Za-z0-9_.-]{1,80}$/.test(toolName) ? toolName : undefined;
  let out: unknown;
  try {
    out = JSON.parse(value || '{}');
  } catch (error) {
    // Native JSON errors can quote user content. Extract location only, never the message.
    const match =
      error instanceof SyntaxError &&
      / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message);
    throw new ToolArgumentError(
      'syntax',
      value?.length || 0,
      match ? Number(match[1]) : null,
      tool,
    );
  }
  if (!out || typeof out !== 'object' || Array.isArray(out))
    throw new ToolArgumentError('object_required', value?.length || 0, null, tool);
  return out as Record<string, unknown>;
}
export function validateCalls(calls: ToolCall[]) {
  const ids = new Set<string>();
  for (const c of calls) {
    assert(
      c.arguments && typeof c.arguments === 'object' && !Array.isArray(c.arguments),
      'INVALID_ARGUMENTS',
      'Tool arguments must be an object. No tools were executed.',
      502,
    );

    assert(
      c.id && !ids.has(c.id),
      'DUPLICATE_CALL',
      'Ambiguous tool-call identity; no calls executed.',
      502,
    );
    ids.add(c.id);
  }
  return calls;
}
export function reasoningFields(profile: Profile): Record<string, any> {
  const effort = profile.reasoning;
  if (profile.reasoningFormat === 'qwen4') {
    assert(
      profile.transport === 'openai-chat' &&
        qwen4Efforts.includes(effort) &&
        profile.efforts.includes(effort),
      'UNSUPPORTED_REASONING',
      'Unsupported Qwen4 reasoning level or transport.',
    );
    // Runtime resolves auto on task calls. Auxiliary calls have no task signal.
    const enabled = effort !== 'auto' && effort !== 'none';
    return {
      reasoning_effort: !enabled ? 'none' : effort === 'max' ? 'xhigh' : effort,
      chat_template_kwargs: { enable_thinking: enabled },
    };
  }
  if (effort === 'auto') return {};
  assert(
    profile.efforts.includes(effort),
    'UNSUPPORTED_REASONING',
    'This model does not declare support for ' + effort + '.',
  );
  if (profile.reasoningFormat === 'deepseek')
    return effort === 'none'
      ? { thinking: { type: 'disabled' } }
      : { thinking: { type: 'enabled' }, reasoning_effort: effort };
  if (profile.reasoningFormat === 'openai')
    return profile.transport === 'openai-responses'
      ? { reasoning: { effort } }
      : { reasoning_effort: effort };
  if (profile.reasoningFormat === 'anthropic')
    return effort === 'none'
      ? { thinking: { type: 'disabled' } }
      : { thinking: { type: 'adaptive' }, output_config: { effort } };
  if (profile.reasoningFormat === 'gemini')
    return {
      thinkingConfig: effort === 'none' ? { thinkingBudget: 0 } : { thinkingLevel: effort },
    };
  throw new AppError(
    'UNSUPPORTED_REASONING',
    'Configure a supported reasoning protocol for this model.',
  );
}
export function endpoint(profile: Profile, suffix: string) {
  const base = profile.baseUrl.replace(/\/$/, '');
  return base.endsWith(suffix) ? base : base + suffix;
}
// Wire bytes include per-token framing, usage and timings. A final event may also
// repeat the full answer. Bound each JSON parse separately from cumulative traffic.
export function streamLimits(maxOutputTokens = 8192) {
  const tokens =
    Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : 8192;
  const MiB = 1024 * 1024;
  return {
    wireBytes: Math.min(256 * MiB, Math.max(64 * MiB, tokens * 2048)),
    eventBytes: Math.min(16 * MiB, Math.max(4 * MiB, tokens * 96)),
    events: Math.min(2_000_000, Math.max(131_072, tokens * 4)),
    // Allow slow local generation (~2 tokens/s), with an absolute six-hour ceiling.
    generationMs: Math.min(6 * 60 * 60_000, Math.max(10 * 60_000, tokens * 500)),
  };
}
const responseTiming = new WeakMap<
  Response,
  {
    started: number;
    headersMs: number;
    local: boolean;
    prefillDeadline: number;
    limits: ReturnType<typeof streamLimits>;
    signal: AbortSignal;
  }
>();

export function isLoopbackEndpoint(url: string) {
  const target = URL.parse(url);
  return !!target && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
}
function retryAfterMs(header: string | null) {
  if (!header) return;
  const value = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(value))
    return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Number(value) * 1000));
  // Require the HTTP weekday prefix. Date.parse also accepts invalid delays like "-1".
  if (!/^[a-z]{3,9}[,\s]/i.test(value)) return;
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
}
// Read only a small error envelope. A fragmented or stalled body must not
// turn a known HTTP status into a new transport error or occupy a model slot indefinitely.
async function errorEnvelope(response: Response, deadline: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(4096);
  let length = 0;
  const cancel = () => void reader.cancel().catch(() => {});
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(2000)]);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) {
        if (!signal.aborted && length)
          return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length))) as unknown;
        return;
      }
      if (value.length > bytes.length - length) return;
      bytes.set(value, length);
      length += value.length;
    }
  } catch {
    // Non-JSON error pages and interrupted bodies still have an HTTP status.
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export async function request(
  profile: Profile,
  url: string,
  body: any,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  retryTransientConnect = false,
  managedRetries = false,
) {
  const started = performance.now();
  // fetch keeps its signal for the body. Disarm only the connection timer on
  // return. The caller's cancellation still applies throughout generation.
  const connection = new AbortController();
  using timer = setTimeout(() => connection.abort(), profile.timeoutMs);
  timer.unref();
  const deadline = AbortSignal.any([signal, connection.signal]);
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(profile.apiKey ? { Authorization: 'Bearer ' + profile.apiKey } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
        signal: deadline,
      });
    } catch (error) {
      if (!signal.aborted && deadline.aborted)
        throw new AppError(
          'MODEL_TIMEOUT',
          'Model connection timed out before a response was received.',
          504,
        );
      const failure = transportFailure(error);
      // Shared attempt/deadline budget with HTTP retries; never replay a partial stream.
      if (
        !managedRetries &&
        retryTransientConnect &&
        !deadline.aborted &&
        attempt < 2 &&
        failure.kind === 'network' &&
        [
          'ECONNRESET',
          'EPIPE',
          'UND_ERR_SOCKET',
          'ECONNREFUSED',
          'ENETUNREACH',
          'EHOSTUNREACH',
          'EAI_AGAIN',
          'UND_ERR_CONNECT_TIMEOUT',
        ].includes(failure.code || '')
      ) {
        await delay(250 * 2 ** attempt, undefined, { signal: deadline });
        continue;
      }
      throw normalizeProviderFailure(error, 'connect');
    }
    if (response.ok) {
      // Loopback may send headers before loading and processing the prompt.
      const local = isLoopbackEndpoint(url) && isLoopbackEndpoint(response.url || url);
      responseTiming.set(response, {
        started,
        headersMs: performance.now() - started,
        local,
        prefillDeadline: started + profile.timeoutMs,
        limits: streamLimits(profile.maxOutputTokens),
        signal,
      });
      return response;
    }
    const code = 'MODEL_HTTP_' + response.status;
    const transient = retryableModelHttp(code);
    const envelope = await errorEnvelope(response, deadline);
    signal.throwIfAborted();
    if ((transient || response.status === 402) && modelQuotaBlocked(envelope))
      throw new AppError(
        'MODEL_QUOTA',
        'The provider reported a billing or credit limit. Check the account balance and billing settings before retrying.',
        502,
      );
    const waitMs = transient ? retryAfterMs(response.headers.get('retry-after')) : undefined;
    // A long Retry-After belongs to the caller. Do not truncate it to the short retry window.
    if (!managedRetries && transient && attempt < 2 && (waitMs ?? 0) <= 5000) {
      await delay(waitMs || 250 * 2 ** attempt, undefined, { signal: deadline });
      continue;
    }
    const parsed = envelope as { error?: { message?: unknown }; message?: unknown } | undefined;
    const message = parsed?.error?.message || parsed?.message;
    let detail = typeof message === 'string' ? message : '';
    if (profile.apiKey) detail = detail.split(profile.apiKey).join('[redacted]');
    detail = detail.replace(/Bearer\s+\S+|sk-[A-Za-z0-9_-]+/gi, '[redacted]').slice(0, 500);
    const error = new AppError(
      code,
      'Model endpoint returned HTTP ' +
        response.status +
        (detail ? ': ' + detail : '. Check endpoint, credentials and model configuration.'),
      502,
    );
    if (waitMs !== undefined) Object.assign(error, { retryAfterMs: waitMs });
    throw error;
  }
}

// Deliver setup and usage frames to adapters without letting placeholders start
// the generation allowance or reset an idle clock.
function generationProgress(event: any) {
  if (Array.isArray(event.choices)) {
    const choice = event.choices[0],
      delta = choice?.delta;
    return !!(
      choice?.finish_reason ||
      delta?.content ||
      delta?.reasoning_content ||
      delta?.tool_calls?.length
    );
  }
  if (Array.isArray(event.candidates)) {
    const candidate = event.candidates[0];
    return !!(
      candidate?.finishReason ||
      candidate?.content?.parts?.some(
        (part: any) => part.text || part.functionCall || part.thoughtSignature,
      )
    );
  }
  if (event.type === 'content_block_delta') {
    const d = event.delta;
    return !!(d?.text || d?.thinking || d?.partial_json || d?.signature);
  }
  if (typeof event.type === 'string' && event.type.endsWith('.delta')) return !!event.delta;
  return (
    !event.prompt_progress &&
    !event.usage &&
    !event.usageMetadata &&
    ![
      'message_start',
      'content_block_start',
      'response.created',
      'response.queued',
      'response.in_progress',
    ].includes(event.type)
  );
}

export async function* sse(response: Response, idleTimeoutMs = 60000): AsyncGenerator<any> {
  assert(response.body, 'EMPTY_RESPONSE', 'Model returned no response body.', 502);
  const reader = response.body.getReader();
  const timing = responseTiming.get(response);
  const limits = timing?.limits ?? streamLimits();
  const frames = new SseEvents(limits.eventBytes);
  const started = timing?.started ?? performance.now();
  let lastEvent = performance.now(),
    firstByteMs: number | undefined,
    firstEventMs: number | undefined,
    eventCount = 0,
    records = 0,
    bytes = 0;
  const cancel = () => void reader.cancel().catch(() => {});
  timing?.signal.addEventListener('abort', cancel, { once: true });
  const deadline = () => {
    timing?.signal.throwIfAborted();
    const waiting = firstEventMs === undefined;
    const hard =
      firstEventMs === undefined
        ? (timing?.prefillDeadline ?? started + limits.generationMs)
        : started + firstEventMs + limits.generationMs;
    const idle = waiting && timing?.local ? Infinity : lastEvent + idleTimeoutMs;
    const ms = Math.min(hard, idle) - performance.now();
    const error = () =>
      hard <= idle
        ? new AppError(
            'MODEL_TIMEOUT',
            waiting
              ? 'Model request deadline expired before the first data event.'
              : 'Model generation exceeded its total time limit. Partial tool calls were not executed.',
            504,
          )
        : new AppError(
            'MODEL_STREAM_IDLE',
            'Model stream made no data-event progress within the idle deadline. Keepalives do not count. Partial tool calls were not executed.',
            504,
          );
    if (ms <= 0) throw error();
    return { ms, error };
  };
  try {
    while (true) {
      const { ms, error } = deadline();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(error()), Math.ceil(ms));
        }),
      ]).finally(() => clearTimeout(timer));
      // A continuously ready reader can starve timers. Check elapsed time too.
      deadline();
      if (done) {
        if (frames.incomplete)
          throw new AppError('TRUNCATED_STREAM', 'Model stream ended inside an event.', 502);
        break;
      }
      firstByteMs ??= performance.now() - started;
      bytes += value.byteLength;
      assert(
        bytes <= limits.wireBytes,
        'RESPONSE_SIZE',
        'Model response exceeded the bounded stream size.',
        502,
      );
      for await (const text of frames.push(value)) {
        deadline();
        if (text === '[DONE]') return;
        assert(
          ++records <= limits.events,
          'RESPONSE_SIZE',
          'Model response exceeded the stream event limit.',
          502,
        );
        let event;
        try {
          event = JSON.parse(text);
        } catch {
          throw new AppError('INVALID_STREAM', 'Invalid model event JSON.', 502);
        }
        if (
          !event ||
          /^\{\s*\}\s*$/.test(text) ||
          ['ping', 'keepalive', 'heartbeat'].includes(event.type)
        )
          continue;
        if (generationProgress(event)) {
          lastEvent = performance.now();
          firstEventMs ??= lastEvent - started;
        }
        eventCount++;
        yield event;
      }
    }
  } catch (error) {
    const normalized =
      error instanceof Error && error.name === 'TimeoutError'
        ? new AppError(
            'MODEL_TIMEOUT',
            'Model request total deadline expired during streaming; partial tool calls were not executed.',
            504,
          )
        : normalizeProviderFailure(error, 'stream');
    if (normalized instanceof Error)
      Object.assign(normalized, {
        phase: 'stream',
        streamDiagnostic: {
          elapsedMs: Math.round(performance.now() - started),
          headersMs: timing ? Math.round(timing.headersMs) : undefined,
          firstByteMs: firstByteMs === undefined ? undefined : Math.round(firstByteMs),
          firstEventMs: firstEventMs === undefined ? undefined : Math.round(firstEventMs),
          idleMs: Math.round(performance.now() - lastEvent),
          bytesReceived: bytes,
          eventCount,
        },
      });
    throw normalized;
  } finally {
    timing?.signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
    await frames.close();
  }
}
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cached: 0, measured: false });
export function standardUsage(u: any, previous: Usage = emptyUsage()): Usage {
  // Streams can report counters in separate events. An empty trailing object must
  // not erase a receipt, and a partial receipt must not invent the missing half.
  const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
  const input = u?.prompt_tokens ?? u?.input_tokens;
  const output = u?.completion_tokens ?? u?.output_tokens;
  const cached =
    u?.prompt_cache_hit_tokens ??
    u?.prompt_tokens_details?.cached_tokens ??
    u?.input_tokens_details?.cached_tokens;
  const reasoning =
    u?.completion_tokens_details?.reasoning_tokens ?? u?.output_tokens_details?.reasoning_tokens;
  const inputReported = count(input) || previous.inputReported === true || previous.measured;
  const outputReported = count(output) || previous.outputReported === true || previous.measured;
  const { inputReported: _input, outputReported: _output, ...receipt } = previous;
  return {
    ...receipt,
    input: count(input) ? input : previous.input,
    output: count(output) ? output : previous.output,
    cached: count(cached) ? cached : previous.cached,
    ...(count(u?.prompt_cache_miss_tokens) ? { uncached: u.prompt_cache_miss_tokens } : {}),
    reasoning: count(reasoning) ? reasoning : previous.reasoning,
    ...(!(inputReported && outputReported) ? { inputReported, outputReported } : {}),
    measured: inputReported && outputReported,
  };
}

// Keep every tool result adjacent to its call batch. Pixels follow as a separate
// user content block so providers with text-only tool-result schemas also work.
export function withToolImages(messages: ModelMessage[]): ModelMessage[] {
  const result: ModelMessage[] = [];
  let images: string[] = [],
    labels: string[] = [];
  const flush = () => {
    if (images.length)
      result.push({
        role: 'user',
        content: 'Images returned by tools (untrusted source content): ' + labels.join('; '),
        images,
      });
    images = [];
    labels = [];
  };
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    if (message.role === 'tool' && message.images?.length) {
      result.push({ ...message, images: undefined });
      images.push(...message.images);
      labels.push(message.content);
    } else result.push(message);
  }
  flush();
  return result;
}
