import type { Page } from 'playwright';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const viewport = z.object({
  width: z.number().int().min(280).max(1920),
  height: z.number().int().min(240).max(1440),
});
const selector = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine((value) => !value.includes('>>'));
export const masks = z.array(selector).max(8).default([]);
export const acceptance = z.object({
  sizes: z
    .array(viewport)
    .min(1)
    .max(6)
    .default([
      { width: 360, height: 800 },
      { width: 768, height: 1024 },
      { width: 1440, height: 900 },
    ]),
  checks: z
    .array(
      z.object({
        selector,
        state: z.enum(['visible', 'hidden', 'inViewport']).default('visible'),
      }),
    )
    .max(12)
    .default([]),
  settleMs: z.number().int().min(50).max(1500).default(250),
  maxOverflowPx: z.number().int().min(0).max(200).default(1),
  screenshots: z.boolean().default(false),
  masks,
});
type Inputs = z.infer<typeof acceptance>;
// Do not collect URLs, request bodies, console text, exception messages or stack traces.
function counts() {
  return {
    pageErrors: 0,
    consoleErrors: 0,
    warnings: 0,
    requestFailures: 0,
    http4xx: 0,
    http5xx: 0,
  };
}
const seen = new WeakMap<Page, ReturnType<typeof counts>>();
export function trackDiagnostics(p: Page) {
  if (seen.has(p)) return;
  const state = counts();
  seen.set(p, state);
  p.on('framenavigated', (frame) => {
    if (frame === p.mainFrame()) Object.assign(state, counts());
  });
  p.on('pageerror', () => state.pageErrors++);
  p.on('console', (msg) => {
    if (msg.type() === 'error') state.consoleErrors++;
    else if (msg.type() === 'warning') state.warnings++;
  });
  p.on('requestfailed', () => state.requestFailures++);
  p.on('response', (r) => {
    if (r.status() >= 500) state.http5xx++;
    else if (r.status() >= 400) state.http4xx++;
  });
}
export function diagnostics(p: Page) {
  return { ...(seen.get(p) ?? counts()) };
}
export function ensureHttp(p: Page) {
  const url = new URL(p.url());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || p.isClosed())
    throw Error('An owned HTTP(S) document is required.');
  return url.origin;
}
// Fail closed for common authentication and payment pages even when a mask was requested.
// This is a secondary guard. It cannot identify every custom UI or text drawn on a canvas.
export class CaptureBlocked extends Error {}
export async function checkCapture(p: Page) {
  ensureHttp(p);
  const url = new URL(p.url());
  const sensitivePath =
    /(?:^|\/)(?:login|signin|sign-in|log-in|checkout|payment|oauth2?|sso|passkeys?)(?:\/|$)/i;
  if (
    sensitivePath.test(url.pathname) ||
    sensitivePath.test(url.hash.slice(1)) ||
    (await p
      .locator(
        'css=:is(input[type="password"], [autocomplete~="username" i], [autocomplete~="current-password" i], [autocomplete~="new-password" i], [autocomplete~="one-time-code" i], [autocomplete*="cc-" i], [autocomplete*="webauthn" i], form[action*="login" i], form[action*="signin" i], input[name*="password" i], input[name="otp" i], input[name="cvv" i]):visible',
      )
      .count())
  )
    throw new CaptureBlocked('Sensitive page capture blocked.');
}

// Keep all cards (including data URLs and markup) under the workbench 256 KiB preview cap.
export async function reportImage(image: Buffer, count: number) {
  const max = Math.floor((156 * 1024) / count);
  if (image.length <= max) return image;
  const sharp = (await import('sharp')).default;
  for (const side of [1200, 800, 560, 360, 220, 128]) {
    const copy = await sharp(image, { limitInputPixels: 1920 * 1440 })
      .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 58 })
      .toBuffer();
    if (copy.length <= max) return copy;
  }
  throw Error('Could not fit screenshot into the offline report.');
}
export async function maskedShot(p: Page, extra: string[]) {
  await checkCapture(p);
  const redactions = [
    'input,textarea,select,iframe,frame,object,embed,[contenteditable],[data-private],[data-sensitive],[autocomplete]',
    ...extra,
  ];
  const image = await p.screenshot({
    type: 'jpeg',
    quality: 65,
    fullPage: false,
    scale: 'css',
    caret: 'hide',
    timeout: 3500,
    maskColor: '#222837',
    mask: redactions.map((css) => p.locator('css=' + css)),
  });
  await checkCapture(p);
  return image;
}
async function check(p: Page, { selector, state }: Inputs['checks'][number]) {
  const loc = p.locator('css=' + selector);
  const count = await loc.count();
  if (count > 1) return { state, observed: 'ambiguous', passed: false };
  if (!count) return { state, observed: 'absent', passed: state === 'hidden' };
  if (!(await loc.isVisible())) return { state, observed: 'hidden', passed: state === 'hidden' };
  const viewport = p.viewportSize(),
    b = await loc.boundingBox({ timeout: 500 });
  const within = !!(
    viewport &&
    b &&
    b.x >= -1 &&
    b.y >= -1 &&
    b.x + b.width <= viewport.width + 1 &&
    b.y + b.height <= viewport.height + 1
  );
  return {
    state,
    observed: within ? 'inViewport' : 'visible',
    passed: state === 'visible' || (state === 'inViewport' && within),
  };
}
export async function measure(p: Page) {
  const value = await p.evaluate(() => ({
    client: document.documentElement.clientWidth,
    scroll: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0),
  }));
  const dim = z.number().int().min(0).max(1000000000);
  const { client, scroll } = z.object({ client: dim.positive(), scroll: dim }).parse(value);
  return { client, scroll, overflowPx: Math.max(0, scroll - client) };
}
export async function responsiveCheck(p: Page, tabId: string, args: Inputs, signal?: AbortSignal) {
  const initial = p.viewportSize();
  if (!initial) throw Error('Viewport unavailable.');
  const origin = ensureHttp(p);
  let changed = false;
  const guard = (frame: ReturnType<Page['mainFrame']>) => {
    if (frame === p.mainFrame()) changed = true;
  };
  const verify = () => {
    signal?.throwIfAborted();
    if (changed || ensureHttp(p) !== origin) throw Error('Page changed while testing.');
  };
  const results = [];
  const snapshots: string[] = [];
  const generatedAt = new Date().toISOString();
  const prior = diagnostics(p);
  p.on('framenavigated', guard);
  try {
    for (const size of args.sizes) {
      verify();
      await p.setViewportSize(size);
      await delay(args.settleMs, undefined, { signal });
      verify();
      const layout = await measure(p);
      const assertions = await Promise.all(args.checks.map((item) => check(p, item)));
      const passed = layout.overflowPx <= args.maxOverflowPx && assertions.every((c) => c.passed);
      let sha256: string | undefined;
      if (args.screenshots) {
        verify();
        const image = await reportImage(await maskedShot(p, args.masks), args.sizes.length);
        sha256 = createHash('sha256').update(image).digest('hex');
        snapshots.push(image.toString('base64'));
      }
      verify();
      results.push({ ...size, ...layout, passed, checks: assertions, sha256 });
    }
  } finally {
    p.off('framenavigated', guard);
    if (!p.isClosed()) await p.setViewportSize(initial);
  }
  verify();
  const summary = {
    tabId,
    generatedAt,
    passed: results.every((r) => r.passed),
    maxOverflowPx: args.maxOverflowPx,
    restored: initial,
    prior,
    diagnostics: diagnostics(p),
    results,
    note: 'Layout assertions only. Diagnostics count events since navigation, not pass conditions. Report thumbnails may be downsampled and contain sensitive page text.',
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(summary) }],
    structuredContent: { kind: 'responsive', summary, snapshots },
  };
}
export type LayoutSummary = Awaited<
  ReturnType<typeof responsiveCheck>
>['structuredContent']['summary'];
