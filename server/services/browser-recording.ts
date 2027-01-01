import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { ensureHttp, maskedShot, checkCapture } from './browser-qa.js';

// Never run the encoder in the inspected site's JS world or expose captures to that origin.
async function webm(owner: Page, frames: Buffer[], signal?: AbortSignal) {
  const browser = owner.context().browser();
  if (!browser) throw Error('Browser unavailable');
  const encoder = await browser.newContext({
    offline: true,
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const limit = AbortSignal.any([AbortSignal.timeout(18000), ...(signal ? [signal] : [])]);
  const close = () => encoder.close().catch(() => {});
  limit.addEventListener('abort', close, { once: true });
  try {
    limit.throwIfAborted();
    await encoder.route('**/*', (r) => r.abort());
    const page = await encoder.newPage();
    const base64 = await page.evaluate(
      async (images) => {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { alpha: false })!;
        const sample = new Image();
        sample.src = 'data:image/jpeg;base64,' + images[0];
        await sample.decode();
        const ratio = Math.min(1, 1280 / sample.width, 960 / sample.height);
        canvas.width = Math.round((sample.width * ratio) / 2) * 2;
        canvas.height = Math.round((sample.height * ratio) / 2) * 2;
        context.drawImage(sample, 0, 0, canvas.width, canvas.height);
        const stream = canvas.captureStream(0);
        const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
        const recorder = new MediaRecorder(stream, {
          mimeType: 'video/webm;codecs=vp8',
          videoBitsPerSecond: 1700000,
        });
        const chunks: Blob[] = [];
        const output = new Promise<string>((resolve, reject) => {
          recorder.ondataavailable = (e) => chunks.push(e.data);
          recorder.onerror = () => reject(Error('Video encoder unavailable'));
          recorder.onstop = () => {
            const file = new Blob(chunks, { type: 'video/webm' });
            if (!file.size || file.size > 6 * 1024 * 1024) {
              reject(Error('Invalid recording size'));
              return;
            }
            // A container header alone can look like a WebM. Require the browser
            // decoder to produce a frame before publishing a playback receipt.
            const player = document.createElement('video');
            player.muted = true;
            player.onloadeddata = () => {
              URL.revokeObjectURL(player.src);
              if (player.videoWidth !== canvas.width || player.videoHeight !== canvas.height) {
                reject(Error('Incomplete video'));
                return;
              }
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(',')[1]);
              reader.onerror = () => reject(Error('WebM unavailable'));
              reader.readAsDataURL(file);
            };
            player.onerror = () => reject(Error('Unable to decode the recording'));
            player.src = URL.createObjectURL(file);
            player.load();
          };
        });
        recorder.start();
        for (const image of images) {
          sample.src = 'data:image/jpeg;base64,' + image;
          await sample.decode();
          for (let n = 0; n < 3; n++) {
            track.requestFrame();
            context.drawImage(sample, 0, 0, canvas.width, canvas.height);
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        recorder.stop();
        return output;
      },
      frames.map((frame) => frame.toString('base64')),
    );
    limit.throwIfAborted();
    return base64;
  } finally {
    limit.removeEventListener('abort', close);
    await close();
  }
}
const cap = 32;
const ttlMs = 5 * 60 * 1000;
type Segment = { action: string; start: number; end: number; complete: boolean };
function fresh(p: Page, tabId: string, masks: string[]) {
  return {
    p,
    tabId,
    origin: ensureHttp(p),
    id: randomUUID(),
    masks,
    width: p.viewportSize()?.width,
    height: p.viewportSize()?.height,
    bytes: 0,
    frames: [] as Buffer[],
    segments: [] as Segment[],
    stopped: false,
    expiresAt: Date.now() + ttlMs,
  };
}

export class BrowserRecorder {
  private entry?: ReturnType<typeof fresh>;
  private clear?: () => void;

  discard() {
    this.clear?.();
    this.clear = undefined;
    this.entry = undefined;
  }
  async start(p: Page, tabId: string, masks: string[]) {
    await checkCapture(p);
    if (this.entry) throw Error('Recording already exists.');
    const rec = fresh(p, tabId, masks);
    this.entry = rec;
    const stop = (frame: ReturnType<Page['mainFrame']>) => {
      if (frame === p.mainFrame()) rec.stopped = true;
    };
    const close = () => this.discard();
    const timer = setTimeout(close, ttlMs).unref();
    p.on('framenavigated', stop);
    p.once('close', close);
    this.clear = () => {
      p.off('framenavigated', stop);
      p.off('close', close);
      clearTimeout(timer);
    };
    return {
      recordingId: rec.id,
      tabId,
      expiresAt: new Date(rec.expiresAt).toISOString(),
      maxFrames: cap,
      note: 'Only actions explicitly tagged with this ID can add frames. Capture is silent and sampled, not real time. A new document stops capture. No credentials or sensitive pages.',
    };
  }
  private get(id: string) {
    if (!this.entry || this.entry.id !== id || Date.now() >= this.entry.expiresAt)
      throw Error('Recording expired or unavailable.');
    return this.entry;
  }
  cancel(id: string) {
    this.get(id);
    this.discard();
    return { discarded: true };
  }
  async finish(id: string, signal?: AbortSignal) {
    const r = this.get(id);
    if (r.frames.length < 2) throw Error('No complete segment. Discard this recording.');
    // A cold media encoder can produce an empty stream. One fresh offline
    // encoder may retry the existing frames only. Never invoke a page action here.
    const video = await webm(r.p, r.frames, signal).catch(async () => {
      signal?.throwIfAborted();
      this.get(id);
      return webm(r.p, r.frames, signal);
    });
    this.get(id);
    this.discard();
    const summary = {
      tabId: r.tabId,
      frames: r.frames.length,
      segments: r.segments,
      partial: r.stopped,
      note: 'Silent, sampled WebM. Segments use zero-based frame indices, omit pauses, and do not certify business success.',
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(summary) }],
      structuredContent: { kind: 'webm', video, summary },
    };
  }
  async action(
    p: Page,
    id: string,
    action: string,
    run: () => Promise<unknown>,
    signal?: AbortSignal,
  ) {
    const r = this.get(id);
    const valid = () =>
      this.entry === r &&
      !r.stopped &&
      !signal?.aborted &&
      !p.isClosed() &&
      p === r.p &&
      p.viewportSize()?.width === r.width &&
      p.viewportSize()?.height === r.height &&
      ensureHttp(p) === r.origin;
    const capture = async () => {
      if (!valid() || r.frames.length >= cap) return false;
      const image = await maskedShot(p, r.masks);
      if (!valid() || r.bytes + image.length > 8 * 1024 * 1024) return false;
      r.frames.push(image);
      r.bytes += image.length;
      return true;
    };
    const start = r.frames.length;
    if (start >= cap - 1 || !(await capture()))
      throw Error('Cannot record this tab. Action not sent.');
    // No automatic re-execution when a later capture fails. Stop sampling at the bound.
    const stop = new AbortController();
    const sampler = (async () => {
      try {
        for (let n = 0; n < 5 && r.frames.length < cap - 1; n++) {
          await delay(220, undefined, { signal: stop.signal });
          if (!(await capture())) {
            r.stopped = true;
            break;
          }
        }
      } catch {
        if (!stop.signal.aborted) r.stopped = true;
      }
    })();
    let sent = false;
    try {
      signal?.throwIfAborted();
      await run();
      sent = true;
      await delay(420, undefined, { signal });
    } finally {
      stop.abort();
      await sampler;
      const last = await capture().catch(() => false);
      if (!last || !sent) r.stopped = true;
      r.segments.push({ action, start, end: r.frames.length - 1, complete: sent && last });
    }
    return {
      action,
      executed: true,
      recordingId: r.id,
      tabId: r.tabId,
      frames: r.frames.length,
      remaining: cap - r.frames.length,
      partial: r.stopped,
      note: 'Inspect actual results. Never repeat an action to reconstruct a missing frame.',
    };
  }
}
