import type { FastifyInstance } from 'fastify';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Project, Conversation } from '../../shared/types.js';
import type { Runtime } from '../core/runtime.js';
import { AppError, assert } from '../foundation/errors.js';
import { FileScope, validateRoots } from '../services/paths.js';
import { createWorkspaceTree } from '../services/workspace-tree.js';
import { id, type Store } from '../storage/store.js';

const input = z
  .object({
    command: z.enum(['init', 'worktree']),
    projectId: z.string().min(1),
    folder: z.number().int().min(0).max(11),
    root: z.string().min(1),
    confirmed: z.literal(true),
  })
  .strict();

const template = [
  '# Project instructions',
  '',
  '## Scope',
  '',
  'Describe what this project does, which folders own each feature, and any files that must stay local.',
  'Preserve existing user changes. Keep credentials and private data out of logs and commits.',
  '',
  '## Setup and verification',
  '',
  'Document the supported runtime, setup steps, and test commands here.',
  'Check the relevant tests after changes. Report what ran, what failed, and what remains unverified.',
  '',
  '## Collaboration',
  '',
  'Follow the existing conventions and keep changes focused on the requested task.',
  'Confirm destructive operations, publishing, and external side effects with the user.',
  '',
].join('\n');

// UI-only commands. The app's session and CSRF checks run before this route.
export function workspaceCommandRoutes(
  app: FastifyInstance,
  store: Store,
  runtime: Pick<Runtime, 'active'>,
  directory: string,
) {
  const pending = new Set<string>();
  app.post<{ Params: { id: string } }>('/api/conversations/:id/workspace-command', async (req) => {
    assert(
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress || ''),
      'LOCAL_ONLY',
      'Open a local conversation to change the workspace.',
      403,
    );
    const { command, projectId, folder, root } = input.parse(req.body);
    function check() {
      const c = store.get<Conversation>('conversation', req.params.id);
      assert(
        !c.archived &&
          !c.remoteChatOnly &&
          !c.remoteMemoryOnly &&
          !c.remoteSharedKnowledge &&
          !c.isolationId &&
          !c.parentId &&
          ['ask', 'auto', 'trusted'].includes(c.permission) &&
          c.projectId === projectId &&
          !store
            .list<{ id: string; conversationId: string }>('chat-connection')
            .some((link) => link.conversationId === c.id),
        'WORKSPACE_SCOPE',
        'Use a writable, local project conversation.',
        403,
      );
      const project = store.get<Project>('project', projectId);
      assert(
        !project.removedAt && project.folders[folder] === root,
        'WORKSPACE_CHANGED',
        'The selected project folder changed. Confirm the current folder again.',
        409,
      );
      assert(
        !store
          .conversations()
          .some((chat) => chat.projectId === projectId && runtime.active(chat.id)),
        'RUN_ACTIVE',
        'Wait until all tasks in this project are idle.',
        409,
      );
      return project;
    }
    check();
    assert(
      !pending.has(root),
      'WORKSPACE_BUSY',
      'A workspace command is already in progress.',
      409,
    );
    pending.add(root);
    try {
      const [canonical] = await validateRoots([root], directory);
      assert(
        canonical === root,
        'WORKSPACE_CHANGED',
        'Confirm the current project folder again.',
        409,
      );
      const scope = new FileScope([root], directory);
      await scope.resolve('.');
      assert(
        !/^[\\/]{2}|(?:^|[\\/])\.(?:git|agentdemo)(?:[\\/]|$)/i.test(root),
        'WORKSPACE_SCOPE',
        'Use a local project folder outside repository metadata.',
        403,
      );
      check();
      if (command === 'init') {
        try {
          const path = await scope.resolve('AGENTS.md', true);
          check();
          // Exclusive create also works on volumes that do not support hard links.
          await writeFile(path, template, { flag: 'wx', mode: 0o600 });
          return { command, path };
        } catch (error: any) {
          if (error.code === 'EEXIST')
            throw new AppError(
              'FILE_EXISTS',
              'AGENTS.md already exists. No file was replaced.',
              409,
            );
          throw error;
        }
      }
      return await createWorkspaceTree(root, directory, check, (path, commit) => {
        const source = check();
        const project = store.put<Project>('project', {
          id: id(),
          name: source.name.slice(0, 78) + ' · ' + commit.slice(0, 10),
          folders: [path],
          createdAt: Date.now(),
        });
        return { command, path, project, commit };
      });
    } finally {
      pending.delete(root);
    }
  });
}
