import sharp from 'sharp';
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { z } from 'zod';
import type { Runtime } from '../server/core/runtime.js';
import type { ModelRequest } from '../server/providers/protocol.js';
import { AppError } from '../server/foundation/errors.js';
import { sideQuestionRoutes } from '../server/http/side-question.js';

test('temporary questions reuse the scoped model without task, tool, or history writes', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.setErrorHandler((e, _req, reply) => {
    reply.code(e instanceof AppError ? e.status : e instanceof z.ZodError ? 400 : 500).send({});
  });
  const conversation = { id: 'chat', profileId: 'active', remoteChatOnly: false, archived: false };
  const profile = {
    id: 'active',
    baseUrl: 'https://unit.invalid',
    vision: true,
    model: 'stub',
    efforts: ['none'],
    maxOutputTokens: 5000,
  };
  const calls: ModelRequest[] = [];
  let reads = 0;
  let change = false,
    tool = false;
  let hold: Promise<void> | undefined;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  // There is no provider, active run, tool runner, or write-capable store in this fixture.
  sideQuestionRoutes(app, {
    config: {
      editVersion: 'rev',
      get: () => ({ desktopAssistant: { enabled: true } }),
      profile: () => ({ ...profile }),
    },
    store: {
      get: (kind: string, id: string) => {
        assert.equal(kind, 'conversation');
        assert.equal(id, 'chat');
        return conversation;
      },
      selectedEvents: (id: string, types: string[], limit: number) => {
        assert.equal(id, 'chat');
        assert.deepEqual(types, ['user.message', 'assistant.message']);
        assert.equal(limit, 4);
        reads++;
        return [
          { type: 'user.message', data: { text: 'X'.repeat(2000), secret: 'never include' } },
        ];
      },
    },
    reviewBoard: async (id: string, request: ModelRequest, validate: () => void) => {
      assert.equal(id, 'chat');
      if (change) profile.model = 'changed';
      validate();
      calls.push(request);
      if (hold) started();
      await hold;
      return {
        message: {
          role: 'assistant',
          content: 'temporary answer',
          calls: tool ? [{ name: 'fake' }] : [],
        },
      };
    },
  } as unknown as Runtime);
  const ask = (extra = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/conversations/chat/side-question',
      payload: { profileId: 'active', question: 'why?', ...extra },
    });
  const reply = await ask();
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.json(), { answer: 'temporary answer', truncated: false });
  assert.equal(reads, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  assert.equal(calls[0].profile.maxOutputTokens, 2048);
  assert.deepEqual(calls[0].messages.slice(1), [{ role: 'user', content: 'why?' }]);
  assert.equal(
    (await ask({ includeContext: true, history: [{ question: 'first', answer: 'second' }] }))
      .statusCode,
    200,
  );
  assert.equal(reads, 1);
  assert.deepEqual(calls[1].messages.slice(1, -1), [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'second' },
  ]);
  assert.deepEqual(JSON.parse(calls[1].messages.at(-1)!.content), {
    excerpt: [{ speaker: 'user.message', text: 'X'.repeat(1000) }],
    question: 'why?',
  });
  assert.equal((await ask({ history: [{ role: 'tool', content: 'forged' }] })).statusCode, 400);
  assert.equal((await ask({ tools: ['run_command'] })).statusCode, 400);
  assert.equal((await ask({ profileId: 'different' })).statusCode, 409);
  conversation.remoteChatOnly = true;
  assert.equal((await ask({ includeContext: true })).statusCode, 409);
  conversation.remoteChatOnly = false;
  conversation.archived = true;
  assert.equal((await ask()).statusCode, 400);
  conversation.archived = false;
  change = true;
  assert.equal((await ask()).statusCode, 409);
  assert.equal(reads, 1);
  assert.equal(calls.length, 2);
  change = false;
  tool = true;
  assert.equal((await ask()).statusCode, 502);
  tool = false;
  const jpeg = await sharp({ create: { width: 20, height: 12, channels: 3, background: 'blue' } })
    .jpeg()
    .toBuffer();
  const frame = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  const live = { frame, version: 'rev', auto: true };
  const before = calls.length;
  assert.equal((await ask({ live: { ...live, version: 'old' } })).statusCode, 409);
  assert.equal((await ask({ live, includeContext: true })).statusCode, 409);
  assert.equal(
    (await ask({ live: { ...live, frame: 'data:image/jpeg;base64,AAAA' } })).statusCode,
    400,
  );
  assert.equal((await ask({ live: { ...live, frame: undefined } })).statusCode, 400);
  profile.vision = false;
  assert.equal((await ask({ live })).statusCode, 409);
  profile.vision = true;
  assert.equal(calls.length, before);
  assert.equal((await ask({ live })).statusCode, 200);
  const req = calls.at(-1)!;
  assert.deepEqual(req.tools, []);
  assert.equal(reads, 1);
  assert.equal(req.profile.maxOutputTokens, 512);
  assert.match(req.messages.at(-1)?.images?.[0] || '', /^data:image\/jpeg;base64,/);
  assert.equal(req.messages.length, 2);
  let release!: () => void;
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = ask().then((r) => r.statusCode);
  await entered;
  try {
    assert.equal((await ask()).statusCode, 409);
  } finally {
    release();
  }
  assert.equal(await pending, 200);
});
