import { randomUUID } from 'node:crypto';
import { diffLines } from 'diff';
import { z } from 'zod';
import type { ToolContext } from '../contracts/tool-context.js';
import type { Conversation, Project } from '../../shared/types.js';
import { AppError, assert } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';
import { matchingRules } from './action-policy.js';
import { capabilityDecision } from './capability-kernel.js';
import { FileScope, inside } from './paths.js';
import {
  canonical,
  contents,
  digest,
  fileKey,
  hashText,
  recordChange,
  workspace,
  type Marker,
  type WriteSource,
} from './file-journal.js';

const eventId = z.number().int().positive().safe();
const selection = z
  .object({ eventId, hunks: z.array(eventId).min(1).max(100).optional() })
  .strict();
export const checkpointRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('hunks'), eventId }).strict(),
  z.object({ action: z.literal('preview'), items: z.array(selection).min(1).max(20) }).strict(),
  z
    .object({ action: z.literal('restore'), token: z.string().uuid(), confirmed: z.literal(true) })
    .strict(),
]);
type Choice = z.infer<typeof selection>;
type FileRecord = {
  path: string;
  first: number;
  eventId: number;
  old: string | null;
  next: string | null;
  sources: Set<WriteSource>;
  gap: boolean;
  count: number;
  restored: boolean;
};
type Plan = { file: FileRecord; current: string | null; target: string | null; hunks?: number[] };
type Approval = { chat: string; run: string; items: Choice[]; signature: string; expires: number };
type Hunk = { id: number; line: number; remove: string; insert: string; from: number; to: number };
function conflict(condition: unknown): asserts condition {
  assert(
    condition,
    'CHECKPOINT_CONFLICT',
    '文件或工作区已变化，不能撤销。请重新核对。File or workspace changed. Review again.',
    409,
  );
}
function allowed(condition: unknown): asserts condition {
  assert(
    condition,
    'CHECKPOINT_DENIED',
    '当前会话或项目权限不允许撤销。Restore unavailable under current permissions.',
    403,
  );
}

function guard(ctx: ToolContext) {
  const { store, run, files, conversation } = ctx;
  const chat = store.get<Conversation>('conversation', conversation.id);
  const current = store.runHeader(run.id);
  allowed(
    chat.id === run.conversationId &&
      current.conversationId === chat.id &&
      !chat.archived &&
      !chat.remoteChatOnly &&
      !chat.remoteMemoryOnly &&
      !chat.remoteSharedKnowledge &&
      !chat.isolationId &&
      !current.parentRunId &&
      current.depth === 0 &&
      current.commandMode !== 'lab' &&
      ['ask', 'auto', 'trusted'].includes(chat.permission) &&
      chat.permission === conversation.permission &&
      chat.projectId === conversation.projectId &&
      JSON.stringify(chat.allowedTools) === JSON.stringify(conversation.allowedTools) &&
      JSON.stringify(chat.execution) === JSON.stringify(conversation.execution),
  );
  if (chat.projectId) {
    const project = store.get<Project>('project', chat.projectId);
    allowed(!project.removedAt && JSON.stringify(project.folders) === JSON.stringify(files.roots));
  }
  // Include background commands after a turn ends and active children or
  // scheduled continuations in other conversations sharing an actual root.
  const pending = store.db
    .prepare(
      "SELECT DISTINCT conversation_id FROM run_metadata INDEXED BY run_metadata_active WHERE json_extract(data,'$.status') NOT IN ('completed','failed','interrupted','cancelled') UNION SELECT r.conversation_id FROM effects e INDEXED BY effects_unfinished JOIN run_metadata r ON r.id=e.run_id WHERE e.state='started'",
    )
    .all() as { conversation_id: string }[];
  const busy = pending.some((p) => {
    if (p.conversation_id === chat.id) return true;
    const other = store.maybe<Conversation>('conversation', p.conversation_id);
    if (!other?.projectId) return false;
    if (other.projectId === chat.projectId) return true;
    const project = store.maybe<Project>('project', other.projectId);
    return project?.folders.some((dir) =>
      files.roots.some((root) => inside(root, dir) || inside(dir, root)),
    );
  });
  assert(
    terminal(current.status) && !busy,
    'CHECKPOINT_BUSY',
    '工作区有运行中任务或结果待核对的操作，暂不能撤销。Workspace busy or effects unsettled.',
    409,
  );
}

async function index(ctx: ToolContext, scope: string) {
  const files = new Map<string, FileRecord>();
  // Paginated chat views may omit earlier writes. Reconstruct from store metadata,
  // then read only the two boundary event bodies for each selected path.
  // Keep JSON extraction bounded even for very long unattended runs. Finishing
  // each SQL statement releases the read cursor before yielding to HTTP work.
  const events: { id: number; path: string; marker: string }[] = [];
  const page = ctx.store.db.prepare(
    "SELECT id,json_extract(data,'$.path') AS path,json_extract(data,'$.checkpoint') AS marker FROM events INDEXED BY events_run WHERE run_id=? AND conversation_id=? AND id>? AND type='file.changed' ORDER BY id LIMIT 12",
  );
  let cursor = 0;
  for (;;) {
    const rows = page.all(ctx.run.id, ctx.conversation.id, cursor) as {
      id: number;
      path: string;
      marker: string | null;
    }[];
    for (const row of rows) {
      if (row.marker) events.push({ id: row.id, path: row.path, marker: row.marker });
    }
    if (rows.length < 12 || events.length > 4096) break;
    cursor = rows.at(-1)!.id;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert(
    events.length <= 4096,
    'CHECKPOINT_LIMIT',
    '过多改动，请手动核对。Too many recorded writes for automatic restore.',
    409,
  );
  for (const row of events) {
    const m = JSON.parse(row.marker) as Marker;
    const key = fileKey(row.path);
    const entry = files.get(key) ?? {
      path: row.path,
      first: row.id,
      eventId: row.id,
      old: m.old,
      next: m.old,
      sources: new Set<WriteSource>(),
      gap: false,
      count: 0,
      restored: false,
    };
    entry.gap ||= m.scope !== scope || entry.next !== m.old || entry.path !== row.path;
    entry.sources.add(m.source);
    entry.next = m.next;
    entry.eventId = row.id;
    entry.count++;
    entry.restored = !!m.undo;
    files.set(key, entry);
  }
  return new Map([...files.values()].map((file) => [file.eventId, file]));
}

function fragments(old: string, current: string) {
  const diff = diffLines(current, old, { maxEditLength: 2400, timeout: 40 });
  if (!diff) return [];
  const chunks: Hunk[] = [];
  let from = 0,
    line = 1,
    last: Hunk | undefined;
  for (const part of diff) {
    if (!part.added && !part.removed) last = undefined;
    else {
      if (!last) {
        last = { id: chunks.length + 1, line, from, to: from, remove: '', insert: '' };
        chunks.push(last);
      }
      if (part.added) last.insert += part.value;
      else {
        last.remove += part.value;
        last.to += part.value.length;
      }
    }
    if (!part.added) {
      from += part.value.length;
      line += part.count;
    }
  }
  return chunks.length <= 100 ? chunks : [];
}

function selectHunks(old: string, current: string, selected: number[]) {
  const parts = fragments(old, current);
  conflict(
    new Set(selected).size === selected.length && selected.every((id) => parts[id - 1]?.id === id),
  );
  for (const chunk of parts.reverse()) {
    if (selected.includes(chunk.id))
      current = current.slice(0, chunk.from) + chunk.insert + current.slice(chunk.to);
  }
  conflict(Buffer.byteLength(current) <= 256000);
  return current;
}

async function prepare(ctx: ToolContext, files: Map<number, FileRecord>, items: Choice[]) {
  let total = 0;
  conflict(new Set(items.map((i) => i.eventId)).size === items.length);
  const plan: Plan[] = [];
  for (const { eventId, hunks } of items) {
    const file = files.get(eventId);
    conflict(
      file &&
        !file.gap &&
        file.old !== file.next &&
        (await canonical(ctx.files, file.path)) === file.path,
    );
    for (const source of file.sources) {
      allowed(capabilityDecision(ctx, source, 'write').allowed);
    }
    for (const tool of new Set([...file.sources, 'write_file', 'edit_file', 'apply_patch'])) {
      allowed(
        !(await matchingRules(ctx, tool, { path: file.path })).some((r) => r.decision === 'deny'),
      );
    }
    const first = ctx.store.eventById(ctx.conversation.id, file.first);
    const last = ctx.store.eventById(ctx.conversation.id, file.eventId);
    conflict(first?.runId === ctx.run.id && last?.runId === ctx.run.id);
    const old = first.data.before;
    const current = last.data.after;
    conflict(
      (old === null || typeof old === 'string') &&
        (current === null || typeof current === 'string') &&
        hashText(old) === file.old &&
        hashText(current) === file.next,
    );
    total += Buffer.byteLength(current || '') + Buffer.byteLength(old || '');
    assert(
      total <= 2_000_000,
      'CHECKPOINT_LIMIT',
      '请分批核对，每批最多 2 MB。Review in batches of at most 2 MB.',
    );
    const observed = await contents(ctx.files, file.path).catch(() => undefined);
    conflict(observed === current);
    if (hunks) conflict(old !== null && current !== null);
    plan.push({ file, current, target: hunks ? selectHunks(old, current, hunks) : old, hunks });
  }
  return plan;
}

function signature(ctx: ToolContext, scope: string, plan: Plan[]) {
  return digest(
    JSON.stringify([
      scope,
      ctx.conversation.permission,
      ctx.conversation.allowedTools,
      ctx.conversation.execution,
      ctx.config.get().actionRules,
      plan.map(({ file, target, hunks }) => [
        file.eventId,
        file.path,
        file.next,
        hashText(target),
        hunks,
      ]),
    ]),
  );
}

/** Local, per-process and single-use. Never schedule, automatically retry or re-run a tool. */
export class FileCheckpoints {
  private approvals = new Map<string, Approval>();
  private applying = false;
  async request(ctx: ToolContext, request: z.infer<typeof checkpointRequest>) {
    const { store, run, conversation } = ctx;
    const token = request.action === 'restore' ? request.token : undefined;
    const approval = token ? this.approvals.get(token) : undefined;
    if (token) {
      this.approvals.delete(token);
      assert(
        approval &&
          approval.run === run.id &&
          approval.chat === conversation.id &&
          approval.expires > Date.now(),
        'CHECKPOINT_EXPIRED',
        '确认已失效，请重新预览。Preview expired or already used.',
        409,
      );
    }
    guard(ctx);
    const scope = await workspace(ctx);
    const files = await index(ctx, scope);
    guard(ctx);
    if (request.action === 'list') {
      return {
        files: [...files.values()].map((f) => ({
          path: f.path,
          eventId: f.eventId,
          count: f.count,
          swarm: f.sources.has('merge_agent_changes'),
          restored: f.restored,
          state: f.gap
            ? 'conflict'
            : f.old === f.next
              ? 'unchanged'
              : f.old === null
                ? 'remove'
                : f.next === null
                  ? 'recreate'
                  : 'edit',
        })),
      };
    }
    const items =
      request.action === 'hunks'
        ? [{ eventId: request.eventId }]
        : request.action === 'preview'
          ? request.items
          : approval!.items;
    const plan = await prepare(ctx, files, items);
    guard(ctx);
    if (request.action === 'hunks') {
      const { target, current } = plan[0];
      return {
        hunks:
          target !== null && current !== null
            ? fragments(target, current).map(({ id, line, insert, remove }) => ({
                id,
                line,
                insert,
                remove,
              }))
            : [],
      };
    }
    const sig = signature(ctx, scope, plan);
    if (request.action === 'preview') {
      const id = randomUUID();
      while (this.approvals.size >= 64) this.approvals.delete(this.approvals.keys().next().value!);
      this.approvals.set(id, {
        items,
        chat: conversation.id,
        run: run.id,
        expires: Date.now() + 120000,
        signature: sig,
      });
      return {
        token: id,
        changes: plan.map(({ file, current, target }) => ({
          path: file.path,
          before: current,
          after: target,
        })),
      };
    }
    conflict(approval?.signature === sig && approval.expires > Date.now() && !this.applying);
    const fs = ctx.files;
    allowed(fs instanceof FileScope);
    this.applying = true;
    const id = randomUUID();
    const done: string[] = [];
    const emit = (state: string) =>
      store.event(conversation.id, run.id, 'file.restore', {
        id,
        state,
        sourceEvents: items,
        manual: true,
        applied: [...done],
        replay: false,
      });
    try {
      emit('started');
      for (const { file, current, target } of plan) {
        const check = async () => {
          conflict(
            (await workspace(ctx)) === scope && (await contents(ctx.files, file.path)) === current,
          );
          guard(ctx);
          conflict(signature(ctx, scope, plan) === sig);
        };
        await check();
        await fs.restoreChecked(file.path, target, current === null, check);
        conflict((await contents(fs, file.path)) === target);
        recordChange(
          ctx,
          { path: file.path, before: current, after: target },
          [...file.sources][0],
          scope,
          { undo: id },
        );
        done.push(file.path);
      }
      emit('completed');
      return { applied: done };
    } catch {
      emit('inspect');
      throw new AppError(
        'CHECKPOINT_INSPECT',
        '撤销中止，已核对 ' +
          done.length +
          ' 项。请查看实际文件，不会自动重试。Restore stopped. Inspect files before retrying.',
        409,
      );
    } finally {
      this.applying = false;
    }
  }
}
