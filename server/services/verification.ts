import type { FilePort } from '../contracts/ports.js';
import { dependencyStamp, verificationPaths } from './verification-inputs.js';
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
  if (!value?.passed) return undefined;
  if (!value.tasks) return value.before && value.after ? (value as TaskObservation) : undefined;
  return value.tasks.find((item) => item.taskId === taskId);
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
export function sameStamp(a: ArtifactStamp, b: ArtifactStamp) {
  return (
    a.complete &&
    b.complete &&
    a.scope === b.scope &&
    JSON.stringify(a.files) === JSON.stringify(b.files)
  );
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
    assert(task && board.revision === revision, 'PLAN_CHANGED', 'Read the latest task board.');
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
      'Select a completed check result.',
    );
    assert(
      rootRun(this.store, this.store.runHeader(row.run_id)) === board.id,
      'VERIFICATION_SCOPE',
      'Evidence belongs to another team.',
    );
    const data = JSON.parse(row.data),
      evidence = taskEvidence(data.verification, task.id);
    assert(
      evidence,
      'VERIFICATION_FAILED',
      'Evidence is not a successful observed command or file read.',
    );
    assert(
      board.tasks.length && task.evidence.includes(eventId),
      'VERIFICATION_EVIDENCE',
      'Add the evidence to this task first.',
    );
    const current = await stamp(files, verificationPaths(task));
    assert(
      evidence.before?.scope === current.scope && evidence.after?.scope === current.scope,
      'VERIFICATION_SCOPE',
      'Evidence came from a different workspace copy.',
    );
    assert(
      current.complete,
      'VERIFICATION_INCOMPLETE',
      'Current dependency snapshot is incomplete.',
    );
    assert(
      evidence.before?.complete && evidence.after?.complete,
      'VERIFICATION_INCOMPLETE',
      'Dependency snapshot is incomplete.',
    );
    assert(
      sameStamp(evidence.before, evidence.after),
      'VERIFICATION_STALE',
      'Inputs changed during the check.',
    );
    assert(
      JSON.stringify(evidence.after.manifests || []) === JSON.stringify(current.manifests || []),
      'VERIFICATION_STALE',
      'Dependency manifests changed after checking.',
    );
    for (const key of Object.keys(evidence.after.files))
      if (current.directories?.some((dir) => key.startsWith(dir)))
        assert(
          key in current.files,
          'VERIFICATION_STALE',
          'Declared directory inputs changed after checking.',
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
    for (const path of Object.keys(current.files))
      assert(
        current.complete &&
          current.files[path] &&
          (!task.artifacts.includes(path) || checked.has(path)) &&
          evidence.before.files[path] === current.files[path] &&
          evidence.after.files[path] === current.files[path],
        'VERIFICATION_STALE',
        'Artifacts changed, were omitted, or did not exist during the check. Recheck current files.',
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
      latest.revision++;
      this.store.put('task-board', latest);
      committed?.(latest);
      return latest;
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
    if (changed) {
      const latest = new TaskBoard(this.store).get(run);
      if (latest.revision !== board.revision) return this.refresh(run, files);
      board.revision++;
      this.store.put('task-board', board);
    }
    return board;
  }
}
