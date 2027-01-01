import { canRememberApproval } from '../../shared/approval-grants.js';
import { ApprovalGrants } from './approval-grants.js';
import { followupDecision } from './deferred-followup.js';
import { reviewHash } from './review-cache.js';
import { commandScopeSignals } from './process-review.js';
import { approvalRisk } from '../../shared/approval-risk.js';
import type { Conversation, PendingInput, Run, Settings } from '../../shared/types.js';
import { abortError, assert, NotStartedError } from '../foundation/errors.js';
import { Store, id } from '../storage/store.js';

// A long run may have many unrelated approval requests. Group retries by
// operation identity without including the agent's phrasing or changing evidence.
function repairScope(payload: Record<string, any>) {
  const { action, tool, backend, cwd, command, path } = payload;
  return reviewHash(JSON.stringify([action, tool, backend, cwd, command, path]));
}
const perOperation = 3;
const perRun = 12;

function deferredKey(kind: PendingInput['kind'], payload: Record<string, any>) {
  const { reason, ...request } = payload;
  return reviewHash(JSON.stringify([kind, request]));
}

export class Inputs {
  readonly grants: ApprovalGrants;
  private waiting = new Map<
    string,
    {
      resolve: (value: string) => void;
      reject: (e: Error) => void;
      hostPolicy?: Settings['hostCommandPolicy'];
    }
  >();
  constructor(
    private store: Store,
    private review?: (run: Run, payload: Record<string, any>, signal: AbortSignal) => Promise<any>,
    private currentHostPolicy?: () => Settings['hostCommandPolicy'],
  ) {
    this.grants = new ApprovalGrants(store);
  }
  private hostPolicy(
    kind: PendingInput['kind'],
    payload: PendingInput['payload'],
  ): Settings['hostCommandPolicy'] {
    if (
      kind !== 'approval' ||
      payload.backend !== 'approval-host' ||
      typeof payload.command !== 'string'
    )
      return;
    // A policy bound to the request must still agree with the live host setting.
    const bound: unknown = payload.policy?.hostCommandPolicy;
    const live = this.currentHostPolicy?.() ?? bound ?? 'configured';
    if (live !== 'configured' && live !== 'manual')
      throw new NotStartedError(
        'HOST_EXECUTION_DISABLED',
        'Host commands are disabled. No action started.',
      );
    if (bound !== undefined && bound !== live)
      throw new NotStartedError(
        'EXECUTION_CHANGED',
        'Host command policy changed. Request approval again.',
      );
    return live;
  }
  private defer(item: PendingInput, key: string): never {
    const { conversationId, runId, kind } = item;
    // A deferred card is a receipt only. With no waiter it cannot authorize
    // execution via the UI, a remote connection or a stale response later.
    if (!this.store.eventsForRun(runId, ['input.deferred']).some((e) => e.data.key === key)) {
      this.store.transaction(() => {
        item.status = 'deferred';
        this.store.put('input', item);
        this.store.event(conversationId, runId, 'input.requested', item);
        this.store.event(conversationId, runId, 'input.deferred', {
          id: item.id,
          key,
          kind,
          executionStarted: false,
          approved: false,
        });
      });
    }
    throw new NotStartedError(
      'REVIEW_DEFERRED',
      (kind === 'approval'
        ? 'Local review required. The action was NOT approved and did NOT start.'
        : 'Question saved for the user. No answer was supplied.') +
        ' Do not repeat, rephrase or bypass this request. Continue independent authorized work, verify what succeeded and report the remaining decision.',
    );
  }
  async request(
    run: Run,
    kind: PendingInput['kind'],
    payload: Record<string, any>,
    signal: AbortSignal,
    options: { id?: string; background?: boolean } = {},
  ): Promise<string> {
    if (signal.aborted) throw abortError();
    const localLab = run.commandMode === 'lab';
    if (localLab) payload = { ...payload, forceManual: true, localLab: true };
    const followup = followupDecision(this.store, run, kind, payload);
    if (followup === 'skip')
      throw new NotStartedError(
        'APPROVAL_DENIED',
        'The user skipped this step. Do not retry or rephrase it. Continue independent work.',
      );
    const hostPolicy = this.hostPolicy(kind, payload);
    // Human-only host commands still defer in unattended mode. Only a human's
    // explicit re-review of a particular held operation opens a live waiter.
    if (hostPolicy === 'manual')
      payload = { ...payload, forceManual: true, hostCommandPolicy: hostPolicy };
    const requestedReview = followup === 'review';
    if (requestedReview) payload = { ...payload, forceManual: true, followupReview: true };
    // Process identities expire even if the same command and PID are used again.
    if (
      kind === 'approval' &&
      typeof payload.command === 'string' &&
      commandScopeSignals(payload.command, payload.backend).processTermination
    ) {
      payload = { ...payload, processControl: true };
    }
    const item: PendingInput = {
      id: options.id || id(),
      runId: run.id,
      conversationId: run.conversationId,
      kind,
      payload: kind === 'approval' ? { ...payload, risk: approvalRisk(payload) } : payload,
      status: 'pending',
      answer: null,
      createdAt: Date.now(),
    };
    const conversation = this.store.maybe<Conversation>('conversation', run.conversationId);
    const continuous =
      !localLab &&
      !requestedReview &&
      conversation?.permission === 'auto' &&
      conversation.continuousReview === true;
    const key = continuous ? deferredKey(kind, payload) : undefined;
    if (key && this.store.eventsForRun(run.id, ['input.deferred']).some((e) => e.data.key === key))
      this.defer(item, key);
    if (kind === 'approval' && canRememberApproval(payload))
      item.payload.repeatableBinding = this.grants.binding(run.conversationId);
    const grant =
      kind === 'approval' && !payload.forceManual && !run.recoveryOnly && !signal.aborted
        ? this.grants.consume(run.conversationId, payload)
        : undefined;
    if (grant) {
      item.status = 'answered';
      item.answer = 'Approved by remembered scope ' + grant.id;
      item.payload = { ...item.payload, rememberedGrantId: grant.id, usedRememberedGrant: true };
      this.store.put('input', item);
      this.store.event(run.conversationId, run.id, 'input.requested', { ...item });
      this.store.event(run.conversationId, run.id, 'input.answered', {
        id: item.id,
        answer: item.answer,
        allow: true,
        grantId: grant.id,
      });
      return item.answer;
    }
    if (
      kind === 'approval' &&
      this.review &&
      !payload.forceManual &&
      payload.action !== 'resolve-effect'
    ) {
      const review = await this.review(run, payload, signal);
      if (hostPolicy !== this.hostPolicy(kind, payload))
        throw new NotStartedError(
          'EXECUTION_CHANGED',
          'Host command policy changed during review. No action started.',
        );
      if (review) {
        item.payload = {
          ...item.payload,
          autoReview: review,
          clarification:
            review.decision === 'ask' ? review.assessment?.clarification || null : null,
        };
        signal.throwIfAborted();
        if (
          review.sourceChanged &&
          review.decision === 'ask' &&
          !review.failureCode &&
          !payload.forceHuman
        )
          throw new NotStartedError(
            'REVIEW_SOURCE_CHANGED',
            'Command sources changed during review. Nothing started. Verify the current files and submit only with updated evidence.',
          );
        if (
          review.decision === 'ask' &&
          review.replan &&
          !review.failureCode &&
          !payload.forceHuman &&
          !payload.forceManual &&
          !run.recoveryOnly &&
          this.store.get<any>('conversation', run.conversationId).permission === 'auto'
        ) {
          const attempts = this.store.db
            .prepare(
              "SELECT json_extract(data,'$.operationKey') AS operationKey, json_extract(data,'$.evidenceKey') AS evidenceKey FROM records WHERE kind='review-replan' AND json_extract(data,'$.runId')=? LIMIT ?",
            )
            .all(run.id, perRun);
          const evidenceKey = review.cache?.requestHash;
          const operationKey = repairScope(payload);
          if (
            attempts.length < perRun &&
            attempts.filter((row) => row.operationKey === operationKey).length < perOperation &&
            evidenceKey &&
            !attempts.some((row) => row.evidenceKey === evidenceKey)
          ) {
            const notice = {
              id: id(),
              runId: run.id,
              conversationId: run.conversationId,
              reviewId: review.id,
              evidenceKey,
              operationKey,
              kind: review.replan.kind,
              instruction: review.replan.instruction,
              at: Date.now(),
            };
            this.store.put('review-replan', notice);
            this.store.event(run.conversationId, run.id, 'approval.evidence_requested', notice);
            throw new NotStartedError(
              'REVIEW_NEEDS_EVIDENCE',
              'This operation has NOT started and is NOT approved. Independent review requests ' +
                review.replan.kind +
                ': ' +
                review.replan.instruction +
                ' Use only existing permissions for bounded inspection or a safer proposal. Re-submit only with changed evidence. Do not bypass review or repeat the same operation. At most three repair opportunities per operation and twelve per run.',
            );
          }
          if (review.sourceRepair && evidenceKey) {
            // Further approvals would only ask a person to certify a script we
            // could not read. Leave this command unstarted and release the worker.
            this.store.event(run.conversationId, run.id, 'approval.evidence_deferred', {
              reviewId: review.id,
              operationKey,
              executionStarted: false,
              approved: false,
            });
            this.defer(item, key ?? deferredKey(kind, payload));
          }
        }
        if (review.decision === 'allow') {
          item.status = 'answered';
          item.answer = 'Approved by automatic reviewer: ' + review.reason;
          this.store.put('input', item);
          this.store.event(run.conversationId, run.id, 'input.requested', { ...item });
          this.store.event(run.conversationId, run.id, 'input.answered', {
            id: item.id,
            answer: item.answer,
            allow: true,
            automatic: true,
          });
          return item.answer;
        }
      }
    }
    signal.throwIfAborted();
    if (key) this.defer(item, key);
    this.store.put('input', item);
    if (!options.background)
      this.store.transition(run.id, kind === 'approval' ? 'waiting_approval' : 'waiting_user');
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(item.id);
        this.store.put('input', {
          ...item,
          status: 'cancelled',
          payload: { ...item.payload, interruptionReason: 'run_cancelled' },
        });
        reject(abortError());
      };
      this.waiting.set(item.id, {
        hostPolicy,
        resolve: (value) => {
          signal.removeEventListener('abort', abort);
          this.waiting.delete(item.id);
          if (!signal.aborted && !options.background) this.store.transition(run.id, 'running');
          resolve(value);
        },
        reject: (e) => {
          if (!signal.aborted && !options.background) this.store.transition(run.id, 'running');
          signal.removeEventListener('abort', abort);
          this.waiting.delete(item.id);
          reject(e);
        },
      });
      signal.addEventListener('abort', abort, { once: true });
      this.store.event(run.conversationId, run.id, 'input.requested', { ...item });
      if (signal.aborted) abort();
    });
  }
  // A local receipt check may finish while the user is looking at the card.
  // Release that exact waiter without synthesizing a user decision or an execution grant.
  releaseInspected(conversationId: string, ids: string[]) {
    if (!ids.length || !this.waiting.size) return;
    for (const item of this.store.pendingInputs()) {
      const waiter = this.waiting.get(item.id);
      if (
        !waiter ||
        item.conversationId !== conversationId ||
        item.kind !== 'approval' ||
        item.payload.action !== 'resolve-effect' ||
        !ids.includes(item.payload.effectId)
      )
        continue;
      if (
        !this.store.db
          .prepare(
            "SELECT 1 FROM effects e JOIN run_metadata r ON r.id=e.run_id WHERE e.id=? AND r.conversation_id=? AND e.state='inspected'",
          )
          .get(item.payload.effectId, conversationId)
      )
        continue;
      const answer = 'Host receipt verified. No retry authorized.';
      this.store.put('input', {
        ...item,
        status: 'answered',
        answer,
        payload: { ...item.payload, hostReconciled: true },
      });
      this.store.event(conversationId, item.runId, 'input.reconciled', {
        id: item.id,
        effectId: item.payload.effectId,
        replayed: false,
      });
      waiter.resolve(answer);
    }
  }
  answer(key: string, answer: string, allow: boolean, remember = false) {
    const q = this.store.get<PendingInput>('input', key),
      waiter = this.waiting.get(key);
    assert(
      q.status === 'pending' && waiter,
      'STALE_INPUT',
      'This request is no longer waiting.',
      409,
    );
    assert(
      !remember || (allow && q.kind === 'approval' && !q.payload.localLab),
      'APPROVAL_SCOPE',
      'Only an allowed approval can be remembered.',
    );
    if (allow && waiter.hostPolicy) {
      try {
        if (waiter.hostPolicy !== this.hostPolicy(q.kind, q.payload))
          throw new NotStartedError(
            'EXECUTION_CHANGED',
            'Host command policy changed. Request approval again.',
            409,
          );
      } catch (error) {
        this.store.put('input', {
          ...q,
          status: 'cancelled',
          payload: { ...q.payload, interruptionReason: 'host_policy_changed' },
        });
        waiter.reject(error as Error);
        throw error;
      }
    }
    const grant = remember ? this.grants.create(q.conversationId, q.payload) : undefined;
    this.store.put('input', {
      ...q,
      payload: grant ? { ...q.payload, rememberedGrantId: grant.id } : q.payload,
      status: allow ? 'answered' : 'denied',
      answer,
    });
    this.store.event(q.conversationId, q.runId, 'input.answered', {
      id: key,
      answer,
      allow,
      grantId: grant?.id,
    });
    // A denial is a tool result, not an entire task failure.
    if (!allow && q.kind === 'approval')
      waiter.reject(new NotStartedError('APPROVAL_DENIED', 'User denied this operation.'));
    else waiter.resolve(answer);
  }
}
