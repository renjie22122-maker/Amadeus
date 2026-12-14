import { z } from 'zod';
import { assert, NotStartedError } from '../foundation/errors.js';
import { inspectEffects, waitingForEffect } from '../services/recovery.js';
import {
  attestEffect,
  deferOutcomeReview,
  holdForReview,
  pendingReview,
} from '../services/outcome-review.js';
import type { ToolRegistry } from './registry.js';
const text = (value: unknown) => ({ content: JSON.stringify(value) });
export function installRecovery(registry: ToolRegistry) {
  registry.add({
    name: 'resolve_effect',
    description:
      'Check an interrupted operation against host receipts. Supply concrete inspection evidence. Running jobs return a wait instruction. In scheduled, auto or trusted runs an unverified outcome is saved for later local review. Otherwise ask for confirmation. Never replays or authorizes retry.',
    effect: 'coordinate',
    schema: z.object({ effectId: z.string(), evidence: z.string().trim().min(10).max(4000) }),
    run: async (a, c) => {
      const target = () =>
        c.store.unknownEffects(c.conversation.id).find((e) => e.id === a.effectId);
      assert(target(), 'EFFECT_SCOPE', 'Choose an unresolved effect in this conversation.');
      const inspection = await inspectEffects(c.store, c.files, c.conversation.id);
      c.signal.throwIfAborted();
      const settled = () =>
        text({
          resolved: true,
          automatic: inspection.resolved.includes(a.effectId),
          retryAuthorized: false,
          instruction:
            'The operation is no longer pending. Check actual results before claiming success.',
        });
      const effect = target();
      if (!effect) return settled();
      const waitingFor = waitingForEffect(c.store, effect, c.conversation.id);
      if (waitingFor)
        return text({
          resolved: false,
          status: 'running',
          waitingFor,
          retryAuthorized: false,
          instruction:
            'Wait for this original job with the indicated tool. Do not resubmit, attest or ask for approval.',
        });
      const defer = () => {
        holdForReview(c.store, c.run, effect, a.evidence);
        return text({
          resolved: false,
          status: 'deferred',
          effectId: effect.id,
          retryAuthorized: false,
          instruction:
            'Saved for local review. Finish independent read-only checks and explain the blocker. Do not repeat resolve_effect, ask_user, retry the operation or claim completion.',
        });
      };
      if (
        deferOutcomeReview(c.run, c.conversation) ||
        pendingReview(c.store, c.conversation.id, effect.id)?.runId === c.run.id
      )
        return defer();
      try {
        await c.inputs.request(
          c.run,
          'approval',
          {
            action: 'resolve-effect',
            effectId: effect.id,
            tool: effect.tool,
            evidence: a.evidence,
            reason: 'Confirm the inspected outcome; this does not retry execution.',
          },
          c.signal,
        );
      } catch (error) {
        if (error instanceof NotStartedError && error.code === 'APPROVAL_DENIED')
          return target() ? defer() : settled();
        throw error;
      }
      c.signal.throwIfAborted();
      if (!target()) return settled();
      attestEffect(c.store, effect, c.conversation.id, a.evidence);
      return text({ resolved: true, retryAuthorized: false });
    },
  });
  registry.add({
    name: 'inspect_operations',
    description:
      'Read-only reconciliation of uncertain operations. Checks exact file postimages and host-bound command/media receipts. Unsupported non-idempotent effects require external inspection. Never reruns commands; returns remaining unknown outcomes.',
    effect: 'read',
    schema: z.object({}),
    run: async (_a, c) => text(await inspectEffects(c.store, c.files, c.conversation.id)),
  });
}
