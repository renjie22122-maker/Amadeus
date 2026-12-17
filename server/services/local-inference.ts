import type { Profile } from '../../shared/types.js';
import { isLoopbackEndpoint } from '../providers/protocol.js';
import type { Store } from '../storage/store.js';

interface PerformanceSample {
  at: number;
  route: string;
  conversationId: string;
  tokensPerSecond?: number;
  input: number;
  cached: number;
}

// No prompts, credentials or timers. A process restart invalidates warm-cache hints.
// An intervening conversation at the same endpoint may evict a single-slot cache.
const recent = new WeakMap<Store, Map<string, PerformanceSample>>();
const active = new WeakMap<Store, Map<string, number>>();
export const warmMs = 8 * 60_000;
const endpoint = (p: Profile) => p.baseUrl.replace(/\/+$/, '');

export function beginForeground(store: Store, p: Profile) {
  if (!isLoopbackEndpoint(p.baseUrl)) return;
  const key = endpoint(p);
  let counts = active.get(store);
  if (!counts) active.set(store, (counts = new Map()));
  const group = counts;
  group.set(key, (group.get(key) ?? 0) + 1);
  return () => {
    const remaining = (group.get(key) ?? 1) - 1;
    if (remaining) group.set(key, remaining);
    else group.delete(key);
  };
}

// Periodic sweeps retry on their next tick without consuming an attempt. Even
// a different model served by the same local router can evict the hot slot.
export function deferMaintenance(store: Store, p: Profile, now = Date.now()) {
  if (!isLoopbackEndpoint(p.baseUrl)) return false;
  const key = endpoint(p);
  if (active.get(store)?.has(key)) return true;
  const last = recentPrefill(store, p);
  return !!last && last.input >= 8192 && now >= last.at && now - last.at < warmMs;
}

export function recentPrefill(store: Store, profile: Profile) {
  return recent.get(store)?.get(endpoint(profile));
}

export function rememberPrefill(store: Store, profile: Profile, sample: PerformanceSample) {
  let samples = recent.get(store);
  if (!samples) recent.set(store, (samples = new Map()));
  const key = endpoint(profile);
  if (samples.size >= 64 && !samples.has(key)) samples.delete(samples.keys().next().value!);
  samples.set(key, sample);
}
