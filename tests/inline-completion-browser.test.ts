import test from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { composerFixture } from './composer-fixture.js';
import { completionSuffix, promptSuffix } from '../src/components/InlineEditor';

test('suffix-only and echoed prompts preserve whitespace and the local prefix', () => {
  assert.equal(completionSuffix('请继续', '请继续工作'), '工作');
  assert.equal(completionSuffix('a'.repeat(2500), 'a'.repeat(2000) + ' suffix'), ' suffix');
  assert.equal(completionSuffix('hello', ' world'), ' world');
  assert.equal(completionSuffix('draft', 'draft'), '');
  assert.equal(completionSuffix('', null), '');
  assert.equal(promptSuffix('hello', 'hello world'), ' world');
  assert.equal(promptSuffix('整理报告', '整理报告整理报告'), '');
  assert.equal(promptSuffix('先整理', '分成两段\n然后解释'), '');
  assert.equal(promptSuffix('', '/run'), '');
  assert.equal(promptSuffix('', 'n'.repeat(81)), '');
  assert.equal(promptSuffix('续写', 'a'.repeat(37)), '');
  assert.equal(promptSuffix('续写', '📝'.repeat(36)), '📝'.repeat(36));
});

test('inline predictions stay out of draft, submission and slash commands, including on touch and Dot', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, input, requests, prompts, errors } = fixture;
  const ghost = page.locator('.inline-suffix');
  await expect(ghost).toBeVisible();
  await expect(input).not.toBeFocused();
  const destination = { model: 'Mock', baseUrl: 'https://model.invalid', transport: 'openai-chat' };
  assert.deepEqual(prompts, [
    { draft: '', mode: 'followup', sourceRunId: 'run', sourceEventId: 1, destination },
  ]);
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: 'send', exact: true })).toBeDisabled();
  await expect(ghost).toHaveCSS('opacity', '0.55');
  await input.fill('请继续');
  await expect(ghost).toHaveCount(0);
  await page.waitForTimeout(1300);
  assert.deepEqual(requests, ['']);
  await input.press('Enter');
  assert.deepEqual(await page.evaluate('window.sent'), ['请继续']);
  await input.fill('');
  await page.waitForTimeout(1300);
  await expect(ghost).toHaveCount(0);
  const more = page.locator('[aria-controls="composer-options"]');
  await more.click();
  const complete = page.getByRole('button', { name: '打字时续写' });
  await expect(complete).toHaveAccessibleDescription(/当前模型.*未提交的草稿.*费用/);
  await expect(page.locator('#composer-suggestion-help')).toBeVisible();
  await expect(complete).toHaveAttribute('aria-pressed', 'false');
  await complete.click();
  await expect(complete).toHaveAttribute('aria-pressed', 'true');
  await more.click();
  await input.fill('整理报告');
  await expect(ghost).toBeVisible();
  assert.deepEqual(prompts[1], {
    draft: '整理报告',
    mode: 'completion',
    sourceRunId: 'run',
    sourceEventId: 1,
    destination,
  });
  await input.blur();
  await expect(ghost).toBeHidden();
  await input.focus();
  await expect(ghost).toBeVisible();
  await input.press('ArrowLeft');
  await expect(ghost).toBeHidden();
  await input.press('End');
  await expect(ghost).toBeVisible();
  await input.press('Tab');
  await expect(input).toHaveValue('整理报告，逐项检查。');
  assert.deepEqual(await page.evaluate('window.sent'), ['请继续']);
  await expect(ghost).toHaveCount(0);
  await input.fill('/status');
  await page.waitForTimeout(1300);
  assert.deepEqual(requests, ['', '整理报告']);
  await input.fill('a'.repeat(2001));
  await page.waitForTimeout(1300);
  assert.deepEqual(requests, ['', '整理报告']);
  await input.fill('检查长任务');
  await input.dispatchEvent('compositionstart');
  await page.waitForTimeout(1300);
  assert.deepEqual(requests, ['', '整理报告']);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input.dispatchEvent('compositionend');
  assert.deepEqual(await page.evaluate('window.sent'), ['请继续']);
  await page.setViewportSize({ width: 370, height: 620 });
  await page.evaluate(() => (document.documentElement.dataset.desktop = 'true'));
  await input.fill('清单逐项核对\n'.repeat(18) + '本次变更');
  await input.press('Control+End');
  await expect(ghost).toBeVisible();
  await input.evaluate((node) => (node.scrollTop = 0));
  await expect(ghost).toBeHidden();
  await input.evaluate((node) => (node.scrollTop = node.scrollHeight));
  await expect(ghost).toBeVisible();
  const accept = page.getByRole('button', { name: '采纳输入建议' });
  await expect(accept.locator('span')).toBeVisible();
  await accept.click();
  await expect(input).toHaveValue('清单逐项核对\n'.repeat(18) + '本次变更，逐项检查。');
  await page.evaluate('window.dot()');
  await page.getByRole('button', { name: '展开 Amadeus Dot' }).click();
  const dot = page.getByRole('textbox', { name: '发送消息', exact: true });
  await expect(dot).toBeEnabled();
  await page.getByRole('combobox', { name: /输入辅助/ }).selectOption('paragraph');
  await dot.fill('下一段内容');
  await expect(ghost).toBeVisible();
  await dot.press('Tab');
  await expect(dot).toHaveValue('下一段内容\n\n，逐项检查。');
  assert.deepEqual(errors, []);
});

test('suggestions are scoped to the visible answer and discard late responses on destination changes', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, input, errors } = fixture;
  const ghost = page.locator('.inline-suffix');
  const calls: string[] = [];
  const models: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/composer/next-prompt', async (route) => {
    const { conversationId, sourceRunId, mode, destination } = route.request().postDataJSON();
    models.push(destination.model);
    const index = calls.push([conversationId, sourceRunId, mode].join('/'));
    if (index === 1) await wait;
    await route.fulfill({ json: { suggestion: '第' + index + '条' } }).catch(() => {});
  });
  const update = (layout: Record<string, unknown>) =>
    page.evaluate((value) => (window as any).renderComposer(value), layout);
  await expect.poll(() => calls.length).toBe(1);
  await update({ model: 'Changed' });
  await expect(ghost).toHaveText('第2条');
  assert.deepEqual(models, ['Mock', 'Changed']);
  release();
  await input.press('Escape');
  await expect(ghost).toHaveCount(0);
  await input.blur();
  await input.focus();
  await update({ model: 'Changed', name: 'Renamed' });
  await page.waitForTimeout(1300);
  assert.equal(calls.length, 2);
  await expect(ghost).toHaveCount(0);
  await update({ model: 'Changed', eventId: 2 });
  await expect(ghost).toHaveText('第3条');
  await update({ model: 'Changed', eventId: 3, lastUser: true });
  await expect(ghost).toHaveCount(0);
  await page.waitForTimeout(1300);
  assert.equal(calls.length, 3);
  await update({ chat: 'second', runId: 'other', running: true });
  await page.waitForTimeout(1300);
  assert.equal(calls.length, 3);
  await update({ chat: 'second', runId: 'other' });
  await expect(ghost).toHaveText('第4条');
  assert.equal(calls.at(-1), 'second/other/followup');
  await input.dispatchEvent('keydown', { key: 'Tab', isComposing: true });
  await expect(input).toHaveValue('');
  await input.press('Tab');
  await expect(input).toHaveValue('第4条');
  assert.deepEqual(await page.evaluate('window.sent'), []);
  assert.deepEqual(errors, []);
});
