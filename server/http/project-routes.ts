import type { FastifyInstance } from 'fastify';
import type { Runtime } from '../core/runtime.js';
import { FileCheckpoints, checkpointRequest } from '../services/file-checkpoints.js';
import { assert } from '../foundation/errors.js';
import { id, type Store } from '../storage/store.js';
import { z } from 'zod';
import type { Project } from '../../shared/types.js';
import { validateRoots } from '../services/paths.js';

export function projectRoutes(
  app: FastifyInstance,
  store: Store,
  runtime: Runtime,
  directory: string,
) {
  const checkpoints = new FileCheckpoints();
  app.post<{ Params: { id: string; run: string } }>(
    '/api/conversations/:id/runs/:run/file-checkpoint',
    async (req) => {
      const body = checkpointRequest.parse(req.body);
      const run = store.runHeader(req.params.run);
      assert(
        run.conversationId === req.params.id,
        'CHECKPOINT_SCOPE',
        'Conversation mismatch.',
        403,
      );
      const ctx = await runtime.context(run);
      return checkpoints.request(ctx, body);
    },
  );
  app.post('/api/projects', async (req) => {
    const data = z
      .object({
        name: z.string().trim().min(1).max(100),
        folders: z.array(z.string()).min(1).max(12),
      })
      .parse(req.body);
    return store.put('project', {
      id: id(),
      name: data.name,
      folders: await validateRoots(data.folders, directory),
      createdAt: Date.now(),
    });
  });
  app.patch<{ Params: { id: string } }>('/api/projects/:id', async (req) => {
    const data = z
      .object({
        name: z.string().trim().min(1).max(100),
        folders: z.array(z.string()).min(1).max(12),
      })
      .parse(req.body);
    const project = store.get<Project>('project', req.params.id);
    const folders = await validateRoots(data.folders, directory);
    // Recheck after filesystem awaits so task admission cannot race the update.
    const conversations = store.conversations().filter((c) => c.projectId === project.id);
    assert(
      !conversations.some((c) => runtime.active(c.id)),
      'RUN_ACTIVE',
      'Stop project tasks before changing folders.',
    );
    return store.put('project', { ...project, ...data, folders, removedAt: null });
  });
  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req) => {
    const project = store.get<Project>('project', req.params.id);
    const conversations = store.conversations().filter((c) => c.projectId === project.id);
    assert(
      !conversations.some((c) => runtime.active(c.id)),
      'RUN_ACTIVE',
      'Stop project tasks before removing the project.',
    );
    // Retain the identity for history and memory scopes. Never delete user files.
    return store.put('project', { ...project, removedAt: project.removedAt || Date.now() });
  });
}
