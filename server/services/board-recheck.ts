import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Conversation, Project, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { terminal } from '../foundation/lifecycle.js';
import { assert } from '../foundation/errors.js';
import { collectBoardEvidence } from './board-evidence.js';
import { FileScope } from './paths.js';
import type { Board, BoardTask } from './task-board.js';
import { acceptanceStatus } from './task-acceptance.js';
import { TaskChallenges } from './task-challenges.js';
import { outstanding } from './deferred-work.js';
import { verificationPaths } from './verification-inputs.js';
import { sameStamp, stamp, type ArtifactStamp } from './verification.js';

export type BoardFinding = {
  state:
    | 'verified'
    | 'changed'
    | 'missing'
    | 'candidate'
    | 'review-required'
    | 'unavailable'
    | 'oversize';
  checkedAt: number;
  laterRunId?: string;
  evidence: number[];
  references: number[];
  matched: number;
  total: number;
  model?: { verdict: 'supported' | 'gap' | 'uncertain'; reason: string };
};
export interface BoardReport {
  id: string;
  conversationId: string;
  latest: string;
  revision: number;
  workspace: string;
  checkedAt: number;
  findings: Array<{ taskId: string; review: BoardFinding }>;
  digest: string;
  modelReviewState?: 'complete' | 'failed' | 'limited';
  modelKey?: string;
  modelRecipe?: string;
}
export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function boardScope(store: Store, c: Conversation) {
  if (
    !c.projectId ||
    c.archived ||
    c.remoteChatOnly ||
    c.remoteMemoryOnly ||
    c.isolationId ||
    c.parentId ||
    (c.allowedTools && !c.allowedTools.includes('read_file'))
  )
    return;
  const project = store.maybe<Project>('project', c.projectId);
  if (!project || project.removedAt || !project.folders?.length) return;
  return { roots: project.folders, key: digest([project.id, project.folders]) };
}
export function latestId(store: Store, chat: string) {
  return String(
    store.db
      .prepare(
        'SELECT id FROM run_metadata WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      )
      .get(chat)?.id ?? '',
  );
}
export function eligibleBoard(store: Store, c: Conversation, run: Run) {
  return (
    run.conversationId === c.id &&
    terminal(run.status) &&
    !run.parentRunId &&
    !run.depth &&
    !run.controlTicket &&
    !run.scheduledTaskId &&
    !run.recoveryOnly &&
    !run.recoveredFrom &&
    !!boardScope(store, c) &&
    !store.maybe('board-successor', run.id) &&
    !store.maybe('team-space', run.id) &&
    !store.maybe('deferred-followup', run.id) &&
    !store.unknownEffects(c.id).length &&
    !store.pendingUserInbox(c.id).length &&
    !outstanding(store, run).length &&
    !store.pendingInputs().some((i) => i.conversationId === c.id) &&
    !store.db
      .prepare(
        "SELECT 1 FROM run_metadata WHERE conversation_id=? AND json_extract(data,'$.status') NOT IN ('completed','failed','interrupted') LIMIT 1",
      )
      .get(c.id) &&
    !store
      .descendantRuns([run.id])
      .some((r) => !terminal(r.status) || store.unknownEffects(r.conversationId).length)
  );
}
export function currentReport(store: Store, c: Conversation, board: Board) {
  const report = store.maybe<BoardReport>('board-recheck', board.id);
  if (
    report &&
    report.conversationId === c.id &&
    report.revision === board.revision &&
    report.workspace === boardScope(store, c)?.key &&
    report.latest === latestId(store, c.id) &&
    !store.maybe('board-successor', board.id)
  )
    return report;
}

// Never discover paths from model text. This scope also guards transitive imports.
export class ReviewFiles extends FileScope {
  private safe(name: string) {
    return !/(?:^|[\\/])(?:\.[^\\/]+|node_modules|secrets?|credentials?|private[_-]?keys?|id_(?:rsa|ed25519)|[^\\/]*\.(?:pem|key|p12|pfx|jks|sqlite|db|env|kdbx))(?:[\\/]|$)/i.test(
      name.replace(/[ .]+(?=[\\/]|$)/g, ''),
    );
  }
  override async resolve(name: string, write = false) {
    assert(
      !write &&
        !path.isAbsolute(name) &&
        !name.includes(':') &&
        this.safe(name) &&
        !/(?:^|[\\/])(?:secrets?|credentials?|passwords?|tokens?|id_(?:rsa|ed25519)|private[_-]?keys?)(?:[._-][^\\/]*)?(?:[\\/]|$)/i.test(
          name,
        ),
      'REVIEW_PATH',
      'Excluded from automatic review.',
    );
    const resolved = await super.resolve(name);
    const root = this.roots[Number(name.match(/^@(\d+)[\\/]/)?.[1] ?? 0)];
    assert(
      this.safe(path.relative(await realpath(root), await realpath(resolved))),
      'REVIEW_PATH',
      'Excluded project file.',
    );
    assert(
      (await lstat(resolved)).isFile(),
      'REVIEW_PATH',
      'Only individual project files can be checked.',
    );
    return resolved;
  }
}
function exact(a: ArtifactStamp, b: ArtifactStamp) {
  return (
    sameStamp(a, b) &&
    JSON.stringify(a.manifests ?? []) === JSON.stringify(b.manifests ?? []) &&
    JSON.stringify(a.directories ?? []) === JSON.stringify(b.directories ?? [])
  );
}
export function strongRequirements(store: Store, board: Board, t: BoardTask) {
  return !!(
    t.requireIndependent ||
    t.requireSemantic ||
    t.verification?.status === 'stale' ||
    t.verification?.independent ||
    acceptanceStatus(store, board.id, t).semanticAssessment !== 'not-recorded'
  );
}
export type BoardScan = { report: BoardReport; versions: Map<string, ArtifactStamp> };

// Every passing item has a real, successful receipt covering this contract and
// a fresh, complete host observation. Neither chat text nor a matching filename
// can establish a pass. No command is executed, even when a check went stale.
export async function scanBoard(
  store: Store,
  c: Conversation,
  source: Run,
  board: Board,
  files: ReviewFiles,
  signal: AbortSignal,
): Promise<BoardScan> {
  const scope = boardScope(store, c);
  assert(
    scope && JSON.stringify(scope.roots) === JSON.stringify(files.roots),
    'REVIEW_SCOPE',
    'Project changed.',
    409,
  );
  const latest = latestId(store, c.id);
  const evidence = collectBoardEvidence(store, source, board);
  const challenges = new Set(
    new TaskChallenges(store)
      .list(source)
      .filter((v) => v.status === 'open')
      .map((v) => v.taskId),
  );
  const versions = new Map<string, ArtifactStamp>();
  const findings: BoardReport['findings'] = [];
  const registered = store.maybe<{ key: string }>('board-workspace', board.id)?.key;
  const limit = Date.now() + 15000;
  let count = 0;
  for (const task of board.tasks) {
    signal.throwIfAborted();
    if (!task.artifacts?.length) continue;
    const info = evidence.get(task.id);
    const hints = [...(info?.changes ?? []), ...(info?.reads ?? [])].sort(
      (a, b) => b.eventId - a.eventId,
    );
    const review: BoardFinding = {
      state: 'unavailable',
      checkedAt: Date.now(),
      matched: 0,
      total: task.artifacts.length,
      evidence: [],
      references: [
        ...(info?.references.map((r) => r.eventId) ?? []),
        ...hints.map((h) => h.eventId),
      ].slice(0, 10),
      laterRunId: hints[0]?.runId,
    };
    findings.push({ taskId: task.id, review });
    if (
      !info ||
      (registered && registered !== scope.key) ||
      (info.scope
        ? info.scope !== JSON.stringify(files.roots)
        : !registered && info.later?.stamp.scope !== JSON.stringify(files.roots)) ||
      ++count > 32 ||
      Date.now() > limit
    )
      continue;
    const current = await stamp(files, verificationPaths(task));
    versions.set(task.id, current);
    const proof = [info.later, info.original].find((p) => p && exact(p.stamp, current));
    if (info.original) review.evidence.push(...info.original.eventIds);
    if (info.later) review.evidence.push(...info.later.eventIds);
    const reference = proof ?? info.later ?? info.original;
    if (reference?.kind === 'verified-contract') review.laterRunId = reference.runId;
    review.matched = task.artifacts.filter(
      (p) => current.files[p] && current.files[p] === reference?.stamp.files[p],
    ).length;
    if (!current.complete || !task.artifacts.every((path) => !!current.files[path])) {
      for (const path of task.artifacts)
        try {
          const resolved = await files.resolve(path);
          if (!current.files[path] && (await lstat(resolved)).size > 4_000_000)
            review.state = 'oversize';
        } catch (err: any) {
          if (err?.code === 'ENOENT') {
            review.state = 'missing';
            break;
          }
        }
      continue;
    }
    if (task.verification?.status === 'checked' && !exact(task.verification.stamp, current)) {
      review.state = 'changed';
      continue;
    }
    if (
      strongRequirements(store, board, task) ||
      challenges.has(task.id) ||
      task.status === 'blocked'
    ) {
      review.state = 'review-required';
      continue;
    }
    if (!proof) {
      review.state = reference ? 'changed' : 'candidate';
      continue;
    }
    if (!proof.verified && !proof.eligibleForObservation) {
      review.state = 'candidate';
      continue;
    }
    // Recheck after reading the entire set to detect in-flight edits.
    const confirmed = await stamp(files, verificationPaths(task));
    review.state = exact(confirmed, current) ? 'verified' : 'changed';
  }
  signal.throwIfAborted();
  const checkedAt = Date.now();
  for (const { review } of findings) review.checkedAt = checkedAt;
  return {
    report: {
      id: board.id,
      conversationId: c.id,
      latest,
      revision: board.revision,
      workspace: scope.key,
      checkedAt,
      findings,
      digest: digest([
        board.revision,
        [...versions],
        findings.map(({ taskId, review: { checkedAt, ...f } }) => [taskId, f]),
      ]),
    },
    versions,
  };
}
