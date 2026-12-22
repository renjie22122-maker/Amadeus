import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Conversation, Project, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { terminal } from '../foundation/lifecycle.js';
import { assert } from '../foundation/errors.js';
import { collectBoardEvidence } from './board-evidence.js';
import { taskGap } from './delivery-evidence.js';
import { FileScope } from './paths.js';
import type { Board, BoardTask } from './task-board.js';
import { acceptanceStatus } from './task-acceptance.js';
import { TaskChallenges } from './task-challenges.js';
import { boardDecisions } from './board-decisions.js';
import { dependencyStamp, verificationPaths } from './verification-inputs.js';
import { scanVerificationFile, verificationFileLimit } from './verification-stream.js';
import { collectBoardReceipts, receiptPaths, type BoardReceipt } from './board-receipts.js';
import { sameStamp, type ArtifactStamp } from './verification.js';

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
  recheck?: {
    state: 'passed' | 'blocked' | 'incomplete';
    reason: string;
    files: number;
    bytes: number;
    segmented: number;
    receipts: number[];
    checkedPaths: string[];
    references?: string[][];
  };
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
  peerDigest?: string;
  peerScope?: string;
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
    !store.unknownEffects(c.id).length &&
    !store.pendingUserInbox(c.id).length &&
    !!boardDecisions(store, run) &&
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
export function receiptScope(store: Store, peers: string[]) {
  return peers.length ? digest(peers.map((id) => [id, latestId(store, id)])) : undefined;
}
export function boardReports(
  store: Store,
  c: Conversation,
  board: Board,
  peers: string[] = [],
): {
  current?: BoardReport;
  previous?: BoardReport;
} {
  const report = store.maybe<BoardReport>('board-recheck', board.id);
  if (
    !report ||
    report.conversationId !== c.id ||
    report.revision !== board.revision ||
    !report.workspace ||
    report.workspace !== boardScope(store, c)?.key ||
    store.maybe('board-successor', board.id)
  )
    return {};
  const sameReceipts = report.peerDigest === receiptScope(store, peers);
  // A newer turn invalidates live evidence. Only a previous count may still
  // be displayed, and only within the original bilateral sharing scope.
  if (!sameReceipts && report.peerScope !== digest(peers)) return {};
  return sameReceipts && report.latest === latestId(store, c.id)
    ? { current: report }
    : { previous: report };
}
export function currentReport(store: Store, c: Conversation, board: Board, peers: string[] = []) {
  return boardReports(store, c, board, peers).current;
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
export type BoardScan = {
  report: BoardReport;
  versions: Map<string, ArtifactStamp>;
  originals: Map<string, ArtifactStamp>;
  receipts: Map<string, BoardReceipt[]>;
  scripts: Map<string, string>;
};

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
  peers: string[] = [],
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
  const originals = new Map<string, ArtifactStamp>();
  const findings: BoardReport['findings'] = [];
  const separate = new Set<string>();
  const assessmentHints = new Map<string, Pick<BoardFinding, 'references' | 'laterRunId'>>();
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
    const references = info?.references.map((r) => r.eventId) ?? [];
    // Reading the same file again adds a useful UI link, but a plain read
    // is neither evidence of a change nor a text citation sent to the model.
    const assessment = {
      references: [...references, ...(info?.changes ?? []).map((r) => r.eventId)].slice(0, 10),
      laterRunId: info?.changes?.[0]?.runId,
    };
    assessmentHints.set(task.id, assessment);
    const review: BoardFinding = {
      state: 'unavailable',
      checkedAt: Date.now(),
      matched: 0,
      total: task.artifacts.length,
      evidence: [],
      references: [...references, ...hints.map((h) => h.eventId)].slice(0, 10),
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
    const current = await dependencyStamp(files, verificationPaths(task), signal);
    versions.set(task.id, current);
    if (info.original) originals.set(task.id, info.original.stamp);
    const proof = [info.later, info.original, info.standalone].find(
      (p) => p && exact(p.stamp, current),
    );
    if (info.original) review.evidence.push(...info.original.eventIds);
    if (info.later) review.evidence.push(...info.later.eventIds);
    if (proof && proof === info.standalone) {
      separate.add(task.id);
      review.evidence.push(...proof.eventIds);
    }
    const reference = proof ?? info.later ?? info.original;
    if (reference?.kind === 'verified-contract') {
      review.laterRunId = reference.runId;
      assessment.laterRunId = reference.runId;
    }
    review.matched = task.artifacts.filter(
      (p) => current.files[p] && current.files[p] === reference?.stamp.files[p],
    ).length;
    if (!current.complete || !task.artifacts.every((path) => !!current.files[path])) {
      for (const path of task.artifacts)
        try {
          const resolved = await files.resolve(path);
          if (!current.files[path] && (await lstat(resolved)).size > verificationFileLimit)
            review.state = 'oversize';
        } catch (err: any) {
          if (err?.code === 'ENOENT') {
            review.state = 'missing';
            break;
          }
        }
      continue;
    }
    if (
      strongRequirements(store, board, task) ||
      challenges.has(task.id) ||
      task.status === 'blocked' ||
      task.externalInputs?.length ||
      /独立(?:复核|审查|审核|评审)(?:者|人员|员|必须|不得|签)|冷启动检查|人工(?:验收|签字|确认|审核)|independent (?:reviewer|sign.off)|human (?:approval|acceptance|sign.off)/i.test(
        task.acceptance,
      )
    ) {
      review.state = 'review-required';
      continue;
    }
    if (task.verification?.status === 'checked' && !exact(task.verification.stamp, current)) {
      review.state = 'changed';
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
    const confirmed = await dependencyStamp(files, verificationPaths(task), signal);
    review.state = exact(confirmed, current) ? 'verified' : 'changed';
  }
  // A stand-alone check supplies file evidence only. Require the original
  // graph (including transitive inputs) to be checked and still current.
  if (separate.size) {
    const current = new Map<string, BoardTask>();
    const ready = (task: BoardTask) =>
      (task.dependsOn ?? []).every((id) => current.has(id)) &&
      (task.requires ?? []).every((name) =>
        task.dependsOn?.some((id) => current.get(id)?.provides?.includes(name)),
      );
    let previous: number;
    do {
      previous = current.size;
      for (const t of board.tasks) {
        const version = versions.get(t.id);
        if (
          !current.has(t.id) &&
          ready(t) &&
          version &&
          !challenges.has(t.id) &&
          evidence.get(t.id)?.original?.verified &&
          t.verification?.status === 'checked' &&
          !taskGap(store, board.id, t) &&
          exact(t.verification.stamp, version)
        )
          current.set(t.id, t);
      }
    } while (current.size > previous);
    for (const { taskId, review } of findings)
      if (
        separate.has(taskId) &&
        review.state === 'verified' &&
        !ready(board.tasks.find((t) => t.id === taskId)!)
      )
        review.state = 'review-required';
  }
  const candidates = findings.filter(({ review }) =>
    ['changed', 'candidate', 'review-required'].includes(review.state),
  );
  const times = new Map<string, number>();
  const sizes = new Map<string, number>();
  const scripts = new Map<string, string>();
  for (const { taskId } of candidates) {
    const version = versions.get(taskId)!;
    for (const p of Object.keys(version.files)) {
      if (times.has(p)) continue;
      signal.throwIfAborted();
      try {
        const stat = await lstat(await files.resolve(p));
        times.set(p, stat.mtimeMs);
        sizes.set(p, stat.size);
      } catch {
        signal.throwIfAborted();
        version.complete = false;
      }
    }
  }
  // The actual check program is also an input. Never execute it or accept
  // names from a model response. Excluded or missing programs cannot qualify.
  if (candidates.length) {
    for (const name of receiptPaths(store, source, board, peers).slice(0, 16)) {
      try {
        const stat = await lstat(await files.resolve(name));
        const scan = await scanVerificationFile(files, name, { signal, maxBytes: 2_000_000 });
        times.set(name, stat.mtimeMs);
        scripts.set(name, scan.hash);
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  const receipts = candidates.length
    ? collectBoardReceipts(store, source, board, versions, peers, times)
    : new Map<string, BoardReceipt[]>();
  for (const { taskId, review } of candidates) {
    const task = board.tasks.find((t) => t.id === taskId)!;
    const checkedPaths = (task.artifacts ?? []).filter((p) => sizes.has(p));
    const events = receipts.get(taskId) ?? [];
    const blocked = review.state === 'review-required';
    const usable = events.filter(
      (r) => r.status === 'passed' && ['current', 'corroborated'].includes(r.binding),
    );
    review.recheck = {
      state: blocked ? 'blocked' : 'incomplete',
      files: checkedPaths.length,
      checkedPaths,
      bytes: checkedPaths.reduce((n, p) => n + sizes.get(p)!, 0),
      segmented: checkedPaths.filter((p) => sizes.get(p)! > 256 * 1024).length,
      receipts: usable.map((r) => r.eventId).slice(0, 6),
      reason: blocked
        ? '仍有独立复核、专门验收或未解除的阻塞条件。'
        : usable.length
          ? '已核对文件版本和执行记录，尚缺逐项验收依据。'
          : events.some((r) => r.status === 'passed' && r.binding === 'partial')
            ? '检查已成功，但缺少能关联当前文件版本和验收范围的证据。'
            : events.some((r) => r.status === 'passed' && r.binding === 'historical')
              ? '找到较早的成功检查，但后续改动或检查结果已使该记录失效。'
              : '未找到能覆盖当前版本的成功检查记录。',
    };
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
      peerDigest: receiptScope(store, peers),
      peerScope: digest(peers),
      checkedAt,
      findings,
      digest: digest([
        board.revision,
        scope.key,
        peers,
        [...scripts],
        [...receipts],
        [...versions],
        findings.map(({ taskId, review: { checkedAt, ...f } }) => [
          taskId,
          { ...f, ...assessmentHints.get(taskId) },
        ]),
      ]),
    },
    versions,
    originals,
    receipts,
    scripts,
  };
}
