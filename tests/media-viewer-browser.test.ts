import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, expect, type Page } from '@playwright/test';
import sharp from 'sharp';
import { createApp } from '../server/http/app.js';
import { deliverFile } from '../server/services/file-delivery.js';

// Record only a synthetic canvas. Exercise a real decoder and the attachment range endpoint.
async function sampleWebm(page: Page) {
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 288;
    const ctx = canvas.getContext('2d')!;
    const stream = canvas.captureStream(12);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const data = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (event) => resolve(event.data);
      recorder.onerror = () => reject(new Error('Could not record the test clip'));
    });
    recorder.start();
    for (let i = 0; i < 24; i++) {
      ctx.fillStyle = i % 2 ? '#345678' : '#456789';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    recorder.stop();
    stream.getTracks().forEach((track) => track.stop());
    return Array.from(new Uint8Array(await (await data).arrayBuffer()));
  });
  return Buffer.from(bytes);
}

test(
  'attachments, Markdown images and workbench media open in-app at native size and full screen',
  { skip: process.env.AMADEUS_TEST_WORKBENCH !== '1', timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'amadeus-viewer-'));
    const { app, store, config } = await createApp({
      directory,
      dist: resolve(process.env.AMADEUS_TEST_UI_DIST || 'dist'),
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    t.after(async () => {
      await browser?.close();
      await app.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    browser = await chromium.launch({
      channel: process.platform === 'win32' ? 'msedge' : undefined,
      headless: true,
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const chat = 'viewer';
    store.put('conversation', {
      id: chat,
      title: 'Viewer test',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      profileId: config.get().defaultProfileId,
      reasoning: 'auto',
      permission: 'ask',
      projectId: null,
      pinned: false,
      archived: false,
      parentId: null,
      forkEvent: null,
      skillIds: [],
      knowledge: false,
      memory: false,
    });
    const image = await sharp({
      create: { width: 2400, height: 1350, channels: 3, background: '#345678' },
    })
      .png()
      .toBuffer();
    const still = await deliverFile(store, chat, null, 'still.png', [image]);
    const clip = await deliverFile(store, chat, null, 'clip.webm', [await sampleWebm(page)]);
    const job = {
      id: 'movie',
      conversationId: chat,
      kind: 'video',
      model: 'fixture',
      status: 'completed',
      outputs: [{ id: '0', name: clip.name, mime: clip.mime }],
    };
    store.put('media-job', job);
    store.put('media-file', {
      ...job.outputs[0],
      id: 'movie:0',
      conversationId: chat,
      path: store.get<{ path: string }>('attachment', clip.id).path,
    });
    store.event(chat, null, 'media.updated', { job });
    store.event(chat, null, 'assistant.message', {
      text:
        '![Frame](' +
        still.downloadUrl +
        '?preview=1)\n\n[Still](' +
        still.downloadUrl +
        ') · [Movie](/api/conversations/viewer/media/movie/files/0)',
      final: true,
    });
    await page.addInitScript((id) => {
      localStorage.setItem('agentdemo.language', 'en');
      localStorage.setItem('agentdemo.chat', id);
    }, chat);
    await page.goto(await app.listen({ host: '127.0.0.1', port: 0 }));

    const viewer = page.locator('dialog[open] .media-viewer');
    const action = (name: string) => viewer.getByRole('button', { name, exact: true }).click();
    const fullscreen = () => page.evaluate(() => !!document.fullscreenElement);
    const photo = viewer.locator('img');
    await page.locator('.local-media-attachment img').click();
    await expect(photo).toHaveJSProperty('naturalWidth', 2400);
    await expect.poll(() => photo.evaluate((img) => img.clientWidth)).toBeLessThanOrEqual(1280);
    await action('Actual size');
    await expect(photo).toHaveJSProperty('clientWidth', 2400);
    await expect(photo).toHaveJSProperty('clientHeight', 1350);
    const stage = viewer.locator('.media-stage');
    const left = await stage.evaluate((el) => el.scrollLeft);
    await page.mouse.move(640, 400);
    await page.mouse.down();
    await page.mouse.move(760, 420, { steps: 4 });
    await page.mouse.up();
    await expect(photo).toHaveJSProperty('clientWidth', 2400);
    assert.ok((await stage.evaluate((el) => el.scrollLeft)) < left);
    await action('Zoom in');
    await expect(photo).toHaveJSProperty('clientWidth', 3000);
    await action('Fit to window');
    await expect.poll(() => photo.evaluate((img) => img.clientWidth)).toBeLessThanOrEqual(1280);
    await action('Full screen');
    await expect.poll(fullscreen).toBe(true);
    await action('Exit full screen');
    await expect.poll(fullscreen).toBe(false);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    const inline = page.locator('.local-media-attachment video');
    const expand = page.locator('.local-media-attachment .media-expand');
    const video = viewer.locator('video');
    await expand.click();
    await expect(video).toHaveJSProperty('paused', false);
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeGreaterThan(0);
    await expect(inline).toHaveJSProperty('paused', true);
    await action('Actual size');
    await expect(video).toHaveJSProperty('clientWidth', 512);
    await action('Full screen');
    await expect.poll(fullscreen).toBe(true);
    await action('Close viewer');
    await expect.poll(fullscreen).toBe(false);
    await expect(viewer).toHaveCount(0);
    await expect(inline).toHaveJSProperty('paused', true);

    // Pausing before expansion must keep the chosen frame without starting a second player.
    const position = await inline.evaluate(async (v: HTMLVideoElement) => {
      await v.play();
      await new Promise((resolve) => v.addEventListener('timeupdate', resolve, { once: true }));
      v.pause();
      return v.currentTime;
    });
    assert.ok(position > 0);
    await expand.click();
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
      .toBeCloseTo(position, 1);
    await expect(video).toHaveJSProperty('paused', true);
    await action('Close viewer');

    await page.locator('.media-output .media-expand').click();
    await expect(video).toHaveJSProperty('videoWidth', 512);
    await action('Close viewer');
    await page.getByRole('link', { name: 'Movie', exact: true }).click();
    await expect(video).toHaveJSProperty('videoWidth', 512);
    await action('Close viewer');
    await page.getByRole('link', { name: 'Still', exact: true }).click();
    await expect(photo).toHaveJSProperty('naturalWidth', 2400);
    await action('Close viewer');

    await page.getByRole('button', { name: '打开 / Open · still.png', exact: true }).click();
    await page.locator('.workbench-image').click();
    await expect(photo).toHaveJSProperty('naturalWidth', 2400);
    await action('Close viewer');
    await page.getByRole('button', { name: 'Close panel', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.markdown img[alt="Frame"]').click();
    await expect(photo).toHaveJSProperty('naturalWidth', 2400);
    await expect.poll(() => photo.evaluate((img) => img.clientWidth)).toBeLessThanOrEqual(390);
    await page.evaluate(() => {
      HTMLElement.prototype.requestFullscreen = () => Promise.reject(new Error('Unavailable'));
    });
    await action('Full screen');
    await expect(viewer.getByRole('status')).toContainText('app window');
    await action('Close viewer');
    await expect(viewer).toHaveCount(0);
    assert.equal(page.context().pages().length, 1);
    assert.deepEqual(errors, []);
  },
);
