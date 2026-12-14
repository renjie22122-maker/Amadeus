import {
  combineReviewUsage,
  compareReview,
  invalidateReview,
  reviewSnapshot,
  ReviewOutdated,
  updatedInstructions,
} from './review-context.js';
import { commandSourceBinding } from './command-review-binding.js';
import { inspectOwnedProcess } from './process-identity.js';
import { providerFailureDiagnostic } from '../providers/failure.js';
import { modelPricing } from '../../shared/model-pricing.js';
import { reviewContent, reviewHash, ReviewFlights } from './review-cache.js';
import type { FileScope } from './paths.js';
import {
  inspectReviewSources,
  inspectWrittenFiles,
  reviewEvidence,
  recentExecutionEvidence,
  commandScopeSignals,
  selectReviewMessages,
} from './review-evidence.js';
import { approvalRisk } from '../../shared/approval-risk.js';
import { executionSettings } from '../../shared/execution.js';
import { ModelPool } from '../core/pool.js';
import { createHash } from 'node:crypto';
import {
  boundedReview,
  decideAssessment,
  REVIEW_POLICY_VERSION,
  REVIEW_PROMPT,
  REVIEW_RESPONSE_SCHEMA,
  reviewValidationIssue,
} from './review-policy.js';
import type { Conversation, Run } from '../../shared/types.js';
import { emptyUsage, type ModelProvider, type ModelResult } from '../providers/protocol.js';
import type { Configuration } from './settings.js';
import { Store, id } from '../storage/store.js';

// Supply the schema on the first request too. Optional fields must be omitted,
// not filled in with nulls or invented evidence to satisfy a template.
const assessmentPrompt =
  REVIEW_PROMPT +
  '\nReturn one JSON object without commentary. Omit unused optional fields. Never invent a citation.' +
  '\nRequired JSON Schema: ' +
  REVIEW_RESPONSE_SCHEMA;

function emptyReviewFailure(error: unknown) {
  if (!(error instanceof Error)) return;
  const failure = providerFailureDiagnostic(error);
  const progress = error as {
    answerCharacters?: number;
    reasoningCharacters?: number;
    pendingToolCalls?: number;
  };
  if (
    progress.answerCharacters ||
    progress.reasoningCharacters ||
    progress.pendingToolCalls ||
    failure.stream?.eventCount
  )
    return;
  // Connect and HTTP retries belong to the provider. A stream which already
  // delivered an event may contain a decision and must never be replayed here.
  if (
    failure.code === 'EMPTY_RESPONSE' ||
    (failure.phase === 'stream' &&
      failure.stream?.eventCount === 0 &&
      ['MODEL_NETWORK', 'MODEL_STREAM_IDLE', 'TRUNCATED_STREAM', 'INVALID_STREAM'].includes(
        failure.code,
      ))
  )
    return failure.code;
}

export class AutoReview {
  private pool = new ModelPool(() => 1);
  private flights = new ReviewFlights<ModelResult>();
  constructor(
    private store: Store,
    private config: Configuration,
    private provider: (p: any, run: Run) => ModelProvider,
    private filesForRun?: (run: Run) => Promise<FileScope>,
  ) {}
  async review(run: Run, payload: Record<string, any>, signal: AbortSignal) {
    const c = this.store.get<Conversation>('conversation', run.conversationId);
    if (c.permission !== 'auto') return null;
    const settings = executionSettings(this.config.get(), c);
    const sample = () => reviewSnapshot(this.store, this.config, run);
    const initial = sample();
    const actionSnapshot = JSON.stringify(payload);
    const base = {
      id: id(),
      policyVersion: REVIEW_POLICY_VERSION,
      status: 'reviewing',
      runId: run.id,
      conversationId: run.conversationId,
      at: Date.now(),
      fingerprint: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
      decision: 'ask',
      reason: 'Automatic review unavailable.',
    };
    this.store.event(run.conversationId, run.id, 'approval.reviewing', {
      id: base.id,
      policyVersion: REVIEW_POLICY_VERSION,
    });
    // Preparation, queueing and decoding all admit new steering messages. Keep a
    // single request identity, timeout and repair budget across superseded rounds.
    let reviewSignal: AbortSignal | undefined;
    let repairedOnce = false;
    let previous: any;
    const maxRefreshes = 2;
    for (let round = 0; ; round++) {
      const record: any = { ...base, refreshCount: round };
      let phase = 'prepare';
      let snapshot = initial;
      const compare = (current: typeof initial) =>
        compareReview(snapshot, current, JSON.stringify(payload) === actionSnapshot);
      const requireCurrent = () => {
        if (compare(sample()) !== 'same') throw new ReviewOutdated();
      };
      let auxiliaryChanged = false;
      try {
        signal.throwIfAborted();
        reviewSignal?.throwIfAborted();
        const original = this.config.profile(settings.autoReview?.profileId || run.profileId);
        const files =
          original.id === run.profileId && this.filesForRun
            ? await this.filesForRun(run)
            : undefined;
        const inspectedSource = files ? await inspectReviewSources(files, payload) : [];
        const bindingChanged =
          files &&
          payload.commandSourceBinding &&
          payload.commandSourceBinding.fingerprint !==
            commandSourceBinding(inspectedSource)?.fingerprint;
        const writtenFiles = files ? await inspectWrittenFiles(this.store, run, files) : [];
        record.writtenFiles = writtenFiles;
        record.sourceEvidence = inspectedSource.map(({ content, ...metadata }: any) => metadata);
        const profile = {
          ...original,
          reasoning: original.efforts.includes('none')
            ? ('none' as const)
            : original.efforts.includes('low')
              ? ('low' as const)
              : ('auto' as const),
          maxOutputTokens: Math.min(original.maxOutputTokens, 4096),
          timeoutMs: settings.autoReview?.timeoutMs || 30000,
        };
        reviewSignal ??= AbortSignal.any([signal, AbortSignal.timeout(profile.timeoutMs)]);
        reviewSignal.throwIfAborted();
        const commandSignals = commandScopeSignals(String(payload.command || ''), payload.backend);
        if (
          commandSignals.targetPid &&
          payload.backend === 'approval-host' &&
          payload.ownedProcess
        ) {
          const live = await inspectOwnedProcess(
            this.store,
            run,
            commandSignals.targetPid,
            reviewSignal,
          );
          if (
            live &&
            live.fingerprint === payload.ownedProcess.fingerprint &&
            live.jobId === payload.ownedProcess.jobId &&
            live.targetPid === payload.ownedProcess.targetPid
          ) {
            commandSignals.ownershipEstablished = true;
            commandSignals.note =
              'Host verified this live process belongs to a command job of this task. Still check active work, user intent and consequences. Ownership is not consent.';
          }
          reviewSignal.throwIfAborted();
        }
        // The baseline must be the exact same snapshot sent to the reviewer.
        const prepared = sample();
        if (compare(prepared) === 'authority') throw new ReviewOutdated();
        snapshot = prepared;
        const updates = updatedInstructions(initial, snapshot);
        record.messageUpdates = updates.count;
        if (updates.stopped || updates.incomplete) throw new ReviewOutdated();
        const allMessages = snapshot.events.map((e, index) => ({
          id: index,
          currentRun: e.runId === run.id,
          text: String(e.data.content || e.data.text || '').slice(0, 5000),
        }));
        const messages = selectReviewMessages(allMessages, payload);
        const risk = approvalRisk(payload);
        record.commandSignals = commandSignals;
        record.risk = risk;
        if (bindingChanged) {
          record.sourceChanged = true;
          record.reason =
            'Command sources changed before assessment. Inspect the current files and request a fresh review.';
        } else if (
          risk.automatic &&
          !updates.count &&
          !payload.forceManual &&
          !payload.forceHuman &&
          typeof payload.cwd === 'string' &&
          ['approval-host', 'native-windows', 'docker', 'mxc'].includes(payload.backend)
        ) {
          record.decision = 'allow';
          record.reason = 'Bounded built-in environment query; no arguments or shell composition.';
        } else if (commandSignals.broadProcessSelection) {
          record.reason =
            'Process cleanup is not scoped to this task. Select runtime-owned process identities before retrying; cwd does not constrain Stop-Process.';
          record.failureCode = 'UNSCOPED_PROCESS_TERMINATION';
        } else if (commandSignals.processTermination && !commandSignals.ownershipEstablished) {
          record.reason =
            'A single target was identified, but the host cannot bind it to a running job of this task. Keep the service running. Use a non-disruptive alternative or obtain a new human decision.';
          record.failureCode = 'UNVERIFIED_PROCESS_OWNER';
        } else if (payload.forceHuman || payload.forceManual)
          record.reason = 'Explicit human-only rule requires human approval: ' + risk.reason;
        else {
          const content = reviewContent({
            humanMessages: messages,
            humanDecisions: snapshot.decisions,
            request:
              original.id === run.profileId || !payload.fileChanges
                ? payload
                : {
                    ...payload,
                    fileChanges: payload.fileChanges.map(({ before, after, ...metadata }: any) => ({
                      ...metadata,
                      contentWithheld: true,
                      reason: 'Separate reviewer profile: newly read source content is not shared.',
                    })),
                  },
            sandbox: settings.commandBackend,
            network:
              settings.commandBackend === 'approval-host'
                ? 'host'
                : settings.commandBackend === 'docker' || settings.commandBackend === 'mxc'
                  ? 'deny'
                  : settings.nativeNetwork,
            cwdIsSecurityBoundary: false,
            hostAccountPermissions: settings.commandBackend === 'approval-host',
            risk,
            observedSource: reviewEvidence(run, original.id === run.profileId),
            inspectedSource,
            writtenFiles,
            executionEvidence:
              original.id === run.profileId ? recentExecutionEvidence(this.store, run) : [],
            commandSignals,
          });
          record.cache = {
            policyPrefixHash: reviewHash(assessmentPrompt),
            requestHash: reviewHash(content),
            serializedCharacters: content.length,
            reuse: 'provider-prefix-eligible',
            hitRate: null,
          };
          phase = 'queue';
          const queuedAt = Date.now();
          const activeSignal = reviewSignal;
          const flight = this.flights.get(
            signal,
            reviewHash(snapshot.stamp + run.id + JSON.stringify(profile) + content),
            record.id,
            () =>
              this.pool.run(
                activeSignal,
                () => {
                  requireCurrent();
                  phase = 'provider';
                  record.queueMs = Date.now() - queuedAt;
                  return boundedReview(
                    this.provider(profile, run).complete({
                      profile,
                      tools: [],
                      retryTransientConnect: true,
                      signal: activeSignal,
                      onText: () => {},
                      messages: [
                        {
                          role: 'system',
                          content: assessmentPrompt,
                        },
                        {
                          role: 'user',
                          content,
                        },
                      ],
                    }),
                    activeSignal,
                  );
                },
                run.conversationId,
              ),
          );
          if (flight.joined) {
            record.sharedReviewId = flight.owner;
            phase = 'shared-review';
          }
          let result: ModelResult | undefined;
          let u: ModelResult['usage'];
          try {
            result = await boundedReview(flight.work, activeSignal);
            u = result.usage;
          } catch (error) {
            const code = emptyReviewFailure(error);
            if (!code || activeSignal.aborted) throw error;
            record.firstFailureCode = code;
            u = (error as { usage?: ModelResult['usage'] }).usage ?? emptyUsage();
          }
          if (!flight.joined) record.usage = u;
          record.cache.hitRate =
            u.measured && u.input > 0 ? Math.min(1, Math.max(0, u.cached / u.input)) : null;
          record.model = profile.model;
          const prices = modelPricing(profile).prices;
          record.estimatedUsd =
            !flight.joined &&
            u.measured &&
            prices.input !== null &&
            prices.output !== null &&
            prices.cached !== null
              ? (Math.max(0, u.input - u.cached) * prices.input +
                  u.cached * prices.cached +
                  u.output * prices.output) /
                1e6
              : null;
          const decode = (text: string) =>
            JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
          const messageIds = messages.map((message) => message.id);
          let parsed: ReturnType<typeof decideAssessment> | undefined;
          let unresolvedCitation: ReturnType<typeof decideAssessment>['assessment'] | undefined;
          if (result) {
            phase = 'validate-response';
            if (result.message.calls?.length) throw Error('Reviewer may not call tools.');
            let raw;
            try {
              raw = decode(result.message.content);
              parsed = decideAssessment(raw, messageIds);
              const a = parsed.assessment;
              if (
                messages.length &&
                parsed.decision === 'ask' &&
                !a.clarification &&
                ['low', 'medium', 'unknown'].includes(a.risk) &&
                ['explicit', 'implicit'].includes(a.authorization) &&
                !a.securityChange &&
                !a.sensitiveData &&
                (!a.evidence.length || a.evidence.some((id) => !messageIds.includes(id)))
              ) {
                record.citationRepair = true;
                if (!a.effectsKnown || !a.bounded || a.risk === 'unknown') unresolvedCitation = a;
                throw Error('Missing authorization citation');
              }
            } catch (error) {
              record.validationIssue = reviewValidationIssue(error);
              if (raw?.decision != null || raw?.allow === false) throw error;
              parsed = undefined;
            }
          }
          if (!parsed) {
            // An empty stream and a malformed response draw on a single repair
            // attempt, the original deadline and the same task-budgeted provider.
            activeSignal.throwIfAborted();
            requireCurrent();
            if (repairedOnce) throw Error('Response repair budget exhausted.');
            repairedOnce = true;
            if (record.firstFailureCode) record.emptyResponseRetries = 1;
            else record.formatRepairAttempts = 1;
            phase = 'provider';
            const prompt = record.firstFailureCode
              ? assessmentPrompt
              : assessmentPrompt +
                '\nYour previous response did not validate. Return only the exact JSON assessment schema with enum strings and numeric humanMessages IDs. Do not return decision/allow fields. Reassess the same evidence; uncertainty must remain uncertainty.' +
                '\nValidation issues (no source content): ' +
                JSON.stringify(record.validationIssue) +
                (record.citationRepair
                  ? '\nOne or more human message IDs were missing or not supplied. Select supporting IDs only from ' +
                    JSON.stringify(messageIds) +
                    '. Keep any unresolved effects or scope unknown. If there is no supporting message, report authorization none or unknown.'
                  : '') +
                '\nIf you assess explicit or implicit authority, cite the supporting humanMessages numeric IDs. If none actually supports the action, return none or unknown. Never invent a citation.';
            const repairFlight = this.flights.get(
              signal,
              reviewHash(
                'format-repair:' + snapshot.stamp + run.id + JSON.stringify(profile) + content,
              ),
              record.id,
              () =>
                this.pool.run(
                  activeSignal,
                  () => {
                    requireCurrent();
                    return boundedReview(
                      this.provider(profile, run).complete({
                        profile,
                        tools: [],
                        retryTransientConnect: true,
                        signal: activeSignal,
                        onText: () => {},
                        messages: [
                          { role: 'system', content: prompt },
                          { role: 'user', content },
                        ],
                      }),
                      activeSignal,
                    );
                  },
                  run.conversationId,
                ),
            );
            const repaired = await boundedReview(repairFlight.work, activeSignal);
            if (repairFlight.joined) record.sharedRepairId = repairFlight.owner;
            else {
              record.repairUsage = repaired.usage;
              const prior = record.usage;
              record.usage = {
                input: (prior?.input || 0) + repaired.usage.input,
                output: (prior?.output || 0) + repaired.usage.output,
                cached: (prior?.cached || 0) + repaired.usage.cached,
                measured: (!prior || prior.measured) && repaired.usage.measured,
              };
              if (
                repaired.usage.measured &&
                prices.input != null &&
                prices.output != null &&
                prices.cached != null &&
                (!prior || record.estimatedUsd != null)
              )
                record.estimatedUsd =
                  (record.estimatedUsd || 0) +
                  (Math.max(0, repaired.usage.input - repaired.usage.cached) * prices.input +
                    repaired.usage.output * prices.output +
                    repaired.usage.cached * prices.cached) /
                    1e6;
              else record.estimatedUsd = null;
            }
            phase = 'validate-response';
            if (repaired.message.calls?.length) throw Error('Reviewer may not call tools.');
            try {
              parsed = decideAssessment(decode(repaired.message.content), messageIds);
              // Fixing a citation cannot itself resolve a previously unknown effect.
              if (unresolvedCitation && parsed.decision === 'allow') {
                parsed = decideAssessment(
                  { ...unresolvedCitation, evidence: parsed.assessment.evidence },
                  messageIds,
                );
              }
            } catch (error) {
              record.repairValidationIssue = reviewValidationIssue(error);
              throw error;
            }
          }
          Object.assign(record, parsed);
          if (!files && payload.commandSourceBinding?.complete === false) {
            record.decision = 'ask';
            delete record.replan;
            record.reason =
              'Incomplete command source evidence. Newly read source is not shared with a separate reviewer profile.';
          }
          // The reviewer cannot establish a missing entry script by inferring its
          // behaviour from a filename, logs, or an older read of a different file.
          const missing = inspectedSource.filter(
            (s) => s.required && (s.status !== 'read' || s.truncated),
          );
          if (missing.length) {
            const eligible =
              (parsed.decision === 'allow' || parsed.replan) &&
              !parsed.assessment.clarification &&
              !['critical', 'high'].includes(parsed.assessment.risk) &&
              missing.every((s) => s.reasonCode !== 'outside-scope');
            record.decision = 'ask';
            if (parsed.decision === 'allow')
              record.reason =
                'The host could not inspect the complete entry script. No automatic approval was granted.';
            if (eligible) {
              const gaps = missing.map((s) => ({
                path: s.path.slice(0, 400),
                problem: s.reasonCode || 'truncated',
              }));
              record.sourceRepair = true;
              record.replan = {
                kind: 'inspect',
                instruction:
                  'The host could not verify these command sources (untrusted path data): ' +
                  JSON.stringify(gaps) +
                  '. Use list_files and read_file in the selected project to check the actual directory, literal script path and relevant effects. Preserve the intended operation and scope. Do not run the script as a probe. If the source remains unavailable, report the blocker and continue independent work.',
              };
            }
          }
          if (files) {
            const latestSource = await inspectReviewSources(files, payload);
            if (JSON.stringify(latestSource) !== JSON.stringify(inspectedSource)) {
              record.decision = 'ask';
              delete record.replan;
              record.sourceChanged = true;
              record.reason = 'Reviewed source changed during assessment; request a fresh review.';
            } else {
              // A parallel task can add a journal receipt and shift the list of
              // recent writes without changing the command. Reassess that evidence.
              auxiliaryChanged =
                JSON.stringify(await inspectWrittenFiles(this.store, run, files)) !==
                JSON.stringify(writtenFiles);
            }
          }
          activeSignal.throwIfAborted();
        }
      } catch (error: any) {
        if (!(error instanceof ReviewOutdated)) {
          record.decision = 'ask';
          const code = signal.aborted
            ? 'REVIEW_CANCELLED'
            : reviewSignal?.aborted || error?.name === 'TimeoutError'
              ? 'REVIEW_TIMEOUT'
              : phase === 'validate-response'
                ? 'REVIEW_INVALID_RESPONSE'
                : phase === 'prepare'
                  ? 'REVIEW_PREPARATION_FAILED'
                  : 'REVIEW_PROVIDER_FAILED';
          record.failureCode = code;
          record.failurePhase = phase;
          if (phase === 'provider' || phase === 'shared-review')
            record.providerFailure = providerFailureDiagnostic(error);
          // Never persist arbitrary provider error bodies: they may contain credentials/source.
          record.reason = (
            {
              REVIEW_CANCELLED: 'Automatic review cancelled; no automatic permission granted.',
              REVIEW_TIMEOUT:
                'Automatic reviewer exceeded its configured deadline; manual approval is required.',
              REVIEW_INVALID_RESPONSE:
                'Reviewer returned invalid JSON, schema or tool calls; manual approval is required.',
              REVIEW_PREPARATION_FAILED:
                'Could not prepare the configured reviewer or scoped evidence; manual approval is required.',
              REVIEW_PROVIDER_FAILED:
                'Reviewer connection/provider request failed; manual approval is required.',
            } as Record<string, string>
          )[code];
          if (code === 'REVIEW_TIMEOUT' && phase === 'queue')
            record.reason =
              'Automatic review deadline expired while queued; no reviewer conclusion was received.';
          record.errorType =
            typeof error?.name === 'string' && /^[A-Za-z]+Error$/.test(error.name)
              ? error.name
              : 'Error';
        }
      }
      if (previous) combineReviewUsage(record, previous);
      const current = sample();
      const change = compare(current);
      const updates = updatedInstructions(initial, current);
      if (signal.aborted || reviewSignal?.aborted) {
        record.decision = 'ask';
        delete record.replan;
        record.failureCode = signal.aborted ? 'REVIEW_CANCELLED' : 'REVIEW_TIMEOUT';
        record.reason = signal.aborted
          ? 'Automatic review cancelled.'
          : 'Automatic review deadline expired.';
      } else if (change === 'authority') {
        invalidateReview(record, 'authority');
      } else if (updates.stopped || updates.incomplete) {
        invalidateReview(record, updates.stopped ? 'stop' : 'messages');
      } else if (!record.sourceChanged && (change === 'messages' || auxiliaryChanged)) {
        if (
          round < maxRefreshes &&
          !record.failureCode &&
          !record.firstFailureCode &&
          !payload.forceHuman &&
          !payload.forceManual
        ) {
          previous = record;
          continue;
        }
        if (change === 'messages') invalidateReview(record, 'messages');
        else {
          record.decision = 'ask';
          delete record.replan;
          record.sourceChanged = true;
          record.reason = 'Supporting files kept changing. No automatic approval granted.';
        }
      }
      record.status = signal.aborted
        ? 'aborted'
        : record.decision === 'allow'
          ? 'approved'
          : record.replan
            ? 'needs_evidence'
            : 'needs_human';
      record.durationMs = Date.now() - record.at;

      this.store.put('approval-review', record);
      this.store.event(run.conversationId, run.id, 'approval.reviewed', record);
      signal.throwIfAborted();
      return record;
    }
  }
}
