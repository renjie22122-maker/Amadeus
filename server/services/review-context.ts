import type { Conversation, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import type { Configuration } from './settings.js';
import { humanInput } from './message-source.js';
import { reviewHash } from './review-cache.js';

// Keep display-only edits out of the authorization boundary. Preserve all other
// conversation fields, including future execution and permission settings.
function conversationScope(c: Conversation) {
  // Review delivery, reasoning and collaboration preferences do not grant
  // execution rights. Keep the actual provider and allowed model list bound.
  const {
    title,
    titleGeneration,
    pinned,
    updatedAt,
    continuousReview,
    reasoning,
    teamMode,
    teamStrategy,
    ...scope
  } = c;
  return scope;
}

function humanDecisions(store: Store, conversationId: string) {
  // Only materialize actual human decisions. Long unattended conversations
  // can contain thousands of unrelated automatic receipts and source digests.
  const rows = store.db
    .prepare(
      `SELECT data FROM records WHERE kind='input'
      AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=?
      AND json_extract(data,'$.kind')='approval'
      AND json_extract(data,'$.status') IN ('answered','denied')
      AND json_extract(data,'$.payload.autoReview.decision') IS NOT 'allow'
      AND coalesce(json_extract(data,'$.payload.hostReconciled'),0)=0
      AND coalesce(json_extract(data,'$.payload.usedRememberedGrant'),0)=0
      ORDER BY rowid DESC LIMIT 12`,
    )
    .all(conversationId) as { data: string }[];
  return rows
    .reverse()
    .map(({ data }) => JSON.parse(data))
    .map((q) => ({
      id: q.id,
      status: q.status,
      answer: q.answer,
      request: Object.fromEntries(
        Object.entries(q.payload || {}).filter(([key]) => !['autoReview', 'risk'].includes(key)),
      ),
      scope: 'one-time decision only; never a reusable grant',
    }));
}

export function reviewSnapshot(store: Store, config: Configuration, run: Run) {
  const conversation = store.get<Conversation>('conversation', run.conversationId);
  const decisions = humanDecisions(store, run.conversationId);
  const authority = reviewHash(
    JSON.stringify({
      conversation: conversationScope(conversation),
      project: conversation.projectId ? store.maybe('project', conversation.projectId) : null,
      settings: config.get(),
      decisions,
    }),
  );
  const events = store.selectedEvents(run.conversationId, ['user.message']).filter(humanInput);
  return { authority, events, decisions, stamp: reviewHash(authority + JSON.stringify(events)) };
}
type Snapshot = ReturnType<typeof reviewSnapshot>;

export class ReviewOutdated extends Error {}

export function compareReview(previous: Snapshot, current: Snapshot, sameAction: boolean) {
  if (!sameAction || previous.authority !== current.authority) return 'authority';
  if (previous.stamp === current.stamp) return 'same';
  const count = previous.events.length;
  // Only an append can refresh the same operation. Edited/deleted history or
  // a changed authority must invalidate it, even if new messages also arrived.
  if (
    current.events.length <= count ||
    JSON.stringify(current.events.slice(0, count)) !== JSON.stringify(previous.events)
  )
    return 'authority';
  return 'messages';
}

export function stopInstruction(text: string) {
  return /^(?:(?:please\s+)?(?:stop|pause|cancel|abort)(?:\s+(?:now|this|it|the task|the command|everything))?|(?:请|现在|立即|马上|先|全部|给我)*(?:停|停下|暂停|停止|取消|终止|别执行|不要执行|不要继续|别继续|不要运行)(?:当前|这个|所有|全部)?(?:任务|操作|命令|执行|运行|生成)?(?:一下|吧)?)[\s。！!.,，]*$/i.test(
    text.trim(),
  );
}

export function updatedInstructions(initial: Snapshot, snapshot: Snapshot) {
  const additions = snapshot.events.slice(initial.events.length);
  const texts = additions.map((e) => String(e.data.content || e.data.text || ''));
  // Only unambiguous, standalone stop instructions short-circuit review.
  // The reviewer evaluates scoped restrictions together with the full request.
  const stopped = texts.some(stopInstruction);
  // selectReviewMessages always keeps the last 12 with at most 5000 characters
  // each. Do not silently lose a newly appended restriction outside that window.
  const incomplete = texts.length > 12 || texts.some((s) => s.length > 5000 || !s.trim());
  return { count: additions.length, stopped, incomplete };
}

export function invalidateReview(
  record: Record<string, any>,
  cause: 'authority' | 'messages' | 'stop',
) {
  const [code, reason] = {
    authority: [
      'REVIEW_AUTHORITY_CHANGED',
      'Authority, settings or action changed during review. A fresh request is required.',
    ],
    messages: [
      'REVIEW_MESSAGES_CHANGED',
      'Instructions changed during review and could not be fully reassessed. No approval granted.',
    ],
    stop: ['REVIEW_USER_STOP', 'User instructions changed during review. The user asked to stop.'],
  }[cause];
  record.decision = 'ask';
  delete record.assessment;
  delete record.replan;
  record.failureCode = code;
  record.failurePhase = 'revalidation';
  record.reason = reason;
}

// One logical approval. Intermediate responses are never persisted as decisions
// or included as evidence. Only the owner of each provider call accounts for it.
export function combineReviewUsage(record: Record<string, any>, previous: Record<string, any>) {
  if (!previous.usage) return;
  const u = record.usage,
    p = previous.usage;
  record.usage = {
    input: p.input + (u?.input ?? 0),
    output: p.output + (u?.output ?? 0),
    cached: p.cached + (u?.cached ?? 0),
    measured: p.measured && (!u || u.measured),
  };
  record.estimatedUsd =
    previous.estimatedUsd == null || (u && record.estimatedUsd == null)
      ? null
      : previous.estimatedUsd + (record.estimatedUsd || 0);
  if (record.cache)
    record.cache.hitRate =
      record.usage.measured && record.usage.input > 0
        ? Math.min(1, record.usage.cached / record.usage.input)
        : null;
}
