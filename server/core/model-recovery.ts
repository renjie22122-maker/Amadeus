import { retryableModelHttp, transportFailure } from '../providers/failure.js';
import type { Profile, Settings } from '../../shared/types.js';
import { AppError } from '../foundation/errors.js';

// Only failed model requests are retried. Never use this for tool execution.
export function transientModelFailure(error: unknown): boolean {
  if (error instanceof AppError) {
    if (retryableModelHttp(error.code)) return true;
    if (
      [
        'MODEL_NETWORK',
        'MODEL_TIMEOUT',
        'MODEL_STREAM_IDLE',
        'TRUNCATED_STREAM',
        'INVALID_STREAM',
      ].includes(error.code)
    )
      return true;
    if (error.code === 'MODEL_INCOMPLETE')
      return (error as AppError & { finishReason?: string }).finishReason === '';
    return false;
  }
  return transportFailure(error).kind === 'network';
}
export const modelReconnectDelay = (attempt: number) =>
  Math.min(2000 * 2 ** Math.max(0, attempt - 1), 30000);

/** One model step shares its request timeout across transport retries, not tools or the whole task. */
export function remainingModelTime(deadline: number, now = Date.now()): number {
  return Math.max(0, deadline - now);
}
export function canReconnectModel(attempts: number, deadline: number, now = Date.now()): boolean {
  return attempts < 5 && remainingModelTime(deadline, now) > modelReconnectDelay(attempts + 1);
}

const cooldowns = [30_000, 90_000, 180_000, 300_000];
const recoveryWindow = 30 * 60_000;

export function longRecoveryEnabled(
  mode: Settings['modelRecovery'],
  scheduled: boolean,
  successfulSteps: number,
  elapsedMs: number,
) {
  if (mode === 'standard') return false;
  return (
    mode === 'always' ||
    scheduled ||
    successfulSteps >= 8 ||
    (successfulSteps > 0 && elapsedMs >= 15 * 60_000)
  );
}

// One instance per run. Only the failed provider request is eligible.
// Cooling down releases both model slots. It does not reset task budgets or replay a tool batch.
export class ModelRecovery {
  private deadline = 0;
  private quick = 0;
  private extended = 0;
  private totalExtended = 0;
  private until = 0;
  successfulSteps = 0;

  start(timeoutMs: number, now = Date.now()) {
    this.deadline ||= Math.min(now + timeoutMs, this.until || Infinity);
    return remainingModelTime(this.deadline, now);
  }

  success() {
    this.successfulSteps++;
    this.nextSegment();
  }

  // A delayed plugin request gets a fresh transport deadline, never five more fast retries.
  handoff(until: number) {
    this.quick = 5;
    this.deadline = 0;
    this.until = until;
  }

  nextSegment() {
    this.deadline = this.quick = this.extended = this.until = 0;
  }

  // A service restart must not grant five fresh fast retries for the same request.
  get quickAttempts() {
    return this.quick;
  }
  resume(quick: number, until: number) {
    this.quick = quick;
    this.deadline = 0;
    this.until = until;
  }

  retry(error: unknown, allowExtended: boolean, taskDeadline?: number, now = Date.now()) {
    if (
      !this.deadline ||
      !transientModelFailure(error) ||
      (error as { pendingToolCalls?: number } | null)?.pendingToolCalls
    )
      return;
    const hint = (error as { retryAfterMs?: number }).retryAfterMs;
    const requested = typeof hint === 'number' && Number.isFinite(hint) && hint > 0 ? hint : 0;
    const remainingMs = remainingModelTime(Math.min(this.deadline, taskDeadline ?? Infinity), now);
    const delay = Math.max(requested, modelReconnectDelay(this.quick + 1));
    if (!this.extended && canReconnectModel(this.quick, this.deadline, now) && delay < remainingMs)
      return {
        attempt: ++this.quick,
        maxAttempts: 5,
        delayMs: delay,
        remainingMs,
        extended: false,
      };

    if (
      !allowExtended ||
      this.totalExtended >= 8 ||
      this.extended >= cooldowns.length ||
      (error instanceof AppError && error.code === 'INVALID_STREAM')
    )
      return;
    const delayMs = Math.max(requested, cooldowns[this.extended]);
    this.until ||= Math.min(now + recoveryWindow, taskDeadline ?? Infinity);
    if (now + delayMs >= this.until) return;
    this.totalExtended++;
    this.deadline = 0;
    return {
      attempt: ++this.extended,
      maxAttempts: cooldowns.length,
      delayMs,
      remainingMs: this.until - now,
      extended: true,
    };
  }
}

// A wire-size overflow can be entirely reasoning or transport overhead.
// Keep the original profile intact, including any explicitly selected reasoning level.
export function smallerResponse(profile: Profile, attempt: number): Profile {
  if (!attempt) return profile;
  const maxOutputTokens = Math.max(
    1,
    Math.min(Math.floor(profile.maxOutputTokens / 2 ** attempt), attempt === 1 ? 8192 : 4096),
  );
  return {
    ...profile,
    maxOutputTokens,
    reasoning:
      profile.reasoning === 'auto' &&
      profile.reasoningFormat !== 'none' &&
      profile.efforts.includes('low')
        ? 'low'
        : profile.reasoning,
  };
}
