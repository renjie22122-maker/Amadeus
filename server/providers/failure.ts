import { AppError } from '../foundation/errors.js';
export type FailurePhase = 'connect' | 'stream' | 'request';
export function retryableModelHttp(code: string): boolean {
  return /^MODEL_HTTP_(408|429|500|502|503|504)$/.test(code);
}
// HTTP 429 can mean either a refillable rate limit or a billing block.
// Never interpret prose, arbitrary metadata or an ambiguous quota_exceeded as a billing decision.
const billingBlocks = new Set([
  'insufficient_quota',
  'insufficient_balance',
  'insufficient_credits',
  'credit_balance_too_low',
  'billing_hard_limit_reached',
  'billing_not_active',
  'billing_disabled',
  'billing_account_disabled',
  'payment_required',
]);
export function modelQuotaBlocked(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const outer = payload as Record<string, unknown>;
  return [outer, outer.error].some((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
    return ['code', 'type', 'status'].some((field) => {
      const value = (source as Record<string, unknown>)[field];
      return typeof value === 'string' && billingBlocks.has(value.trim().toLowerCase());
    });
  });
}
const networkCodes = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const tlsCodes = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
// Keep only allowlisted codes. Error messages/URLs can contain credentials or prompts.
export function transportFailure(error: unknown): {
  code?: string;
  kind: 'network' | 'tls' | 'unknown';
} {
  if ((error as { name?: string })?.name === 'AbortError') return { kind: 'unknown' };
  const seen = new Set<unknown>();
  const queue = [error];
  let fetchFailure = false;
  while (queue.length && seen.size < 12) {
    const value = queue.shift();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const e = value as {
      code?: string;
      name?: string;
      message?: string;
      cause?: unknown;
      errors?: unknown[];
    };
    if (tlsCodes.has(e.code || '')) return { kind: 'tls', code: e.code };
    if (networkCodes.has(e.code || '')) return { kind: 'network', code: e.code };
    fetchFailure ||=
      e.name === 'TypeError' && ['fetch failed', 'terminated'].includes(e.message || '');
    if (e.cause) queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors.slice(0, 6));
  }
  return { kind: fetchFailure ? 'network' : 'unknown' };
}
export function normalizeProviderFailure(error: unknown, phase: FailurePhase): unknown {
  if (error instanceof AppError) return error;
  const t = transportFailure(error);
  if (t.kind === 'unknown') return error;
  const normalized = new AppError(
    t.kind === 'tls' ? 'MODEL_TLS' : 'MODEL_NETWORK',
    t.kind === 'tls'
      ? 'Model TLS validation failed. Check the endpoint and certificate configuration.'
      : `Model transport failed during ${phase}${t.code ? ' (' + t.code + ')' : ''}. No tool calls from this incomplete response were executed.`,
    502,
  );
  return Object.assign(normalized, { transportCode: t.code, phase });
}
export function providerFailureDiagnostic(error: unknown, phase: FailurePhase = 'request') {
  const normalized = normalizeProviderFailure(error, phase);
  const e = normalized as {
    code?: string;
    phase?: FailurePhase;
    transportCode?: string;
    retryAfterMs?: number;
    name?: string;
    finishReason?: string;
    outputLimit?: number;
    outputTokens?: number;
    pendingToolCalls?: number;
    streamDiagnostic?: Record<string, unknown>;
  };
  const code =
    e?.code &&
    (/^MODEL_[A-Z0-9_]+$/.test(e.code) ||
      [
        'EMPTY_RESPONSE',
        'INVALID_ARGUMENTS',
        'INVALID_STREAM',
        'TRUNCATED_STREAM',
        'RESPONSE_SIZE',
      ].includes(e.code))
      ? e.code
      : e?.name === 'AbortError'
        ? 'CANCELLED'
        : 'UNCLASSIFIED_ERROR';
  const category =
    code === 'MODEL_NETWORK'
      ? 'network'
      : code === 'MODEL_TLS'
        ? 'tls'
        : code === 'MODEL_TIMEOUT' || code === 'MODEL_STREAM_IDLE'
          ? 'timeout'
          : code === 'MODEL_QUOTA' || code.startsWith('MODEL_HTTP_')
            ? 'http'
            : code === 'CANCELLED'
              ? 'cancelled'
              : 'protocol-or-internal';
  return {
    code,
    category,
    phase:
      e?.phase ||
      (['RESPONSE_SIZE', 'TRUNCATED_STREAM', 'INVALID_STREAM'].includes(code) ? 'stream' : phase),
    transportCode: e?.transportCode,
    ...(retryableModelHttp(code) &&
    typeof e.retryAfterMs === 'number' &&
    Number.isSafeInteger(e.retryAfterMs) &&
    e.retryAfterMs >= 0
      ? { retryAfterMs: e.retryAfterMs }
      : {}),
    ...(e?.streamDiagnostic
      ? {
          stream: Object.fromEntries(
            [
              'elapsedMs',
              'headersMs',
              'firstByteMs',
              'firstEventMs',
              'idleMs',
              'bytesReceived',
              'eventCount',
            ].flatMap((key) => {
              const value = e.streamDiagnostic?.[key];
              return typeof value === 'number' && Number.isFinite(value) && value >= 0
                ? [[key, value]]
                : [];
            }),
          ),
        }
      : {}),
    retryable:
      ['network', 'timeout'].includes(category) ||
      ['TRUNCATED_STREAM', 'INVALID_STREAM'].includes(code) ||
      retryableModelHttp(code),
    ...Object.fromEntries(
      ['answerCharacters', 'reasoningCharacters', 'pendingToolCalls'].flatMap((key) => {
        const value = (e as Record<string, unknown>)?.[key];
        return typeof value === 'number' && Number.isFinite(value) && value >= 0
          ? [[key, value]]
          : [];
      }),
    ),
    ...(code === 'MODEL_INCOMPLETE'
      ? {
          finishReason: ['length', 'stop', 'tool_calls', 'max_tokens'].includes(
            e.finishReason || '',
          )
            ? e.finishReason
            : undefined,
          ...Object.fromEntries(
            ['outputLimit', 'outputTokens', 'pendingToolCalls'].flatMap((key) => {
              const value = (e as Record<string, unknown>)[key];
              return typeof value === 'number' && Number.isFinite(value) && value >= 0
                ? [[key, value]]
                : [];
            }),
          ),
        }
      : {}),
  };
}
