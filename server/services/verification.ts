import type { FilePort } from '../contracts/ports.js';
import { dependencyStamp, verificationPaths } from './verification-inputs.js';
import { taskReceiptGuidance } from './task-guidance.js';
import { Teams } from './team-space.js';
import type { Run } from '../../shared/types.js';
import { Store } from '../storage/store.js';
import { assert } from '../foundation/errors.js';
import { TaskBoard, rootRun, type Board, type BoardTask } from './task-board.js';
export interface ArtifactStamp {
  scope: string;
  files: Record<string, string>;
  complete: boolean;
  directories?: string[];
  manifests?: string[];
}
export async function stamp(files: FilePort, paths: string[]): Promise<ArtifactStamp> {
  return dependencyStamp(files, paths);
}
export interface TaskObservation {
  taskId: string;
  revision: number;
  before: ArtifactStamp;
  after: ArtifactStamp;
  checkedPaths: string[];
}

/** Never accept an observation for another task. Legacy single-task records remain readable. */
export function taskEvidence(
  value: ({ passed: boolean; tasks?: TaskObservation[] } & Partial<TaskObservation>) | undefined,
  taskId: string,
) {
  if (value?.passed !== true) return undefined;
  if (value.tasks === undefined)
    return value.before && value.after && (value.taskId === undefined || value.taskId === taskId)
      ? (value as TaskObservation)
      : undefined;
  if (!Array.isArray(value.tasks)) return undefined;
  const matches = value.tasks.filter((item) => item?.taskId === taskId);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function observeTasks(files: FilePort, tasks: BoardTask[], readPath?: string) {
  const targets = [];
  const read = readPath === undefined ? undefined : await files.resolve(readPath).catch(() => null);
  for (const task of tasks) {
    const paths = verificationPaths(task);
    if (!paths.length) continue;
    const checkedPaths: string[] = [];
    if (readPath !== undefined) {
      if (!read) continue;
      for (const path of paths)
        if (read === (await files.resolve(path).catch(() => undefined))) checkedPaths.push(path);
      if (!checkedPaths.length) continue;
    }
    targets.push({ taskId: task.id, paths, checkedPaths, before: await stamp(files, paths) });
  }
  return targets;
}
export function sameStamp(a: ArtifactStamp | undefined, b: ArtifactStamp | undefined) {
  return (
    a?.complete === true &&
    b?.complete === true &&
    a.scope === b.scope &&
    JSON.stringify(a.files) === JSON.stringify(b.files)
  );
}

const bindHelp =
  taskReceiptGuidance +
  ' Use update_task with the latest revision, status done and the full relevant evidence list including the reads. ' +
  'Then call record_verification with the revision returned by update_task and a cited current check eventId.';

function pathList(paths: string[]) {
  const sample = paths
    .slice(0, 6)
    .map((path) => (path.length > 240 ? path.slice(0, 237) + '...' : path));
  return (
    JSON.stringify(sample) +
    (paths.length > sample.length ? ' (see inspect_plan for the remaining paths)' : '')
  );
}

// Hints only. Limit this projection to the current run's recent successful
// reads. Version, ownership and scope must still be checked by record().
export function readHints(store: Store, run: Run, tasks: BoardTask[]) {
  const pending = tasks.filter(
    (t) => t.status === 'done' && t.artifacts?.length && t.verification?.status !== 'checked',
  );
  if (!pending.length) return;
  const reads = store.db
    .prepare(
      `WITH recent AS (
       SELECT id,data FROM events WHERE run_id=? AND conversation_id=? AND type='tool.completed'
       ORDER BY id DESC LIMIT 30
     )
     SELECT r.id, json_extract(t.value,'$.taskId') AS taskId, p.value AS path
       FROM recent r, json_each(r.data,'$.verification.tasks') t, json_each(t.value,'$.checkedPaths') p
       WHERE json_extract(r.data,'$.name')='read_file'
         AND json_extract(r.data,'$.outcome.status')='succeeded'
         AND json_extract(r.data,'$.verification.passed')=1
       ORDER BY r.id DESC`,
    )
    .all(run.id, run.conversationId);
  const candidates = [];
  for (const read of reads) {
    const task = pending.find((t) => t.id === read.taskId);
    if (!task || typeof read.path !== 'string' || !task.artifacts?.includes(read.path)) continue;
    candidates.push({
      taskId: task.id,
      path: read.path,
      eventId: read.id,
      cited: task.evidence.includes(Number(read.id)),
    });
    if (candidates.length === 30) break;
  }
  return {
    candidates,
    guidance:
      'Recent read candidates only. Check their version and scope. For missing observations call read_file directly on each declared artifact after final edits. A successful command alone does not observe file contents. ' +
      bindHelp,
  };
}

export class Verification {
  constructor(private store: Store) {}
  async record(
    run: Run,
    files: FilePort,
    taskId: string,
    revision: number,
    eventId: number,
    committed?: (board: Board) => void,
  ) {
    const board = new TaskBoard(this.store).get(run),
      task = board.tasks.find((t) => t.id === taskId);
    assert(
      task && board.revision === revision,
      'PLAN_CHANGED',
      'Use inspect_plan to check the task and latest revision before record_verification.',
    );
    assert(
      new Teams(this.store).authority(run, 'reviewer') || task.owner === run.id,
      'TASK_OWNER',
      'Only owner or lead can record verification.',
    );
    assert(
      task.status === 'done',
      'TASK_NOT_DONE',
      'Record verification after the task is marked done.',
    );
    assert(
      task.artifacts?.length,
      'NO_ARTIFACTS',
      'Declare the task artifact paths before checking.',
    );
    const row = this.store.db
      .prepare('SELECT run_id,type,data FROM events WHERE id=?')
      .get(eventId) as any;
    assert(
      row?.type === 'tool.completed',
      'VERIFICATION_EVIDENCE',
      'Select a completed check result. ' + bindHelp,
    );
    assert(
      rootRun(this.store, this.store.runHeader(row.run_id)) === board.id,
      'VERIFICATION_SCOPE',
      'Evidence belongs to another team. ' + taskReceiptGuidance,
    );
    const data = JSON.parse(row.data),
      evidence = taskEvidence(data.verification, task.id);
    assert(
      evidence,
      'VERIFICATION_FAILED',
      'No successful observation for this task. Call read_file directly on its declared artifacts after final edits. ' +
        bindHelp,
    );
    assert(
      board.tasks.length && task.evidence.includes(eventId),
      'VERIFICATION_EVIDENCE',
      'Event ' + eventId + ' is not cited by this task. ' + bindHelp,
    );
    const current = await stamp(files, verificationPaths(task));
    assert(
      evidence.before?.scope === current.scope && evidence.after?.scope === current.scope,
      'VERIFICATION_SCOPE',
      'Evidence came from a different workspace copy. ' + taskReceiptGuidance,
    );
    assert(
      current.complete,
      'VERIFICATION_INCOMPLETE',
      'Current dependency snapshot is incomplete. Check the declared project inputs and limits. ' +
        taskReceiptGuidance,
    );
    assert(
      evidence.before?.complete && evidence.after?.complete,
      'VERIFICATION_INCOMPLETE',
      'Dependency snapshot is incomplete. ' + taskReceiptGuidance,
    );
    assert(
      sameStamp(evidence.before, evidence.after),
      'VERIFICATION_STALE',
      'Inputs changed during the check. ' + taskReceiptGuidance,
    );
    assert(
      JSON.stringify(evidence.after.manifests || []) === JSON.stringify(current.manifests || []),
      'VERIFICATION_STALE',
      'Dependency manifests changed after checking. ' + taskReceiptGuidance,
    );
    for (const key of Object.keys(evidence.after.files))
      if (current.directories?.some((dir) => key.startsWith(dir)))
        assert(
          key in current.files,
          'VERIFICATION_STALE',
          'Declared directory inputs changed after checking. ' + taskReceiptGuidance,
        );
    // A genuinely changed input takes precedence over a missing read. A
    // command can validate an unchanged snapshot without reading any path.
    const changed = Object.keys(current.files).filter(
      (path) =>
        !current.files[path] ||
        evidence.before.files[path] !== current.files[path] ||
        evidence.after.files[path] !== current.files[path],
    );
    assert(
      !changed.length,
      'VERIFICATION_STALE',
      'Inputs changed or were absent during the check. Recheck the current version of ' +
        pathList(changed) +
        '. ' +
        bindHelp,
    );
    // Aggregate only real, successful, version-matching reads/checks cited by this task.
    const checked = new Set<string>();
    const contributors: string[] = [];
    for (const id of task.evidence) {
      const r = this.store.db
        .prepare('SELECT run_id,type,data FROM events WHERE id=?')
        .get(id) as any;
      if (!r || r.type !== 'tool.completed') continue;
      const d = JSON.parse(r.data),
        v = taskEvidence(d.verification, task.id);
      if (
        !v ||
        rootRun(this.store, this.store.runHeader(r.run_id)) !== board.id ||
        !sameStamp(v.before, current) ||
        !sameStamp(v.after, current)
      )
        continue;
      for (const path of v.checkedPaths || []) checked.add(path);
      contributors.push(r.run_id);
    }
    const missing = task.artifacts.filter(
      (path) => Object.hasOwn(current.files, path) && !checked.has(path),
    );
    assert(
      !missing.length,
      'VERIFICATION_MISSING_READS',
      'No cited current file observations for ' +
        pathList(missing) +
        '. The selected check matches current inputs. Reuse matching reads or call read_file directly on each missing path. Do not rerun a command just to collect file reads. ' +
        bindHelp,
    );
    return this.store.transaction(() => {
      const latest = new TaskBoard(this.store).get(run);
      assert(latest.revision === revision, 'PLAN_CHANGED', 'Task changed while checking files.');
      const target = latest.tasks.find((t) => t.id === taskId)!;
      target.verification = {
        status: 'checked',
        eventId,
        checkedBy: row.run_id,
        stamp: current,
        independent:
          !!target.owner &&
          row.run_id !== target.owner &&
          contributors.every((id) => id !== target.owner),
        checkKind: data.name === 'read_file' ? 'file-observation' : 'command-check',
      };
      if (target.attemptId) {
        const outcome = this.store.maybe<any>('routing-outcome', target.attemptId);
        if (outcome?.status === 'awaiting_check')
          this.store.put('routing-outcome', { ...outcome, status: 'checked' });
      }
      const published = new TaskBoard(this.store).publishRevision(latest);
      committed?.(published);
      return published;
    });
  }
  async refresh(run: Run, files: FilePort): Promise<Board> {
    const board = new TaskBoard(this.store).get(run);
    let changed = false;
    for (const task of board.tasks) {
      if (task.verification?.status !== 'checked') continue;
      if (run.id !== board.id && task.owner !== run.id) continue;
      const current = await stamp(files, verificationPaths(task));
      if (!sameStamp(task.verification.stamp, current)) {
        task.verification.status = 'stale';
        changed = true;
      }
    }
    if (!changed) return board;
    // File reads above may race another owner. Compare and commit under
    // one lock, then retry any stale scan outside the transaction.
    const published = this.store.transaction(() => {
      const boards = new TaskBoard(this.store);
      if (boards.get(run).revision === board.revision) return boards.publishRevision(board);
    });
    return published ?? this.refresh(run, files);
  }
}
