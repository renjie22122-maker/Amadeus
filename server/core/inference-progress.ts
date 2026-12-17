import type { InferenceProgress } from '../../shared/inference-progress.js';

/** Keep the last measured timings for accounting, but publish at most twice a second per phase. */
export function inferenceProgress(
  send: (p: InferenceProgress) => void,
  now = () => performance.now(),
) {
  let phase: InferenceProgress['phase'] | undefined;
  let last = 0;
  let firstText: number | undefined;
  let characters = 0;
  const measurements: Pick<
    InferenceProgress,
    'promptMs' | 'promptTokens' | 'predictedMs' | 'predictedTokens'
  > = {};
  const report = (p: InferenceProgress) => {
    if (phase === 'done') return;
    if (p.promptMs !== undefined && p.promptTokens !== undefined) {
      measurements.promptMs = p.promptMs;
      measurements.promptTokens = p.promptTokens;
    }
    if (p.predictedMs !== undefined && p.predictedTokens !== undefined) {
      measurements.predictedMs = p.predictedMs;
      measurements.predictedTokens = p.predictedTokens;
    }
    const time = now();
    if (phase === p.phase && time - last < 500) return;
    phase = p.phase;
    last = time;
    try {
      send(p);
    } catch {
      // Losing a progress subscriber must not interrupt or replay a model request.
    }
  };
  return {
    measurements,
    report,
    text(text: string) {
      if (!text || measurements.predictedTokens) return;
      const time = now();
      // Exclude the first burst and time spent waiting for the provider. Count visible
      // code points, not stream chunks or estimated model tokens.
      if (firstText === undefined) firstText = time;
      else for (const _ of text) characters++;
      const ms = time - firstText;
      report({
        phase: 'generating',
        ...(ms >= 500 && characters ? { charactersPerSecond: (characters * 1000) / ms } : {}),
      });
    },
  };
}
