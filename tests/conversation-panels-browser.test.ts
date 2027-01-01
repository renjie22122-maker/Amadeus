import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { createApp } from '../server/http/app.js';
import { recordedWrite } from '../server/services/file-journal.js';
import type { Run } from '../shared/types.js';

test(
  'live timeline changes keep one schedule panel, recovery card, follow-up and receipt',
  {
    skip: process.env.AMADEUS_TEST_WORKBENCH !== '1',
    timeout: 60000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'amadeus-panels-'));
    const { app, store, config, runtime } = await createApp({
      directory,
      dist: resolve(process.env.AMADEUS_TEST_UI_DIST || 'dist'),
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    t.after(async () => {
      await browser?.close();
      await app.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    const now = Date.now();
    const chat = 'panels',
      run = 'turn';
    const common = {
      createdAt: now,
      updatedAt: now,
      profileId: config.get().defaultProfileId,
      reasoning: 'auto',
    };
    store.put('conversation', {
      ...common,
      id: chat,
      title: 'Panel lifecycle',
      permission: 'auto',
      continuousReview: true,
      projectId: null,
      pinned: false,
      archived: false,
      parentId: null,
      forkEvent: null,
      skillIds: [],
      knowledge: false,
      memory: false,
    });
    store.put('run', {
      ...common,
      id: run,
      conversationId: chat,
      status: 'running',
      depth: 0,
      parentRunId: null,
      error: null,
      checkpoints: [],
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      modelCalls: 1,
      estimatedUsd: 0,
      maxSteps: 10,
    });
    store.event(chat, run, 'user.message', { text: 'Prepare a report' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({
      channel: process.platform === 'win32' ? 'msedge' : undefined,
      headless: true,
    });
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((id) => {
      localStorage.setItem('agentdemo.language', 'zh');
      localStorage.setItem('agentdemo.chat', id);
    }, chat);
    await page.goto('http://127.0.0.1:' + (app.server.address() as { port: number }).port);
    const schedule = page.locator('.conversation-schedules');
    const recovery = page.locator('.recovery-card');
    const deferred = page.locator('.deferred-followup');
    const receipt = page.locator('.run-receipt');
    await expect(schedule).toHaveCount(1);
    await schedule.locator('.chat-schedule-manage').click();
    // Real SSE refreshes the selected conversation while the run is active.
    // Only write synthetic receipts. No tool or model is invoked.
    for (let i = 0; i < 3; i++) {
      const effect = store.beginEffect(run, 'background_command', {});
      const job = {
        id: 'job-' + i,
        runId: run,
        conversationId: chat,
        effectId: effect,
        command: 'fixture',
        status: 'running',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        stdout: '',
        stderr: '',
      };
      store.put('effect-reference', {
        id: effect,
        runId: run,
        protocol: 'command-job',
        jobId: job.id,
      });
      store.put('command-job', job);
      store.event(chat, run, 'run.status', { status: 'running' });
      await expect(recovery).toContainText(job.id);
      store.event(chat, run, 'assistant.message', { text: 'Progress ' + i, final: false });
      await page.getByText('Progress ' + i, { exact: true }).waitFor();
      assert.equal(await schedule.count(), 1, 'a timeline update left a stale schedule panel');
      await expect(recovery.locator(':scope > summary')).toHaveText('后台执行中 1');
      await expect(schedule.locator('.chat-schedule-manage')).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      store.endEffect(effect, 'done');
      const finished = { ...job, status: 'completed', updatedAt: Date.now() };
      store.put('command-job', finished);
      // No further run status or manual refresh should be needed to clear the old waiting card.
      store.event(chat, run, 'command.background', { ...finished, jobId: job.id });
      await expect(recovery).toHaveCount(0);
      assert.equal(await schedule.count(), 1);
    }
    store.event(chat, run, 'file.changes-limited', { note: 'Partial fixture' });
    const diff = page.locator('.diff-group > summary');
    await expect(diff).toContainText('文件改动检查范围有限');
    await expect(diff).not.toContainText('0 个文件');
    store.event(chat, run, 'file.changed', { path: '@0/file.md', after: 'test' });
    await expect(diff).toContainText('1 个文件 · 1 次修改 · 仅部分文件');
    const item = {
      id: 'held',
      conversationId: chat,
      runId: run,
      kind: 'approval',
      status: 'deferred',
      answer: null,
      createdAt: Date.now(),
      payload: { reason: 'Inspect report', command: 'synthetic' },
    };
    store.put('input', item);
    store.event(chat, run, 'input.requested', item);
    const toggle = page.locator('.process-toggle').first();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByText('Progress 0', { exact: true })).toHaveCount(0);
    store.transition(run, 'interrupted');
    await expect(deferred).toHaveCount(1);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(page.getByText('Progress 0', { exact: true })).toBeVisible();
    await toggle.click();
    await expect(page.locator('.input-card.deferred')).toBeVisible();
    await deferred.getByLabel('跳过此项').check();
    // An unresolved effect hides the follow-up while the run receipt remains.
    const effect = store.beginEffect(run, 'fixture', {});
    store.event(chat, run, 'effect.review-deferred', { effectId: effect });
    await expect(recovery).toContainText(effect);
    assert.equal(await deferred.count(), 0, 'stale follow-up kept an obsolete decision active');
    store.endEffect(effect, 'done');
    store.event(chat, run, 'effect.reconciled', { effectId: effect });
    await expect(recovery).toHaveCount(0);
    await expect(deferred).toHaveCount(1);
    await expect(deferred.getByLabel('跳过此项')).not.toBeChecked();
    await expect(receipt).toHaveCount(1);
    await expect(schedule).toHaveCount(1);
    await schedule.locator('.chat-schedule-manage').click();
    await expect(schedule.getByRole('button', { name: '添加定时任务' })).toHaveCount(1);
    assert.equal(store.list('scheduled-work').length, 0);
    // A continuation has a new run ID. The interrupted run should retain its
    // own disclosure and the new one should remain controllable while streaming.
    const resumed = 'resumed-turn';
    store.put('run', {
      ...store.get<Run>('run', run),
      id: resumed,
      recoveredFrom: run,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.event(chat, resumed, 'user.message', { text: 'Continue the report' });
    store.event(chat, resumed, 'model.started', { model: 'fixture' });
    await expect(page.locator('.process-toggle')).toHaveCount(2);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const resumedToggle = page.locator('.process-toggle').last();
    await expect(resumedToggle).toHaveAttribute('aria-expanded', 'true');
    await resumedToggle.click();
    store.event(chat, resumed, 'assistant.message', { text: 'More progress', final: false });
    await expect(resumedToggle).toContainText('2 条记录');
    await expect(page.getByText('More progress', { exact: true })).toHaveCount(0);
    await resumedToggle.click();
    await expect(page.getByText('More progress', { exact: true })).toBeVisible();
    store.event(chat, resumed, 'assistant.message', { text: 'All done', final: true });
    store.transition(resumed, 'completed');
    await expect(resumedToggle).toContainText('此前过程');
    await expect(resumedToggle).toHaveAttribute('aria-expanded', 'true');
    await resumedToggle.click();
    await expect(page.getByText('All done', { exact: true })).toBeVisible();
    await expect(page.getByText('More progress', { exact: true })).toHaveCount(0);
    const ctx = await runtime.context(store.runHeader(resumed));
    await ctx.files.write('report.txt', 'draft\nconstant\nold');
    await recordedWrite(ctx, 'write_file', 'report.txt', 'final\nconstant\nnew');
    await expect(page.locator('.diff-group > summary')).toHaveCount(2);
    await page.locator('.diff-group > summary').last().click();
    const checkpoint = page.locator('.file-checkpoint');
    await checkpoint.getByRole('button', { name: /本轮检查点/ }).click();
    await checkpoint.getByRole('button', { name: '选择片段' }).click();
    await checkpoint.getByRole('checkbox', { name: /第 3 行/ }).check();
    await checkpoint.getByRole('button', { name: /预览撤销/ }).click();
    await expect(checkpoint.locator('.file-diff')).toHaveCount(1);
    assert.equal(await ctx.files.read('report.txt'), 'final\nconstant\nnew');
    await checkpoint.getByRole('button', { name: '确认撤销所选改动' }).click();
    await expect(checkpoint).toContainText('已撤销 1 个文件');
    assert.equal(await ctx.files.read('report.txt'), 'final\nconstant\nold');
    assert.deepEqual(errors, []);
  },
);
