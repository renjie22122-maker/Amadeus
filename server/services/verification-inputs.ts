import type { FilePort } from '../contracts/ports.js';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { BoardTask } from './task-board.js';
import { scanVerificationFile, verificationTimeoutMs } from './verification-stream.js';
export const verificationPaths = (task: Pick<BoardTask, 'artifacts' | 'readPaths'>) => [
  ...new Set([...(task.artifacts || []), ...(task.readPaths || [])]),
];
// Preserve the existing static relative-import coverage across arbitrary byte
// boundaries, including a split UTF-8 code point or a wrapped import statement.
// If a partial statement exceeds the bounded carry, fail the snapshot instead
// of dropping a potential dependency.
class RelativeImports {
  private readonly decoder = new StringDecoder('utf8');
  private carry = '';
  private readonly found = new Set<string>();
  private scan(part: string) {
    const text = this.carry + part;
    let end = 0;
    for (const match of text.matchAll(
      /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.[^'"\r\n]+)['"]/g,
    )) {
      if (match[1].length > 2048) throw Error('Verification import path limit');
      this.found.add(match[1]);
      if (this.found.size > 512) throw Error('Verification dependency limit');
      end = match.index + match[0].length;
    }
    const tail = text.slice(end);
    const partial = /\b(?:from\s*|(?:import|require)\s*(?:\(\s*)?)(?:['"](?:\.[^'"\r\n]*)?)?$/.exec(
      tail,
    );
    // Also keep enough characters for an unfinished "require" and its word boundary.
    const start = Math.max(0, Math.min(tail.length - 8, partial?.index ?? tail.length));
    if (tail.length - start > 8192) throw Error('Verification import scan limit');
    const prefix = start > 0 && /\w/.test(tail[start - 1]) ? '_' : '';
    this.carry = prefix + tail.slice(start);
  }
  feed(chunk: Buffer) {
    this.scan(this.decoder.write(chunk));
  }
  finish() {
    this.scan(this.decoder.end());
    return this.found;
  }
}

export async function dependencyStamp(files: FilePort, paths: string[], signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(verificationTimeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  signal?.throwIfAborted();
  const result = {
    scope: JSON.stringify(files.roots),
    files: {} as Record<string, string>,
    complete: true,
    directories: [] as string[],
    manifests: [] as string[],
    coverage: 'declared inputs, local JS/TS imports and root dependency manifests',
  };
  const pending = [...paths],
    seen = new Set<string>();
  let remaining = 256_000_000;
  const alias = (resolved: string) => {
    const index = files.roots.findIndex((root) => {
      const p = path.relative(root, resolved);
      return p === '' || (!p.startsWith('..') && !path.isAbsolute(p));
    });
    if (index < 0) throw Error('Dependency outside scope');
    return (
      '@' + index + '/' + path.relative(files.roots[index], resolved).split(path.sep).join('/')
    );
  };
  const optional = async (name: string) => {
    deadline.throwIfAborted();
    try {
      const f = await files.resolve(name);
      await lstat(f);
      return f;
    } catch (e: any) {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    }
  };
  // Manifests affect resolution even if no source import names them.
  for (let i = 0; i < files.roots.length; i++)
    for (const name of [
      'package.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'tsconfig.json',
      'pyproject.toml',
      'requirements.txt',
      'Cargo.toml',
      'Cargo.lock',
      'go.mod',
      'go.sum',
    ]) {
      try {
        if (await optional('@' + i + '/' + name)) {
          pending.push('@' + i + '/' + name);
          result.manifests.push('@' + i + '/' + name);
        }
      } catch {
        signal?.throwIfAborted();
        result.complete = false;
      }
    }
  while (pending.length) {
    signal?.throwIfAborted();
    if (deadline.aborted) {
      result.complete = false;
      break;
    }
    const name = pending.shift()!;
    try {
      const resolved = await files.resolve(name);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (seen.size > 512) throw Error('Verification dependency limit');
      const info = await lstat(resolved);
      if (info.isDirectory()) {
        result.directories.push(alias(resolved).replace(/\/$/, '') + '/');
        for (const entry of await readdir(resolved, { withFileTypes: true })) {
          if (['.git', '.agentdemo', 'node_modules', '.venv', 'dist', 'build'].includes(entry.name))
            continue;
          if (entry.isSymbolicLink()) throw Error('Linked verification input');
          pending.push(alias(path.join(resolved, entry.name)));
        }
        continue;
      }
      const imports = /\.[cm]?[jt]sx?$/.test(resolved) ? new RelativeImports() : undefined;
      const { hash } = await scanVerificationFile(files, name, {
        signal: deadline,
        maxBytes: remaining,
        onChunk(chunk) {
          remaining -= chunk.length;
          imports?.feed(chunk);
        },
      });
      // Preserve explicit keys for existing evidence readers; dependencies use canonical aliases.
      result.files[name] = hash;
      result.files[alias(resolved)] = result.files[name];
      if (imports) {
        for (const specifier of imports.finish()) {
          const base = path.resolve(path.dirname(resolved), specifier);
          const candidates = [
            base,
            ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'].map((ext) => base + ext),
            ...['index.ts', 'index.tsx', 'index.js'].map((n) => path.join(base, n)),
            ...(/\.js$/.test(base) ? [base.slice(0, -3) + '.ts', base.slice(0, -3) + '.tsx'] : []),
          ];
          let found = false;
          for (const candidate of candidates) {
            const relative = alias(candidate);
            const file = await optional(relative);
            if (file && (await lstat(file)).isFile()) {
              pending.push(relative);
              found = true;
              break;
            }
          }
          if (!found) result.complete = false;
        }
      }
    } catch {
      signal?.throwIfAborted();
      result.complete = false;
    }
    if (seen.size > 512) break;
  }
  signal?.throwIfAborted();
  if (deadline.aborted) result.complete = false;
  result.files = Object.fromEntries(
    Object.entries(result.files).sort(([a], [b]) => a.localeCompare(b)),
  );
  return result;
}
