import type { PendingInput, Run } from '../../shared/types.js';
import type { Store } from '../storage/store.js';
import { posix } from 'node:path';
import { reviewContent, reviewHash } from './review-cache.js';
import { rootRun } from './task-board.js';

// A continuation can only restrict the ordinary approval policy. Its record
// has no execution payload, remembered grant, or answer to a historical card.
export interface FollowupScope {
  id: string;
  sourceRunId: string;
  conversationId: string;
  review: string[];
  skipped: string[];
}

type LegacyScope = Omit<FollowupScope, 'review'> & { manual: boolean };

export function followupScope(store: Store, run: Run) {
  const root = rootRun(store, run);
  const scope =
    store.maybe<FollowupScope | LegacyScope>('deferred-followup', root) ??
    store.maybe<FollowupScope>('board-restrictions', root);
  if (!scope || 'review' in scope) return scope;
  // 0.1.2 stored a run-wide switch. Reconstruct the selected targets from
  // host receipts only. Never infer a user decision from a message or a title.
  const event = store
    .eventsForRun(scope.id, ['input.followup'])
    .find(
      (e) => e.conversationId === scope.conversationId && e.data.sourceRunId === scope.sourceRunId,
    );
  const review: string[] = [],
    skipped: string[] = [];
  let incomplete = !Array.isArray(event?.data.decisions);
  if (Array.isArray(event?.data.decisions)) {
    for (const { inputId, action } of event.data.decisions) {
      if (action !== 'review' && action !== 'skip') continue;
      const item = store.maybe<PendingInput>('input', inputId);
      if (
        !item ||
        item.status !== 'deferred' ||
        item.conversationId !== scope.conversationId ||
        item.runId !== scope.sourceRunId ||
        (action === 'review' && item.kind !== 'approval')
      ) {
        if (action === 'review') incomplete = true;
        continue;
      }
      (action === 'review' ? review : skipped).push(...restrictionKeys(item.kind, item.payload));
    }
  }
  return { ...scope, review, skipped, legacy: scope, incomplete };
}

function legacyIdentity(kind: PendingInput['kind'], p: PendingInput['payload']) {
  const files = Array.isArray(p.fileChanges)
    ? p.fileChanges.map((f: any) => [f?.path, f?.operation]).sort()
    : [];
  return reviewHash(
    JSON.stringify(
      kind === 'question'
        ? [kind, p.question]
        : [kind, p.action, p.tool, p.backend, p.cwd, p.command, p.path, p.effectId, files],
    ),
  );
}

function pathKey(path: string) {
  const normalized = posix.normalize(path.replaceAll('\\', '/')).replace(/\/$/, '');
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

function fileKey(path: string) {
  // FileScope treats unqualified paths as relative to the first project root.
  return pathKey(path).replace(/^@0+\//, '');
}

// Restriction matching only. A match can require human input or prevent an
// operation, never authorize it. Evidence/wording and timing are not identity.
export function restrictionKeys(kind: PendingInput['kind'], p: PendingInput['payload']) {
  const key = (...parts: unknown[]) => reviewHash(reviewContent({ request: parts }));
  if (kind === 'question') return [key(kind, p.question)];
  if (p.action === 'file-write') {
    const paths = [
      p.path,
      ...(Array.isArray(p.fileChanges) ? p.fileChanges.map((f) => f?.path) : []),
      ...(Array.isArray(p.files) ? p.files.map((f) => (typeof f === 'string' ? f : f?.path)) : []),
    ];
    const targets = paths.filter(
      (path): path is string => typeof path === 'string' && !!path.trim(),
    );
    if (targets.length) return [...new Set(targets.map((path) => key('file', fileKey(path))))];
  }
  if (p.deviceId) return [key('device', p.deviceId, p.capability, p.args)];
  if (p.backend === 'media-service')
    return [key('media', p.repeatable?.kind, p.repeatable?.serviceId, p.cwd, p.request)];
  if (p.effectId) return [key('effect', p.effectId)];
  if (typeof p.command === 'string') {
    const command = p.command.trim().replaceAll('\r\n', '\n');
    const cwd = typeof p.cwd === 'string' ? pathKey(p.cwd) : null;
    const file = typeof p.path === 'string' ? fileKey(p.path) : null;
    return [key('command', p.backend, cwd, command, file)];
  }
  if (p.id) return [key('record', p.action, p.id, p.changes ? 'update' : 'operation')];
  if (p.prompt) return [key('schedule', p.name, p.prompt, p.jobId)];
  return [key('operation', p.action, p.tool, p.backend, p.path, p.request, p.files)];
}

export function followupDecision(
  store: Store,
  run: Run,
  kind: PendingInput['kind'],
  payload: PendingInput['payload'],
) {
  const scope = followupScope(store, run);
  if (!scope) return;
  const keys = restrictionKeys(kind, payload);
  if (
    keys.some((k) => scope.skipped.includes(k)) ||
    ('legacy' in scope && scope.legacy.skipped.includes(legacyIdentity(kind, payload)))
  )
    return 'skip';
  if (
    kind === 'approval' &&
    (keys.some((k) => scope.review.includes(k)) ||
      ('legacy' in scope && scope.legacy.manual && (scope.incomplete || !scope.review.length)))
  )
    return 'review';
}
