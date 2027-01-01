import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { posix } from 'node:path';
import { NotStartedError } from '../foundation/errors.js';
import type { ToolContext, ToolRegistry } from './registry.js';

const schema = z.object({
  path: z.string().min(1).max(512),
  operation: z.enum(['definition', 'references', 'hover', 'diagnostic', 'rename']),
  line: z.number().int().positive().max(1000000).optional(),
  column: z.number().int().positive().max(1000000).optional(),
  newName: z.string().min(1).max(100).optional(),
  related: z.array(z.string().min(1).max(512)).max(50).default([]),
  limit: z.number().int().positive().max(100).default(40),
});
type Query = z.infer<typeof schema>;
const skip = new Set([
  '.git',
  'dist',
  'build',
  'vendor',
  'node_modules',
  'coverage',
  'target',
  'out',
  '__pycache__',
]);
const source = /\.[cm]?[jt]sx?$/i;
const valid = (file: string) =>
  file &&
  !file.startsWith('/') &&
  file.split('/').every((p) => p && !p.startsWith('.') && !skip.has(p) && !/[:\\\0]/.test(p));
let running = 0;
async function analyze(data: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL('../services/language-worker.cjs', import.meta.url), {
    workerData: data,
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
  });
  try {
    return await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => fail('Language service timed out. Narrow the scope.'), 15000);
      function dispose() {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      }
      function fail(msg: string) {
        dispose();
        reject(new NotStartedError('CODE_ANALYSIS', msg));
      }
      function cancel() {
        dispose();
        reject(signal.reason);
      }
      signal.addEventListener('abort', cancel, { once: true });
      worker.once('message', (m) => {
        dispose();
        resolve(m);
      });
      worker.once('error', () => fail('Language worker unavailable. Check runtime dependencies.'));
      worker.once('exit', () => fail('Language worker ended without a response.'));
    });
  } finally {
    await worker.terminate();
  }
}
async function inspect(a: Query, c: ToolContext) {
  const path = a.path.replaceAll('\\', '/');
  const match = path.match(/^@(\d+)\/(.*)$/);
  const root = '@' + (match?.[1] || '0') + '/';
  const target = match?.[2] || path;
  if (!valid(target) || !source.test(target) || !c.files.roots[Number(match?.[1] || 0)])
    throw new NotStartedError(
      'CODE_SCOPE',
      'Use a scoped TypeScript or JavaScript file such as @0/src/file.ts',
    );
  if (a.operation !== 'diagnostic' && (!a.line || !a.column))
    throw new NotStartedError('CODE_LOCATION', 'Provide a 1-based line and UTF-16 column.');
  if (a.operation === 'rename' && !a.newName)
    throw new NotStartedError('CODE_RENAME', 'newName required for preview');
  const files = new Set([target]);
  for (const name of a.related) {
    const value = name.replaceAll('\\', '/');
    const rel = value.startsWith(root) ? value.slice(root.length) : value;
    if (!valid(rel) || !source.test(rel) || rel.startsWith('@'))
      throw new NotStartedError('CODE_SCOPE', 'Related files must be in the same folder alias.');
    files.add(rel);
  }
  const queue = [...new Set([posix.dirname(target) === '.' ? '' : posix.dirname(target), ''])];
  const seen = new Set(queue);
  let scanned = 0,
    skipped = 0,
    limited = false;
  for (const dir of queue) {
    c.signal.throwIfAborted();
    if (scanned >= 6000 || files.size >= 240 || seen.size > 400) {
      limited = true;
      break;
    }
    const list = await c.files.list(root + dir).catch(() => {
      skipped++;
      return [];
    });
    for (const e of list.sort((x, y) => x.name.localeCompare(y.name))) {
      if (++scanned > 6000 || files.size >= 240 || seen.size > 400) {
        limited = true;
        break;
      }
      const name = dir ? dir + '/' + e.name : e.name;
      if (!valid(name)) continue;
      if (e.type === 'directory' && !seen.has(name)) {
        seen.add(name);
        queue.push(name);
      }
      if (e.type === 'file' && source.test(name)) files.add(name);
    }
  }
  const documents = [];
  let bytes = 0;
  for (const name of files) {
    c.signal.throwIfAborted();
    try {
      const buf = await c.files.readBytes(root + name, 512 * 1024);
      if (buf.includes(0)) throw new Error('binary');
      if (bytes + buf.length > 5 * 1024 * 1024) {
        limited = true;
        break;
      }
      bytes += buf.length;
      documents.push({
        path: '/src/' + name,
        uri: 'file:///src/' + name.split('/').map(encodeURIComponent).join('/'),
        text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf),
        sha256: createHash('sha256').update(buf).digest('hex'),
        name: root + name,
      });
    } catch (e) {
      if (
        name === target ||
        a.related.some((r) => [name, root + name].includes(r.replaceAll('\\', '/')))
      )
        throw new NotStartedError(
          'CODE_READ',
          'Requested source is unavailable or exceeds 512 KiB.',
        );
      skipped++;
    }
  }
  const request = {
    jsonrpc: '2.0',
    id: 1,
    method: 'textDocument/' + a.operation,
    params: {
      textDocument: { uri: documents[0].uri },
      position: { line: (a.line || 1) - 1, character: (a.column || 1) - 1 },
      context: { includeDeclaration: true },
      newName: a.newName,
    },
  };
  const reply = await analyze({ documents, request, limit: a.limit }, c.signal);
  if (reply.error) throw new NotStartedError('CODE_QUERY', reply.error.message);
  const refs = new Map(documents.map((d) => [d.uri, d]));
  const touched = new Set([documents[0].uri]);
  const convert = (uri: string) => {
    touched.add(uri);
    return refs.get(uri)!.name;
  };
  let data = reply.result;
  if (Array.isArray(data)) data = data.map(({ uri, range }) => ({ path: convert(uri), range }));
  if (data?.changes)
    data = {
      preview: Object.entries(data.changes).map(([uri, edits]) => ({ path: convert(uri), edits })),
    };
  return {
    content: JSON.stringify({
      method: request.method,
      positionEncoding:
        'Results use 0-based LSP UTF-16 ranges, end exclusive. Tool input is 1-based.',
      readOnly: true,
      scope: {
        sourceCount: documents.length,
        skipped,
        limited,
        excludedExternal: reply.omitted,
        environment:
          'In-memory JS/TS with bundled standard library. Ignores build output, dependencies, hidden files, plugins and project config. Missing references are possible.',
      },
      total: reply.total,
      truncated: reply.truncated,
      versions: [...touched].map((uri) => ({
        path: refs.get(uri)!.name,
        sha256: refs.get(uri)!.sha256,
      })),
      data,
      ...(a.operation === 'rename'
        ? {
            next: 'Preview only. Recheck versions and use ordinary reviewed edits. Do not apply partial results as a complete rename.',
          }
        : {}),
    }),
  };
}
export function installCodeIntelligence(registry: ToolRegistry) {
  registry.add({
    name: 'code_intelligence',
    effect: 'read',
    schema,
    description:
      'Scoped TypeScript/JavaScript LSP definition, references, hover, diagnostic and rename preview. Use 1-based line and UTF-16 column. Supply related paths first for large projects. Read-only, no project execution. Never assume full coverage.',
    run: async (a, c) => {
      if (running >= 2)
        throw new NotStartedError(
          'CODE_BUSY',
          'Two language workers are busy. Continue independent work and retry later.',
        );
      running++;
      try {
        return await inspect(a, c);
      } finally {
        running--;
      }
    },
  });
}
