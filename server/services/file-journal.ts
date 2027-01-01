import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import type { ToolContext } from '../contracts/tool-context.js';
import type { FilePort } from '../contracts/ports.js';
import { inside } from './paths.js';
import { excluded } from './changes.js';
import { assert } from '../foundation/errors.js';

export type WriteSource = 'write_file' | 'edit_file' | 'apply_patch' | 'merge_agent_changes';
type Change = { path: string; before: string | null; after: string | null };
export type Marker = {
  source: WriteSource;
  scope: string;
  old: string | null;
  next: string | null;
  undo?: string;
  child?: string;
};
type MergeItem = {
  path: string;
  before: string | null;
  after: string | null;
  alreadyApplied: boolean;
};
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const hashText = (text: string | null) => (text === null ? null : digest(text));
export const fileKey = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
export type JournalContext = Pick<ToolContext, 'store' | 'run' | 'conversation' | 'files'>;

export async function canonical(files: FilePort, raw: string) {
  const path = await files.resolve(raw, true);
  const n = files.roots.findIndex((root) => inside(root, path));
  assert(n >= 0, 'CHECKPOINT_ROOT', 'Unknown checkpoint root.');
  const filename = relative(files.roots[n], path).split(sep).join('/');
  assert(
    filename &&
      !/[\\\0-\x1f\u202a-\u202e\u2066-\u2069]/.test(filename) &&
      !excluded.test(filename) &&
      filename.split('/').every((p) => p && !/[ .]$/.test(p) && !p.includes(':')),
    'CHECKPOINT_PATH',
    'Unrecordable checkpoint path.',
  );
  return '@' + n + '/' + filename;
}

export async function workspace(ctx: JournalContext) {
  // Do not expose physical roots through event history. Reordering folders,
  // remapping a conversation, replacing a directory or forking invalidates a receipt.
  const identities = await Promise.all(
    ctx.files.roots.map(async (root) => {
      const entry = await lstat(root, { bigint: true });
      assert(
        entry.isDirectory() && !entry.isSymbolicLink(),
        'CHECKPOINT_ROOT',
        'Invalid checkpoint root.',
      );
      return [root, String(entry.dev), String(entry.ino), String(entry.birthtimeNs)];
    }),
  );
  return digest(
    JSON.stringify([ctx.run.id, ctx.conversation.id, ctx.conversation.projectId, identities]),
  );
}

export async function contents(files: FilePort, path: string) {
  let bytes: Buffer;
  try {
    bytes = await files.readBytes(path, 256000);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
  const text = bytes.toString('utf8');
  assert(
    !bytes.includes(0) && Buffer.from(text).equals(bytes),
    'CHECKPOINT_TEXT',
    'Only exact UTF-8 text is supported.',
  );
  return text;
}

export function recordChange(
  ctx: JournalContext,
  row: Change,
  source: WriteSource,
  scope: string,
  extra: Pick<Marker, 'child' | 'undo'> = {},
) {
  const { conversation, run, store } = ctx;
  const checkpoint: Marker | undefined =
    run.depth === 0 &&
    !run.parentRunId &&
    !conversation.isolationId &&
    !conversation.remoteChatOnly &&
    !conversation.remoteMemoryOnly &&
    !conversation.remoteSharedKnowledge
      ? { scope, source, old: hashText(row.before), next: hashText(row.after), ...extra }
      : undefined;
  store.event(conversation.id, run.id, 'file.changed', { ...row, checkpoint });
}

function limited(ctx: JournalContext) {
  ctx.store.event(ctx.conversation.id, ctx.run.id, 'file.changes-limited', {
    note: '检查点覆盖有限，仅保留可确认的 UTF-8 文本变更。Checkpoint coverage is partial. Hidden, linked, binary, oversized or unverified changes are excluded.',
  });
}

// Only successful direct writes can establish authorship. Command-wide snapshots
// include unrelated concurrent edits, so remain display-only.
export async function recordedWrite(
  ctx: ToolContext,
  source: Exclude<WriteSource, 'merge_agent_changes'>,
  raw: string,
  text: string,
  expected?: string,
) {
  let entry: { path: string; before: string | null; scope: string } | undefined;
  try {
    if (Buffer.byteLength(text) <= 256000 && !text.includes('\0')) {
      const path = await canonical(ctx.files, raw);
      const scope = await workspace(ctx);
      const before = await contents(ctx.files, path);
      if (!expected || expected === hashText(before)) entry = { path, before, scope };
    }
  } catch {
    /* Journaling never grants or blocks normal writes. */
  }
  await ctx.files.write(raw, text);
  if (entry) {
    const { path, before, scope } = entry;
    try {
      if ((await contents(ctx.files, path)) === text && scope === (await workspace(ctx))) {
        if (before !== text) recordChange(ctx, { path, before, after: text }, source, scope);
        return;
      }
    } catch {
      /* Do not infer the result of an unverified write. */
    }
  }
  limited(ctx);
}

export async function recordedMerge<T>(
  ctx: ToolContext,
  child: string,
  items: MergeItem[],
  apply: () => Promise<T>,
) {
  const rows: { item: MergeItem; path: string; before: string | null }[] = [];
  let partial = false,
    total = 0;
  const scope = await workspace(ctx).catch(() => undefined);
  for (const item of items) {
    if (item.alreadyApplied) continue;
    if (!scope || rows.length >= 80 || total > 2000000) {
      partial = true;
      break;
    }
    try {
      const path = await canonical(ctx.files, item.path);
      const before = await contents(ctx.files, path);
      total += Buffer.byteLength(before || '');
      if (hashText(before) !== item.before || total > 2000000) {
        partial = true;
        continue;
      }
      rows.push({ item, path, before });
    } catch {
      partial = true;
    }
  }
  let result: T;
  try {
    result = await apply();
  } catch (e) {
    limited(ctx);
    throw e;
  }
  if (scope && scope === (await workspace(ctx).catch(() => undefined))) {
    for (const { item, path, before } of rows) {
      try {
        const after = await contents(ctx.files, path);
        total += Buffer.byteLength(after || '');
        if (total > 4000000) {
          partial = true;
          break;
        }
        if (hashText(after) !== item.after) {
          partial = true;
          continue;
        }
        if (before !== after)
          recordChange(ctx, { path, before, after }, 'merge_agent_changes', scope, { child });
      } catch {
        partial = true;
      }
    }
  } else partial = true;
  if (partial) limited(ctx);
  return result;
}
