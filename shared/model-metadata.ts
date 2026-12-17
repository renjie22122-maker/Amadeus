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
  const positive = (n: any) => Number.isInteger(n) && n > 0;
  const contextWindow = positive(metadata.contextWindow)
    ? metadata.contextWindow
    : profile.contextWindow;
  // A model ceiling is not a recommendation to generate that much on every request.
  const suggested = efforts?.some((e) => e === 'high' || e === 'max') ? 131072 : 8192;
  const maxOutputTokens = Math.min(
    contextWindow - 1024,
    positive(metadata.maxOutputTokens) ? metadata.maxOutputTokens : profile.maxOutputTokens,
    qwen4 ? profile.maxOutputTokens : Math.max(profile.maxOutputTokens, suggested),
  );
  const result: Profile = {
    ...profile,
    model: metadata.id,
    contextWindow,
    maxOutputTokens,
    ...(profile.model !== metadata.id
      ? { prices: { input: null, output: null, cached: null } }
      : {}),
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
