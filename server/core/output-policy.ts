import type { Profile, Run, ToolSpec } from '../../shared/types.js';
import { outputCeiling } from '../../shared/output-budget.js';
import { isLoopbackEndpoint } from '../providers/protocol.js';
import { contextBudget, profileKey } from './context-budget.js';
import type { Store } from '../storage/store.js';

const speeds = new WeakMap<Store, Map<string, number>>();
export function recordGenerationRate(
  store: Store,
  p: Profile,
  tokens: number,
  milliseconds: number,
) {
  if (tokens < 128 || milliseconds < 500) return;
  const rate = (1000 * tokens) / milliseconds;
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 5000) return;
  let values = speeds.get(store);
  if (!values) speeds.set(store, (values = new Map()));
  const key = profileKey(p);
  const prior = values.get(key);
  if (values.size >= 64 && !values.has(key)) values.delete(values.keys().next().value!);
  values.set(key, prior ? prior * 0.75 + rate * 0.25 : rate);
}

// Plan before compaction. Leave a small usable output reserve when the
// existing input is too large; ContextManager then trims only eligible history.
export function outputProfile(
  store: Store,
  run: Run,
  p: Profile,
  tools: ToolSpec[],
  difficulty: 'none' | 'low' | 'high',
  extensions: number,
  extraInput = 0,
): Profile {
  const strategy = p.outputStrategy ?? 'adaptive';
  const ceiling = outputCeiling(p);
  const budget = contextBudget(run.checkpoints, tools, p, 1, run.contextSample);
  const room = p.contextWindow - budget.tokens - budget.margin - extraInput;
  const floor = Math.min(2048, Math.floor(p.contextWindow / 8));
  let target = ceiling;
  if (strategy === 'adaptive') {
    const local = isLoopbackEndpoint(p.baseUrl);
    const level =
      p.reasoning === 'max'
        ? 3
        : p.reasoning === 'high' || difficulty === 'high'
          ? 2
          : difficulty === 'low' || p.reasoning === 'low' || p.reasoning === 'medium'
            ? 1
            : 0;
    // Keep latency-sensitive local replies relatively short. The allowance
    // is a ceiling, not an instruction to generate this many tokens.
    target = (local ? 8192 : 32768) * 2 ** level;
    const speed = speeds.get(store)?.get(profileKey(p));
    if (speed) {
      const seconds = Math.max(120, Math.min(900, p.timeoutMs / 1000));
      const paced = Math.max(local ? 4096 : 8192, Math.floor((speed * seconds) / 1024) * 1024);
      target = Math.min(target, paced * (level >= 2 ? 2 : 1));
    }
    target *= 2 ** Math.min(extensions, 4);
  }
  const tokens = Math.max(1, Math.floor(Math.min(ceiling, target, Math.max(floor, room - 256))));
  run.outputBudget = { strategy, tokens, ceiling };
  return { ...p, maxOutputTokens: tokens };
}

// Only an automatic selection may spend less on reasoning during an empty
// repair. Never change explicit effort or the saved conversation preference.
export function repairEffort(profile: Profile, automatic: boolean, emptyStops: number): Profile {
  if (
    !emptyStops ||
    !automatic ||
    profile.reasoningFormat === 'none' ||
    profile.reasoning === 'none'
  )
    return profile;
  if (emptyStops > 1 && profile.efforts.includes('none')) return { ...profile, reasoning: 'none' };
  if (profile.efforts.includes('low')) return { ...profile, reasoning: 'low' };
  return profile;
}
