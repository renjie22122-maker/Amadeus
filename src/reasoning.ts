import type { Reasoning } from '../shared/types';

const reasoningNames: Record<Reasoning, [string, string]> = {
  auto: ['Auto', '自动'],
  none: ['Off', '关闭'],
  low: ['Light', '轻度'],
  medium: ['Standard', '标准'],
  high: ['High', '充分'],
  max: ['Extra high', '极高'],
};

export function reasoningName(value: string, zh: boolean) {
  return reasoningNames[value as keyof typeof reasoningNames]?.[zh ? 1 : 0] || value;
}
