import type { Conversation, Profile, Run } from '../../shared/types.js';

// These settings affect future model requests, not the authority granted to a tool.
export const liveControls = [
  'profileId',
  'reasoning',
  'teamStrategy',
  'teamMode',
  'subagentModels',
  'continuousReview',
] as const;

export function canAdjustRun(c: Conversation, run: Run) {
  return (
    !c.remoteChatOnly &&
    !c.remoteMemoryOnly &&
    !c.archived &&
    !c.parentId &&
    !c.isolationId &&
    !run.parentRunId &&
    !run.depth &&
    !run.scheduledTaskId &&
    !run.recoveredFrom &&
    !run.recoveryOnly &&
    !run.controlTicket
  );
}

export function liveKey(c: Conversation) {
  return JSON.stringify(liveControls.map((key) => c[key]));
}

export function applyLiveProfile(run: Run, profile: Profile) {
  const fingerprint = JSON.stringify([profile.transport, profile.baseUrl, profile.model]);
  if (run.profileId !== profile.id || run.providerFingerprint !== fingerprint) {
    // Keep the current exchange (including complete tool groups) outside the
    // compactable historical prefix when switching in the middle of a turn.
    const prior =
      run.historyBoundary?.count ??
      run.checkpoints.findLastIndex((m) => m.role === 'user' && !m.contextKind);
    if (prior > 1) run.historyBoundary = { count: prior, switched: true };
    // Preserve the tool exchange and receipts. Signatures, internal reasoning
    // and native message blocks belong to the previous provider only.
    run.checkpoints = run.checkpoints.map(({ native, reasoning, ...message }) => {
      if (profile.vision || !message.images?.length) return message;
      const { images, ...plain } = message;
      return {
        ...plain,
        content:
          plain.content + '\n[Image omitted because the selected model has no vision support.]',
      };
    });
  }
  if (
    run.profileId !== profile.id ||
    run.reasoning !== profile.reasoning ||
    run.providerFingerprint !== fingerprint
  ) {
    delete run.contextSample;
    delete run.effectiveReasoning;
    delete run.outputBudget;
    delete run.lastContextInputTokens;
    delete run.lastContextMeasuredAt;
  }
  run.profileId = profile.id;
  run.providerFingerprint = fingerprint;
  run.reasoning = profile.reasoning;
}
