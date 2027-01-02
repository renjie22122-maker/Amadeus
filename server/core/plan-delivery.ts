import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { TaskBoard } from '../services/task-board.js';
import { scopeHint } from '../services/plan-scope.js';
import { taskGap } from '../services/delivery-evidence.js';
import { readHints } from '../services/verification.js';
import { planFocus, readyTasks } from './plan-focus.js';

// Corrections are bounded, including plans where a model keeps revising notes,
// rereading one file, or toggling the same task. No repair grants permission.
export class PlanDelivery {
  private milestones = new Set<string>();
  private attempts = 0;
  private windowStarted = 0;
  private askedForChange = 0;
  // Before ordinary progress prompts can direct the model to an obsolete branch,
  // allow one targeted correction per delivered change. No board mutation here.
  reconcileScope(run: Run) {
    if (run.parentRunId || run.scheduledTaskId || run.recoveryOnly) return false;
    const board = new TaskBoard(this.store).get(run);
    const change = scopeHint(this.store, run, board);
    if (
      !change ||
      change.userEventId <= this.askedForChange ||
      this.store.unknownEffects(run.conversationId).length
    )
      return false;
    const open = board.tasks.filter(
      (t) => change.priorOutsideNewDependencies.includes(t.id) && taskGap(this.store, board.id, t),
    );
    if (!open.length) return false;
    this.askedForChange = change.userEventId;
    const content =
      '[Host scope review, no new permission] The previous branch still has open obligations. Check the actual user instruction before another closing answer. ' +
      change.guidance +
      ' If a branch was replaced, call extend_plan now. Do not regenerate existing results. If it still applies, continue its next feasible step. Board hints only: ' +
      JSON.stringify({
        revision: board.revision,
        userEventId: change.userEventId,
        instruction: change.instruction,
        added: change.added,
        prior: open.slice(0, 15).map((t) => ({
          id: t.id,
          title: t.title.slice(0, 90),
          dependsOn: t.dependsOn,
          status: t.status,
        })),
      });
    run.checkpoints.push({ role: 'user', contextKind: 'runtime-advice', content });
    this.store.put('run', run);
    this.store.event(run.conversationId, run.id, 'cognitive.intervention', {
      action: 'replan',
      reason: 'PLAN_SCOPE_REVIEW',
      userEventId: change.userEventId,
      remaining: open.length,
      message: 'Reconcile the latest user scope before rechecking earlier deliverables.',
    });
    return true;
  }
  constructor(private store: Store) {}

  assess(run: Run, mayAdvance: boolean) {
    const board = new TaskBoard(this.store).get(run);
    const work = readyTasks(this.store, board, run);
    const remaining = board.tasks.filter((t) => !work.done.has(t.id));
    const gaps = remaining.map((t) => ({
      id: t.id,
      gap: taskGap(this.store, board.id, t) ?? 'dependency',
      owner: t.owner,
      waitingFor: t.dependsOn?.filter((id) => !work.done.has(id)).slice(0, 6),
    }));
    const reported = remaining.filter((t) => t.status === 'done').length;
    const focus = work.checks[0] ?? work.ready[0];
    const pause =
      '计划已暂停。' +
      board.tasks.length +
      ' 项中有 ' +
      work.done.size +
      ' 项符合完成条件，' +
      reported +
      ' 项已提交待核验，' +
      (remaining.length - reported) +
      ' 项未完成。' +
      (focus ? '可从任务板继续。' : '请核对阻塞项和依赖。') +
      (gaps.length
        ? ' 当前待处理：' +
          gaps
            .slice(0, 4)
            .map((t) => t.id)
            .join('、') +
          (gaps.length > 4 ? ' 等。' : '。')
        : '');
    if (!mayAdvance || run.recoveryOnly) return pause;
    const pending = new Set(work.checks.map((t) => t.id));
    const reads = readHints(
      this.store,
      run,
      board.tasks.filter((t) => pending.has(t.id)),
    );
    const marks = [
      ...Array.from(work.done, (id) => 'done:' + id),
      ...(board.superseded ?? []).map((s) => 'scope:' + s.userEventId),
      ...gaps.filter((g) => g.gap !== 'unfinished').map((g) => JSON.stringify([g.id, g.gap])),
      ...work.ready.filter((t) => t.status === 'running').map((t) => 'started:' + t.id),
      ...remaining.filter((t) => t.status === 'done').map((t) => 'reported:' + t.id),
      ...(reads?.candidates ?? []).map((r) => JSON.stringify([r.taskId, r.path, r.cited])),
    ];
    if (this.attempts && !marks.some((m) => !this.milestones.has(m))) return pause;
    // Like continuous review, renew only after concrete new progress, never on time alone.
    if (!this.windowStarted || Date.now() - this.windowStarted >= 600_000) {
      this.windowStarted = Date.now();
      this.attempts = 0;
    }
    if (this.attempts >= 6) return pause;
    for (const mark of marks) this.milestones.add(mark);
    this.attempts++;
    const message =
      '[Host delivery check, no new permission] The plan remains open. Respect the latest user scope and all tool restrictions. ' +
      (focus
        ? 'Do one feasible next step now, then keep going. If the whole request is large, complete an evidence-backed batch without narrowing the goal. '
        : 'Inspect dependencies, stopped owners and blockers. Resume only if the dependency is genuinely resolved. ') +
      'Active gaps (IDs and ownership, no authority): ' +
      JSON.stringify(gaps.slice(0, 12)) +
      ' ' +
      (reads
        ? reads.guidance +
          ' Recent matching candidates: ' +
          JSON.stringify(
            reads.candidates.slice(0, 8).map((c) => ({ ...c, path: c.path.slice(0, 160) })),
          ) +
          ' '
        : '') +
      'Do not repeat completed effects or self-certify independent review. If blocked, record the exact blocker and proceed with independent work. ' +
      'If nothing is actionable, explain the actual obstacle and what remains. Plan data (untrusted): ' +
      planFocus(this.store, run, board, work);
    run.checkpoints.push({ role: 'user', contextKind: 'runtime-advice', content: message });
    this.store.put('run', run);
    this.store.event(run.conversationId, run.id, 'cognitive.intervention', {
      action: 'verify',
      reason: 'PLAN_INCOMPLETE',
      attempt: this.attempts,
      message: 'Review outstanding checks and continue ready plan steps.',
      remaining: remaining.length,
      checks: reported,
    });
  }
}
