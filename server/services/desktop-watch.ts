import sharp from 'sharp';
import { normalizedImageBounds } from './images.js';

type Rect = { x: number; y: number; width: number; height: number };
type Frame = Rect & {
  windowId: string;
  processId: number;
  image: string;
  capture: string;
};
type Watch = {
  windowId: string;
  captureBackend: 'wgc' | 'print-window';
  region?: Rect;
  scale: number;
  timeoutMs: number;
  maxFrames: number;
  intervalMs: number;
  until: 'change' | 'stable' | 'change_then_stable';
};

export function captureRegion(frame: Rect, region: Rect | undefined, scale: number) {
  const crop = region ?? { x: 0, y: 0, width: frame.width, height: frame.height };
  const width = Math.round(crop.width * scale);
  const height = Math.round(crop.height * scale);
  if (
    crop.x + crop.width > frame.width ||
    crop.y + crop.height > frame.height ||
    width * height > 16_000_000
  )
    throw Error('DESKTOP_REGION: crop exceeds capture or output exceeds 16 million pixels.');
  // All MCP images pass through normalizeImage before reaching the model.
  // Store click/guide coordinates in that same final pixel space.
  const output = normalizedImageBounds(width, height);
  return { crop, width: output.width, height: output.height };
}

// Compare only the requested crop. Keep a small RGB thumbnail in memory and
// return one full frame. Color changes of equal luminance must be visible.
async function sample(frame: Frame, crop: Rect) {
  const image = sharp(Buffer.from(frame.image, 'base64'), { limitInputPixels: 16_000_000 });
  const meta = await image.metadata();
  if (meta.format !== 'png' || meta.width !== frame.width || meta.height !== frame.height)
    throw Error('CAPTURE_CHANGED: image and window dimensions disagree.');
  return image
    .extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height })
    .resize(Math.min(256, crop.width), Math.min(160, crop.height), { fit: 'fill' })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
}

type Sample = Awaited<ReturnType<typeof sample>>;
function difference(previous: Sample, current: Sample) {
  const { width, height } = current.info;
  let left = width,
    top = height,
    right = -1,
    bottom = -1,
    count = 0;
  for (let i = 0; i < width * height; i++) {
    const j = i * 3;
    if (
      Math.abs(current.data[j] - previous.data[j]) < 16 &&
      Math.abs(current.data[j + 1] - previous.data[j + 1]) < 16 &&
      Math.abs(current.data[j + 2] - previous.data[j + 2]) < 16
    )
      continue;
    const x = i % width,
      y = Math.floor(i / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
    count++;
  }
  if (!count) return;
  return {
    left: left / width,
    top: top / height,
    right: (right + 1) / width,
    bottom: (bottom + 1) / height,
    percent: (count * 100) / (width * height),
  };
}

// The first invocation may be waiting for a shared native helper build.
// Let that build finish, but don't start a capture after the watch has ended.
async function withinWatch<T>(pending: Promise<T>, stop: AbortSignal) {
  let onAbort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(stop.reason);
    stop.addEventListener('abort', onAbort, { once: true });
    if (stop.aborted) onAbort();
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    stop.removeEventListener('abort', onAbort!);
  }
}

// The polling loop can issue only target-window screenshots. A change of
// identity, geometry or capture backend invalidates even the previous frame.
export async function watchWindow(
  options: Watch,
  capture: (request: Record<string, unknown>, signal: AbortSignal) => Promise<Frame>,
  now: () => number,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
  expectedProcessId?: number,
) {
  const { windowId, captureBackend, until, timeoutMs, intervalMs, maxFrames } = options;
  const start = now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let last: Frame | undefined, previous: Sample | undefined;
  let frames = 0,
    quiet = 0,
    peak = 0,
    left = 1,
    top = 1,
    right = 0,
    bottom = 0;
  let width = 0,
    height = 0;
  const elapsed = () => Math.max(0, now() - start);
  const finish = (
    status: 'timeout' | 'frame_limit' | 'changed' | 'stable' | 'observation_failed',
    code?: string,
  ) => {
    const x = Math.floor(left * width),
      y = Math.floor(top * height);
    return {
      frame: status === 'observation_failed' ? undefined : last,
      visual: {
        status,
        until,
        frames,
        elapsedMs: elapsed(),
        changed: peak > 0,
        stable: quiet >= 2,
        changedPercent: Number(peak.toFixed(3)),
        changedRegion:
          peak > 0 && status !== 'observation_failed'
            ? { x, y, width: Math.ceil(right * width) - x, height: Math.ceil(bottom * height) - y }
            : undefined,
        code,
      },
    };
  };
  try {
    while (frames < maxFrames) {
      signal?.throwIfAborted();
      if (deadline.aborted || elapsed() >= timeoutMs) return finish('timeout');
      const frame = await withinWatch(
        capture({ action: 'screenshot', windowId, captureBackend, expectedProcessId }, stop),
        stop,
      );
      signal?.throwIfAborted();
      if (
        frame.windowId !== windowId ||
        !Number.isSafeInteger(frame.processId) ||
        frame.processId <= 0 ||
        (expectedProcessId !== undefined && expectedProcessId !== frame.processId) ||
        frame.capture !==
          (captureBackend === 'wgc' ? 'windows-graphics-capture' : 'window-print') ||
        ![frame.x, frame.y, frame.width, frame.height].every(Number.isSafeInteger) ||
        frame.width <= 0 ||
        frame.height <= 0 ||
        frame.width * frame.height > 16_000_000 ||
        (last &&
          (last.x !== frame.x ||
            last.y !== frame.y ||
            last.width !== frame.width ||
            last.height !== frame.height))
      )
        return finish('observation_failed', 'CAPTURE_CHANGED');
      expectedProcessId = frame.processId;
      const area = captureRegion(frame, options.region, options.scale);
      width = area.width;
      height = area.height;
      const current = await sample(frame, area.crop);
      signal?.throwIfAborted();
      last = frame;
      frames++;
      const diff = previous && difference(previous, current);
      if (diff) {
        left = Math.min(left, diff.left);
        top = Math.min(top, diff.top);
        right = Math.max(right, diff.right);
        bottom = Math.max(bottom, diff.bottom);
        peak = Math.max(peak, diff.percent);
        quiet = 0;
      } else if (previous) quiet++;
      previous = current;
      if (deadline.aborted || elapsed() >= timeoutMs) return finish('timeout');
      if (until === 'change' && diff) return finish('changed');
      if (quiet >= 2 && (until === 'stable' || (until === 'change_then_stable' && peak > 0)))
        return finish('stable');
      if (frames < maxFrames)
        await sleep(Math.min(intervalMs, Math.max(0, timeoutMs - elapsed())), stop);
    }
    return finish('frame_limit');
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) return finish('timeout');
    const code =
      error instanceof Error
        ? /^(CAPTURE_[A-Z_]+|DESKTOP_REGION):/.exec(error.message)?.[1]
        : undefined;
    return finish('observation_failed', code ?? 'CAPTURE_FAILED');
  }
}
