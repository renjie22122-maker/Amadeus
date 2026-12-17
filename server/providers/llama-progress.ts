import { setTimeout as delay } from 'node:timers/promises';
import type { InferenceProgress } from '../../shared/inference-progress.js';
import { isLoopbackEndpoint, type ModelRequest } from './protocol.js';

const capabilities = new Map<string, { supported: boolean; until: number }>();
const llama = (r: Response) => /^llama\.cpp(?:$|[ /])/i.test(r.headers.get('server') || '');
function remember(origin: string, supported: boolean, ttl: number) {
  if (capabilities.size >= 32 && !capabilities.has(origin))
    capabilities.delete(capabilities.keys().next().value!);
  capabilities.set(origin, { supported, until: Date.now() + ttl });
}

/** Old or proxied builds may reject an extension. Downgrade *future* calls only. */
export function checkLlamaError(origin: string, error: unknown) {
  if (
    error instanceof Error &&
    /^MODEL_HTTP_(400|422)$/.test((error as { code?: string }).code || '') &&
    /\b(?:return_progress|timings_per_token)\b/.test(error.message)
  )
    remember(origin, false, 60 * 60 * 1000);
}

/** Only opt into nonstandard request fields on a positively identified loopback server.
 * Never send credentials to the probe, follow a redirect or retry the model POST. */
export async function llamaOrigin({ profile, onProgress, signal }: ModelRequest) {
  if (!onProgress || profile.transport !== 'openai-chat' || profile.timeoutMs < 2000) return;
  const u = URL.parse(profile.baseUrl);
  if (
    !u ||
    !['http:', 'https:'].includes(u.protocol) ||
    !isLoopbackEndpoint(profile.baseUrl) ||
    !/^\/v1(?:\/chat\/completions)?\/?$/.test(u.pathname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    return;
  const found = capabilities.get(u.origin);
  if (found && found.until > Date.now()) return found.supported ? u.origin : undefined;
  let supported = false;
  try {
    const r = await fetch(u.origin + '/health', {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(300)]),
    });
    supported = llama(r) && (r.ok || r.status === 503);
    void r.body?.cancel().catch(() => {});
  } catch {
    signal.throwIfAborted();
  }
  remember(u.origin, supported, supported ? 60000 : 10000);
  return supported ? u.origin : undefined;
}

/** Interrogate only this router's own model list, briefly, until the first data frame.
 * A slow response alone doesn't establish that a model is loading. */
export function monitorLoad(origin: string, { profile, signal, onProgress }: ModelRequest) {
  const controller = new AbortController();
  const active = AbortSignal.any([controller.signal, signal]);
  async function check() {
    let loading = false;
    try {
      for (let i = 0; i < 10; i++) {
        await delay(i ? 2000 : 800, undefined, { signal: active });
        const r = await fetch(origin + '/v1/models', {
          headers: profile.apiKey ? { Authorization: 'Bearer ' + profile.apiKey } : {},
          redirect: 'error',
          signal: AbortSignal.any([active, AbortSignal.timeout(800)]),
        });
        if (!r.ok || !llama(r) || !r.body) {
          void r.body?.cancel().catch(() => {});
          break;
        }
        let json = '';
        const decoder = new TextDecoder();
        const reader = r.body.getReader();
        let remaining = 512 * 1024;
        while (true) {
          const { value: part, done } = await reader.read();
          if (done) break;
          if ((remaining -= part.byteLength) < 0) {
            void reader.cancel().catch(() => {});
            return;
          }
          json += decoder.decode(part, { stream: true });
        }
        const models = JSON.parse(json + decoder.decode()).data;
        const state =
          Array.isArray(models) && models.find((m) => m?.id === profile.model)?.status?.value;
        if (active.aborted || state !== 'loading') break;
        loading = true;
        onProgress?.({ phase: 'loading' });
      }
    } finally {
      if (loading && !active.aborted) onProgress?.({ phase: 'waiting' });
    }
  }
  void check().catch(() => {});
  return () => {
    if (!controller.signal.aborted) controller.abort();
  };
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000;
const millis = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 86_400_000;

/** llama.cpp reports processed including cache. Only new prompt tokens were timed. */
export function llamaProgress(event: any): InferenceProgress | undefined {
  const p = event.prompt_progress;
  if (
    p &&
    count(p.total) &&
    p.total &&
    count(p.cache) &&
    count(p.processed) &&
    p.cache <= p.processed &&
    p.processed <= p.total &&
    millis(p.time_ms)
  ) {
    return {
      phase: 'prefill',
      total: p.total,
      processed: p.processed,
      cached: p.cache,
      promptMs: p.time_ms,
      promptTokens: p.processed - p.cache,
    };
  }
  const t = event.timings;
  if (!t || !count(t.predicted_n) || !t.predicted_n || !millis(t.predicted_ms)) return;
  const delta = event.choices?.[0]?.delta;
  return {
    phase: delta?.reasoning_content
      ? 'thinking'
      : delta?.tool_calls?.length
        ? 'tools'
        : 'generating',
    ...(count(t.prompt_n) && millis(t.prompt_ms)
      ? { promptMs: t.prompt_ms, promptTokens: t.prompt_n }
      : {}),
    predictedMs: t.predicted_ms,
    predictedTokens: t.predicted_n,
  };
}
