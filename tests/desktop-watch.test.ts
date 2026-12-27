import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { normalizeImage } from '../server/services/images.js';
import { createDesktopSession } from '../server/services/desktop-session.js';

// Synthetic pixels only. No native helpers, real windows or platform calls.
const frame = async (left?: number) => {
  const base = sharp({ create: { width: 64, height: 40, channels: 3, background: '#000000' } });
  if (left !== undefined)
    base.composite([
      {
        input: { create: { width: 8, height: 8, channels: 3, background: '#ff0000' } },
        left,
        top: 10,
      },
    ]);
  return {
    windowId: '7',
    processId: 23,
    capture: 'windows-graphics-capture',
    x: -50,
    y: 100,
    width: 64,
    height: 40,
    image: (await base.png().toBuffer()).toString('base64'),
  };
};
function fixture(frames: any[]) {
  const calls: any[] = [];
  let time = 0,
    i = 0;
  const run = createDesktopSession(
    async (a) => {
      calls.push(a);
      if (a.action === 'point') return { geometryMatched: true };
      if (a.action === 'inspect') return { controls: [{ name: 'Done' }] };
      if (a.action !== 'screenshot') return { inputDispatched: true, processId: 23 };
      const next = frames[Math.min(i++, frames.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
    () => time,
    async (ms) => {
      time += ms;
    },
  );
  return {
    run,
    calls,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
const watch = { action: 'watch', windowId: '7', intervalMs: 200 };
test('window watch reports a bounded difference in output pixels and a reusable last frame', async () => {
  const { run, calls } = fixture([await frame(), await frame(20)]);
  const result = await run({
    ...watch,
    until: 'change_then_stable',
    region: { x: 12, y: 2, width: 32, height: 24 },
    scale: 2,
  });
  assert.equal(result.visual.status, 'stable');
  assert.equal(result.visual.frames, 4);
  assert.equal(result.visual.elapsedMs, 600);
  assert.equal(result.visual.changed, true);
  assert.equal(result.visual.changedPercent, 8.333);
  assert.deepEqual(result.visual.changedRegion, { x: 16, y: 16, width: 16, height: 16 });
  assert.equal(result.inputDispatched, false);
  assert.equal(result.applicationEffectVerified, false);
  assert.deepEqual(
    calls.map((x) => x.expectedProcessId),
    [undefined, 23, 23, 23],
  );
  assert.ok(calls.every((x) => x.action === 'screenshot' && x.windowId === '7'));
  const last = await sharp(Buffer.from(result.image, 'base64')).metadata();
  assert.equal(last.width, 64);
  assert.equal(last.height, 48);
  const point = { action: 'point', windowId: '7', screenshotId: result.screenshotId, x: 20, y: 20 };
  const marker = await run(point);
  assert.deepEqual(marker.point, { x: 20, y: 20, screenX: -28, screenY: 112 });
  assert.equal(marker.inputDispatched, false);
  assert.equal(marker.image, undefined);
  assert.equal(calls.at(-1).action, 'point');
  assert.equal(calls.at(-1).expectedCapture.processId, 23);
  await run({ ...point, action: 'click_image' });
  assert.equal(calls.at(-1).action, 'click');
  assert.equal(calls.at(-1).x, marker.point.screenX);
  await assert.rejects(run(point), /STALE/);
});
test('visual monitoring is explicit, scoped, bounded, and skips changes outside the crop', async () => {
  const { run, calls } = fixture([await frame(), await frame(48)]);
  for (const params of [
    { windowId: undefined },
    { maxFrames: 13 },
    { intervalMs: 100 },
    { maxFrames: 2 },
    { timeoutMs: 150 },
    { visualAfter: true },
    { condition: { name: 'Cancel' } },
  ])
    await assert.rejects(run({ ...watch, ...params }));
  assert.equal(calls.length, 0);
  const v = await run({
    ...watch,
    maxFrames: 4,
    until: 'change',
    region: { x: 0, y: 0, width: 32, height: 40 },
  });
  assert.equal(v.visual.status, 'frame_limit');
  assert.equal(v.visual.frames, 4);
  assert.equal(v.visual.changed, false);
  assert.equal(v.visual.changedRegion, undefined);
  const timeout = await run({ ...watch, until: 'change', timeoutMs: 500 });
  assert.equal(timeout.visual.status, 'timeout');
  assert.equal(timeout.visual.frames, 3);
  assert.equal(timeout.visual.elapsedMs, 500);
  assert.ok(timeout.screenshotId);
  assert.equal(calls.length, 7);
});
test('visual feedback runs after a single input and leaves control verification separate', async () => {
  const { run, calls } = fixture([await frame(), await frame(10)]);
  const result = await run({
    ...watch,
    action: 'key',
    key: 'TAB',
    visualAfter: true,
    until: 'change',
    condition: { name: 'Done' },
  });
  assert.equal(result.inputDispatched, true);
  assert.equal(result.applicationEffectVerified, false);
  assert.equal(result.verification.status, 'matched');
  assert.equal(result.visual.status, 'changed');
  assert.deepEqual(
    calls.map((x) => x.action),
    ['key', 'inspect', 'screenshot', 'screenshot'],
  );
  assert.equal(calls[2].expectedProcessId, 23);
});
test('lost target, failed capture and process changes cannot certify an effect or expose stale frames', async () => {
  const initial = await frame();
  for (const next of [
    { ...initial, windowId: '8' },
    { ...initial, processId: 24 },
    { ...initial, x: 10 },
    { ...initial, capture: 'visible-screen' },
    new Error('private context'),
  ]) {
    const { run, calls } = fixture([initial, next]);
    const result = await run({ ...watch, action: 'click', x: 4, y: 102, visualAfter: true });
    assert.equal(result.inputDispatched, true);
    assert.equal(result.visual.status, 'observation_failed');
    assert.equal(result.image, undefined);
    assert.equal(result.screenshotId, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private context/);
    assert.deepEqual(
      calls.map((x) => x.action),
      ['click', 'screenshot', 'screenshot'],
    );
  }
});
test('point rejects expired, stale, unbound or out-of-bounds images before any input', async () => {
  const image = await frame();
  const { run, calls, advance } = fixture([image]);
  const shot = await run({ action: 'screenshot', windowId: '7' });
  const point = { action: 'point', screenshotId: shot.screenshotId, x: 0, y: 0, windowId: '7' };
  for (const invalid of [
    { windowId: '8' },
    { x: 64 },
    { y: -1 },
    { visualAfter: true },
    { observeAfter: true },
  ]) {
    await assert.rejects(run({ ...point, ...invalid }));
  }
  await assert.rejects(fixture([image]).run(point), /STALE/);
  advance(60000);
  await assert.rejects(run(point), /STALE/);
  assert.equal(calls.length, 1);
  const moved = createDesktopSession(async (a) => {
    if (a.action === 'screenshot') return image;
    assert.equal(a.action, 'point');
    throw Error('DESKTOP_STALE: moved');
  });
  const other = await moved({ action: 'screenshot', windowId: '7' });
  await assert.rejects(moved({ ...point, screenshotId: other.screenshotId }), /moved/);
});
test('cancelling a watch stops sampling and dispatches no subsequent input', async () => {
  const signal = new AbortController();
  let calls = 0;
  const image = await frame();
  const run = createDesktopSession(
    async () => {
      calls++;
      return image;
    },
    Date.now,
    async () => {
      signal.abort();
    },
  );
  await assert.rejects(run(watch, signal.signal), /abort/i);
  await assert.rejects(run({ ...watch, action: 'click', x: 4, y: 1 }, signal.signal), /abort/i);
  assert.equal(calls, 1);
});

test('large screenshots, guide markers and clicks use final model pixel coordinates', async () => {
  const wide = {
    ...(await frame()),
    width: 1920,
    height: 1080,
    image: (
      await sharp({ create: { width: 1920, height: 1080, channels: 3, background: '#312f2f' } })
        .png()
        .toBuffer()
    ).toString('base64'),
  };
  const { run, calls } = fixture([wide]);
  const shot = await run({ action: 'screenshot', windowId: '7' });
  const normalized = await normalizeImage(Buffer.from(shot.image, 'base64'));
  assert.equal(normalized.metadata.resized, false);
  assert.deepEqual(
    [normalized.metadata.width, normalized.metadata.height],
    [shot.width, shot.height],
  );
  assert.ok(shot.width < wide.width);
  const point = {
    windowId: '7',
    screenshotId: shot.screenshotId,
    x: Math.floor(shot.width / 2),
    y: Math.floor(shot.height / 2),
  };
  const { point: marker } = await run({ ...point, action: 'point' });
  assert.deepEqual([marker.screenX, marker.screenY], [910, 640]);
  await run({ ...point, action: 'click_image' });
  assert.deepEqual([calls.at(-1).x, calls.at(-1).y], [910, 640]);
  assert.equal(calls.at(-1).expectedCapture.width, 1920);
});

test('cancellation interrupts a pending helper without waiting for a frame', async () => {
  const controller = new AbortController();
  const run = createDesktopSession(async () => new Promise(() => {}));
  const pending = run(watch, controller.signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, /abort/i);
});

test('foreground guides map both image corners and own a private, session-local dismissal', async () => {
  const image = await frame(),
    calls: any[] = [];
  let closed = 0;
  const run = createDesktopSession(
    async (a) => {
      calls.push(a);
      if (a.action === 'screenshot') return image;
      assert.equal(a.action, 'point');
      return { geometryMatched: true, overlayShown: true, dismiss: async () => Boolean(++closed) };
    },
    () => 1200,
  );
  const shot = await run({
    action: 'screenshot',
    windowId: '7',
    region: { x: 12, y: 2, width: 32, height: 24 },
    scale: 2,
  });
  const point = {
    action: 'point',
    windowId: '7',
    screenshotId: shot.screenshotId,
    x: 20,
    y: 20,
    overlay: true,
    label: '提示',
    toX: 50,
    toY: 41,
  };
  for (const invalid of [
    { windowId: '8' },
    { toX: 64 },
    { toY: 48 },
    { toY: undefined },
    { toX: 21 },
    { label: 'A\u202eB' },
    { label: 'x'.repeat(49) },
    { overlay: false },
    { clear: true },
    { action: 'click_image' },
  ])
    await assert.rejects(run({ ...point, ...invalid }));
  assert.equal(calls.length, 1);
  const result = await run(point);
  assert.equal(result.overlayShown, true);
  assert.equal(result.inputDispatched, false);
  assert.equal(result.dismiss, undefined);
  assert.equal(result.label, undefined);
  assert.deepEqual(calls[1], {
    action: 'point',
    windowId: '7',
    overlay: true,
    label: '提示',
    x: -28,
    y: 112,
    toX: -13,
    toY: 122,
    expectedCapture: {
      x: -50,
      y: 100,
      width: 64,
      height: 40,
      backend: 'windows-graphics-capture',
      processId: 23,
    },
    expiresAt: 61200,
  });
  const clear = { action: 'point', windowId: '7', clear: true };
  assert.equal((await fixture([image]).run(clear)).cleared, false);
  assert.equal((await run({ ...clear, windowId: '8' })).cleared, false);
  assert.equal(closed, 0);
  await run(point);
  assert.equal(closed, 1);
  assert.equal((await run(clear)).cleared, true);
  assert.equal(closed, 2);
  assert.equal((await run(clear)).cleared, false);
});

test('guidance fails closed on stale or covered target, late confirmation, or cancellation', async () => {
  const image = await frame();
  for (const kind of ['covered', 'stale', 'cancelled', 'unconfirmed']) {
    let time = 0,
      closed = false;
    const controller = new AbortController();
    const run = createDesktopSession(
      async (a) => {
        if (a.action === 'screenshot') return image;
        if (kind === 'covered') throw Error('DESKTOP_POINT: covered');
        if (kind === 'stale') time = 60000;
        if (kind === 'cancelled') controller.abort();
        return {
          geometryMatched: true,
          overlayShown: kind !== 'unconfirmed',
          dismiss: async () => (closed = true),
        };
      },
      () => time,
    );
    const shot = await run({ action: 'screenshot', windowId: '7' });
    await assert.rejects(
      run(
        {
          action: 'point',
          windowId: '7',
          screenshotId: shot.screenshotId,
          x: 4,
          y: 6,
          overlay: true,
        },
        controller.signal,
      ),
      /covered|STALE|abort/i,
    );
    assert.equal(closed, kind !== 'covered');
  }
});

test('a pointer takeover pauses inputs, discards stale controls and requires a fresh observation', async () => {
  const image = await frame(),
    calls: any[] = [];
  const run = createDesktopSession(async (a) => {
    calls.push(a);
    if (a.action === 'screenshot') return image;
    if (a.action === 'inspect') return { controls: [] };
    if (a.expectedPointer) throw Error('DESKTOP_POINTER_CHANGED: user moved');
    return { inputDispatched: true, inputPointer: { x: -12, y: 5 } };
  });
  const input = { action: 'key', windowId: '7', key: 'TAB' };
  assert.deepEqual(await run(input), { inputDispatched: true });
  await assert.rejects(run(input), /DESKTOP_POINTER_CHANGED/);
  assert.deepEqual(calls[1].expectedPointer, { x: -12, y: 5 });
  await assert.rejects(run(input), /DESKTOP_POINTER_CHANGED/);
  assert.equal(calls.length, 2);
  await run({ action: 'inspect', windowId: '7' });
  await run(input);
  assert.equal(calls.at(-1).expectedPointer, undefined);
  await run({ action: 'screenshot', windowId: '7' });
  await run(input);
  assert.equal(calls.at(-1).expectedPointer, undefined);
});
