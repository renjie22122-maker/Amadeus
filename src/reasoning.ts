import type { Reasoning } from '../shared/types';

const qwen4Names: Record<Exclude<Reasoning, 'medium'>, [string, string]> = {
  auto: ['Auto', '自动'],
  none: ['Off', '关闭'],
  low: ['Light', '轻度'],
  high: ['High', '充分'],
  max: ['Extra high', '极高'],
};

export function qwen4Name(value: string, zh: boolean) {
  return qwen4Names[value as keyof typeof qwen4Names]?.[zh ? 1 : 0] || value;
}
