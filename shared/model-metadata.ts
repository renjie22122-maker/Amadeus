import type { Profile, Reasoning } from './types.js';
export const qwen4Efforts: Reasoning[] = ['auto', 'none', 'low', 'high', 'max'];

export function defaultReasoning(
  profile?: Pick<Profile, 'reasoningFormat' | 'reasoning'>,
): Reasoning {
  return profile?.reasoningFormat === 'qwen4' ? profile.reasoning : 'auto';
}

// Only infer the template for the local launcher aliases. OpenAI-compatible
// hosted models can use the same names with a different request protocol.
export function localQwen4(profile: Pick<Profile, 'transport' | 'baseUrl' | 'model'>) {
  return (
    profile.transport === 'openai-chat' &&
    /^qwen4-35b-a3b-(?:128k|256k|512k|1m)$/i.test(profile.model) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(URL.parse(profile.baseUrl)?.hostname ?? '')
  );
}

// Fallbacks stay out of saved capability overrides. The local launcher has no
// declared output cap, so use an application default independent of its context.
export function inferredOutputLimit(
  profile: Pick<Profile, 'transport' | 'baseUrl' | 'model'>,
): number | undefined {
  if (localQwen4(profile)) return 65536;
  if (
    URL.parse(profile.baseUrl)?.origin === 'https://api.deepseek.com' &&
    ['deepseek-flash', 'deepseek-v4-pro'].includes(profile.model)
  )
    return 393216;
  return undefined;
}

export function declaredOutputLimit(value: unknown): number | undefined {
  const tokens = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof tokens === 'number' &&
    Number.isInteger(tokens) &&
    tokens > 0 &&
    tokens <= 10_000_000
    ? tokens
    : undefined;
}

export function matchModel(profile: Profile, metadata: any): Profile {
  const qwen4 =
    localQwen4({ ...profile, model: metadata.id }) ||
    (metadata.id === profile.model &&
      profile.reasoningFormat === 'qwen4' &&
      profile.transport === 'openai-chat');
  const wasQwen4 = profile.reasoningFormat === 'qwen4';
  const supported: Reasoning[] = ['auto', 'none', 'low', 'medium', 'high', 'max'];
  const efforts: Reasoning[] | undefined = metadata.efforts?.length
    ? [
        ...new Set<Reasoning>([
          'auto',
          ...(metadata.thinkingToggle ? ['none' as const] : []),
          ...metadata.efforts.filter((e: any) => supported.includes(e)),
        ]),
      ]
    : undefined;
  const contextWindow =
    Number.isInteger(metadata.contextWindow) &&
    metadata.contextWindow >= 4096 &&
    metadata.contextWindow <= 10_000_000
      ? metadata.contextWindow
      : profile.contextWindow;
  const sameModel = profile.model === metadata.id;
  const outputLimit =
    (sameModel ? profile.outputLimit : undefined) ?? declaredOutputLimit(metadata.maxOutputTokens);
  // Keep the legacy suggestion for new selections separate from the model's
  // declared limit. Rediscovery and custom mode preserve the user's allowance.
  const suggested = efforts?.some((e) => e === 'high' || e === 'max') ? 131072 : 8192;
  const maxOutputTokens =
    sameModel || profile.outputStrategy === 'custom'
      ? profile.maxOutputTokens
      : Math.max(
          256,
          Math.min(
            contextWindow - 1024,
            outputLimit ?? profile.maxOutputTokens,
            qwen4 ? profile.maxOutputTokens : Math.max(profile.maxOutputTokens, suggested),
          ),
        );
  const result: Profile = {
    ...profile,
    model: metadata.id,
    contextWindow,
    maxOutputTokens,
    outputLimit,
    ...(!sameModel ? { prices: { input: null, output: null, cached: null } } : {}),
    ...(!qwen4 && maxOutputTokens > 8192 && efforts?.includes('max')
      ? { timeoutMs: Math.max(profile.timeoutMs, 300000) }
      : {}),
    ...(efforts
      ? { efforts, reasoning: efforts.includes(profile.reasoning) ? profile.reasoning : 'auto' }
      : {}),
    ...(typeof metadata.vision === 'boolean' ? { vision: metadata.vision } : {}),
    ...(metadata.reasoningFormat ? { reasoningFormat: metadata.reasoningFormat } : {}),
  };
  if (qwen4) {
    result.reasoningFormat = 'qwen4';
    result.efforts = [...qwen4Efforts];
    result.reasoning =
      wasQwen4 && qwen4Efforts.includes(profile.reasoning) ? profile.reasoning : 'none';
  } else if (wasQwen4) {
    if (result.reasoningFormat === 'qwen4') result.reasoningFormat = 'none';
    result.efforts = efforts ?? ['auto'];
    result.reasoning = 'auto';
  }
  return result;
}
