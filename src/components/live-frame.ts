export type LiveFrame = { signature: Uint8ClampedArray; jpeg: () => string };
export function changedFrame(prev: Uint8ClampedArray | undefined, next: Uint8ClampedArray) {
  if (!prev || prev.length !== next.length) return true;
  let changed = 0;
  for (let i = 0; i < prev.length; i += 4) {
    if (
      Math.max(
        Math.abs(prev[i] - next[i]),
        Math.abs(prev[i + 1] - next[i + 1]),
        Math.abs(prev[i + 2] - next[i + 2]),
      ) >= 20
    )
      changed++;
  }
  return changed >= Math.max(2, (prev.length / 4) * 0.016);
}
export function sampleWindow(
  source: HTMLVideoElement | HTMLImageElement | null,
): LiveFrame | undefined {
  if (!source || document.hidden) return;
  const video = source instanceof HTMLVideoElement;
  if (video ? source.readyState < 2 || source.paused : !source.complete) return;
  const w = video ? source.videoWidth : source.naturalWidth;
  const h = video ? source.videoHeight : source.naturalHeight;
  if (!w || !h) return;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  canvas.width = 40;
  canvas.height = 24;
  ctx.drawImage(source, 0, 0, 40, 24);
  const signature = ctx.getImageData(0, 0, 40, 24).data;
  return {
    signature,
    jpeg() {
      const factor = Math.min(1, 1152 / Math.max(w, h));
      canvas.width = Math.max(1, Math.round(w * factor));
      canvas.height = Math.max(1, Math.round(h * factor));
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.78);
    },
  };
}
