import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { composerFixture } from './composer-fixture.js';

test('answering and stopping keep the composer stable across desktop, side panels and phones', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, errors } = fixture;
  await page.locator('#root').evaluate((el) => {
    el.setAttribute('class', 'app');
    el.style.flexDirection = 'column';
    el.style.justifyContent = 'end';
  });
  const longName = 'Research model with an unusually long name for a wide context window';
  for (const [width, panel, font, desktop, language, member] of [
    [1318, 1080, 16, true, 'zh', false],
    [1318, 1080, 16, true, 'en', true],
    [1280, 740, 18, true, 'zh', false],
    [1280, 610, 16, true, 'en', true],
    [1280, 460, 16, true, 'zh', true],
    [810, 810, 16, false, 'en', false],
    [375, 375, 16, false, 'zh', false],
    [320, 320, 18, false, 'en', true],
  ] as const) {
    const key = JSON.stringify({ width, panel, font, desktop, language, member });
    await page.setViewportSize({ width, height: 860 });
    await page.evaluate(
      ({ font, panel, desktop }) => {
        document.documentElement.toggleAttribute('data-desktop', desktop);
        document.documentElement.style.fontSize = font + 'px';
        document.getElementById('root')!.style.width = panel + 'px';
      },
      { font, panel, desktop },
    );
    const frame = async (running: boolean) => {
      await page.evaluate((layout) => (window as any).renderComposer(layout), {
        running,
        language,
        member,
        name: font === 16 && language === 'zh' ? 'DeepSeek V4.1 Flash' : longName,
      });
      await expect(page.locator('.stop-button')).toHaveCount(running ? 1 : 0);
      await expect(page.locator('.stop-member')).toHaveCount(running && member ? 1 : 0);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      return page.locator('.composer').evaluate((box) => {
        const rect = box.getBoundingClientRect();
        const buttons = Array.from(box.querySelectorAll('.composer-controls button'), (button) =>
          button.getBoundingClientRect(),
        );
        const send = box.querySelector('.send-button')!.getBoundingClientRect();
        const more = box
          .querySelector('[aria-controls="composer-options"]')!
          .getBoundingClientRect();
        return {
          height: rect.height,
          top: rect.top,
          send: send.x,
          moreX: more.x,
          moreY: more.y,
          overlap: buttons.some((a, i) =>
            buttons
              .slice(i + 1)
              .some(
                (b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
              ),
          ),
          contained: buttons.every(
            (b) =>
              b.width > 0 &&
              b.left >= rect.left &&
              b.right <= rect.right &&
              b.top >= rect.top &&
              b.bottom <= rect.bottom,
          ),
          rows: new Set(buttons.map((b) => Math.round((b.top + b.bottom) / 8))).size,
        };
      });
    };
    const before = await frame(false);
    const active = await frame(true);
    const after = await frame(false);
    assert.deepEqual(active, before, key);
    assert.deepEqual(after, before, key);
    assert.equal(active.contained, true, key);
    assert.equal(active.overlap, false, key);
    assert.ok(active.rows <= (panel >= 720 ? 1 : 2), key);
    if (width === 375 || (width === 1318 && !member)) {
      const more = page.locator('[aria-controls="composer-options"]');
      await more.click();
      await expect(page.locator('#composer-options')).toBeVisible();
      const expanded = await frame(false);
      assert.deepEqual(await frame(true), expanded, key);
      assert.deepEqual(await frame(false), expanded, key);
      await more.click();
    }
  }
  assert.deepEqual(errors, []);
});
