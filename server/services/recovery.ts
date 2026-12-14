import type { FilePort } from '../contracts/ports.js';
import {
  inspectReceipt,
  waitingForEffect,
  type PendingEffect,
} from './effect-recovery-protocols.js';
import { createHash } from 'node:crypto';
import type { Store } from '../storage/store.js';

export { waitingForEffect };

/** Synchronous checks for callers such as the scheduler, without opening any files. */
export function reconcileReceipts(store: Store, conversationId: string): string[] {
  const resolved = store.reconcileKnownEffects(conversationId);
  for (const effect of store.unknownEffects(conversationId)) {
    const receipt = inspectReceipt(store, effect, conversationId);
    if (!receipt) continue;
    store.transaction(() => {
      store.resolveEffect(effect.id, receipt.note + ' No replay performed.');
      store.event(conversationId, effect.run_id, 'effect.reconciled', {
        effectId: effect.id,
        ...receipt,
        replayed: false,
      });
    });
    resolved.push(effect.id);
  }
  return resolved;
}

const fileTools = new Set(['write_file', 'edit_file', 'apply_patch']);
const maxFileBytes = 1_000_000;

function expectedFiles(store: Store, effect: PendingEffect, conversationId: string) {
  const args = JSON.parse(effect.args);
  const expected = new Map<string, string>();
  if (effect.tool === 'write_file') {
    if (
      typeof args.path !== 'string' ||
      !args.path ||
      typeof args.content !== 'string' ||
      Buffer.byteLength(args.content) > maxFileBytes
    )
      return;
    expected.set(args.path, createHash('sha256').update(args.content).digest('hex'));
    return expected;
  }
  // The host journals each expectation immediately before its write. A crash can
  // leave only a prefix of the requested patch, even when all recorded hashes match.
  const targets = effect.tool === 'apply_patch' ? args.files : [args];
  if (!Array.isArray(targets) || !targets.length || targets.length > 20) return;
  const paths = new Set<string>();
  for (const entry of targets) {
    if (typeof entry?.path !== 'string' || !entry.path || paths.has(entry.path)) return;
    paths.add(entry.path);
  }
  const rows = store.db
    .prepare(
      `SELECT json_extract(data,'$.path') AS path, json_extract(data,'$.sha256') AS sha256
     FROM events WHERE conversation_id=? AND run_id=? AND type='effect.expected'
     AND json_extract(data,'$.effectId')=? LIMIT ?`,
    )
    .all(conversationId, effect.run_id, effect.id, paths.size + 1) as {
    path: string;
    sha256: string;
  }[];
  if (rows.length !== paths.size) return;
  for (const row of rows) {
    if (!paths.delete(row.path) || !/^[0-9a-f]{64}$/.test(row.sha256)) return;
    expected.set(row.path, row.sha256);
  }
  return expected;
}

async function matchesFiles(files: FilePort, expected: Map<string, string>) {
  const seen = new Set<string>();
  for (const [path, hash] of expected) {
    try {
      if (expected.size > 1) {
        const absolute = await files.resolve(path);
        const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
        if (seen.has(key)) return false;
        seen.add(key);
      }
      const bytes = await files.readBytes(path, maxFileBytes);
      if (createHash('sha256').update(bytes).digest('hex') !== hash) return false;
    } catch {
      return false; // Missing, oversized or inaccessible files remain unresolved.
    }
  }
  return true;
}

export async function inspectEffects(store: Store, files: FilePort, conversationId: string) {
  const resolved = reconcileReceipts(store, conversationId);
  for (const effect of store.unknownEffects(conversationId)) {
    if (!fileTools.has(effect.tool)) continue;
    const expected = expectedFiles(store, effect, conversationId);
    if (!expected || !(await matchesFiles(files, expected))) continue;
    // Another inspection may have settled this operation during file I/O.
    const pending = store.db
      .prepare("SELECT id FROM effects WHERE id=? AND state='started'")
      .get(effect.id);
    if (!pending) continue;
    store.transaction(() => {
      store.resolveEffect(
        effect.id,
        'Automatic read-only check found an exact byte match for every expected file. No replay performed.',
      );
      store.event(conversationId, effect.run_id, 'effect.reconciled', {
        effectId: effect.id,
        protocol: 'exact-postimage',
        fileCount: expected.size,
        replayed: false,
      });
    });
    resolved.push(effect.id);
  }
  return {
    resolved,
    unresolved: store.unknownEffects(conversationId).map((e) => {
      const waitingFor = waitingForEffect(store, e, conversationId);
      return {
        id: e.id,
        tool: e.tool,
        args: JSON.parse(e.args),
        replayAllowed: false,
        ...(waitingFor ? { waitingFor } : {}),
        recovery:
          store.maybe<any>('effect-reference', e.id)?.protocol ||
          (fileTools.has(e.tool) ? 'exact-postimage' : 'external-inspection-required'),
      };
    }),
  };
}
