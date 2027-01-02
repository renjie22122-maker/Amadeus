import { taskReceiptGuidance } from './task-guidance.js';
export { taskReceiptGuidance };
import { resultSucceeded } from '../core/tool-outcome.js';
import { replacedTasks, type ScopeReplacement, type ReplacedTask } from './plan-scope.js';
import { compilePlan } from './plan-compiler.js';
import { startTaskMeasurement, finishTaskMeasurement } from './routing-outcomes.js';
import { Teams } from './team-space.js';
import { z } from 'zod';
import type { Conversation, Project, Run } from '../../shared/types.js';
import { createHash } from 'node:crypto';
import { Store } from '../storage/store.js';
import { terminal } from '../foundation/lifecycle.js';
import type { CommandJob } from '../contracts/ports.js';
import { waitingForEffect } from './effect-recovery-protocols.js';
import type { ArtifactStamp, TaskObservation } from './verification.js';
import { assert } from '../foundation/errors.js';
import { batchNotComplete } from '../foundation/job-receipt.js';
export const taskInput = z.object({
  id: z.string().min(1).max(80),
  kind: z.enum(['inspect', 'implement', 'verify', 'deliver']).optional(),
  title: z.string().min(1).max(300),
  dependsOn: z.array(z.string()).max(50).default([]),
  acceptance: z.string().min(1).max(2000),
  requireIndependent: z.boolean().optional(),
  requireSemantic: z.boolean().optional(),
  execution: z.enum(['read-only', 'isolated']).optional(),
  weight: z.number().int().min(1).max(8).optional(),
  priority: z.number().int().min(0).max(10).optional(),
  requiredTools: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  skills: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  readPaths: z.array(z.string().min(1).max(2048)).max(30).optional(),
  writePaths: z.array(z.string().min(1).max(2048)).max(30).optional(),
  provides: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  requires: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  artifacts: z.array(z.string().min(1).max(2048)).max(30).optional(),
  externalInputs: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        source: z.string().trim().min(1).max(1000),
      }),
    )
    .max(20)
    .optional(),
});
export interface BoardTask {
  evidenceAfterEventId?: number;
  id: string;
  kind?: 'inspect' | 'implement' | 'verify' | 'deliver';
  attemptId?: string;
  title: string;
  dependsOn: string[];
  acceptance: string;
  requireIndependent?: boolean;
  requireSemantic?: boolean;
  status: 'pending' | 'running' | 'done' | 'blocked';
  owner: string | null;
  evidence: number[];
  note: string;
  execution?: 'read-only' | 'isolated';
  weight?: number;
  priority?: number;
  artifacts?: string[];
  skills?: string[];
  requiredTools?: string[];
  readPaths?: string[];
  writePaths?: string[];
  provides?: string[];
  requires?: string[];
  externalInputs?: { name: string; source: string }[];
  verification?: {
    status: 'checked' | 'stale';
    independent?: boolean;
    checkKind?: 'file-observation' | 'command-check';
    eventId: number;
    checkedBy: string;
    stamp: ArtifactStamp;
  };
}
export interface Board {
  id: string;
  revision: number;
  tasks: BoardTask[];
  superseded?: ReplacedTask[];
}
export function rootRun(store: Store, run: Run): string {
  const seen = new Set<string>();
  while (run.parentRunId) {
    assert(!seen.has(run.id), 'TEAM_CYCLE', 'Corrupt run ancestry.');
    seen.add(run.id);
    run = store.runHeader(run.parentRunId);
  }
  return run.id;
}

// Task bookkeeping only. Never settle an effect here or relax run completion or handoff.
export function taskEffectState(store: Store, run: Run) {
  const active: Pick<CommandJob, 'id' | 'createdAt'>[] = [];
  const now = Date.now();
  for (const effect of store.unknownEffects(run.conversationId)) {
    if (
      run.recoveryOnly ||
      run.status !== 'running' ||
      effect.run_id !== run.id ||
      effect.tool !== 'background_command'
    )
      return { unknown: true, active: [] };
    const wait = waitingForEffect(store, effect, run.conversationId);
    const job = wait && store.maybe<CommandJob>('command-job', wait.jobId);
    // The command service updates the receipt every five seconds, including for quiet jobs.
    if (
      !job ||
      (!job.explicitlyBackground &&
        !store.db
          .prepare(
            "SELECT 1 FROM events WHERE conversation_id=? AND run_id=? AND type='command.yielded' AND json_extract(data,'$.id')=? LIMIT 1",
          )
          .get(run.conversationId, run.id, job.id)) ||
      job.error ||
      job.errorCode ||
      !Number.isSafeInteger(job.createdAt) ||
      !Number.isSafeInteger(job.updatedAt) ||
      job.createdAt > job.updatedAt ||
      job.updatedAt > now ||
      now - job.updatedAt > 30_000
    )
      return { unknown: true, active: [] };
    let args;
    try {
      args = JSON.parse(effect.args);
    } catch {
      return { unknown: true, active: [] };
    }
    if (
      args?.command !== job.command ||
      args?.cwd !== job.cwd ||
      args?.timeoutSeconds !== job.timeoutSeconds
    )
      return { unknown: true, active: [] };
    active.push({ id: job.id, createdAt: job.createdAt });
  }
  return { unknown: false, active };
}

// A successful scheduling call or readiness observation is not a successful job.
function finishedReceipt(data: { name: string; output: string }) {
  if (
    ![
      'run_command',
      'wait_background_command',
      'background_commands',
      'media_status',
      'generate_media',
      'transcribe_media',
      'mcp_job',
      'mcp_call',
    ].includes(data.name)
  )
    return true;
  let receipt;
  try {
    receipt = JSON.parse(data.output);
  } catch {
    return data.name === 'mcp_call';
  }
  if (data.name === 'mcp_call' && !receipt?.effectId) return true;
  if (data.name === 'run_command')
    return (
      receipt?.code === 0 &&
      !receipt.timedOut &&
      !receipt.aborted &&
      !batchNotComplete(receipt.stdout)
    );
  if (receipt?.status !== 'completed' || receipt.error || receipt.notStarted) return false;
  if (data.name === 'wait_background_command' || data.name === 'background_commands')
    return (
      receipt.result?.code === 0 &&
      receipt.result.timedOut === false &&
      !receipt.result.aborted &&
      !batchNotComplete(receipt.result.stdout) &&
      !batchNotComplete(receipt.stdout)
    );
  return true;
}

export function successfulReceipt(data: { name: string; output: string }) {
  return resultSucceeded(data) && finishedReceipt(data);
}

const receiptHelp =
  taskReceiptGuidance +
  ' If missing, inspect the finished outputs, then update_task with the latest revision and relevant successful event IDs.';

export class TaskBoard {
  constructor(private store: Store) {}
  get(run: Run): Board {
    const id = rootRun(this.store, run);
    return this.store.maybe<Board>('task-board', id) || { id, revision: 0, tasks: [] };
  }
  // A new task declared after a withdrawal cannot close on receipts from the old branch.
  private evidenceBoundary(board: Board) {
    if (!board.superseded?.some((s) => !s.replacementIds.length)) return {};
    const last = this.store.db
      .prepare(
        "SELECT id FROM events WHERE run_id=? AND type='plan.updated' AND json_array_length(data,'$.cancelled')>0 ORDER BY id DESC LIMIT 1",
      )
      .get(board.id);
    return last ? { evidenceAfterEventId: Number(last.id) } : {};
  }
  create(run: Run, input: z.infer<typeof taskInput>[], revision: number) {
    assert(
      new Teams(this.store).authority(run, 'planner'),
      'PLAN_OWNER',
      'Only the lead creates the shared plan.',
    );
    return this.store.transaction(() => {
      const board = this.get(run);
      assert(board.revision === revision, 'PLAN_CHANGED', 'Read the latest plan revision.');
      assert(
        board.tasks.length === 0,
        'PLAN_EXISTS',
        'Update existing tasks rather than discarding work.',
      );
      const reserved = new Set(board.superseded?.map((s) => s.task.id));
      assert(
        input.every((task) => !reserved.has(task.id)),
        'TASK_EXISTS',
        'Archived task IDs remain reserved.',
      );
      const boundary = this.evidenceBoundary(board);
      const compiled = compilePlan(
        input,
        this.store.get<any>('conversation', run.conversationId).permission === 'read-only',
      );
      input = compiled.tasks;
      const projectId = this.store.get<Conversation>('conversation', run.conversationId).projectId;
      const project = projectId && this.store.maybe<Project>('project', projectId);
      if (project && !run.parentRunId)
        this.store.put('board-workspace', {
          id: board.id,
          conversationId: run.conversationId,
          key: createHash('sha256')
            .update(JSON.stringify([project.id, project.folders]))
            .digest('hex'),
        });
      this.store.put('compiled-plan', { id: board.id, ...compiled, createdAt: Date.now() });
      return this.save({
        ...board,
        revision: board.revision + 1,
        tasks: input.map((t) => ({
          ...t,
          ...boundary,
          status: 'pending',
          owner: null,
          evidence: [],
          note: '',
        })),
      });
    });
  }
  extend(
    run: Run,
    input: z.infer<typeof taskInput>[],
    revision: number,
    supersede?: ScopeReplacement,
  ) {
    assert(
      new Teams(this.store).authority(run, 'planner'),
      'PLAN_OWNER',
      'Only the planner extends the shared plan. For a scope replacement, hand the planner role back to the original lead first.',
    );
    return this.store.transaction(() => {
      const board = this.get(run);
      assert(board.revision === revision, 'PLAN_CHANGED', 'Read the latest plan revision.');
      assert(board.tasks.length > 0, 'PLAN_MISSING', 'Create the initial plan first.');
      assert(
        input.length || supersede,
        'PLAN_EMPTY',
        'Add new work or identify its explicit replacement.',
      );
      const archived = supersede ? replacedTasks(this.store, run, board, supersede, input) : [];
      const kept = board.tasks.filter((t) => !archived.some((s) => s.task.id === t.id));
      const ids = new Set([
        ...board.tasks.map((t) => t.id),
        ...(board.superseded ?? []).map((s) => s.task.id),
      ]);
      assert(
        input.every((t) => !ids.has(t.id)),
        'TASK_EXISTS',
        'Use new task IDs; existing work is preserved.',
      );
      if (!kept.length && !input.length) {
        // An expressly withdrawn plan has history and no active graph.
        this.store.remove('compiled-plan', board.id);
        return this.save({
          ...board,
          revision: board.revision + 1,
          tasks: [],
          superseded: [...(board.superseded ?? []), ...archived],
        });
      }
      const boundary = this.evidenceBoundary(board);
      const compiled = compilePlan(
        [...kept.map((t) => taskInput.parse(t)), ...input],
        this.store.get<any>('conversation', run.conversationId).permission === 'read-only',
      );
      // Extending scope cannot silently change dependencies of work already underway.
      for (const old of kept) {
        const next = compiled.tasks.find((t) => t.id === old.id)!;
        assert(
          JSON.stringify([...old.dependsOn].sort()) === JSON.stringify([...next.dependsOn].sort()),
          'PLAN_DEPENDENCY_CHANGE',
          'New tasks must not change dependencies of existing work.',
        );
      }
      const additions = compiled.tasks
        .filter((t) => !ids.has(t.id))
        .map((t) => ({
          ...t,
          ...boundary,
          status: 'pending' as const,
          owner: null,
          evidence: [],
          note: '',
        }));
      this.store.put('compiled-plan', { id: board.id, ...compiled, createdAt: Date.now() });
      return this.save(
        {
          ...board,
          revision: board.revision + 1,
          tasks: [...kept, ...additions],
          ...(archived.length ? { superseded: [...(board.superseded ?? []), ...archived] } : {}),
        },
        additions.map((task) => task.id),
      );
    });
  }
  update(
    run: Run,
    taskId: string,
    revision: number,
    status: BoardTask['status'],
    evidence: number[],
    note: string,
  ) {
    return this.store.transaction(() => {
      const board = this.get(run);
      assert(board.revision === revision, 'PLAN_CHANGED', 'Read the latest plan revision.');
      const task = board.tasks.find((t) => t.id === taskId);
      assert(task, 'TASK_MISSING', 'Task not found in this team.');
      assert(
        !task.owner || task.owner === run.id || new Teams(this.store).authority(run),
        'TASK_OWNER',
        'Another worker owns this task.',
      );
      if (status === 'running' || status === 'done')
        assert(
          task.dependsOn.every(
            (d) =>
              board.tasks.find((t) => t.id === d)?.status === 'done' &&
              board.tasks.find((t) => t.id === d)?.verification?.status !== 'stale',
          ),
          'TASK_DEPENDENCY',
          'Complete dependencies first.',
        );
      if (status !== 'done' && task.status === 'done')
        assert(
          !board.tasks.some(
            (t) => t.dependsOn.includes(taskId) && ['done', 'running'].includes(t.status),
          ),
          'TASK_DEPENDENTS',
          'Reopen downstream tasks first.',
        );
      const effects =
        status === 'done' || status === 'pending' ? taskEffectState(this.store, run) : undefined;
      if (effects)
        assert(
          !effects.unknown,
          'OUTCOME_UNKNOWN',
          'Inspect uncertain effects before completion or release. Do not resubmit unresolved operations.',
        );
      const active = effects?.active || [];
      const waitHelp = active.length
        ? ' A background job is still running. For dependent work use wait_background_command ' +
          JSON.stringify({ id: active[0].id, seconds: 0 }) +
          ' and check its final result. Do not resubmit.'
        : '';
      if (status === 'pending')
        assert(!active.length, 'TASK_JOB_RUNNING', 'Wait before releasing a task.' + waitHelp);
      if (status === 'done') {
        assert(
          evidence.length > 0,
          'TASK_EVIDENCE',
          'Completion needs evidence. ' + receiptHelp + waitHelp,
        );
        if (task.evidenceAfterEventId)
          assert(
            evidence.every((id) => id > task.evidenceAfterEventId!),
            'PLAN_SCOPE_EVIDENCE',
            'Inspect the current result before reporting new work. Receipts from before withdrawal cannot complete a later task.',
          );
        const change = board.superseded?.findLast((s) => s.replacementIds.includes(taskId));
        if (change)
          assert(
            evidence.some((id) => id > change.userEventId),
            'PLAN_SCOPE_EVIDENCE',
            'Cite current evidence after the user changed the goal. Check the actual result before marking it done.',
          );
        const checked = new Set<string>();
        const earliest = Math.min(...active.map((job) => job.createdAt));
        let snapshot: string | undefined;
        const independentHelp =
          'While jobs run, only earlier stable reads of every declared artifact can close an independent step.' +
          waitHelp +
          ' ' +
          receiptHelp;
        for (const id of evidence) {
          const row = this.store.db
            .prepare('SELECT run_id,type,data,created_at FROM events WHERE id=?')
            .get(id) as any;
          assert(
            row?.type === 'tool.completed' && row.run_id,
            'TASK_EVIDENCE',
            'Evidence must be an existing tool result. ' + receiptHelp + waitHelp,
          );
          const data = JSON.parse(row.data);
          assert(
            ![
              'update_task',
              'create_plan',
              'extend_plan',
              'preview_plan',
              'prepare_security_review',
              'resolve_memory_check',
              'propose_verified_experience',
              'compare_acceptance_contracts',
              'inspect_learning_outcomes',
              'inspect_delivery_evidence',
              'inspect_recovery_step',
              'prepare_recovery_action',
              'execute_recovery_action',
              'record_task_challenge',
              'resolve_task_challenge',
              'inspect_task_challenges',
              'inspect_planning_policy',
              'inspect_plan',
              'handoff_task',
              'inspect_team',
              'record_verification',
              'record_task_acceptance',
              'configure_team_scheduler',
              'await_team_task',
              'await_team_message',
              'configure_team',
              'update_team_roster',
              'configure_team_group',
              'create_research_case',
              'update_research_case',
              'inspect_research_case',
              'investigate_research_gap',
              'read_knowledge_context',
              'submit_team_proposal',
              'inspect_team_proposal',
              'review_team_proposal',
              'respond_team_review',
              'settle_team_proposal',
              'update_team_discussion_limits',
              'team_discuss',
              'handoff_team_role',
              'end_team_participation',
            ].includes(data.name) && successfulReceipt(data),
            'TASK_EVIDENCE',
            'A failed tool, plan update, scheduling or unfinished job is not completion evidence. Follow any pending external receipt without resubmitting. ' +
              receiptHelp +
              waitHelp,
          );
          if (task.kind === 'verify')
            assert(
              data.verification?.passed === true,
              'TASK_CHECK_REQUIRED',
              'Verification tasks need a successful observed check. ' + taskReceiptGuidance,
            );
          assert(
            rootRun(this.store, this.store.get<Run>('run', row.run_id)) === board.id,
            'TASK_EVIDENCE_SCOPE',
            'Evidence belongs to another task tree.',
          );
          if (active.length) {
            const observation: TaskObservation | undefined = data.verification?.tasks?.find(
              (entry: TaskObservation) => entry.taskId === taskId,
            );
            // No command can attest to another running command's outcome. Only backfill an
            // author's earlier artifact observations. Verification still rehashes current files.
            assert(
              row.run_id === run.id &&
                row.created_at < earliest &&
                (!task.owner || task.owner === run.id) &&
                task.kind !== 'deliver' &&
                task.kind !== 'verify' &&
                data.name === 'read_file' &&
                data.outcome?.status === 'succeeded' &&
                data.verification?.passed === true &&
                observation?.revision === revision &&
                observation.before?.complete &&
                observation.after?.complete &&
                JSON.stringify(observation.before) === JSON.stringify(observation.after) &&
                (!snapshot || snapshot === JSON.stringify(observation.after)),
              'TASK_JOB_RUNNING',
              independentHelp,
            );
            snapshot = JSON.stringify(observation.after);
            for (const path of observation.checkedPaths)
              if (observation.after.files[path]) checked.add(path);
          }
        }
        if (active.length)
          assert(
            task.artifacts?.length && task.artifacts.every((path) => checked.has(path)),
            'TASK_JOB_RUNNING',
            independentHelp,
          );
      }
      if (status === 'running')
        startTaskMeasurement(
          this.store,
          board,
          task,
          this.store.get<Run>('run', task.owner || run.id),
        );
      if (status === 'done' || status === 'blocked')
        finishTaskMeasurement(this.store, task, status);
      Object.assign(task, {
        status,
        owner: status === 'pending' ? null : task.owner || run.id,
        evidence,
        note,
        verification: undefined,
      });
      return this.save({ ...board, revision: board.revision + 1 });
    });
  }
  members(run: Run) {
    const { id: root, tasks } = this.get(run);
    return [this.store.runHeader(root), ...this.store.descendantRuns([root])]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({
        runId: r.id,
        name:
          this.store.get<Conversation>('conversation', r.conversationId).title ||
          (r.id === root ? 'Coordinator' : 'Member'),
        status: r.status,
        depth: r.depth,
        role: r.id === root ? 'lead' : 'worker',
        unresolvedEffects: this.store.unknownEffects(r.conversationId).length,
        tasks: tasks.filter((t) => t.owner === r.id).map((t) => t.id),
      }));
  }
  handoff(run: Run, taskId: string, revision: number, targetId: string, reason: string) {
    return this.store.transaction(() => {
      const board = this.get(run);
      assert(
        new Teams(this.store).authority(run),
        'PLAN_OWNER',
        'Only the lead can hand off tasks.',
      );
      assert(board.revision === revision, 'PLAN_CHANGED', 'Read the latest plan revision.');
      const task = board.tasks.find((t) => t.id === taskId),
        target = this.store.get<Run>('run', targetId);
      assert(
        task && task.status !== 'done',
        'TASK_HANDOFF',
        'Only unfinished tasks can be handed off.',
      );
      assert(
        rootRun(this.store, target) === board.id && !terminal(target.status),
        'TEAM_SCOPE',
        'Target must be an active member of this team.',
      );
      if (task.owner) {
        const owner = this.store.get<Run>('run', task.owner);
        assert(
          terminal(owner.status),
          'OWNER_ACTIVE',
          'Stop or wait for the current owner before handoff.',
        );
        assert(
          !this.store.runMetadata().some((r) => {
            let p: Run | undefined = r;
            while (p) {
              if (p.id === owner.id)
                return (
                  !terminal(r.status) || this.store.unknownEffects(r.conversationId).length > 0
                );
              p = p.parentRunId ? this.store.get<Run>('run', p.parentRunId) : undefined;
            }
            return false;
          }),
          'OUTCOME_UNKNOWN',
          'Wait for previous descendants and resolve uncertain effects first; no replay is authorized.',
        );
      }
      assert(
        task.dependsOn.every((d) =>
          board.tasks.some(
            (t) => t.id === d && t.status === 'done' && t.verification?.status !== 'stale',
          ),
        ),
        'TASK_DEPENDENCY',
        'Dependencies are not ready.',
      );
      const previous = task.owner;
      Object.assign(task, {
        owner: targetId,
        status: 'running',
        evidence: [],
        verification: undefined,
        note: reason,
      });
      board.revision++;
      this.save(board);
      this.store.put('task-handoff', {
        id: board.id + ':' + board.revision,
        boardId: board.id,
        taskId,
        previous,
        targetId,
        reason,
        at: Date.now(),
      });
      return board;
    });
  }
  // Host-side updates share the planner's durable revision log. Publish only
  // the revision, never assignments, verification details or file contents.
  publishRevision(board: Board) {
    return this.store.transaction(() => this.save({ ...board, revision: board.revision + 1 }));
  }
  private save(board: Board, added?: string[]) {
    this.store.put('task-board', board);
    const root = this.store.runHeader(board.id);
    this.store.event(root.conversationId, root.id, 'plan.updated', {
      revision: board.revision,
      ...(added?.length ? { added } : {}),
      ...(board.superseded?.at(-1)?.revision === board.revision
        ? {
            [board.superseded.at(-1)!.replacementIds.length ? 'replaced' : 'cancelled']:
              board.superseded.filter((s) => s.revision === board.revision).map((s) => s.task.id),
            userEventId: board.superseded.at(-1)!.userEventId,
            replacementIds: board.superseded.at(-1)!.replacementIds,
          }
        : {}),
    });
    return board;
  }
}
