export const frameMs = 20;
export type VoiceFrame = { rms: number; samples?: Float32Array };

// Each callback handles a fixed 20 ms window. Keep the onset before a threshold
// crossing, and never submit an unbounded (or silently truncated) sentence.
export class VoiceGate {
  private floor = 0.004;
  private history: VoiceFrame[] = [];
  private clip: VoiceFrame[] = [];
  private rising = 0;
  private quiet = 0;
  private voiced = 0;
  active = false;
  push(frame: VoiceFrame, playback: boolean): 'start' | 'end' | 'noise' | 'long' | undefined {
    const threshold = Math.min(
      0.12,
      Math.max(playback ? 0.032 : 0.012, this.floor * (playback ? 4 : 2.8)),
    );
    const speech = frame.rms >= threshold * (this.active ? 0.65 : 1);
    if (!this.active) {
      this.history.push(frame);
      if (this.history.length > 18) this.history.shift();
      if (!speech && !playback) this.floor = 0.975 * this.floor + 0.025 * frame.rms;
      this.rising = speech ? this.rising + 1 : 0;
      if (this.rising < (playback ? 6 : 4)) return;
      this.active = true;
      this.clip = this.history;
      this.history = [];
      this.voiced = this.rising;
      this.rising = 0;
      this.quiet = 0;
      return 'start';
    }
    this.clip.push(frame);
    if (speech) this.voiced++;
    this.quiet = speech ? 0 : this.quiet + 1;
    if (this.clip.length >= 30000 / frameMs) {
      this.reset();
      return 'long';
    }
    if (this.quiet < 680 / frameMs) return;
    this.active = false;
    if (this.voiced < 9) {
      this.reset();
      return 'noise';
    }
    return 'end';
  }
  take() {
    const frames = this.clip;
    this.reset();
    return frames;
  }
  reset() {
    this.clip = [];
    this.history = [];
    this.active = false;
    this.quiet = this.voiced = this.rising = 0;
  }
}

// One canonical PCM WAV per final phrase, including a small pre-roll. No
// partial network recordings, browser-specific concatenated WebM or raw logs.
export function voiceWav(frames: VoiceFrame[], rate: number) {
  const length = frames.reduce((n, frame) => n + (frame.samples?.length || 0), 0);
  if (!Number.isSafeInteger(rate) || rate < 8000 || rate > 192000 || !length || length > 31 * rate)
    throw Error('Invalid microphone sample format');
  const b = new ArrayBuffer(44 + length * 2);
  const view = new DataView(b);
  const label = (at: number, s: string) =>
    new Uint8Array(b, at, s.length).set(new TextEncoder().encode(s));
  label(0, 'RIFF');
  view.setUint32(4, b.byteLength - 8, true);
  label(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, 'data');
  view.setUint32(40, length * 2, true);
  let i = 44;
  for (const { samples } of frames) {
    if (!samples) throw Error('Missing microphone frame');
    for (const x of samples) {
      view.setInt16(i, Math.round(Math.max(-1, Math.min(1, x)) * (x < 0 ? 32768 : 32767)), true);
      i += 2;
    }
  }
  return new Blob([b], { type: 'audio/wav' });
}

// SpeechRecognition may resend previous final rows on every interim update.
export class LocalTranscript {
  private offset = 0;
  private text = '';
  push(results: SpeechRecognitionResultList) {
    let partial = '';
    let changed = false;
    for (let i = this.offset; i < results.length; i++) {
      const row = results[i];
      const snippet = row[0]?.transcript || '';
      if (row.isFinal && i === this.offset) {
        this.text += snippet;
        this.offset++;
        changed = true;
      } else partial += snippet;
    }
    return { changed, partial, display: (this.text + partial).trim() };
  }
  take() {
    const v = this.text.trim();
    this.text = '';
    return v;
  }
}

// A local echo suppressor in addition to hardware AEC. Only compare against
// the phrase being spoken, never a user's previous messages.
export function feedbackMatch(input: string, reading: string) {
  const normalize = (v: string) =>
    v
      .normalize('NFKC')
      .replace(/[\s\p{P}\p{S}]/gu, '')
      .toLowerCase();
  const a = normalize(input),
    b = normalize(reading);
  return !!a && !!b && (a === b || (a.length >= 3 && b.includes(a)));
}

// One queue per microphone session. A failed request never resumes the queue
// on its own, and stopping during a slow decode discards its result.
export class VoiceQueue {
  private pending = 0;
  private work = Promise.resolve();
  private stop = false;
  constructor(
    private signal: AbortSignal,
    private deliver: (text: string) => Promise<void>,
    private changed: (pending: number) => void,
    private fail: (error: unknown) => void,
  ) {}
  add(decode: () => Promise<string>) {
    if (this.signal.aborted || this.stop) return;
    if (this.pending >= 3) {
      this.stop = true;
      this.fail(Error('voice-backlog'));
      return;
    }
    this.changed(++this.pending);
    this.work = this.work.then(async () => {
      try {
        if (this.signal.aborted || this.stop) return;
        const result = (await decode()).trim();
        if (!this.signal.aborted && !this.stop && result) await this.deliver(result);
      } catch (error) {
        if (!this.signal.aborted && !this.stop) {
          this.stop = true;
          this.fail(error);
        }
      } finally {
        this.pending--;
        if (!this.signal.aborted && !this.stop) this.changed(this.pending);
      }
    });
  }
  idle() {
    return this.work;
  }
}
