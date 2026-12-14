import type { FilePort } from '../contracts/ports.js';
import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { inspectEffects } from '../services/recovery.js';
import { deferOutcomeReview, uncertainEffects } from '../services/outcome-review.js';
import type { ToolContext } from '../contracts/tool-context.js';

/** Recheck at model boundaries. A job with a live receipt is still doing its work. */
export async function checkUnattendedOutcomes(ctx: ToolContext) {
  const { run, store, files, conversation } = ctx;
  if (
    run.recoveryOnly ||
    !deferOutcomeReview(run, conversation) ||
    !uncertainEffects(store, conversation.id).length
  )
    return;
  const { unresolved } = await inspectEffects(store, files, conversation.id);
  ctx.signal.throwIfAborted();
  const pending = unresolved.filter((e) => !e.waitingFor).map(({ id, tool }) => ({ id, tool }));
  if (!pending.length) return;
  run.recoveryOnly = true;
  run.checkpoints.push({
    role: 'user',
    contextKind: 'runtime-advice',
    content:
      'Host inspection could not establish these outcomes: ' +
      JSON.stringify(pending) +
      '. This turn is now read-only. Finish independent checks, save concrete evidence once with resolve_effect and report what needs local review. Do not ask for approval, repeat an operation or claim completion.',
  });
  store.put('run', run);
  store.event(conversation.id, run.id, 'recovery.review-needed', { pending, replayed: false });
}
/** Resume preparation never replays incomplete tool calls. */
export async function prepareResume(store: Store, run: Run, files: FilePort) {
  if (run.recoveryOnly) {
    const inspection = await inspectEffects(store, files, run.conversationId);
    run.recoveryOnly = inspection.unresolved.length > 0;
    store.put('run', run);
    store.event(run.conversationId, run.id, 'recovery.inspected', inspection);
  }
  for (const message of run.checkpoints.filter((m) => m.role === 'assistant' && m.calls?.length))
    for (const call of message.calls || [])
      if (!run.checkpoints.some((t) => t.role === 'tool' && t.callId === call.id))
        run.checkpoints.push({
          role: 'tool',
          callId: call.id,
          content:
            'Interrupted before a durable result. Do not assume success or repeat an unknown effect.',
        });
}
