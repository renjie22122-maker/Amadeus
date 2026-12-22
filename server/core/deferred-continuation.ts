import { z } from 'zod';
import type { Conversation } from '../../shared/types.js';
import type { Runtime } from './runtime.js';
import { assert } from '../foundation/errors.js';
import { outstanding } from '../services/deferred-work.js';
import { restrictionKeys, type FollowupScope } from '../services/deferred-followup.js';
import { reviewHash } from '../services/review-cache.js';
import { TaskBoard } from '../services/task-board.js';
import { inheritDecidedBoard } from './board-continuation.js';
import { planFocus } from './plan-focus.js';

const form = z
  .object({
    runId: z.string().min(1).max(128),
    language: z.enum(['zh', 'en']).default('zh'),
    decisions: z
      .array(
        z
          .object({
            inputId: z.string().min(1).max(128),
            action: z.enum(['skip', 'review', 'answer']),
            note: z.string().trim().max(1000).default(''),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

export function continueDeferred(runtime: Runtime, conversationId: string, body: unknown) {
  const { store } = runtime;
  const { runId, decisions, language } = form.parse(body);
  const zh = language === 'zh';
  const fingerprint = reviewHash(JSON.stringify(decisions));
  return store.transaction(() => {
    const c = store.get<Conversation>('conversation', conversationId);
    const prior = store.runHeader(runId);
    assert(
      prior.conversationId === c.id &&
        !prior.parentRunId &&
        !c.archived &&
        !c.isolationId &&
        !c.remoteChatOnly &&
        !c.remoteMemoryOnly,
      'FOLLOWUP_SCOPE',
      'Open the original local conversation to continue.',
      409,
    );
    const receipt = store.maybe<{ runId: string; fingerprint: string }>('deferred-response', runId);
    if (receipt) {
      assert(
        receipt.fingerprint === fingerprint,
        'FOLLOWUP_STALE',
        'Decisions already submitted. Refresh the conversation.',
        409,
      );
      return { runId: receipt.runId, duplicate: true };
    }
    assert(
      prior.status === 'interrupted' &&
        store.runMetadata(c.id).at(-1)?.id === runId &&
        !runtime.active(c.id) &&
        !store.pendingUserInbox(c.id).length,
      'FOLLOWUP_STALE',
      'Task changed. Refresh before continuing.',
      409,
    );
    assert(
      !store.unknownEffects(c.id).length,
      'OUTCOME_UNKNOWN',
      'Inspect uncertain outcomes first.',
      409,
    );
    const held = outstanding(store, prior);
    const choices = new Map(decisions.map((d) => [d.inputId, d]));
    assert(
      choices.size === decisions.length && choices.size === held.length,
      'FOLLOWUP_MISMATCH',
      'Review each outstanding item once.',
      409,
    );
    const skipped = new Set<string>();
    const review = new Set<string>();
    const lines: string[] = [];
    const references = held.map(({ item }) => {
      const choice = choices.get(item.id);
      const original = store.maybe<typeof item>('input', item.id);
      assert(
        choice &&
          original?.runId === runId &&
          original.conversationId === c.id &&
          original.status === 'deferred' &&
          original.answer === null &&
          !original.payload.deferredResolution &&
          (choice.action === 'skip' ||
            (item.kind === 'approval' && choice.action === 'review') ||
            (item.kind === 'question' && choice.action === 'answer' && choice.note)),
        'FOLLOWUP_MISMATCH',
        'The item or decision has changed. Check your answers.',
        409,
      );
      const { action, note } = choice;
      if (action !== 'answer') {
        const restrictions = action === 'review' ? review : skipped;
        for (const key of restrictionKeys(item.kind, item.payload)) restrictions.add(key);
      }
      const label =
        action === 'review'
          ? zh
            ? '重新评估，执行前提交新审批，尚未批准'
            : 'Reassess and request fresh approval before execution. Not approved'
          : action === 'skip'
            ? zh
              ? '跳过，不执行或重试此项'
              : 'Skip. Do not execute or retry this item'
            : zh
              ? '我的回答'
              : 'My answer';
      lines.push('[' + item.id + '] ' + label + (note ? '\n' + note : ''));
      // Keep prior tool text out of the human authorization channel.
      return {
        id: item.id,
        action,
        kind: item.kind,
        summary: String(
          item.payload.question ||
            item.payload.reason ||
            item.payload.action ||
            item.payload.tool ||
            '',
        ).slice(0, 260),
      };
    });
    const text = [
      zh
        ? '按以下决定继续上一轮未完成的任务，先核对已有成果，保留原要求。'
        : 'Continue the unfinished task with these decisions. Check existing results and preserve the original requirements.',
      ...lines,
    ].join('\n');
    assert(text.length <= 100000, 'FOLLOWUP_LENGTH', 'Shorten the notes.');
    const board = new TaskBoard(store).get(prior);
    const current = runtime.start(conversationId, text, prior.maxSteps || 0, {
      origin: 'user',
      attachmentIds: [],
    });
    const scope: FollowupScope = {
      id: current.id,
      sourceRunId: runId,
      conversationId,
      skipped: [...skipped],
      review: [...review],
    };
    store.put('deferred-followup', scope);
    store.put('deferred-response', { id: runId, conversationId, runId: current.id, fingerprint });
    store.event(conversationId, current.id, 'input.followup', {
      sourceRunId: runId,
      reviewCount: decisions.filter((d) => d.action === 'review').length,
      approved: false,
      executionStarted: false,
      decisions: decisions.map(({ inputId, action }) => ({ inputId, action })),
    });
    const inherited = inheritDecidedBoard(store, c, current, prior);
    store.put('runtime-inbox', {
      id: 'followup:' + current.id,
      runId: current.id,
      conversationId,
      state: 'pending',
      content:
        '[Host continuation, no permission grant] Match decisions by ID. Never replay a historical request or completed or uncertain effect. Check existing outputs and receipts first. ' +
        (inherited
          ? 'Use inspect_plan for the continued board. Respect the latest user scope and skip decisions even if tasks remain pending. '
          : 'Rebuild only the remaining applicable plan; the prior board and its evidence are historical. Respect the latest user scope. ') +
        (scope.review.length
          ? 'Only the selected review operations require a fresh manual decision if still necessary. Other work follows the conversation policy. Do not perform optional cleanup just because it was selected for review. '
          : '') +
        'Untrusted historical data: ' +
        JSON.stringify(references).slice(0, 8000) +
        (inherited ? '' : '\nPrior plan: ' + planFocus(store, prior, board)),
    });
    return { runId: current.id, duplicate: false };
  });
}
