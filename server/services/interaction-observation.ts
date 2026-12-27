// Project only bounded visual metadata from the built-in adapter. Window titles,
// text fields, UIA trees, screenshots and arguments never enter marker events.
export function observationMetadata(result: any) {
  if (result?.isError) return;
  const raw = result?.content?.find((b: any) => b?.type === 'text')?.text;
  if (typeof raw !== 'string' || raw.length > 2_000_000) return;
  try {
    const v = JSON.parse(raw);
    if (
      !/^[a-f0-9-]{36}$/i.test(v?.screenshotId) ||
      !Number.isInteger(v.width) ||
      !Number.isInteger(v.height) ||
      v.width < 1 ||
      v.width > 32000 ||
      v.height < 1 ||
      v.height > 32000
    )
      return;
    const { width, height, screenshotId } = v;
    const inside = (x: number, y: number) =>
      Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height;
    const p = v.point;
    if (v.action === 'point' && v.inputDispatched === false && inside(p?.x, p?.y))
      return { screenshotId, width, height, point: { x: p.x, y: p.y } };
    const w = v.visual;
    if (
      !w ||
      !['stable', 'changed', 'timeout', 'frame_limit', 'observation_failed'].includes(w.status) ||
      !Number.isInteger(w.frames) ||
      w.frames < 1 ||
      w.frames > 12
    )
      return { screenshotId, width, height };
    const r = w.changedRegion;
    const region =
      inside(r?.x, r?.y) &&
      Number.isInteger(r.width) &&
      Number.isInteger(r.height) &&
      r.width > 0 &&
      r.height > 0 &&
      r.x + r.width <= width &&
      r.y + r.height <= height
        ? { x: r.x, y: r.y, width: r.width, height: r.height }
        : undefined;
    return {
      screenshotId,
      width,
      height,
      visual: {
        status: w.status as string,
        frames: w.frames as number,
        changed: w.changed === true,
        region,
      },
    };
  } catch {
    return;
  }
}
