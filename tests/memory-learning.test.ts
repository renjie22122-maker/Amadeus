import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/storage/store.js';
import { Configuration } from '../server/services/settings.js';
import {
  MemoryLearning,
  memoryTarget,
  memoryKey,
  sensitive,
} from '../server/services/memory-learning.js';
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'memory-learning-'));
  const store = new Store(join(dir, 'db.sqlite')),
    config = new Configuration(join(dir, 'settings.json'));
  config.save({
    ...config.get(),
    profiles: [
      {
        id: 'test',
        name: 'Test',
        transport: 'openai-chat',
        baseUrl: 'https://model.example',
        model: 'test',
      },
    ],
    defaultProfileId: 'test',
  });
  const c = {
    id: 'chat',
    profileId: 'test',
    projectId: null,
    parentId: null,
    archived: false,
    generateMemory: true,
    memoryGenerationTarget: memoryTarget(config.profile()),
    updatedAt: Date.now() - 300000,
  };
  store.put('conversation', c);
  store.put('run', {
    id: 'run',
    conversationId: 'chat',
    status: 'completed',
    createdAt: Date.now() - 300000,
    updatedAt: Date.now() - 300000,
    checkpoints: [],
  });
  store.event('chat', 'run', 'user.message', { content: 'Please remember my writing style.' });
  store.event('chat', 'run', 'user.message', { content: 'I prefer concise answers.' });
  const eid = store.events('chat', 0, 'user.message').at(-1)!.id;
  const item = {
    content: 'Prefers concise answers.',
    topic: 'writing-style',
    eventId: eid,
    quote: 'I prefer concise answers.',
    kind: 'preference',
    conflictsWith: [],
  };
  return { store, config, c, eid, item };
}
const response = (items: any[]) => ({
  message: { role: 'assistant' as const, content: JSON.stringify({ items }) },
  usage: { input: 10, output: 10, cached: 0, measured: true },
});
test('maintenance yields before secondary reviews and rechecks consent after the yield', async () => {
  const f = await fixture();
  let requests = 0;
  const learning = new MemoryLearning(f.store, f.config, () => {
    requests++;
    return { complete: async () => response([]) };
  });
  try {
    f.store.put('conversation', { ...f.c, automaticMemory: true });
    f.store.db.prepare('DELETE FROM events WHERE conversation_id=?').run(f.c.id);
    let toggled = false;
    const original = f.store.events.bind(f.store);
    f.store.events = (...args) => {
      if (!toggled && args[2] === 'user.message')
        setImmediate(() => {
          toggled = true;
          f.store.put('conversation', { ...f.c, automaticMemory: false });
        });
      return original(...args);
    };
    await learning.tick();
    assert.equal(toggled, true);
    assert.equal(requests, 0);
    assert.equal(f.store.list('memory-maintenance-status').length, 0);
  } finally {
    await learning.close();
    f.store.close();
  }
});
test('idle opted-in chats extract with provenance, consolidate duplicates and do not send tool output', async () => {
  const f = await fixture();
  let calls = 0;
  f.store.event('chat', 'run', 'tool.completed', { content: 'PRIVATE TOOL OUTPUT' });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      calls++;
      assert.equal(req.tools.length, 0);
      assert.ok(!req.messages[1].content.includes('PRIVATE TOOL OUTPUT'));
      return response([f.item, f.item]);
    },
  }));
  try {
    await learning.tick();
    await learning.tick();
    assert.equal(calls, 1);
    const memories = f.store.list<any>('memory');
    assert.equal(memories.length, 1);
    assert.equal(memories[0].active, true);
    assert.equal(memories[0].applicability, 'uncertain');
    assert.equal(memories[0].sourceEventId, f.eid);
    assert.equal(f.store.list<any>('memory-learning')[0].status, 'completed');
  } finally {
    await learning.close();
    f.store.close();
  }
});
test('opt-out, changed destination and unfinished source runs do not generate', async () => {
  for (const mode of ['off', 'endpoint', 'active']) {
    const f = await fixture();
    let calls = 0;
    if (mode === 'off') f.store.put('conversation', { ...f.c, generateMemory: false });
    if (mode === 'endpoint')
      f.store.put('conversation', { ...f.c, memoryGenerationTarget: 'old-endpoint' });
    if (mode === 'active')
      f.store.put('run', { id: 'run', conversationId: 'chat', status: 'running', checkpoints: [] });
    if (mode === 'short') f.store.put('conversation', { ...f.c, updatedAt: Date.now() });
    const learning = new MemoryLearning(f.store, f.config, () => ({
      complete: async () => {
        calls++;
        return response([f.item]);
      },
    }));
    try {
      await learning.tick();
      assert.equal(calls, 0);
    } finally {
      await learning.close();
      f.store.close();
    }
  }
});
test('project evidence is isolated; conflicts and decisions remain candidates', async () => {
  const f = await fixture();
  f.store.put('conversation', { ...f.c, projectId: 'p' });
  f.store.put('memory', {
    id: 'user',
    scope: 'user',
    content: 'UNRELATED USER SECRET',
    revision: 1,
    active: true,
  });
  f.store.put('memory', {
    id: 'existing',
    scope: 'project:p',
    content: 'Prefers long answers.',
    topic: 'writing-style',
    revision: 1,
    active: true,
  });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      assert.ok(!req.messages[1].content.includes('UNRELATED USER SECRET'));
      return response([
        { ...f.item, conflictsWith: ['existing'] },
        { ...f.item, content: 'Writing decision: concise.', topic: 'decision', kind: 'decision' },
      ]);
    },
  }));
  try {
    await learning.tick();
    const added = f.store.list<any>('memory').filter((m) => m.automatic);
    assert.equal(added.length, 2);
    assert.ok(added.every((m) => m.scope === 'project:p' && !m.active));
  } finally {
    await learning.close();
    f.store.close();
  }
});
test('source changes and opt-out during extraction discard results', async () => {
  for (const change of ['edit', 'off']) {
    const f = await fixture();
    const learning = new MemoryLearning(f.store, f.config, () => ({
      complete: async () => {
        if (change === 'edit')
          f.store.db
            .prepare('UPDATE events SET data=? WHERE id=?')
            .run(JSON.stringify({ content: 'Actually, change that.' }), f.eid);
        else f.store.put('conversation', { ...f.c, generateMemory: false });
        return response([f.item]);
      },
    }));
    try {
      await learning.tick();
      assert.equal(f.store.list('memory').length, 0);
      assert.equal(f.store.list<any>('memory-learning')[0].status, 'failed');
    } finally {
      await learning.close();
      f.store.close();
    }
  }
});
test('forgotten content, unsupported quotes and secret-shaped content never activate', async () => {
  const f = await fixture();
  f.store.put('memory-forgotten', { id: memoryKey('user', f.item.content) });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async () =>
      response([
        f.item,
        { ...f.item, content: 'Unsupported', quote: 'Not in any message' },
        { ...f.item, content: 'api_key=abc1234567890123' },
      ]),
  }));
  try {
    await learning.tick();
    assert.equal(f.store.list('memory').length, 0);
    assert.equal(sensitive('password=supersecret'), true);
  } finally {
    await learning.close();
    f.store.close();
  }
});
test('malformed output is recorded once and not retried in an idle loop', async () => {
  const f = await fixture();
  let calls = 0;
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async () => {
      calls++;
      return { ...response([]), message: { role: 'assistant', content: 'bad' } };
    },
  }));
  try {
    await learning.tick();
    await learning.tick();
    assert.equal(calls, 1);
    assert.equal(f.store.list<any>('memory-learning')[0].status, 'failed');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('automatic mode activates sourced decisions and creates scoped graph once', async () => {
  const f = await fixture();
  f.store.put('conversation', { ...f.c, automaticMemory: true });
  const learning = new MemoryLearning(
    f.store,
    f.config,
    () =>
      ({
        complete: async () => response([{ ...f.item, kind: 'decision' }]),
      }) as any,
  );
  await learning.tick();
  const memories = f.store.list<any>('memory');
  assert.equal(memories.length, 1);
  assert.equal(memories[0].active, true);
  assert.equal(f.store.list<any>('knowledge-edge').length, 1);
  assert.equal(f.store.list<any>('knowledge-edge')[0].scope, 'user');
  await learning.tick();
  assert.equal(f.store.list<any>('knowledge-edge').length, 1);
  await learning.close();
});
test('automatic mode quarantines ambiguous conflicts without activating competing facts', async () => {
  const f = await fixture();
  f.store.put('conversation', { ...f.c, automaticMemory: true });
  f.store.put('memory', {
    id: 'old',
    scope: 'user',
    content: 'Long responses',
    topic: f.item.topic,
    active: true,
    revision: 1,
    createdAt: 1,
    source: 'manual',
  });
  const learning = new MemoryLearning(
    f.store,
    f.config,
    () =>
      ({
        complete: async () =>
          response([{ ...f.item, applicability: 'scope', conflictsWith: ['old'] }]),
      }) as any,
  );
  await learning.tick();
  assert.equal(f.store.list<any>('memory').filter((m) => m.active).length, 1);
  assert.equal(f.store.list<any>('memory').find((m) => m.id !== 'old').status, 'disputed');
  assert.equal(f.store.list<any>('knowledge-edge').length, 0);
  await learning.close();
});

test('memory extraction advances through long chats and does not replay processed messages', async () => {
  const f = await fixture();
  const seen: number[][] = [];
  for (let i = 0; i < 64; i++)
    f.store.event('chat', 'run', 'user.message', { content: 'Message ' + i });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      seen.push(JSON.parse(req.messages[1].content).messages.map((e: any) => e.id));
      return response([]);
    },
  }));
  try {
    await learning.tick();
    await learning.tick();
    await learning.tick();
    await learning.tick();
    assert.deepEqual(
      seen.map((x) => x.length),
      [30, 30, 6],
    );
    assert.equal(new Set(seen.flat()).size, 66);
    f.store.event('chat', 'run', 'user.message', { content: 'A new durable preference.' });
    await learning.tick();
    assert.equal(seen.at(-1)!.length, 1);
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('automatic learning retains reusable evolving facts with source time and conditions', async () => {
  const f = await fixture();
  f.store.put('conversation', { ...f.c, automaticMemory: true });
  let event = f.store.event('chat', 'run', 'user.message', {
    content: 'The workshop currently has three available machines for planning.',
  });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async () =>
      response([
        {
          content: 'Workshop currently has three available machines.',
          topic: 'workshop-capacity',
          eventId: event.id,
          quote: 'The workshop currently has three available machines for planning.',
          kind: 'fact',
          applicability: 'scope',
          stability: 'evolving',
          conditions: 'workshop planning',
          attribute: 'available_machines',
          value: '3',
          conflictsWith: [],
        },
      ]),
  }));
  try {
    await learning.tick();
    const m = f.store.list<any>('memory')[0];
    assert.equal(m.kind, 'fact');
    assert.equal(m.active, true);
    assert.equal(m.applicability, 'scope');
    assert.equal(m.stability, 'evolving');
    assert.equal(m.conditions, 'workshop planning');
    assert.equal(m.observedAt, event.createdAt);
    assert.equal(
      m.evidence[0].quote,
      'The workshop currently has three available machines for planning.',
    );
    event = f.store.event('chat', 'run', 'user.message', {
      content: 'The workshop currently has three available machines for planning.',
    });
    await learning.tick();
    const reports = f.store.list<any>('memory');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].active, true);
    assert.equal(reports[0].reinforcedAt, event.createdAt);
    assert.equal(reports[0].reinforcementCount, 1);
    assert.equal(reports[0].observedAt, m.observedAt);
    assert.ok(reports[0].evidence.some((e: any) => e.eventId === event.id));
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('new messages and unrelated active runs do not discard a completed batch', async () => {
  const f = await fixture();
  f.store.put('run', { id: 'other', conversationId: 'other', status: 'running', checkpoints: [] });
  f.store.put('conversation', { ...f.c, updatedAt: Date.now() });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async () => {
      f.store.event('chat', 'run', 'user.message', {
        content: 'A later message for the next batch.',
      });
      return response([
        { ...f.item, attribute: null, value: null, conditions: null, conflictsWith: null },
      ]);
    },
  }));
  try {
    await learning.tick();
    assert.equal(f.store.list<any>('memory')[0].active, true);
    assert.equal(f.store.list<any>('memory-learning')[0].status, 'completed');
  } finally {
    await learning.close();
    f.store.close();
  }
});
test('retry state survives worker replacement, backs off and stops after five attempts', async () => {
  const f = await fixture();
  let calls = 0;
  const provider = () => ({
    complete: async () => {
      calls++;
      throw new Error('do not persist secret provider body');
    },
  });
  let now = Date.now();
  let learning = new MemoryLearning(f.store, f.config, provider, () => now);
  try {
    await learning.tick();
    await learning.tick();
    assert.equal(calls, 1);
    await learning.close();
    learning = new MemoryLearning(f.store, f.config, provider, () => now);
    for (let i = 1; i < 5; i++) {
      now += 1800000;
      await learning.tick();
    }
    now += 1800000;
    await learning.tick();
    assert.equal(calls, 5);
    const job = f.store.list<any>('memory-learning')[0];
    assert.equal(job.retryExhausted, true);
    assert.equal(JSON.stringify(job).includes('secret provider body'), false);
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('extraction respects configured reasoning and output budget without a hidden cap', async () => {
  const f = await fixture();
  const original = f.config.profile();
  f.config.save({
    ...f.config.get(),
    profiles: [
      {
        ...original,
        reasoningFormat: 'openai',
        reasoning: 'high',
        efforts: ['auto', 'none', 'high'],
        maxOutputTokens: 32000,
      },
    ],
  });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (request) => {
      assert.equal(request.profile.reasoning, 'high');
      assert.equal(request.profile.maxOutputTokens, 32000);
      return response([f.item]);
    },
  }));
  try {
    await learning.tick();
    assert.equal(f.store.list<any>('memory-learning')[0].status, 'completed');
    assert.equal(f.config.profile().reasoning, 'high');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('decimal source IDs normalize without weakening exact evidence checks', async () => {
  const f = await fixture();
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async () => response([{ ...f.item, eventId: String(f.item.eventId) }]),
  }));
  try {
    await learning.tick();
    assert.equal(f.store.list<any>('memory-learning')[0].status, 'completed');
    assert.equal(f.store.list<any>('memory')[0].sourceEventId, f.item.eventId);
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('output truncation reduces the next batch without advancing unfinished sources', async () => {
  const f = await fixture();
  const sizes: number[] = [];
  let now = Date.now();
  const startedAt = now;
  const learning = new MemoryLearning(
    f.store,
    f.config,
    () => ({
      complete: async (request) => {
        sizes.push(JSON.parse(request.messages[1].content).messages.length);
        if (sizes.length === 1) {
          now += 40000; // Slow provider: retry delay starts at failure, not scan start.
          throw Object.assign(new Error('truncated'), {
            code: 'MODEL_INCOMPLETE',
            finishReason: 'length',
          });
        }
        return response([]);
      },
    }),
    () => now,
  );
  try {
    await learning.tick();
    assert.equal(f.store.list<any>('memory-learning')[0].reason, 'output_limit');
    const retryAt = startedAt + 70000;
    const pending = f.store.list<any>('memory-source-progress');
    assert.equal(pending.length, 2);
    assert.ok(
      pending.every(
        (p) => p.status === 'retry_wait' && p.nextAttemptAt === retryAt && p.offset === 0,
      ),
    );
    now = retryAt - 1;
    await learning.tick();
    assert.deepEqual(sizes, [2], 'no retry before the completion-based deadline');
    now = retryAt;
    await learning.tick();
    assert.deepEqual(sizes, [2, 1]);
    assert.equal(
      f.store.list<any>('memory-source-progress').filter((p) => p.status === 'completed').length,
      1,
    );
    await learning.tick();
    assert.deepEqual(sizes, [2, 1, 1]);
    assert.equal(
      f.store.list<any>('memory-source-progress').filter((p) => p.status === 'completed').length,
      2,
    );
    await learning.tick();
    assert.deepEqual(sizes, [2, 1, 1], 'completed sources are not extracted again');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('learning saves cited topic summaries independently of durable memory items', async () => {
  const { store, config, eid } = await fixture();
  const learning = new MemoryLearning(
    store,
    config,
    () =>
      ({
        complete: async () => ({
          ...response([]),
          message: {
            role: 'assistant',
            content: JSON.stringify({
              items: [],
              historyTopics: [
                {
                  title: 'Writing style',
                  summary: 'The user asked for concise answers.',
                  evidence: [{ eventId: eid, quote: 'I prefer concise answers.' }],
                },
              ],
            }),
          },
        }),
      }) as any,
  );
  await learning.tick();
  const summaries = store.list<any>('history-digest');
  assert.ok(summaries.some((s) => s.method === 'model' && s.topics[0].title === 'Writing style'));
  assert.equal(store.list('memory').length, 0);
  await learning.close();
  store.close();
});

test('maintenance sorting reads extraction history once rather than once per comparison', async () => {
  const { store, config } = await fixture();
  try {
    for (let i = 0; i < 40; i++)
      store.put('conversation', { id: 'disabled-' + i, generateMemory: false });
    let reads = 0;
    const list = store.list.bind(store);
    store.list = ((kind: string) => {
      if (kind === 'memory-learning') reads++;
      return list(kind);
    }) as typeof store.list;
    // Disable the fixture conversation as well; isolate the scheduling work.
    const c = store.get<any>('conversation', 'chat');
    store.put('conversation', { ...c, generateMemory: false });
    const learning = new MemoryLearning(store, config);
    await learning.tick();
    await learning.close();
    assert.equal(reads, 1);
  } finally {
    store.close();
  }
});

test('overlapping extraction resolves earlier sources without replaying them', async () => {
  const f = await fixture();
  let batch = 0;
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      const input = JSON.parse(req.messages[1].content);
      batch++;
      if (batch === 1) return response([f.item]);
      assert.ok(input.contextMessages.some((m: any) => m.id === f.eid));
      assert.ok(!input.messages.some((m: any) => m.id === f.eid));
      const last = input.messages.at(-1);
      const old = f.store.list<any>('memory')[0];
      return response([
        {
          ...f.item,
          content: 'Prefers concise answers with examples.',
          eventId: last.id,
          quote: last.text,
          updatesMemoryId: old.id,
          supportingEvidence: [{ eventId: f.eid, quote: f.item.quote }],
        },
      ]);
    },
  }));
  try {
    await learning.tick();
    f.store.event('chat', 'run', 'user.message', { content: 'Add examples to that style.' });
    await learning.tick();
    const memories = f.store.list<any>('memory');
    assert.equal(memories.length, 1);
    assert.equal(memories[0].revision, 2);
    assert.equal(memories[0].evidence.length, 2);
    assert.ok(f.store.list('memory-history').length >= 2);
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('long human sources continue past the first excerpt and compaction fences remain readable', async () => {
  const f = await fixture();
  f.store.put('run', { id: 'run', conversationId: 'chat', status: 'running', checkpoints: [] });
  const long = f.store.event('chat', 'run', 'user.message', {
    content: 'x'.repeat(5000) + 'Remember the final constraint.',
  });
  f.store.event('chat', 'run', 'context.compacting', {});
  const after = f.store.event('chat', 'run', 'user.message', { content: 'not fenced yet' });
  let sawTail = false;
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      const input = JSON.parse(req.messages[1].content);
      assert.ok(!input.messages.some((m: any) => m.id === after.id));
      const src = input.messages.find((m: any) => m.id === long.id);
      if (src?.text.includes('Remember the final constraint.')) sawTail = true;
      return response([]);
    },
  }));
  try {
    await learning.tick();
    assert.equal(f.store.get<any>('memory-source-progress', 'chat:' + long.id).status, 'pending');
    const legacy = f.store.get<any>('memory-source-progress', 'chat:' + long.id);
    delete legacy.offset;
    f.store.put('memory-source-progress', { ...legacy, status: 'completed' });
    await learning.tick();
    assert.equal(sawTail, true);
    assert.equal(f.store.get<any>('memory-source-progress', 'chat:' + long.id).status, 'completed');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('only evidenced procedure outcomes activate; failure is conditional and timeout is not learned', async () => {
  const f = await fixture();
  f.store.put('conversation', { ...f.c, automaticMemory: true });
  const failed = f.store.event('chat', 'run', 'tool.completed', {
    output: 'validation rejected the unsupported format',
    verification: { passed: false },
    outcome: { status: 'failed', executionStarted: true, code: 'EXIT_NONZERO' },
  });
  const timeout = f.store.event('chat', 'run', 'tool.completed', {
    output: '{"timedOut":true}',
    verification: { passed: false },
    outcome: { status: 'failed', executionStarted: true, code: 'TIMEOUT' },
  });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      const input = JSON.parse(req.messages[1].content);
      assert.ok(
        input.messages.some((m: any) => m.id === failed.id && m.experienceOutcome === 'failure'),
      );
      assert.ok(!input.messages.some((m: any) => m.id === timeout.id));
      return response([
        {
          content: 'Validate supported formats before import; this format was rejected.',
          topic: 'import-method',
          eventId: failed.id,
          quote: 'validation rejected the unsupported format',
          kind: 'experience',
          conditions: 'same importer and unsupported format',
          conflictsWith: [],
        },
      ]);
    },
  }));
  try {
    await learning.tick();
    const m = f.store.list<any>('memory')[0];
    assert.equal(m.kind, 'experience');
    assert.equal(m.active, true);
    assert.equal(m.experienceOutcome, 'failure');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('changing supporting old context during extraction discards the revision', async () => {
  const f = await fixture();
  let call = 0;
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      if (++call === 1) return response([f.item]);
      const input = JSON.parse(req.messages[1].content),
        latest = input.messages.at(-1);
      f.store.db
        .prepare('UPDATE events SET data=? WHERE id=?')
        .run(JSON.stringify({ content: 'Changed original source' }), f.eid);
      return response([
        {
          ...f.item,
          eventId: latest.id,
          quote: latest.text,
          content: 'Changed preference',
          updatesMemoryId: f.store.list<any>('memory')[0].id,
          supportingEvidence: [{ eventId: f.eid, quote: f.item.quote }],
        },
      ]);
    },
  }));
  try {
    await learning.tick();
    f.store.event('chat', 'run', 'user.message', { content: 'Expand that preference' });
    await learning.tick();
    assert.equal(f.store.list<any>('memory')[0].content, f.item.content);
    assert.equal(f.store.list<any>('memory-learning').at(-1).reason, 'source_changed');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('unrelated active tasks no longer starve eligible memory relation learning', async () => {
  const f = await fixture();
  f.store.put('conversation', { ...f.c, automaticMemory: true });
  let relationCalls = 0;
  f.store.put('run', {
    id: 'elsewhere',
    conversationId: 'elsewhere',
    status: 'running',
    checkpoints: [],
  });
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async (req) => {
      if (req.messages[0].content.startsWith('Extract explicit semantic relations')) {
        relationCalls++;
        return {
          ...response([]),
          message: { role: 'assistant' as const, content: '{"relations":[]}' },
        };
      }
      return response([f.item]);
    },
  }));
  try {
    await learning.tick();
    await learning.tick();
    assert.equal(relationCalls, 1);
    assert.equal(f.store.list<any>('memory-graph-learning')[0].status, 'completed');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('a sourced later agreement can refine a candidate but never revive a user-disabled memory', async () => {
  for (const disabled of [false, true]) {
    const f = await fixture();
    let round = 0;
    const learning = new MemoryLearning(f.store, f.config, () => ({
      complete: async (req) => {
        if (++round === 1) return response([{ ...f.item, kind: 'decision', basis: 'proposal' }]);
        const input = JSON.parse(req.messages[1].content),
          latest = input.messages.at(-1),
          old = f.store.list<any>('memory')[0];
        return response([
          {
            ...f.item,
            kind: 'decision',
            basis: 'agreement',
            content: 'Use the proposed concise style.',
            eventId: latest.id,
            quote: latest.text,
            updatesMemoryId: old.id,
            supportingEvidence: [{ eventId: f.eid, quote: f.item.quote }],
          },
        ]);
      },
    }));
    try {
      await learning.tick();
      const before = f.store.list<any>('memory')[0];
      assert.equal(before.status, 'candidate');
      if (disabled) {
        const { MemoryLifecycle } = await import('../server/services/memory-lifecycle.js');
        new MemoryLifecycle(f.store).update(before.id, { active: false }, before.revision);
      }
      f.store.put('conversation', { ...f.c, automaticMemory: true });
      f.store.event('chat', 'run', 'user.message', {
        content: 'Yes, use the style I just proposed.',
      });
      await learning.tick();
      const after = f.store.list<any>('memory')[0];
      assert.equal(after.active, !disabled);
      assert.equal(after.status, disabled ? 'inactive' : 'active');
      assert.equal(f.store.list('memory').length, 1);
    } finally {
      await learning.close();
      f.store.close();
    }
  }
});

test('a durable old memory can be revised after several compactions and beyond recent memory selection', async () => {
  const f = await fixture();
  let target = '';
  let round = 0;
  const provider: any = () => ({
    complete: async (req: any) => {
      if (++round === 1) return response([f.item]);
      const input = JSON.parse(req.messages[1].content);
      assert.ok(input.existing.some((m: any) => m.id === target));
      assert.ok(input.contextMessages.some((m: any) => m.id === f.eid));
      const latest = input.messages.at(-1);
      return response([
        {
          ...f.item,
          content: 'Prefers concise answers with a worked example.',
          updatesMemoryId: target,
          eventId: latest.id,
          quote: latest.text,
          supportingEvidence: [{ eventId: f.eid, quote: f.item.quote }],
        },
      ]);
    },
  });
  let worker = new MemoryLearning(f.store, f.config, provider);
  try {
    await worker.tick();
    const original = f.store.list<any>('memory')[0];
    target = original.id;
    await worker.close();
    for (let i = 0; i < 160; i++)
      f.store.put('memory', {
        ...original,
        id: 'filler-' + i,
        content: 'Unrelated topic ' + i,
        createdAt: Date.now() + i,
      });
    for (let i = 0; i < 4; i++) {
      f.store.event('chat', 'run', 'context.compacting', {});
      f.store.event('chat', 'run', 'context.compacted', {
        summary: 'No original preference retained here',
      });
    }
    f.store.event('chat', 'run', 'user.message', {
      content: 'For concise answers, now include a worked example.',
    });
    worker = new MemoryLearning(f.store, f.config, provider);
    await worker.tick();
    assert.equal(f.store.get<any>('memory', target).revision, 2);
    assert.equal(f.store.get<any>('memory', target).evidence.length, 2);
  } finally {
    await worker.close();
    f.store.close();
  }
});

test('history-only extraction advances source progress without creating or reinforcing durable memory', async () => {
  const f = await fixture();
  const learning = new MemoryLearning(f.store, f.config, () => ({
    complete: async () => response([{ ...f.item, retention: 'history' }]),
  }));
  try {
    await learning.tick();
    assert.equal(f.store.list('memory').length, 0);
    assert.ok(f.store.list('history-digest').length > 0);
    assert.equal(f.store.list<any>('memory-learning')[0].status, 'completed');
  } finally {
    await learning.close();
    f.store.close();
  }
});

test('ordinary and project discussions refine one coherent memory with sources intact', async () => {
  for (const projectId of [null, 'project-one']) {
    const f = await fixture();
    f.store.put('conversation', { ...f.c, projectId });
    let count = 0;
    const learning = new MemoryLearning(f.store, f.config, () => ({
      complete: async (req) => {
        const input = JSON.parse(req.messages[1].content);
        if (++count === 1) return response([{ ...f.item, applicability: 'scope' }]);
        assert.ok(
          input.dialogueContext.some(
            (x: any) =>
              x.role === 'assistant' &&
              x.text === 'Would you like a worked example with each concise explanation?',
          ),
        );
        assert.ok(!input.messages.some((x: any) => x.text.startsWith('Would you like')));
        assert.equal(input.existing[0].applicability, 'scope');
        const latest = input.messages.at(-1);
        return response([
          {
            ...f.item,
            content: 'Prefers concise explanations with a worked example.',
            applicability: 'scope',
            eventId: latest.id,
            quote: latest.text,
            updatesMemoryId: input.existing[0].id,
            supportingEvidence: [{ eventId: f.eid, quote: f.item.quote }],
          },
        ]);
      },
    }));
    try {
      await learning.tick();
      f.store.event('chat', 'run', 'assistant.message', {
        content: 'Would you like a worked example with each concise explanation?',
      });
      f.store.event('chat', 'run', 'user.message', {
        content: 'Yes, add that to my preferred explanation style.',
      });
      await learning.tick();
      const memories = f.store.list<any>('memory');
      assert.equal(memories.length, 1);
      assert.equal(memories[0].revision, 2);
      assert.equal(memories[0].scope, projectId ? 'project:' + projectId : 'user');
      assert.ok(memories[0].sourceRefs.includes('chat:chat#event:' + f.eid));
      assert.equal(memories[0].evidence.length, 2);
    } finally {
      await learning.close();
      f.store.close();
    }
  }
});

test('assistant dialogue cannot serve as human evidence and changed dialogue invalidates application', async () => {
  for (const mode of ['assistant-evidence', 'changed']) {
    const f = await fixture();
    const assistant = f.store.event('chat', 'run', 'assistant.message', {
      content: 'I suggest permanently enabling a new preference.',
    });
    const human = f.store.event('chat', 'run', 'user.message', { content: 'Maybe, let me think.' });
    const learning = new MemoryLearning(f.store, f.config, () => ({
      complete: async () => {
        if (mode === 'changed')
          f.store.db
            .prepare('UPDATE events SET data=? WHERE id=?')
            .run(JSON.stringify({ content: 'Different proposal' }), assistant.id);
        return response([
          {
            ...f.item,
            eventId: mode === 'changed' ? human.id : assistant.id,
            quote:
              mode === 'changed'
                ? 'Maybe, let me think.'
                : 'I suggest permanently enabling a new preference.',
          },
        ]);
      },
    }));
    try {
      await learning.tick();
      assert.equal(f.store.list('memory').length, 0);
    } finally {
      await learning.close();
      f.store.close();
    }
  }
});
