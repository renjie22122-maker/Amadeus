import type { FastifyInstance } from 'fastify';
import { commandReceipts, registerOutputs } from '../services/external-output-watch.js';
import { z } from 'zod';
import { Store, id } from '../storage/store.js';
import { AppError, assert } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';
import {
  dependenciesReady,
  validJobWake,
  wakeProblem,
  scheduleFields,
  type ScheduledWork,
} from '../services/scheduled-work.js';
export function scheduledWorkRoutes(app: FastifyInstance, store: Store, config: any) {
  const validate = (d: ScheduledWork) => {
    const problem = wakeProblem(d);
    if (problem) throw new AppError('SCHEDULE_LIMIT', problem);
    const c = store.get<any>('conversation', d.conversationId);
    assert(
      !c.archived && !c.parentId && !c.isolationId,
      'SCOPE',
      'Choose an available top-level conversation.',
    );
    if (c.projectId)
      assert(
        !store.get<any>('project', c.projectId).removedAt,
        'SCOPE',
        'Restore the project first.',
      );
    if (d.enabled) dependenciesReady(store, d);
    if (d.jobId)
      assert(
        store.get<any>('command-job', d.jobId).conversationId === c.id,
        'SCOPE',
        'Choose a job in this conversation.',
      );
    const p = config.profile(c.profileId);
    return JSON.stringify([p.id, p.baseUrl, c.projectId]);
  };
  app.get<{ Querystring: { conversationId: string; commands?: string } }>(
    '/api/conversation-schedules',
    async (req) => {
      const { conversationId } = z.object({ conversationId: z.string().min(1) }).parse(req.query);
      store.get('conversation', conversationId);
      return {
        schedules: store
          .list<ScheduledWork>('scheduled-work')
          .filter((s) => s.conversationId === conversationId),
        commands:
          req.query.commands === '0'
            ? []
            : store
                .forConversation<any>('command-job', conversationId)
                .map(({ id, status }) => ({ id, status, conversationId })),
      };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/scheduled-work/:id/track-command-outputs',
    async (req) => {
      const { jobId } = z.object({ jobId: z.string().min(1) }).parse(req.body);
      const task = store.get<ScheduledWork>('scheduled-work', req.params.id);
      assert(
        task.verifyExternalOutputs && validJobWake(task),
        'SCOPE',
        'External verification must be enabled on a local schedule.',
      );
      const job = store.get<{ conversationId: string; stdout: string }>('command-job', jobId);
      assert(
        job.conversationId === task.conversationId,
        'SCOPE',
        'Command not available in this conversation.',
      );
      const ids = commandReceipts(job.stdout, !!task.externalQueuePort);
      assert(ids.length, 'OUTPUT_RECEIPT', 'Command has no recognized queue receipts.');
      registerOutputs(store, task, ids);
      return { registered: ids.length };
    },
  );
  app.post('/api/scheduled-work', async (req) => {
    const d = scheduleFields.extend({ conversationId: z.string() }).parse(req.body);
    const task: ScheduledWork = { ...d, id: id(), enabled: true, status: 'waiting' };
    return store.put('scheduled-work', { ...task, target: validate(task) });
  });
  app.patch<{ Params: { id: string } }>('/api/scheduled-work/:id', async (req) => {
    const d = scheduleFields
      .partial()
      .extend({ enabled: z.boolean().optional() })
      .strict()
      .parse(req.body);
    const old = store.get<ScheduledWork>('scheduled-work', req.params.id);
    assert(
      !old.runId || Object.keys(d).every((k) => k === 'enabled'),
      'RUN_ACTIVE',
      'Pause or wait for the dispatched run before editing.',
      409,
    );
    if (d.enabled && old.runId) {
      const run = store.maybe<any>('run', old.runId);
      assert(
        !run || !terminal(run.status) || run.status === 'completed',
        'REVIEW_RUN',
        'Inspect the interrupted run and create a fresh schedule; it will not be replayed.',
      );
    }
    const next = { ...old, ...d };
    // Even a legacy schedule with invalid options must remain pausable.
    if (d.enabled === false && Object.keys(d).length === 1)
      return store.put('scheduled-work', { ...next, status: old.runId ? old.status : 'paused' });
    const target = validate(next);
    return store.put('scheduled-work', {
      ...next,
      deferredUntil: undefined,
      error: undefined,
      status: old.runId ? old.status : next.enabled ? 'waiting' : 'paused',
      target,
    });
  });
  app.delete<{ Params: { id: string } }>('/api/scheduled-work/:id', async (req) => {
    const task = store.get<ScheduledWork>('scheduled-work', req.params.id);
    const run = task.runId ? store.maybe<any>('run', task.runId) : undefined;
    assert(
      !run || terminal(run.status),
      'RUN_ACTIVE',
      'Pause and wait for the dispatched run to finish before removing its schedule.',
      409,
    );
    store.remove('scheduled-work', req.params.id);
    return { ok: true };
  });
  app.get('/api/schedule-notifications', async () =>
    store
      .list<any>('schedule-result')
      .filter((r) => r.unread)
      .sort((a, b) => b.finishedAt - a.finishedAt)
      .slice(0, 40),
  );
  app.get<{ Querystring: { conversationId?: string } }>('/api/schedule-results', async (req) => {
    const { conversationId } = z.object({ conversationId: z.string().optional() }).parse(req.query);
    const ids = conversationId
      ? new Set(
          store
            .list<ScheduledWork>('scheduled-work')
            .filter((s) => s.conversationId === conversationId)
            .map((s) => s.id),
        )
      : null;
    return store
      .list<any>('schedule-result')
      .filter((r) => !ids || ids.has(r.scheduleId) || r.conversationId === conversationId)
      .sort((a, b) => b.finishedAt - a.finishedAt)
      .slice(0, conversationId ? 100 : 1000);
  });
  app.patch<{ Params: { id: string } }>('/api/schedule-results/:id', async (req) => {
    const r = store.get<any>('schedule-result', req.params.id);
    return store.put('schedule-result', { ...r, unread: false });
  });
}
