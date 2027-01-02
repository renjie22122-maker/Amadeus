import type { Conversation, Run, Project, Settings } from '../../shared/types.js';
import { canAdjustRun } from '../foundation/lifecycle.js';
import { matchesBoardWorkspace } from '../services/board-history.js';
import { latestId } from '../services/board-recheck.js';
import type { Budget } from '../services/goal-budget.js';
import { humanInput } from '../services/message-source.js';
import { reviewHash } from '../services/review-cache.js';
import { stopInstruction } from '../services/review-context.js';
import type { Configuration } from '../services/settings.js';
import type { Store } from '../storage/store.js';

// Hash in memory only. Re-serializing configuration at startup can change key order.
// Arrays (especially workspace folder indices and command arguments) are ordered.
function digest(value: unknown) {
  return reviewHash(
    JSON.stringify(value, (_, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    ),
  );
}

function eligible(run: Run, chat: Conversation) {
  return (
    run.status === 'running' &&
    canAdjustRun(chat, run) &&
    run.conversationId === chat.id &&
    !run.termination &&
    !run.error &&
    !run.executionBlock &&
    (run.commandMode === undefined || ['goal', 'swarm', 'skill'].includes(run.commandMode)) &&
    run.profileId === chat.profileId &&
    run.reasoning === chat.reasoning
  );
}

// Admission must remain possible under the original ledger. An outstanding
// reservation cannot be reconciled after a crash for a hard token or monetary cap.
// The regular TaskBudget still reserves and charges every request on dispatch.
function canSpend(settings: Settings, r: Run, b?: Budget) {
  if (!b) return !Object.values(settings.taskBudget ?? {}).some(Boolean);
  const { limits, deadline } = b;
  if (
    b.id !== r.id ||
    b.conversationId !== r.conversationId ||
    !limits ||
    Object.values(limits).some((v) => !Number.isFinite(v) || v < 0) ||
    (limits.maxSeconds && !deadline) ||
    (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline <= Date.now())) ||
    (limits.maxRequests && !(b.requests >= 0 && b.requests < limits.maxRequests)) ||
    ((limits.maxTokens || limits.maxUsd) &&
      (b.unmeasured || b.reservedTokens !== 0 || r.usageComplete === false)) ||
    (limits.maxTokens && !(b.tokens >= 0 && b.tokens < limits.maxTokens)) ||
    (limits.maxUsd &&
      (b.unpriced ||
        !(b.reservedUsd >= 0 && b.reservedUsd < 1e-10) ||
        !(b.usd >= 0 && b.usd < limits.maxUsd)))
  )
    return false;
  return true;
}

// Use the metadata tree and indexed existence checks only. Do not hydrate full
// checkpoints, tool logs, effect arguments, job outputs or isolated file copies.
// Unary + removes column affinity without converting string IDs. This lets
// SQLite seek the JSON expression indexes rather than scan each record kind.
function blocked(store: Store, root: string, project: string | null, acceptedThrough: number) {
  return store.db
    .prepare(
      `
    WITH RECURSIVE tree(id,chat) AS (
      SELECT +id,+conversation_id FROM run_metadata WHERE id=$root
      UNION SELECT +r.id,+r.conversation_id FROM tree CROSS JOIN run_metadata r
      WHERE json_extract(r.data,'$.parentRunId')=+tree.id
    )
    SELECT 1 FROM run_metadata INDEXED BY run_metadata_active WHERE id<>$root AND conversation_id IN (SELECT chat FROM tree)
      AND json_extract(data,'$.status') NOT IN ('completed','failed','interrupted','cancelled')
    UNION ALL SELECT 1 FROM tree t CROSS JOIN run_metadata r ON r.id=t.id
      LEFT JOIN records c ON c.kind='conversation' AND c.id=t.chat
      WHERE t.id<>$root AND (
        c.id IS NULL OR json_extract(c.data,'$.projectId') IS NOT $project
        OR json_extract(c.data,'$.remoteChatOnly') OR json_extract(c.data,'$.remoteMemoryOnly')
        OR json_extract(c.data,'$.remoteSharedKnowledge')
        OR (json_extract(c.data,'$.isolationId') IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM records i WHERE i.kind='isolation' AND i.id=json_extract(c.data,'$.isolationId')
          AND json_extract(i.data,'$.state')='merged'))
        OR json_extract(r.data,'$.termination.code')='CANCELLED' OR json_extract(r.data,'$.status')='cancelled'
        OR json_extract(r.data,'$.executionBlock') IS NOT NULL)
    UNION ALL SELECT 1 FROM effects e INDEXED BY effects_unfinished CROSS JOIN run_metadata r ON r.id=e.run_id
      WHERE e.state='started' AND r.conversation_id IN (SELECT chat FROM tree)
    UNION ALL SELECT 1 FROM records WHERE kind IN ('output-draft','team-member-held','goal-budget-link')
      AND id IN (SELECT id FROM tree)
    UNION ALL SELECT 1 FROM records INDEXED BY records_pending_inputs WHERE kind='input' AND json_extract(data,'$.status')='pending'
      AND json_extract(data,'$.conversationId') IN (SELECT chat FROM tree)
    UNION ALL SELECT 1 FROM records INDEXED BY inbox_pending_user_conversation WHERE kind='user-inbox' AND json_extract(data,'$.state')='pending'
      AND json_extract(data,'$.conversationId') IN (SELECT chat FROM tree)
      AND NOT ($acceptedThrough>0 AND json_extract(data,'$.runId')=$root
        AND json_extract(data,'$.origin')='user' AND json_extract(data,'$.steering')=1
        AND CAST(id AS INTEGER)>$acceptedThrough)
    UNION ALL SELECT 1 FROM records INDEXED BY inbox_pending_runtime_run WHERE kind='runtime-inbox' AND json_extract(data,'$.state')='pending'
      AND json_extract(data,'$.runId') IN (SELECT id FROM tree)
    UNION ALL SELECT 1 FROM records WHERE kind='chat-connection'
      AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END IN (SELECT chat FROM tree)
    UNION ALL SELECT 1 FROM records INDEXED BY restart_isolation WHERE kind='isolation'
        AND CASE WHEN json_valid(data) THEN json_extract(data,'$.state') IS NOT 'merged' END
      AND json_extract(data,'$.parentRunId') IN (SELECT id FROM tree)
    UNION ALL SELECT 1 FROM records WHERE kind='team-control-operation'
      AND json_extract(data,'$.root')=$root AND json_extract(data,'$.state')='reserved'
    UNION ALL SELECT 1 FROM records INDEXED BY recovery_action_run WHERE kind='recovery-action' AND json_extract(data,'$.runId') IN (SELECT id FROM tree)
      AND json_extract(data,'$.status') IN ('executing','waiting-action','waiting-check','unknown')
    UNION ALL SELECT 1 FROM records INDEXED BY restart_decisions WHERE kind IN ('input','command-job','media-job','mcp-job')
        AND CASE WHEN json_valid(data) THEN
          CASE WHEN kind='input' THEN json_extract(data,'$.status') IS NOT 'answered'
               ELSE coalesce(json_extract(data,'$.status'),'') NOT IN ('completed','failed','cancelled') END
        END
      AND json_extract(data,'$.runId') IN (SELECT id FROM tree)
    UNION ALL SELECT 1 FROM events INDEXED BY events_conversation_type WHERE conversation_id IN (SELECT chat FROM tree)
      AND type IN ('input.deferred','input.answered') AND run_id IN (SELECT id FROM tree)
      AND (type='input.deferred' OR json_extract(data,'$.allow')=0)
    LIMIT 1
  `,
    )
    .get({ root, project, acceptedThrough });
}

// Common to a model cooldown and a plan checkpoint. Their own transient records
// cannot count as outstanding work. Ticket validity and checkpoints belong to callers.
export function restartBinding(
  store: Store,
  config: Configuration,
  run: Run,
  acceptedThrough = 0,
): string | undefined {
  try {
    const settings = config.get(),
      opts = settings.recoveryPlugin;
    if (opts?.resumeOnRestart !== true || !['all', 'unattended'].includes(opts.mode)) return;
    const chat = store.get<Conversation>('conversation', run.conversationId);
    const saved = store.runHeader(run.id);
    if (
      chat.permission !== 'auto' ||
      chat.continuousReview !== true ||
      chat.remoteSharedKnowledge ||
      !eligible(run, chat) ||
      !eligible(saved, chat) ||
      run.commandMode !== saved.commandMode ||
      run.maxSteps !== saved.maxSteps ||
      run.desktopAccess !== saved.desktopAccess ||
      run.createdAt !== saved.createdAt ||
      latestId(store, chat.id) !== run.id
    )
      return;
    const profile = config.profile(chat.profileId);
    const fingerprint = JSON.stringify([profile.transport, profile.baseUrl, profile.model]);
    if (
      profile.id !== chat.profileId ||
      (profile.efforts && !profile.efforts.includes(chat.reasoning)) ||
      (run.providerFingerprint && run.providerFingerprint !== fingerprint) ||
      (saved.providerFingerprint && saved.providerFingerprint !== fingerprint)
    )
      return;

    // Only after a live claim may fresh human steering join the normal inbox.
    // Never grant this exception at boot or to scheduled/remote messages.
    const last = store.selectedEvents(chat.id, ['user.message'], 1)[0];
    if (
      !last ||
      last.runId !== run.id ||
      !humanInput(last) ||
      stopInstruction(String(last.data.text ?? ''))
    )
      return;
    let boundMessage = last.id;
    if (acceptedThrough && last.id > acceptedThrough) {
      const rows = store.db
        .prepare(
          "SELECT id FROM events WHERE conversation_id=? AND type='user.message' AND id>? ORDER BY id",
        )
        .all(chat.id, acceptedThrough);
      for (const row of rows) {
        const event = store.eventById(chat.id, Number(row.id));
        if (
          !event ||
          event.runId !== run.id ||
          !humanInput(event) ||
          !event.data.steering ||
          stopInstruction(String(event.data.text ?? ''))
        )
          return;
      }
      boundMessage = Number(
        store.db
          .prepare(
            "SELECT id FROM events WHERE conversation_id=? AND type='user.message' AND id<=? ORDER BY id DESC LIMIT 1",
          )
          .get(chat.id, acceptedThrough)?.id,
      );
    }
    const project = chat.projectId ? store.get<Project>('project', chat.projectId) : undefined;
    if (
      (project &&
        (project.id !== chat.projectId || project.removedAt != null || !project.folders?.length)) ||
      !matchesBoardWorkspace(store, chat, run.id)
    )
      return;
    const budget = store.maybe<Budget>('task-budget', run.id);
    if (
      !canSpend(settings, saved, budget) ||
      blocked(store, run.id, chat.projectId ?? null, acceptedThrough)
    )
      return;
    const board = store.db
      .prepare(
        "SELECT json_extract(data,'$.revision') AS rev FROM records WHERE kind='task-board' AND id=?",
      )
      .get(run.id);
    if (
      board &&
      (typeof board.rev !== 'number' || !Number.isSafeInteger(board.rev) || board.rev < 0)
    )
      return;

    const { title, titleGeneration, pinned, updatedAt, ...scope } = chat;
    return digest([
      'restart-scope-v1',
      run.id,
      run.createdAt,
      run.commandMode,
      run.desktopAccess,
      run.maxSteps,
      scope,
      project?.folders,
      settings,
      profile,
      boundMessage,
      board?.rev,
      budget && [budget.limits, budget.startedAt, budget.deadline],
    ]);
  } catch {
    // Missing or unreadable state cannot authorize a restart.
    return;
  }
}
