import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { Store } from '../storage/store.js';
import type { BoardTask } from '../services/task-board.js';
import { scanVerificationFile } from '../services/verification-stream.js';
import { compareStructure } from '../services/board-structure.js';
import type { ReviewFiles } from '../services/board-recheck.js';

export function safe(value: string, limit: number) {
  const text = value.slice(0, limit);
  if (
    /[\x00-\x08]|(?:pass(?:word|wd)|secret|token|api[-_ ]?key|authorization|cookie)\s*["']?\s*[:=]|-----BEGIN |(?:Bearer\s+|sk-|gh[pousr]_|github_pat_)[\w.-]{10,}|:\/\/[^/\s]+:[^/\s]+@/i.test(
      text,
    )
  )
    return '[omitted]';
  return text.replace(/[A-Za-z0-9_+/=-]{48,}/g, '[redacted]');
}

// Only the original chat's historical file events with bytes corresponding to its
// actual successful snapshot can supply a baseline. Never ask the model for paths.
function baseline(store: Store, chat: string, path: string, hash?: string) {
  if (!hash) return;
  const alias = path.replaceAll('\\', '/').replace(/^@0\//, '');
  const rows = store.db.prepare(
    "SELECT data FROM events INDEXED BY events_conversation_type WHERE conversation_id=? AND type='file.changed' AND length(data)<=2200000 AND replace(json_extract(data,'$.path'),char(92),'/') IN (?,?) ORDER BY id DESC LIMIT 24",
  );
  for (const row of rows.iterate(chat, alias, '@0/' + alias)) {
    const change = JSON.parse(String(row.data));
    for (const value of [change.after, change.before]) {
      if (
        typeof value === 'string' &&
        Buffer.byteLength(value) <= 1_000_000 &&
        createHash('sha256').update(value).digest('hex') === hash
      )
        return value;
    }
  }
}

function terms(tasks: BoardTask[]) {
  const result = new Set<string>();
  for (const task of tasks) {
    for (const match of [
      task.acceptance,
      task.title,
      task.artifacts?.join(' '),
      task.note?.slice(0, 500),
    ]
      .join(' ')
      .toLowerCase()
      .matchAll(/(?:--)?[a-z_][a-z0-9_-]{2,55}|\d{2,8}|[\p{Script=Han}]{2,}/gu)) {
      const word = match[0];
      if (/^\p{Script=Han}/u.test(word)) {
        for (let i = 0; i < Math.min(word.length - 1, 36); i++) result.add(word.slice(i, i + 2));
      } else if (!/^(?:the|for|and|from|this|all|json|that|scripts|tests|docs|with)$/.test(word))
        result.add(word);
      if (result.size >= 120) return [...result];
    }
  }
  return [...result];
}

const windowChars = 640;
type Fragment = { at: number; text: string; score: number };
export type CheckedSource = {
  id: number;
  path: string;
  bytes: number;
  facts: string[];
  segments: { at: number; text: string }[];
};

// Rank bounded windows during a complete, pinned read. A decoder carries UTF-8
// between reads. No excerpts are returned if the end-of-read identity check fails.
export async function inspectSource(
  store: Store,
  chat: string,
  files: ReviewFiles,
  path: string,
  expectedHash: string,
  oldHash: string | undefined,
  tasks: BoardTask[],
  id: number,
  limit: number,
  signal: AbortSignal,
): Promise<CheckedSource | undefined> {
  if (
    !/\.(?:txt|md|json|csv|tsv|toml|ya?ml|py|lean|[cm]?[jt]sx?|rs|go|java|html|css|cs|c|cpp|h|sql)$/i.test(
      path,
    )
  )
    return;
  const decoder = new StringDecoder('utf8');
  const keys = terms(tasks);
  const pool: Fragment[] = [];
  let offset = 0,
    pending = '',
    small: string | undefined = '',
    last: Fragment | undefined;
  const keep = (text: string) => {
    const at = offset;
    offset += text.length;
    if (!text.trim()) return;
    const flat = text.toLowerCase();
    const score =
      keys.reduce((n, key) => n + (flat.includes(key) ? Math.min(11, key.length) : 0), 0) +
      (/(?:\b(?:assert\w*|validate|unittest|test_|verify|check\()|^#{1,4} )/im.test(text) ? 4 : 0);
    const fragment = { at, text, score: score + (at === 0 ? 7 : 0) };
    last = fragment;
    pool.push(fragment);
    if (pool.length > limit * 2) {
      pool.sort((a, b) => b.score - a.score || a.at - b.at);
      pool.length = limit;
    }
  };
  const { size } = await scanVerificationFile(files, path, {
    expectedHash,
    signal,
    onChunk(chunk, start) {
      const text = decoder.write(chunk);
      if (start + chunk.length > 1_000_000) small = undefined;
      else if (small !== undefined) small += text;
      const block = pending + text;
      let i = 0;
      while (i + windowChars <= block.length) {
        let end = i + windowChars;
        const br = block.slice(end - 90, end).lastIndexOf('\n');
        if (br >= 0) end = end - 90 + br + 1;
        if (/[\uD800-\uDBFF]/.test(block[end - 1])) end--;
        keep(block.slice(i, end));
        i = end;
      }
      pending = block.slice(i);
    },
  });
  const tail = decoder.end();
  keep(pending + tail);
  if (small !== undefined) small += tail;
  const facts: string[] = [];
  if (small !== undefined) {
    const before = oldHash === expectedHash ? small : baseline(store, chat, path, oldHash);
    if (/\.json$/i.test(path)) facts.push(...compareStructure(before, small).slice(0, 7));
    else if (before !== undefined) {
      const current = new Set(
        small
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const old = [
        ...new Set(
          before
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
      facts.push(
        'Distinct prior nonblank lines still present ' +
          old.filter((s) => current.has(s)).length +
          '/' +
          old.length,
      );
    }
  }
  if (last && /\.(?:py|[cm]?[jt]sx?|sh|ps1)$/i.test(path)) last.score += 24;
  const segments = pool
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, limit)
    .sort((a, b) => a.at - b.at)
    .map(({ at, text }) => ({ at, text: safe(text, windowChars) }))
    .filter((s) => s.text !== '[omitted]' && s.text.trim() !== '[redacted]');
  return { id, path: safe(path, 200), bytes: size, facts, segments };
}
