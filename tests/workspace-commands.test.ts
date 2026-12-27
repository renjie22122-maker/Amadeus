import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { workspaceCommandRoutes } from '../server/http/workspace-commands.js';
import { createWorkspaceTree } from '../server/services/workspace-tree.js';
import { AppError } from '../server/foundation/errors.js';
import { Store } from '../server/storage/store.js';

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'amadeus-workspace-')));
  const root = join(dir, 'workspace 中文'),
    data = join(dir, 'private');
  await mkdir(root);
  await mkdir(data);
  const store = new Store(':memory:');
  const chat = { id: 'c', projectId: 'p', permission: 'ask', archived: false };
  store.put('conversation', chat);
  store.put('project', { id: 'p', name: 'demo', folders: [root], createdAt: 0 });
  let busy = false;
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) =>
    reply.code(err instanceof AppError ? err.status : 400).send({ error: String(err) }),
  );
  workspaceCommandRoutes(
    app,
    store,
    { active: () => (busy ? ({ id: 'active' } as any) : undefined) },
    data,
  );
  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const send = (
    command = 'init',
    overrides: Record<string, unknown> = {},
    remoteAddress = '127.0.0.1',
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/conversations/c/workspace-command',
      remoteAddress,
      payload: { command, projectId: 'p', folder: 0, root, confirmed: true, ...overrides },
    });
  const git = async (cwd: string, ...args: string[]) => {
    const result = await promisify(execFile)(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        ...args,
      ],
      {
        cwd,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: join(dir, 'empty'),
          HOME: dir,
        },
      },
    );
    return result.stdout.trim();
  };
  async function commit() {
    await git(root, 'init', '--quiet', '--template=', '--initial-branch=main');
    await writeFile(join(root, 'file.txt'), 'committed');
    await writeFile(join(root, '.gitattributes'), 'file.txt filter=testdriver\n');
    await git(root, 'add', '--', 'file.txt', '.gitattributes');
    await git(root, 'commit', '--quiet', '-m', 'fixture');
    return git(root, 'rev-parse', 'HEAD');
  }
  return { store, chat, dir, root, send, git, commit, setBusy: (value: boolean) => (busy = value) };
}

test('workspace commands require loopback, exact confirmation, current writable scope and idle project', async (t) => {
  const { store, chat, root, send, setBusy } = await fixture(t);
  assert.equal((await send('init', {}, '192.0.2.5')).statusCode, 403);
  for (const changes of [
    { confirmed: false },
    { folder: 1 },
    { root: root + '-stale' },
    { destination: root },
    { projectId: 'other' },
  ])
    assert.ok((await send('init', changes)).statusCode >= 400);
  for (const fields of [
    { permission: 'read-only' },
    { archived: true },
    { remoteChatOnly: true },
    { remoteMemoryOnly: true },
    { remoteSharedKnowledge: true },
    { isolationId: 'i' },
    { parentId: 'other' },
  ]) {
    store.put('conversation', { ...chat, ...fields });
    assert.equal((await send()).statusCode, 403);
  }
  store.put('conversation', chat);
  setBusy(true);
  assert.equal((await send('worktree')).statusCode, 409);
  assert.equal((await send()).statusCode, 409);
  setBusy(false);
  store.put('chat-connection', { id: 'q', conversationId: 'c' });
  assert.equal((await send()).statusCode, 403);
  assert.deepEqual(await readdir(root), []);
});

test('init creates only the selected AGENTS.md and never replaces instructions', async (t) => {
  const { root, send, store } = await fixture(t);
  const result = await send();
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(await readdir(root), ['AGENTS.md']);
  assert.match(await readFile(result.json().path, 'utf8'), /Project instructions/);
  await writeFile(join(root, 'AGENTS.md'), 'user-owned');
  assert.equal((await send()).statusCode, 409);
  assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), 'user-owned');
  assert.equal(store.runMetadata().length, 0);
});

test('worktree checks out only committed files with no source hooks, filters or branch changes', async (t) => {
  const { dir, root, git, commit, send, store } = await fixture(t);
  const head = await commit();
  await git(root, 'pack-refs', '--all');
  await writeFile(join(root, 'file.txt'), 'local edit');
  await writeFile(join(root, 'untracked.txt'), 'local only');
  const hooks = join(dir, 'hooks');
  await mkdir(hooks);
  await writeFile(join(hooks, 'post-checkout'), '#!/bin/sh\necho hook > hook-fired\n', {
    mode: 0o755,
  });
  await git(root, 'config', 'core.hooksPath', hooks);
  await git(root, 'config', 'filter.testdriver.smudge', 'echo smudge > filter-fired; cat');
  await git(root, 'config', 'filter.testdriver.required', 'true');
  const result = await send('worktree');
  assert.equal(result.statusCode, 200, result.body);
  const tree = result.json();
  assert.equal(tree.commit, head);
  assert.deepEqual(tree.project.folders, [tree.path]);
  assert.equal(store.list('project').length, 2);
  assert.equal(store.conversations().length, 1);
  assert.equal(store.runMetadata().length, 0);
  assert.equal(await readFile(join(tree.path, 'file.txt'), 'utf8'), 'committed');
  assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'local edit');
  for (const name of ['hook-fired', 'filter-fired', 'untracked.txt'])
    assert.ok(!existsSync(join(tree.path, name)));
  assert.equal(await git(root, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(await git(tree.path, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(tree.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.match(await git(root, 'worktree', 'list', '--porcelain'), /detached/);
});

test('unsupported Git links and alternate object stores fail before publication', async (t) => {
  const { dir, root, git, commit, send, store } = await fixture(t);
  await commit();
  const blob = await git(root, 'rev-parse', 'HEAD:file.txt');
  await git(root, 'update-index', '--add', '--cacheinfo', '120000,' + blob + ',shortcut');
  await git(root, 'commit', '--quiet', '-m', 'link');
  assert.match((await send('worktree')).body, /Links and submodules/);
  await writeFile(join(root, '.git', 'objects', 'info', 'alternates'), 'outside\n');
  assert.match((await send('worktree')).body, /alternate object stores/);
  assert.equal(store.list('project').length, 1);
  assert.deepEqual((await readdir(dir)).sort(), ['private', 'workspace 中文']);
});

test('a failed registration leaves the source branch, user files and sibling folders intact', async (t) => {
  const { dir, root, git, commit } = await fixture(t);
  const head = await commit();
  const untouched = join(dir, 'Amadeus-user');
  await mkdir(untouched);
  await writeFile(join(untouched, 'safe.txt'), 'safe');
  await assert.rejects(
    createWorkspaceTree(
      root,
      join(dir, 'private'),
      () => {},
      () => {
        throw new AppError('RUN_ACTIVE', 'project became active', 409);
      },
    ),
    /became active/,
  );
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(await readdir(join(root, '.git', 'worktrees')), []);
  assert.deepEqual((await readdir(dir)).sort(), ['Amadeus-user', 'private', 'workspace 中文']);
  assert.equal(await readFile(join(untouched, 'safe.txt'), 'utf8'), 'safe');
});

test('an uncommitted folder and a removed project cannot publish a worktree', async (t) => {
  const { store, send, root } = await fixture(t);
  assert.equal((await send('worktree')).statusCode, 409);
  const project = store.get<{ id: string }>('project', 'p');
  store.put('project', { ...project, removedAt: Date.now() });
  assert.equal((await send()).statusCode, 409);
  assert.deepEqual(await readdir(root), []);
  assert.equal(store.list('project').length, 1);
});
