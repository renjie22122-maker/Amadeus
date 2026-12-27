import type { FastifyInstance } from 'fastify';
import type { Conversation } from '../../shared/types.js';
import { compactHistory } from '../core/manual-compaction.js';
import { priorContext } from '../core/portable-history.js';
import type { Runtime } from '../core/runtime.js';
import { assert } from '../foundation/errors.js';
import { terminal } from '../foundation/lifecycle.js';

export function compactRoutes(app: FastifyInstance, runtime: Runtime) {
  const { store, config } = runtime;
  app.post<{ Params: { id: string } }>('/api/conversations/:id/compact', async (req) =>
    store.transaction(() => {
      const chat = store.get<Conversation>('conversation', req.params.id);
      const runs = store.runMetadata(chat.id);
      assert(
        runs.every((r) => terminal(r.status)) &&
          store.descendantRuns(runs.map((r) => r.id)).every((r) => terminal(r.status)),
        'RUN_ACTIVE',
        '请等此对话及子任务空闲后再压缩。Wait for the conversation and its agents to finish.',
        409,
      );
      assert(
        !store.unknownEffects(chat.id).length,
        'COMPACTION_RECOVERY',
        '请先核对未决操作。Resolve uncertain operations before compacting.',
        409,
      );
      const run = priorContext(store, store.latestRun(chat.id));
      if (!run?.checkpoints.length)
        return { compacted: false, beforeTokens: 0, afterTokens: 0, summaryRequests: 0 };
      return compactHistory(
        store,
        run,
        config.profile(chat.profileId),
        config.get().compactionRatio,
      );
    }),
  );
}
