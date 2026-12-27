import test from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { composerFixture } from './composer-fixture.js';
import { observationMetadata } from '../server/services/interaction-observation.js';

test('marker events omit raw window contents, malformed positions and oversized metadata', () => {
  const frame = { width: 200, height: 130, screenshotId: '6d399389-4787-4458-99b3-e41e98d96208' };
  const project = (fields: object) =>
    observationMetadata({
      content: [{ type: 'text', text: JSON.stringify({ ...frame, title: 'private', ...fields }) }],
    });
  const marker = {
    action: 'point',
    point: { x: 9, y: 10, label: 'private' },
    inputDispatched: false,
  };
  assert.deepEqual(project(marker), { ...frame, point: { x: 9, y: 10 } });
  assert.deepEqual(project({ ...marker, point: { x: 200, y: 10 } }), frame);
  assert.equal(project({ height: 0 }), undefined);
  assert.deepEqual(
    project({
      visual: {
        status: 'changed',
        frames: 2,
        changed: true,
        changedRegion: { x: 198, y: 1, width: 3, height: 1 },
        raw: 'private',
      },
    }),
    { ...frame, visual: { status: 'changed', frames: 2, changed: true, region: undefined } },
  );
  assert.equal(project({ tree: 'x'.repeat(2000000) }), undefined);
});

test('command menu separates local navigation, draft editing and deliberate mode submissions', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, input, errors } = fixture;
  await page.setViewportSize({ width: 375, height: 710 });
  const list = page.getByRole('listbox', { name: '指令' });
  await input.fill('/');
  await expect(list).toBeVisible();
  await expect(list.getByRole('option')).toHaveCount(24);
  await input.press('ArrowDown');
  await expect(list.getByRole('option', { selected: true })).toContainText('/computer');
  await input.press('Escape');
  await expect(list).toHaveCount(0);
  await input.fill('/swar');
  await input.press('Tab');
  await expect(input).toHaveValue('/swarm ');
  assert.deepEqual(await page.evaluate('window.sent'), []);
  await input.fill('/swarm 交叉检查');
  await input.press('Enter');
  await input.fill('/computer');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  assert.deepEqual(await page.evaluate('window.commands'), ['computer']);
  await input.fill('/guide 解释窗口');
  await expect(page.getByRole('button', { name: 'send', exact: true })).toBeDisabled();
  await input.press('Enter');
  await page.getByRole('button', { name: /打开 MCP 设置/ }).click();
  assert.deepEqual(await page.evaluate('window.commands'), ['computer', 'mcp']);
  await expect(input).toHaveValue('/guide 解释窗口');
  await input.fill('保留草稿');
  await input.press('Control+/');
  const search = page.getByRole('textbox', { name: '搜索指令和技能' });
  await search.fill('illustrate');
  await expect(list.getByRole('option')).toHaveCount(1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await search.press('Enter');
  await expect(input).toHaveValue('/skill illustrate 保留草稿');
  await input.press('Enter');
  await input.fill('/etc/path');
  await input.press('Enter');
  assert.deepEqual(await page.evaluate('window.sent'), [
    '/swarm 交叉检查',
    '/skill illustrate 保留草稿',
    '/etc/path',
  ]);
  assert.deepEqual(await page.evaluate('window.modes'), ['swarm', 'skill', null]);
  await page.evaluate('window.setup()');
  await page.getByRole('button', { name: '添加 Windows 桌面' }).click();
  await expect(page.getByRole('checkbox')).toBeFocused();
  await expect(page.getByRole('checkbox')).not.toBeChecked();
  await page.getByRole('button', { name: '配置 Windows 桌面' }).click();
  await expect(page.getByRole('checkbox')).toHaveCount(1);
  assert.deepEqual(errors, []);
});
