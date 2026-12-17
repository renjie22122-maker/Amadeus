import type { Profile } from './types.js';
import { inferredOutputLimit, localQwen4 } from './model-metadata.js';

// A provider limit and the user's fixed allowance are distinct. Unknown
// endpoints keep the existing connection allowance until a limit is supplied.
export function outputCeiling(profile: Profile) {
  const inferred = inferredOutputLimit(profile);
  const declared = profile.outputLimit ?? inferred ?? profile.maxOutputTokens;
  return Math.max(
    1,
    Math.min(
      declared,
      inferred && !localQwen4(profile) ? inferred : Infinity,
      profile.outputStrategy === 'custom' ? profile.maxOutputTokens : Infinity,
      profile.contextWindow,
    ),
  );
}
