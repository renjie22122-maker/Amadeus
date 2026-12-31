import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { AppError, NotStartedError, errorMessage } from '../foundation/errors.js';
import { FileScope, inside } from './paths.js';
import { ambiguousComponent, checkedWorkspaceRoot } from './protected-metadata.js';

const maxBytes = 512 * 1024 * 1024;
const hiddenFiles = new Set([
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.dockerignore',
  '.prettierignore',
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.eslintrc',
  '.eslintrc.json',
  '.eslintignore',
]);
const skipped = new Set([
  'node_modules',
  '__pycache__',
  'dist',
  'build',
  'coverage',
  'target',
  'venv',
  'secrets',
  'credentials',
  'env',
]);
function excluded(name: string, file: boolean) {
  const lower = name.toLowerCase();
  return (
    ambiguousComponent(name) ||
    (lower.startsWith('.') && !(file && hiddenFiles.has(lower))) ||
    skipped.has(lower) ||
    /(?:\.(?:env|pem|key|p12|pfx|kdbx|jks|keystore|ppk)(?:\.|$)|^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials?|secrets?|service[-_]account|private[-_]key|api[-_]key)(?:[-_.]|$))/i.test(
      lower,
    )
  );
}

// Only the child directory is mounted read-only. It must be readable by the
// non-root container UID. The outer directory stays private to the host user.
async function temporaryWorkspace(source: string) {
  const temp = await realpath(tmpdir());
  if (inside(source, temp))
    throw new NotStartedError(
      'SNAPSHOT_OVERLAP',
      'Choose a project outside the temporary directory ancestry.',
    );
  const privateRoot = await mkdtemp(join(temp, 'amadeus-snapshot-'));
  const identity = await lstat(privateRoot, { bigint: true });
  const path = join(privateRoot, 'workspace');
  let disposed = false;
  async function dispose() {
    if (disposed) return;
    const current = await lstat(privateRoot, { bigint: true });
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      dirname(privateRoot) !== temp ||
      (await realpath(privateRoot)) !== privateRoot
    )
      throw new Error('Snapshot owner directory changed. Cleanup refused.');
    await rm(privateRoot, { recursive: true, force: true, maxRetries: 2 });
    disposed = true;
  }
  if (
    !identity.isDirectory() ||
    identity.isSymbolicLink() ||
    (process.platform !== 'win32' && (identity.mode & 0o077n) !== 0n)
  )
    throw new NotStartedError('SNAPSHOT_STORAGE', 'Private temporary storage is required.');
  return { path, dispose };
}

/** A per-command filtered copy. No references back to the source and no merge step. */
export async function createCommandSnapshot(root: string, signal: AbortSignal) {
  let workspace: Awaited<ReturnType<typeof temporaryWorkspace>> | undefined;
  try {
    signal.throwIfAborted();
    const source = checkedWorkspaceRoot(root);
    const scope = new FileScope([source]);
    workspace = await temporaryWorkspace(source);
    const path = workspace.path;
    let entries = 0,
      files = 0,
      bytes = 0,
      omitted = 0;
    type Copy = { file: string; dest: string; stat: BigIntStats };
    const queue: Copy[] = [];
    async function copyFile({ file, dest, stat }: Copy) {
      signal.throwIfAborted();
      const name = '@0/' + relative(source, file);
      const handle = await open(dest, 'wx');
      let copied = 0;
      try {
        // FileScope reads from a checked handle. Small files use a buffer
        // bounded by the observed size and large files stream in chunks.
        if (stat.size <= 262144n) {
          const data = await scope.readBytes(name, Number(stat.size));
          copied = data.length;
          await handle.writeFile(data);
        } else {
          for await (const block of scope.readChunks(name, signal)) {
            copied += block.length;
            if (copied > Number(stat.size))
              throw new NotStartedError('SNAPSHOT_CHANGED', 'Source grew during the snapshot.');
            await handle.writeFile(block);
          }
        }
        if (process.platform !== 'win32')
          await handle.chmod((stat.mode & 0o111n) === 0n ? 0o644 : 0o755);
      } finally {
        await handle.close();
      }
      const current = await lstat(file, { bigint: true });
      if (
        !current.isFile() ||
        current.nlink !== 1n ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.ctimeNs !== stat.ctimeNs ||
        current.mtimeNs !== stat.mtimeNs ||
        current.size !== stat.size ||
        BigInt(copied) !== stat.size
      )
        throw new NotStartedError(
          'SNAPSHOT_CHANGED',
          'Source changed during the snapshot. Retry after edits finish.',
        );
    }
    // Keep directory checks serial but overlap small-file I/O. Wait for every
    // open handle before cleaning a failed or cancelled snapshot.
    async function flush() {
      const results = await Promise.allSettled(queue.splice(0).map(copyFile));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    async function copyDirectory(folder: string, target: string, depth: number) {
      signal.throwIfAborted();
      if (depth > 64)
        throw new NotStartedError(
          'SNAPSHOT_SIZE',
          'Project exceeds 64 directory levels. Choose a smaller folder.',
        );
      const sourcePath = await scope.resolve('@0/' + relative(source, folder));
      const initial = await lstat(sourcePath, { bigint: true });
      if (!initial.isDirectory() || initial.isSymbolicLink())
        throw new NotStartedError(
          'SNAPSHOT_CHANGED',
          'A project directory changed during preparation.',
        );
      await mkdir(target);
      if (process.platform !== 'win32') await chmod(target, 0o755);
      for await (const item of await opendir(sourcePath)) {
        signal.throwIfAborted();
        if (++entries > 100000)
          throw new NotStartedError(
            'SNAPSHOT_SIZE',
            'Snapshot scan exceeds 100,000 entries. Choose a smaller folder.',
          );
        if (item.isSymbolicLink() || excluded(item.name, item.isFile())) {
          omitted++;
          continue;
        }
        const file = join(folder, item.name),
          dest = join(target, item.name);
        const stat = await lstat(file, { bigint: true });
        if (stat.dev !== initial.dev) {
          omitted++;
          continue;
        }
        if (stat.isDirectory() && item.isDirectory()) {
          await flush();
          await copyDirectory(file, dest, depth + 1);
          continue;
        }
        if (!stat.isFile() || !item.isFile() || stat.nlink !== 1n) {
          omitted++;
          continue;
        }
        if (files >= 50000 || stat.size > BigInt(maxBytes - bytes))
          throw new NotStartedError(
            'SNAPSHOT_SIZE',
            'Snapshot exceeds 50,000 files or 512 MiB. Choose a smaller folder.',
          );
        files++;
        bytes += Number(stat.size);
        queue.push({ file, dest, stat });
        if (queue.length === 8) await flush();
      }
      await flush();
      const current = await lstat(sourcePath, { bigint: true });
      if (
        current.dev !== initial.dev ||
        current.ino !== initial.ino ||
        current.mtimeNs !== initial.mtimeNs
      )
        throw new NotStartedError(
          'SNAPSHOT_CHANGED',
          'Directory changed during the snapshot. Retry after edits finish.',
        );
    }
    await copyDirectory(source, path, 0);
    signal.throwIfAborted();
    return { ...workspace, files, bytes, excluded: omitted };
  } catch (error) {
    if (workspace) {
      try {
        await workspace.dispose();
      } catch {
        throw new NotStartedError(
          'SNAPSHOT_CLEANUP',
          'Snapshot failed and temporary storage needs inspection.',
        );
      }
    }
    if (signal.aborted)
      throw new NotStartedError('CANCELLED', 'Snapshot cancelled before command launch.');
    if (error instanceof NotStartedError) throw error;
    throw new NotStartedError(
      error instanceof AppError ? error.code : 'SNAPSHOT_FAILED',
      errorMessage(error),
    );
  }
}
