import type { Conversation, Run } from '../../shared/types.js';
import type { FilePort } from '../contracts/ports.js';
import { AppError, assert } from '../foundation/errors.js';
import { outstanding } from '../services/deferred-work.js';
import { TaskBoard, type BoardTask } from '../services/task-board.js';
import {
  Verification,
  sameStamp,
  taskEvidence,
  type ArtifactStamp,
} from '../services/verification.js';
import type { Store } from '../storage/store.js';
import { canAdjustRun } from './live-settings.js';

// Only a task's own already cited, successful and scoped file reads can qualify.
// Never infer a semantic judgment, a human decision or completion of an open task.
function observed(store: Store, run: Run, task: BoardTask) {
  const paths = new Set(task.artifacts);
  let version: ArtifactStamp | undefined;
  const get = store.db.prepare(
    "SELECT data FROM events WHERE id=? AND run_id=? AND conversation_id=? AND type='tool.completed'",
  );
  for (const id of task.evidence.slice().reverse()) {
    const row = get.get(id, run.id, run.conversationId);
    if (!row) continue;
    const data = JSON.parse(String(row.data));
    const observation = taskEvidence(data.verification, task.id);
    if (
      data.name !== 'read_file' ||
      data.outcome?.status !== 'succeeded' ||
      data.outcome.code !== 'OK' ||
      !observation ||
      observation.taskId !== task.id ||
      (version && !sameStamp(version, observation.after)) ||
      !sameStamp(observation.before, observation.after)
    )
      continue;
    version ??= observation.after;
    for (const path of observation.checkedPaths) paths.delete(path);
    if (!paths.size) return id;
  }
}

// A missed bookkeeping step must not force another file read by the model.
// Verification.record still validates current files, coverage, ownership and revision.
export async function bindObservedFiles(
  store: Store,
  run: Run,
  files: FilePort,
  signal: AbortSignal,
) {
  const chat = store.get<Conversation>('conversation', run.conversationId);
  const allowed = () => {
    signal.throwIfAborted();
    const c = store.get<Conversation>('conversation', run.conversationId);
    return (
      canAdjustRun(c, run) &&
      c.projectId &&
      c.projectId === chat.projectId &&
      c.permission === 'auto' &&
      c.continuousReview &&
      store.runHeader(run.id).status === 'running' &&
      !store.hasPendingInbox('user-inbox', run.id) &&
      !store.hasPendingInbox('runtime-inbox', run.id) &&
      !store.unknownEffects(run.conversationId).length &&
      !outstanding(store, run).length &&
      !store
        .recoveryActions(run.id)
        .some((r) => ['executing', 'waiting-action', 'waiting-check', 'unknown'].includes(r.status))
    );
  };
  if (!allowed()) return 0;
  const board = new TaskBoard(store).get(run);
  let revision = board.revision,
    bound = 0,
    attempts = 0;
  const verifier = new Verification(store);
  for (const task of board.tasks) {
    if (
      task.status !== 'done' ||
      task.owner !== run.id ||
      task.verification ||
      !task.artifacts?.length ||
      !task.evidence?.length ||
      task.requireIndependent ||
      task.requireSemantic
    )
      continue;
    const eventId = observed(store, run, task);
    if (!eventId) continue;
    if (++attempts > 4 || !allowed()) break;
    try {
      const updated = await verifier.record(run, files, task.id, revision, eventId, (latest) => {
        // Inside the same transaction. Roll back if the user steered during hashing.
        assert(allowed(), 'OBSERVATION_SUPERSEDED', 'Recheck task context.');
        store.event(run.conversationId, run.id, 'unattended.observed', {
          taskId: task.id,
          eventId,
          revision: latest.revision,
          kind: 'file-observation',
        });
      });
      revision = updated.revision;
      bound++;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AppError)) throw error;
      if (!error.code.startsWith('VERIFICATION_')) break;
      // Incomplete or changed inputs remain open for the ordinary verification gate.
    }
  }
  return bound;
}
