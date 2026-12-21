import type { Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { TaskBoard } from '../services/task-board.js';
import { readHints } from '../services/verification.js';
import { planFocus, readyTasks } from './plan-focus.js';

// Corrections are bounded, including plans where a model keeps revising notes,
// rereading one file, or toggling the same task. No repair grants permission.
export class PlanDelivery {
  private milestones = new Set<string>();
  private attempts = 0;
  constructor(private store: Store) {}

  assess(run: Run, mayAdvance: boolean) {
    const board = new TaskBoard(this.store).get(run);
    const work = readyTasks(this.store, board, run);
    const remaining = board.tasks.filter((t) => !work.done.has(t.id));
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
      (focus ? '可从任务板继续。' : '请核对阻塞项和依赖。');
    if (!mayAdvance || this.attempts >= 6 || run.recoveryOnly) return pause;
    const pending = new Set(work.checks.map((t) => t.id));
    const reads = readHints(
      this.store,
      run,
      board.tasks.filter((t) => pending.has(t.id)),
    );
    const marks = [
      ...Array.from(work.done, (id) => 'done:' + id),
      ...remaining.filter((t) => t.status === 'done').map((t) => 'reported:' + t.id),
      ...(reads?.candidates ?? []).map((r) => JSON.stringify([r.taskId, r.path, r.cited])),
    ];
    if (this.attempts && !marks.some((m) => !this.milestones.has(m))) return pause;
    for (const mark of marks) this.milestones.add(mark);
    this.attempts++;
    const message =
      '[Host delivery check, no new permission] The plan remains open. Respect the latest user scope and all tool restrictions. ' +
      (focus
        ? 'Do one feasible next step now, then keep going. If the whole request is large, complete an evidence-backed batch without narrowing the goal. '
        : 'Inspect dependencies, stopped owners and blockers. Resume only if the dependency is genuinely resolved. ') +
      (reads ? reads.guidance + ' ' : '') +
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
