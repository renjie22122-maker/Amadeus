import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { NotStartedError } from '../foundation/errors.js';

const isMetadata = (name: string) =>
  ['.git', '.agentdemo'].includes(name.replace(/[ .]+$/g, '').toLowerCase());

// A Windows alias or a literal POSIX backslash must never change what the
// Linux-side mask denotes. Reject ambiguous names instead of normalizing them.
export function ambiguousComponent(name: string) {
  return (
    /[\\:\p{Cc}\uFFFD]|[. ]$/u.test(name) ||
    (process.platform === 'win32' && /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name))
  );
}

export function checkedWorkspaceRoot(root: string) {
  if (
    !isAbsolute(root) ||
    /[\x00-\x1f"]/.test(root) ||
    root.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..') ||
    (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(root))
  )
    throw new NotStartedError('INVALID_MOUNT', 'Use an absolute local project folder.');
  const source = resolve(root);
  for (let parent = source; ; parent = dirname(parent)) {
    const stat = lstatSync(parent);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new NotStartedError(
        'LINKED_WORKSPACE',
        'Use a real project directory without linked ancestors.',
      );
    if (parent === dirname(parent)) break;
  }
  const canonical = realpathSync.native(source);
  for (const path of [source, canonical]) {
    const base = parse(path).root;
    if (
      path === base ||
      relative(base, path)
        .split(sep)
        .some((name) => isMetadata(name) || ambiguousComponent(name))
    )
      throw new NotStartedError(
        'INVALID_MOUNT',
        'Choose a project folder outside private metadata.',
      );
  }
  return canonical;
}

export async function dockerMetadataMasks(root: string, signal?: AbortSignal): Promise<string[]> {
  const args: string[] = [];
  const checkCancellation = () => {
    if (signal?.aborted) throw new NotStartedError('CANCELLED', 'Cancelled before command launch.');
  };
  // Bound outstanding I/O and let other conversations and cancellation proceed
  // even when a direct mount contains a large dependency tree.
  const walk = async (folder: string, original: BigIntStats): Promise<void> => {
    checkCancellation();
    const checkDirectory = async () => {
      const current = await lstat(folder, { bigint: true });
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        current.ctimeNs !== original.ctimeNs
      )
        throw new NotStartedError(
          'WORKSPACE_CHANGED',
          'Workspace changed during preflight. Check the directory before retrying.',
        );
    };
    await checkDirectory();
    const entries = await readdir(folder, { withFileTypes: true });
    for (let start = 0; start < entries.length; start += 32) {
      checkCancellation();
      const batch = entries.slice(start, start + 32);
      const stats = await Promise.all(
        batch.map((entry) => lstat(join(folder, entry.name), { bigint: true })),
      );
      for (const [index, e] of batch.entries()) {
        const file = join(folder, e.name);
        if (ambiguousComponent(e.name))
          throw new NotStartedError(
            'INVALID_MOUNT',
            'Ambiguous workspace path. Select a filtered snapshot.',
          );
        const stat = stats[index];
        if (
          e.isSymbolicLink() ||
          stat.isSymbolicLink() ||
          stat.dev !== original.dev ||
          (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n))
        )
          throw new NotStartedError(
            'LINKED_WORKSPACE',
            'Docker workspace contains a link, hard link, nested volume or special file. Select a filtered snapshot.',
          );
        if (isMetadata(e.name)) {
          if (!stat.isDirectory())
            throw new NotStartedError(
              'PROTECTED_METADATA_FILE',
              'Metadata file mounts require an isolated copy without repository metadata.',
            );
          const target = '/workspace/' + relative(root, file).split(sep).join('/');
          if (target.includes(',') || target.includes(':'))
            throw new NotStartedError(
              'INVALID_MOUNT',
              'Protected path cannot be represented safely as a Docker mount.',
            );
          args.push('--tmpfs', target + ':ro,noexec,nosuid,size=1m,mode=000');
        } else if (stat.isDirectory()) await walk(file, stat);
      }
    }
    checkCancellation();
    await checkDirectory();
  };
  try {
    checkedWorkspaceRoot(root);
    await walk(root, await lstat(root, { bigint: true }));
  } catch (e) {
    if (e instanceof NotStartedError) throw e;
    throw new NotStartedError('WORKSPACE_PREFLIGHT', String(e));
  }
  return args;
}
