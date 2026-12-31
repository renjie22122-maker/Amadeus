import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, lstat, realpath } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { AppError, assert } from '../foundation/errors.js';
import { inside } from './paths.js';

const invoke = promisify(execFile);
// Use a private local Git repository. Registering a worktree in the user's
// repository would expose other branches, the main checkout and its hooks.
// Only the filtered project files enter the new worktree. Its .git pointer
// and administrative files live above the child FileScope and Docker mount.
export async function createMemberWorktree(dir: string, originals: string[]) {
  const work = join(dir, 'work'),
    repo = join(dir, 'history.git');
  const empty = join(dir, 'empty');
  const git =
    process.platform === 'win32'
      ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe')
      : '/usr/bin/git';
  assert(
    !originals.some((root) => inside(root, dir) || inside(root, git)),
    'WORKTREE_SCOPE',
    'Choose a workspace outside the private runtime and Git installation.',
  );
  try {
    await mkdir(empty, { recursive: true, mode: 0o700 });
    const root = await realpath(dir);
    assert(
      !originals.some((src) => inside(src, root) || inside(root, src)) &&
        !(await lstat(dir)).isSymbolicLink(),
      'WORKTREE_SCOPE',
      'Private copy directory changed.',
    );
    const env: NodeJS.ProcessEnv = {
      PATH: dirname(git),
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: empty,
      TMP: empty,
      HOME: empty,
      USERPROFILE: empty,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(empty, 'no-config'),
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: '',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Amadeus',
      GIT_AUTHOR_EMAIL: 'local@invalid',
      GIT_COMMITTER_NAME: 'Amadeus',
      GIT_COMMITTER_EMAIL: 'local@invalid',
    };
    const run = async (cwd: string, ...args: string[]) => {
      const r = await invoke(
        git,
        [
          '-c',
          'core.hooksPath=' + empty,
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.fsmonitor=false',
          ...args,
        ],
        { cwd, timeout: 45000, windowsHide: true, env, maxBuffer: 32768 },
      );
      return r.stdout.trim();
    };
    await run(dir, 'init', '--bare', '--template=' + empty, '--initial-branch=baseline', repo);
    // No interactive porcelain, remotes, credential helpers or project Git config.
    // Create the initial commit in a separate, empty working directory.
    const start = join(dir, 'initial');
    await mkdir(start);
    await run(
      start,
      '--git-dir=' + repo,
      '--work-tree=' + start,
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'Empty baseline',
    );
    await run(dir, '--git-dir=' + repo, 'worktree', 'add', '--quiet', '--detach', work, 'HEAD');
    return async () => {
      try {
        await run(work, 'add', '-f', '--', '.');
        await run(work, 'commit', '--quiet', '--allow-empty', '-m', 'Filtered project snapshot');
        const oid = await run(work, 'rev-parse', '--verify', 'HEAD');
        assert(/^[a-f0-9]{40,64}$/.test(oid), 'WORKTREE_HEAD', 'Invalid Git baseline.');
        return oid;
      } catch {
        throw new AppError(
          'WORKTREE_BASELINE',
          'Could not record the private worktree baseline. No parent files were changed.',
          409,
        );
      }
    };
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(
      'WORKTREE_UNAVAILABLE',
      'Private worktree creation requires a system Git installation. Choose filtered copies in execution settings to use delegation without Git.',
      409,
    );
  }
}
