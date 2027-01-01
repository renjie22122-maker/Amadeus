import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assert } from '../foundation/errors.js';
import type { PersonalAgent } from '../services/personal-agent.js';
import { historySource } from '../services/conversation-history.js';
import { humanInput } from '../services/message-source.js';
import { deferMaintenance } from '../services/local-inference.js';
import {
  familiarEnding,
  predictionMessages,
  privateText,
  readPrediction,
  writingStyle,
  type PredictionData,
} from '../services/composer-prediction.js';

const schema = z.object({
  conversationId: z.string().min(1).max(256),
  sourceEventId: z.number().int().positive().optional(),
  sourceRunId: z.string().min(1).max(256).optional(),
  profileId: z.string().min(1).max(256).optional(),
  destination: z
    .object({ model: z.string(), baseUrl: z.string(), transport: z.string() })
    .optional(),
  draft: z.string().max(2000),
  mode: z.enum(['followup', 'completion']),
});
const empty = { suggestion: '' };
function excerpt(s: string) {
  return s.length > 480 ? s.slice(0, 220) + ' … ' + s.slice(-250) : s;
}

function context(service: PersonalAgent, input: z.infer<typeof schema>) {
  const { conversationId: id, sourceRunId, profileId, mode, draft } = input;
  const c = service.available(id);
  assert(
    !c.remoteChatOnly && !c.remoteMemoryOnly && !c.remoteSharedKnowledge,
    'SCOPE',
    'Choose a local conversation.',
    403,
  );
  if (!sourceRunId || c.profileId !== profileId || /^\s*\/lab\b/i.test(draft)) return;
  const { store, runtime } = service;
  const profile = runtime.config.profile(profileId);
  const target = input.destination;
  if (
    !target ||
    target.model !== profile.model ||
    target.baseUrl !== profile.baseUrl ||
    target.transport !== profile.transport
  )
    return;
  // Match the UI's latest turn without loading its potentially very large checkpoints.
  const latest = store.db
    .prepare(
      'SELECT id FROM run_metadata WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
    )
    .get(id) as { id: string } | undefined;
  if (latest?.id !== sourceRunId) return;
  const fromChat = store.db.prepare(
    "SELECT 1 FROM events WHERE conversation_id=? AND run_id=? AND type='chat.origin' LIMIT 1",
  );
  function localTurn(key: string) {
    const run = store.maybeRunHeader(key);
    if (
      run?.conversationId === id &&
      run.commandMode !== 'lab' &&
      !run.parentRunId &&
      !run.scheduledTaskId &&
      !store.maybe('deferred-followup', key) &&
      !fromChat.get(id, key)
    )
      return run;
  }
  const source = localTurn(sourceRunId);
  if (
    !source ||
    source.profileId !== profileId ||
    !['completed', 'running'].includes(source.status)
  )
    return;
  const last = store.selectedEvents(id, ['user.message', 'assistant.message'], 1)[0];
  if (!last || last.id !== input.sourceEventId || last.runId !== sourceRunId) return;
  const data: PredictionData = {};
  const recent = store.selectedEvents(id, ['user.message'], 24);
  const request = recent.at(-1);
  if (request?.runId !== sourceRunId || !humanInput(request)) return;
  function delivered(eventId: number) {
    const inbox = store.maybe<{ state: string }>('user-inbox', String(eventId));
    return !inbox || inbox.state === 'delivered';
  }
  if (mode === 'followup') {
    if (
      source.status !== 'completed' ||
      runtime.active(id) ||
      !delivered(request.id) ||
      last.type !== 'assistant.message' ||
      last.data.final !== true ||
      last.data.incomplete
    )
      return;
    const answer = historySource(store, c, last.id)?.text.trim();
    const user = historySource(store, c, request.id)?.text.trim();
    if (!user || !answer || answer === '[NO_REPLY]' || privateText(user) || privateText(answer))
      return;
    data.userRequest = excerpt(user);
    data.answerExcerpt = excerpt(answer);
  } else {
    data.draft = draft;
  }
  // Only first-party, delivered human messages can influence style. Don't
  // export the sample messages, write a profile, or look in other threads.
  const samples: string[] = [];
  for (const e of recent) {
    if (
      !humanInput(e) ||
      !e.runId ||
      !e.data.clientMessageId ||
      e.data.attachments?.length ||
      typeof e.data.text !== 'string' ||
      e.data.text.length > 180 ||
      !delivered(e.id) ||
      !localTurn(e.runId)
    )
      continue;
    const text = historySource(store, c, e.id)?.text;
    if (text) samples.push(text);
  }
  data.style = writingStyle(samples);
  return { data, profile };
}

export function composerPredictionRoute(app: FastifyInstance, service: PersonalAgent) {
  const active = new Map<string, AbortController>();
  app.post('/api/composer/next-prompt', async (req, reply) => {
    const input = schema.parse(req.body);
    const { mode, draft, conversationId: id } = input;
    // A legacy client sends followup for both modes. Never infer consent
    // to share an unfinished draft from an enabled next-message setting.
    if (
      mode === 'followup'
        ? draft !== ''
        : draft.trim().length < 2 ||
          /^(?:\/|[>#])|[.。！？!?]$/u.test(draft.trim()) ||
          /[\r\n\x60\p{Cc}\p{Cf}]/u.test(draft) ||
          privateText(draft)
    )
      return empty;
    const snapshot = context(service, input);
    if (!snapshot) return empty;
    active.get(id)?.abort();
    const { profile: original, data } = snapshot;
    if (mode === 'completion') {
      const local = familiarEnding(draft, data.style);
      if (local) return { suggestion: local };
    }
    if (deferMaintenance(service.store, original)) return empty;
    const controller = new AbortController();
    active.set(id, controller);
    const abort = () => controller.abort();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    reply.raw.once('close', abort);
    try {
      const validate = () => {
        signal.throwIfAborted();
        const current = context(service, input);
        if (
          !current ||
          JSON.stringify(current.data) !== JSON.stringify(data) ||
          deferMaintenance(service.store, original)
        )
          throw new Error('Stale prediction');
      };
      // Use the same bounded, tool-free scheduler as other ephemeral model requests.
      const result = await service.runtime.reviewBoard(
        id,
        {
          profile: {
            ...original,
            maxOutputTokens: Math.min(original.maxOutputTokens, 180),
            reasoning: original.efforts.includes('none') ? 'none' : original.reasoning,
          },
          tools: [],
          signal,
          managedRetries: true,
          onText: () => {},
          messages: predictionMessages(mode, data),
        },
        validate,
      );
      validate();
      if (result.message.calls?.length || typeof result.message.content !== 'string') return empty;
      return { suggestion: readPrediction(mode, data, result.message.content) };
    } catch {
      return empty;
    } finally {
      if (active.get(id) === controller) active.delete(id);
      reply.raw.off('close', abort);
    }
  });
}
