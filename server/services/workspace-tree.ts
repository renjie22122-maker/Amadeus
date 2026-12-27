import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { AppError, assert } from '../foundation/errors.js';
import { FileScope, validateRoots } from './paths.js';

const execute = promisify(execFile);
const objectId = /^[0-9a-f]{40}$/;
const unsupported =
  'Choose the root of a local Git repository with a committed SHA-1 HEAD and a regular .git directory.';

// Read only HEAD and its local branch. Running Git in the source repository
// would let untrusted local configuration participate in the checkout.
async function resolveHead(repo: FileScope) {
  const head = (await repo.read('HEAD', 1024)).trim();
  if (objectId.test(head)) return head;
  const ref = /^ref: (refs\/heads\/[^\s\\:]+)$/u.exec(head)?.[1];
  assert(
    ref && ref.split('/').every((s) => s && !s.startsWith('.') && !s.endsWith('.')),
    'WORKTREE_HEAD',
    unsupported,
  );
  let commit;
  try {
    commit = (await repo.read(ref, 128)).trim();
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
    const packed = await repo.read('packed-refs', 16 * 1024 * 1024);
    commit = packed
      .split(/\r?\n/)
      .find((row) => row.slice(40) === ' ' + ref)
      ?.slice(0, 40);
  }
  assert(commit && objectId.test(commit), 'WORKTREE_HEAD', unsupported);
  return commit;
}

async function objectsDirectory(repo: FileScope) {
  const objects = await repo.resolve('objects');
  for (const entry of await readdir(objects, { withFileTypes: true })) {
    assert(!entry.isSymbolicLink(), 'WORKTREE_OBJECTS', 'Linked object stores are unsupported.');
    if (/^(?:pack|info)$/i.test(entry.name)) {
      for (const item of await readdir(join(objects, entry.name), { withFileTypes: true }))
        assert(
          !item.isSymbolicLink() && !/^(?:http-)?alternates$/i.test(item.name),
          'WORKTREE_OBJECTS',
          'Linked and alternate object stores are unsupported.',
        );
    }
  }
  return objects;
}

function gitBinary() {
  // A relative executable could be resolved inside the untrusted project.
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
          ...(process.env.LOCALAPPDATA
            ? [join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')]
            : []),
        ]
      : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  const binary = candidates.find((p) => existsSync(p));
  assert(binary, 'GIT_MISSING', 'Install Git in a standard location to create a worktree.');
  return binary;
}

// Use a fresh private Git directory, with only its object database backed by
// the source. No source config, hooks, filter drivers, credentials or remotes
// are loaded. Publish commondir only after all Git subprocesses have exited.
async function checkout(
  stage: string,
  target: string,
  objects: string,
  commit: string,
  check: () => void,
) {
  const git = gitBinary();
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    HOME: stage,
    XDG_CONFIG_HOME: stage,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(stage, 'no-config'),
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_DIR: stage,
    GIT_COMMON_DIR: stage,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_WORK_TREE: target,
    GIT_INDEX_FILE: join(stage, 'index'),
    LC_ALL: 'C',
  };
  async function run(...args: string[]) {
    check();
    try {
      const { stdout } = await execute(
        git,
        [
          '-c',
          'core.hooksPath=' + join(stage, 'disabled-hooks'),
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.protectNTFS=true',
          '-c',
          'core.protectHFS=true',
          '-c',
          'core.symlinks=false',
          ...args,
        ],
        { cwd: stage, env, windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
      );
      return stdout;
    } catch {
      throw new AppError(
        'WORKTREE_CHECKOUT',
        'Git could not read a complete, supported local commit. Check repository size and object availability.',
        409,
      );
    }
  }
  await mkdir(join(stage, 'refs'));
  await writeFile(join(stage, 'HEAD'), commit + '\n', { flag: 'wx' });
  const tree = await run('ls-tree', '-rlz', commit + '^{commit}');
  const seen = new Set<string>();
  let bytes = 0;
  for (const row of tree.split('\0')) {
    if (!row) continue;
    const match = /^100(?:644|755) blob [0-9a-f]{40} +(\d+)\t(.+)$/.exec(row);
    assert(
      match,
      'WORKTREE_ENTRY',
      'Only ordinary files are supported. Links and submodules require manual checkout.',
    );
    const name = match[2].normalize('NFC').toLowerCase();
    assert(
      !seen.has(name) &&
        name
          .split('/')
          .every(
            (part) =>
              part &&
              part !== '.git' &&
              part !== '.agentdemo' &&
              !/[ .]$|[\\:\p{Cc}\uFFFD]/u.test(part),
          ),
      'WORKTREE_ENTRY',
      'Ambiguous or unsupported file path in the selected commit.',
    );
    seen.add(name);
    bytes += Number(match[1]);
    assert(
      seen.size <= 30000 && bytes <= 512 * 1024 * 1024,
      'WORKTREE_SIZE',
      'Worktrees are limited to 30,000 files and 512 MiB.',
    );
  }
  await run('read-tree', '-m', '-u', commit);
  await rmdir(join(stage, 'refs'));
}

// Cleanup is limited to fresh directories held by this invocation. No user
// supplied destination, Git clean/reset, or recursive deletion of a source path.
async function ownDirectory(prefix: string) {
  const path = await mkdtemp(prefix);
  const initial = await lstat(path);
  return {
    path,
    async cleanup() {
      const current = await lstat(this.path);
      if (
        current.isDirectory() &&
        initial.dev === current.dev &&
        initial.ino === current.ino &&
        (await realpath(this.path)) === this.path
      )
        await rm(this.path, { recursive: true, force: false, maxRetries: 2 });
    },
  };
}

export async function createWorkspaceTree<T>(
  root: string,
  privateRoot: string,
  check: () => void,
  register: (path: string, commit: string) => T,
) {
  assert(!/^[\\/]{2}|[\r\n]/.test(root), 'WORKTREE_ROOT', unsupported);
  const metadata = join(root, '.git');
  const repo = new FileScope([metadata], privateRoot);
  let stage: Awaited<ReturnType<typeof ownDirectory>> | undefined;
  let target: typeof stage;
  try {
    assert((await lstat(await repo.resolve('.'))).isDirectory(), 'WORKTREE_ROOT', unsupported);
    const commit = await resolveHead(repo),
      objects = await objectsDirectory(repo);
    check();
    stage = await ownDirectory(join(metadata, 'amadeus-stage-'));
    target = await ownDirectory(join(dirname(root), 'Amadeus-'));
    await validateRoots([root, target.path], privateRoot);
    await checkout(stage.path, target.path, objects, commit, check);
    const worktrees = await repo.resolve('worktrees', true);
    await mkdir(worktrees, { recursive: true });
    const admin = await repo.resolve('worktrees/' + basename(target.path), true);
    const marker = join(target.path, '.git');
    const gitPath = (path: string) =>
      process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
    await writeFile(join(stage.path, 'gitdir'), gitPath(marker) + '\n', { flag: 'wx' });
    await writeFile(join(stage.path, 'commondir'), '../..\n', { flag: 'wx' });
    assert(
      !existsSync(admin) && (await resolveHead(repo)) === commit,
      'WORKTREE_CHANGED',
      'The source changed. Confirm the folder again.',
      409,
    );
    check();
    await rename(stage.path, admin);
    stage.path = admin;
    await writeFile(marker, 'gitdir: ' + gitPath(admin) + '\n', { flag: 'wx' });
    return register(target.path, commit);
  } catch (error: any) {
    await target?.cleanup().catch(() => {});
    await stage?.cleanup().catch(() => {});
    if (error instanceof AppError) throw error;
    throw new AppError(
      'WORKTREE_UNAVAILABLE',
      unsupported + ' Ensure the repository and its parent are writable.',
      409,
    );
  }
}
