import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VoiceGate,
  VoiceQueue,
  LocalTranscript,
  feedbackMatch,
  voiceWav,
} from '../src/components/live-voice-audio.js';
import { transcribeUtterance } from '../src/components/live-voice-session.js';
import type { api } from '../src/api.js';

test('voice gate requires sustained input, preserves onset and ignores brief pauses', () => {
  const gate = new VoiceGate();
  for (let i = 0; i < 32; i++) assert.equal(gate.push({ rms: 0.001 }, false), undefined);
  for (let i = 0; i < 4; i++)
    assert.equal(gate.push({ rms: 0.1 }, false), i === 3 ? 'start' : undefined);
  for (let i = 0; i < 12; i++) assert.equal(gate.push({ rms: 0.001 }, false), undefined);
  for (let i = 0; i < 8; i++) assert.equal(gate.push({ rms: 0.1 }, false), undefined);
  for (let i = 0; i < 34; i++)
    assert.equal(gate.push({ rms: 0.001 }, false), i === 33 ? 'end' : undefined);
  const frames = gate.take();
  assert.equal(frames.length, 18 + 12 + 8 + 34);
  assert.equal(frames[0].rms, 0.001);
  assert.equal(gate.active, false);
  assert.deepEqual(gate.take(), []);
});
test('playback increases the echo threshold, rejects clicks and still allows barge-in', () => {
  const gate = new VoiceGate();
  for (let i = 0; i < 200; i++) assert.equal(gate.push({ rms: 0.018 }, true), undefined);
  for (let i = 0; i < 6; i++)
    assert.equal(gate.push({ rms: 0.1 }, true), i === 5 ? 'start' : undefined);
  for (let i = 0; i < 34; i++)
    assert.equal(gate.push({ rms: 0.001 }, false), i === 33 ? 'noise' : undefined);
  assert.deepEqual(gate.take(), []);
  assert.equal(feedbackMatch('你 好，世界！', '你好世界。下一句。'), true);
  assert.equal(feedbackMatch('请停', '你好世界。下一句。'), false);
  assert.equal(feedbackMatch('用户发言', ''), false);
});
test('continuous recordings are discarded, never truncated and submitted', () => {
  const gate = new VoiceGate();
  for (let i = 0; i < 1499; i++) gate.push({ rms: 0.1 }, false);
  assert.equal(gate.push({ rms: 0.1 }, false), 'long');
  assert.equal(gate.active, false);
  assert.deepEqual(gate.take(), []);
});
test('microphone WAV is clipped mono PCM and preserves the capture rate', async () => {
  const wav = voiceWav(
    [
      { rms: 0.1, samples: Float32Array.of(-2, 0) },
      { rms: 0.1, samples: Float32Array.of(2) },
    ],
    48000,
  );
  const raw = await wav.arrayBuffer(),
    v = new DataView(raw);
  assert.equal(wav.type, 'audio/wav');
  assert.equal(new TextDecoder().decode(raw.slice(0, 4)), 'RIFF');
  assert.equal(v.getUint16(22, true), 1);
  assert.equal(v.getUint32(24, true), 48000);
  assert.equal(v.getUint32(40, true), 6);
  assert.deepEqual(
    [44, 46, 48].map((i) => v.getInt16(i, true)),
    [-32768, 0, 32767],
  );
  assert.throws(() => voiceWav([], 48000));
  assert.throws(() => voiceWav([{ rms: 0, samples: Float32Array.of(0) }], 0));
});
test('only stable recognition rows are sent once even when the engine repeats earlier results', () => {
  const rows = (...entries: [string, boolean][]) =>
    entries.map(([transcript, isFinal]) => ({
      0: { transcript },
      isFinal,
    })) as unknown as SpeechRecognitionResultList;
  const transcript = new LocalTranscript();
  assert.equal(transcript.push(rows(['下', false])).partial, '下');
  assert.equal(transcript.take(), '');
  assert.equal(transcript.push(rows(['下周', true], ['一', false])).display, '下周一');
  assert.equal(transcript.take(), '下周');
  transcript.push(rows(['下周', true], ['二', true]));
  assert.equal(transcript.take(), '二');
  assert.equal(transcript.take(), '');
});
test('queue serializes messages and discards stale responses after stop', async () => {
  const ctl = new AbortController(),
    sent: string[] = [],
    events: number[] = [];
  const queue = new VoiceQueue(
    ctl.signal,
    async (text) => {
      sent.push(text);
    },
    (n) => events.push(n),
    (e) => assert.fail(String(e)),
  );
  queue.add(async () => '  first ');
  queue.add(async () => {
    assert.deepEqual(sent, ['first']);
    return 'next';
  });
  await queue.idle();
  assert.deepEqual(sent, ['first', 'next']);
  assert.equal(events.at(-1), 0);
  let finish!: (text: string) => void;
  queue.add(
    () =>
      new Promise<string>((res) => {
        finish = res;
      }),
  );
  queue.add(async () => 'next session');
  await Promise.resolve();
  ctl.abort();
  finish('old result');
  await queue.idle();
  assert.deepEqual(sent, ['first', 'next']);
});
test('voice queue stops on congestion or a failed delivery without retries', async () => {
  const failures: string[] = [],
    sent: string[] = [];
  const create = () =>
    new VoiceQueue(
      new AbortController().signal,
      async (text) => {
        sent.push(text);
        throw Error('rejected');
      },
      () => {},
      (e) => failures.push((e as Error).message),
    );
  const full = create();
  for (let i = 0; i < 4; i++) full.add(async () => 'busy');
  await full.idle();
  const failed = create();
  failed.add(async () => 'one');
  failed.add(async () => 'two');
  await failed.idle();
  assert.deepEqual(failures, ['voice-backlog', 'rejected']);
  assert.deepEqual(sent, ['one']);
});
test('speech uses the selected service and refuses mismatched conversation or provider receipts', async () => {
  const signal = new AbortController().signal;
  const run = (connectionId: string, conversationId: string) =>
    transcribeUtterance('chat', 'stt', new Blob(['voice']), signal, (async (
      path: string,
      body?: unknown,
      _method?: string,
      headers?: Record<string, string>,
    ) => {
      if (path === '/conversations/chat/transcribe') {
        assert.ok(body instanceof FormData);
        assert.equal(headers?.['X-Transcription-Service-Id'], 'stt');
        assert.ok(headers?.['X-Operation-Id']);
        return { id: 'job' };
      }
      assert.equal(path, '/conversations/chat/media/job');
      return { connectionId, conversationId, status: 'completed', text: '  final  ' };
    }) as typeof api);
  assert.equal(await run('stt', 'chat'), 'final');
  await assert.rejects(run('wrong', 'chat'), /voice-target/);
  await assert.rejects(run('stt', 'other'), /voice-target/);
});
test('a late receipt after stop is cancelled without fetching or playing results', async () => {
  const ctl = new AbortController(),
    paths: string[] = [];
  await assert.rejects(
    transcribeUtterance('chat', 'stt', new Blob(['voice']), ctl.signal, (async (path: string) => {
      paths.push(path);
      ctl.abort();
      return { id: 'job' };
    }) as typeof api),
    { name: 'AbortError' },
  );
  assert.deepEqual(paths, [
    '/conversations/chat/transcribe',
    '/conversations/chat/media/job/cancel',
  ]);
});
