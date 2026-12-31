import type { FilePort } from '../contracts/ports.js';
import { deliveryEvidence } from '../services/delivery-evidence.js';
import type { Run, ModelMessage } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { Verification } from '../services/verification.js';
import { assert } from '../foundation/errors.js';
import { outstanding, reconcileFileGoals } from '../services/deferred-work.js';
import { readyTasks } from './plan-focus.js';
import { TaskBoard } from '../services/task-board.js';
// Host completion authority. No model calls, scheduling or command execution.
export async function finalizeRun(
  store: Store,
  run: Run,
  files: FilePort,
  candidate?: { signal: AbortSignal; message: ModelMessage; messageId: string },
): Promise<'completed' | 'input_pending' | 'interrupted'> {
  const pending = () => {
    candidate?.signal.throwIfAborted();
    return (
      store.hasPendingInbox('user-inbox', run.id) || store.hasPendingInbox('runtime-inbox', run.id)
    );
  };
  if (pending()) return 'input_pending';
  const unresolved = run.recoveryOnly && store.unknownEffects(run.conversationId).length;
  if (!unresolved && store.eventsForRun(run.id, ['input.deferred']).length)
    await reconcileFileGoals(store, run, files, candidate?.signal);
  const deferred = outstanding(store, run).length;
  if (unresolved || deferred) {
    // A held method is not an explanation for every outstanding deliverable.
    // Report open checks alongside it without marking any approval resolved.
    const assessment =
      !unresolved && deferred ? deliveryEvidence(store, run, 'progress') : undefined;
    const open = assessment?.blockers.tasks.length ?? 0;
    return store.transaction(() => {
      if (pending()) return 'input_pending' as const;
      if (assessment && open)
        store.event(run.conversationId, run.id, 'delivery.assessed', assessment);
      if (candidate) {
        store.appendCheckpoint(run.id, candidate.message);
        store.event(run.conversationId, run.id, 'assistant.message', {
          messageId: candidate.messageId,
          text: candidate.message.content,
          final: false,
          incomplete: true,
        });
      }
      const reason: NonNullable<Run['termination']> = {
        code: unresolved ? 'OUTCOME_UNKNOWN' : 'DECISIONS_DEFERRED',
        category: 'execution',
        recoverable: true,
      };
      store.transition(
        run.id,
        'interrupted',
        unresolved
          ? 'Read-only inspection finished. Some operation outcomes remain unresolved; no side effects were replayed.'
          : 'Decisions deferred: ' +
              deferred +
              '. Deferred actions were not executed.' +
              (open
                ? ' Plan checks open: ' +
                  open +
                  '. Review remaining work separately from the held actions.'
                : ''),
        reason,
      );
      const work =
        !unresolved && deferred ? readyTasks(store, new TaskBoard(store).get(run), run) : undefined;
      store.event(run.conversationId, run.id, 'run.termination', {
        ...reason,
        ...(work
          ? {
              decisionLinks: work.decisionLinks,
              independentCandidates: [...work.ready, ...work.checks].map((t) => t.id),
            }
          : {}),
      });
      return 'interrupted' as const;
    });
  }
  assert(
    !store.unknownEffects(run.conversationId).length,
    'OUTCOME_UNKNOWN',
    'An operation has an unknown outcome. Inspect it before treating the task as complete.',
  );
  assert(
    !store
      .recoveryActions(run.id)
      .some((r) => ['executing', 'waiting-action', 'waiting-check', 'unknown'].includes(r.status)),
    'RECOVERY_PENDING',
    'Recovery is pending or unknown. Inspect its recorded job and continue the same contract; do not replay.',
  );
  await new Verification(store).refresh(run, files);
  if (pending()) return 'input_pending';
  const report = deliveryEvidence(store, run);
  store.event(run.conversationId, run.id, 'delivery.assessed', report);
  if (pending()) return 'input_pending';
  assert(
    !report.blockers.effects.length,
    'OUTCOME_UNKNOWN',
    'Operation status changed during verification.',
  );
  assert(
    !report.blockers.recoveries.length,
    'RECOVERY_PENDING',
    'Recovery status changed during verification.',
  );
  assert(
    !report.blockers.tasks.length,
    'PLAN_INCOMPLETE',
    'Declared plan has unfinished tasks: ' +
      report.blockers.tasks.join(', ') +
      '. Inspect the board and continue or explain blockers.',
  );
  assert(
    !report.blockers.challenges.length,
    'CHALLENGE_OPEN',
    'Unresolved task challenges: ' +
      report.blockers.challenges.join(', ') +
      '. Inspect counterexamples and resolve with current evidence.',
  );
  assert(
    !report.blockers.memories.length,
    'MEMORY_CHECK_PENDING',
    'Recalled experience checks remain pending: ' +
      report.blockers.memories.join(', ') +
      '. Verify applicability or record a concrete reason with resolve_memory_check.',
  );
  assert(
    !report.blockers.collaboration.length,
    'TEAM_REVIEW_PENDING',
    'Required peer collaboration remains open: ' +
      report.blockers.collaboration.join('; ') +
      '. Inspect proposals; request response/revision or explicitly retain unresolved limits. Do not add empty discussion.',
  );
  // No await between the last inbox check and the terminal commit. Observers of the
  // final message see the completed status even when they immediately submit a reply.
  return store.transaction(() => {
    if (pending()) return 'input_pending';
    if (candidate) {
      store.appendCheckpoint(run.id, candidate.message);
      store.event(run.conversationId, run.id, 'assistant.message', {
        messageId: candidate.messageId,
        text: candidate.message.content,
        final: true,
      });
    }
    store.transition(run.id, 'completed');
    return 'completed';
  });
}
