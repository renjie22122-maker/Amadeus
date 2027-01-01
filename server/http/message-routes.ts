import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandModes } from '../../shared/command-modes.js';
import type { Conversation, ModelMessage, Run } from '../../shared/types.js';
import { projectHistory } from '../core/history-projector.js';
import { lookupMessageReceipt } from '../core/message-inbox.js';
import { continueDeferred } from '../core/deferred-continuation.js';
import { continueBoard } from '../core/board-continuation.js';
import type { Runtime } from '../core/runtime.js';
import { assert } from '../foundation/errors.js';
import { id } from '../storage/store.js';

export const submission = z.object({
  commandMode: z.enum(commandModes).optional(),
  text: z.string().trim().min(1).max(100000),
  maxSteps: z.number().int().min(0).max(10000).default(0),
  clientMessageId: z.string().uuid().optional(),
  attachmentIds: z
    .array(z.string().min(1).max(128))
    .max(256)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate attachment')
    .optional(),
  origin: z.enum(['user', 'resume']).default('user'),
});

export function messageRoutes(app: FastifyInstance, runtime: Runtime) {
  const store = runtime.store;
  app.get<{ Params: { id: string; clientId: string } }>(
    '/api/conversations/:id/message-receipt/:clientId',
    async (req, reply) => {
      const { id, clientId } = req.params;
      store.get<Conversation>('conversation', id);
      reply.header('Cache-Control', 'no-store');
      return { receipt: lookupMessageReceipt(store, id, z.string().uuid().parse(clientId)) };
    },
  );
  app.post<{ Params: { id: string } }>('/api/conversations/:id/continue-board', async (req) =>
    continueBoard(runtime, req.params.id, req.body),
  );
  app.post<{ Params: { id: string } }>('/api/conversations/:id/deferred-followup', async (req) =>
    continueDeferred(runtime, req.params.id, req.body),
  );
  app.post<{ Params: { id: string } }>('/api/conversations/:id/message', async (req) => {
    const { text, ...options } = submission.parse(req.body);
    if (options.origin === 'resume') options.attachmentIds = [];
    return runtime.submitMessage(req.params.id, text, { ...options, localComposer: true });
  });
  app.post<{ Params: { id: string } }>('/api/conversations/:id/fork', async (req) => {
    const c = store.get<Conversation>('conversation', req.params.id);
    const { eventId } = z.object({ eventId: z.number().int().positive() }).parse(req.body);
    const history = projectHistory(
      store.selectedEvents(c.id, ['user.message', 'assistant.message']),
      store.runMetadata(c.id),
      undefined,
      store.pendingUserInbox(c.id),
    );
    const boundary = history.find((e) => e.id === eventId && e.type === 'assistant.message');
    assert(
      boundary,
      'FORK_BOUNDARY',
      'Choose an accepted assistant message from a completed task.',
    );
    const now = Date.now();
    const fork: Conversation = {
      ...c,
      id: id(),
      title: c.title + ' · 分支',
      parentId: c.id,
      forkEvent: eventId,
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      titleGeneration: undefined,
    };
    return store.transaction(() => {
      store.put('conversation', fork);
      const messages: ModelMessage[] = [];
      for (const event of history) {
        if (event.id > eventId) break;
        const user = event.type === 'user.message';
        // Forks inherit text, never references to another conversation's private attachments.
        const text =
          String(event.data.text || '') +
          (user && event.data.attachments?.length
            ? '\n[原会话附件未复制，如需使用请重新上传。Original attachments were not copied. Reattach if needed.]'
            : '');
        store.event(fork.id, null, event.type, {
          text,
          ...(user ? { origin: 'user' } : { final: true }),
        });
        messages.push({ role: user ? 'user' : 'assistant', content: text });
      }
      const initial: Run = {
        id: id(),
        conversationId: fork.id,
        parentRunId: null,
        depth: 0,
        status: 'completed',
        error: null,
        checkpoints: messages,
        createdAt: now,
        updatedAt: now,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        modelCalls: 0,
        estimatedUsd: null,
        maxSteps: 0,
        profileId: c.profileId,
        reasoning: c.reasoning,
      };
      store.put('run', initial);
      return fork;
    });
  });
}
