import type { FilePort } from '../contracts/ports.js';
import { Teams } from './team-space.js';
import { createHash } from 'node:crypto';
import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { assert } from '../foundation/errors.js';
import { TaskBoard, rootRun, type BoardTask } from './task-board.js';
import { sameStamp, stamp, taskEvidence } from './verification.js';
import { verificationPaths } from './verification-inputs.js';
const contract = (task: BoardTask) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        task.title,
        task.acceptance,
        task.artifacts,
        task.readPaths,
        task.requireIndependent,
        task.requireSemantic,
        task.dependsOn,
        task.provides,
        task.requires,
        task.externalInputs,
      ]),
    )
    .digest('hex');
export function acceptanceStatus(store: Store, boardId: string, task: BoardTask) {
  const record = store.maybe<any>('task-acceptance', boardId + ':' + task.id);
  const valid =
    record &&
    record.contract === contract(task) &&
    task.verification?.status === 'checked' &&
    sameStamp(record.stamp, task.verification.stamp);
  return {
    execution: task.status,
    machineObservation: task.verification?.status || 'not-recorded',
    semanticAssessment: !record ? 'not-recorded' : valid ? record.verdict : 'stale',
    assessmentKind: 'reviewer-judgment-not-proof',
    reviewedBy: valid ? record.reviewedBy : undefined,
    humanAcceptance: 'not-recorded',
    notice:
      'Permission to execute is not human acceptance. A successful check is not a semantic verdict.',
  };
}
export class TaskAcceptance {
  constructor(private store: Store) {}
  async record(
    run: Run,
    files: FilePort,
    args: {
      taskId: string;
      revision: number;
      verdict: 'accepted' | 'rejected' | 'uncertain';
      rationale: string;
      counterexample: string;
      eventIds: number[];
    },
    committed?: (record: unknown) => void,
  ) {
    const board = new TaskBoard(this.store).get(run),
      task = board.tasks.find((t) => t.id === args.taskId);
    assert(
      task && board.revision === args.revision,
      'PLAN_CHANGED',
      'Read the current task board.',
    );
    const checkAuthority = () => {
      const teams = new Teams(this.store);
      assert(
        !teams.get(run)?.closed[run.id] &&
          (teams.authority(run, 'reviewer') || task.owner === run.id),
        'ACCEPTANCE_AUTHORITY',
        'Only the task owner or authorized reviewer can record acceptance.',
      );
    };
    checkAuthority();
    assert(
      task.status === 'done' && task.verification?.status === 'checked',
      'ACCEPTANCE_UNCHECKED',
      'Record current machine observations before semantic assessment.',
    );
    assert(
      !task.requireIndependent || task.owner !== run.id,
      'ACCEPTANCE_INDEPENDENT',
      'This contract requires a reviewer distinct from its author.',
    );
    const current = await stamp(files, verificationPaths(task));
    assert(
      sameStamp(current, task.verification.stamp),
      'ACCEPTANCE_STALE',
      'Artifacts changed; repeat verification.',
    );
    const checked = task.verification.eventId;
    const help =
      checked &&
      task.evidence.includes(checked) &&
      (!task.requireIndependent || task.verification.checkedBy !== task.owner)
        ? ' Reuse the bound verification event ' +
          checked +
          ' in eventIds. Do not rerun commands just to cite evidence.'
        : ' Inspect the task board and cite successful, version-bound checks for this task.';
    for (const eventId of args.eventIds) {
      const row = this.store.db
        .prepare('SELECT run_id,type,data FROM events WHERE id=?')
        .get(eventId) as any;
      assert(
        row &&
          task.evidence.includes(eventId) &&
          row.type === 'tool.completed' &&
          rootRun(this.store, this.store.runHeader(row.run_id)) === board.id,
        'ACCEPTANCE_EVIDENCE',
        'Event ' + eventId + ' is not a completed check attached to this task.' + help,
      );
      const data = JSON.parse(row.data),
        v = taskEvidence(data.verification, task.id);
      assert(
        (!data.outcome || data.outcome.status === 'succeeded') &&
          v &&
          sameStamp(v.before, current) &&
          sameStamp(v.after, current),
        'ACCEPTANCE_EVIDENCE',
        'Event ' +
          eventId +
          ' lacks a successful observation of the current inputs for this task.' +
          help,
      );
      assert(
        !task.requireIndependent || row.run_id !== task.owner,
        'ACCEPTANCE_INDEPENDENT',
        'Author evidence alone does not satisfy independent review.',
      );
    }
    assert(
      args.eventIds.length > 0,
      'ACCEPTANCE_EVIDENCE',
      'At least one observed check is required.',
    );
    return this.store.transaction(() => {
      checkAuthority();
      assert(
        new TaskBoard(this.store).get(run).revision === args.revision,
        'PLAN_CHANGED',
        'Task changed during assessment.',
      );
      const result = this.store.put('task-acceptance', {
        id: board.id + ':' + task.id,
        root: board.id,
        reviewedBy: run.id,
        ...args,
        contract: contract(task),
        stamp: current,
        createdAt: Date.now(),
        kind: 'reviewer-judgment-not-proof',
      });
      this.store.event(run.conversationId, run.id, 'task.acceptance', {
        taskId: task.id,
        verdict: args.verdict,
        kind: result.kind,
        eventIds: args.eventIds,
      });
      committed?.(result);
      return result;
    });
  }
}
