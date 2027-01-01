import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect } from '@playwright/test';
import { LabMcpSettings } from '../src/components/LabMcp.js';
import { workspaceLevels } from '../shared/lab-workspace.js';
import { composerFixture } from './composer-fixture.js';

test('quarantine UI shows a removable, inert entry without its command or arguments', () => {
  const server = {
    id: 'dsh-purge-lab',
    name: 'Test entry',
    args: ['DO_NOT_SHOW_ARG'],
    command: 'DO_NOT_SHOW_CMD',
    enabled: true,
    labOnly: true,
  };
  const markup = renderToStaticMarkup(
    createElement(LabMcpSettings, {
      zh: false,
      servers: [server],
      remove: () => assert.fail('unexpected removal'),
    }),
  );
  assert.match(markup, /Quarantined/);
  assert.match(markup, /Remove configuration only/);
  assert.match(markup, /Test entry/);
  assert.doesNotMatch(markup, /DO_NOT_SHOW|<input|<textarea|<select/);
});

test('workspace policy is a distinct setting beside quarantined servers', () => {
  const markup = renderToStaticMarkup(
    createElement(LabMcpSettings, {
      zh: true,
      servers: [],
      remove: () => assert.fail(),
      policy: 'inspect',
      onPolicy: () => assert.fail(),
    }),
  );
  assert.match(markup, /研究工作区授权上限/);
  assert.match(markup, /value="inspect" selected=""/);
  assert.match(markup, /所有操作均需本机本人逐次确认/);
  assert.match(markup, /value="manage"/);
  assert.match(markup, /value="disabled"/);
  assert.match(markup, /value="confirm-all"/);
});

test('defensive MCP choices only prepare a local draft and require a separate lab submission', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, input, errors, requests } = fixture;
  const sample = page.getByRole('button', { name: 'MCP 合成样例' });
  const inventory = page.getByRole('button', { name: 'MCP 脱敏清单' });
  await page.setViewportSize({ width: 360, height: 710 });
  const more = page.locator('[aria-controls="composer-options"]');
  await more.click();
  await page.getByRole('button', { name: '打字时续写' }).click();
  await more.click();
  await input.fill('/lab');
  await input.press('Tab');
  await expect(sample).toBeDisabled();
  await input.fill('/lab mcp sample');
  await input.press('Enter');
  await page.evaluate("window.renderComposer({projectId:'local',permission:'auto'})");
  await input.fill('/lab ');
  await expect(sample).toBeEnabled();
  await expect(inventory).toBeEnabled();
  await expect(page.getByRole('button', { name: '研究工作区' })).toBeDisabled();
  await input.fill('/lab workspace list');
  await input.press('Enter');
  await input.fill('/lab ');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await inventory.click();
  await expect(input).toHaveValue('/lab mcp inventory @0/lab-inventory.json');
  await page.getByRole('button', { name: '取消 MCP 选择' }).click();
  await expect(input).toHaveValue('/lab ');
  await sample.click();
  await expect(input).toHaveValue('/lab mcp sample');
  await expect(page.locator('.lab-command')).toContainText('本人确认');
  await page.waitForTimeout(1300);
  assert.ok(!requests.some((text) => text.includes('/lab')));
  assert.deepEqual(await page.evaluate('window.sent'), []);
  await input.press('Enter');
  await input.fill('/lab mcp inventory @0/lab-inventory.json');
  await input.press('Enter');
  for (const malformed of [
    '/lab mcp',
    '/lab mcp inventory ../lab-inventory.json',
    '/lab mcp sample extra',
    ' /lab mcp sample',
    '/LAB mcp sample',
  ]) {
    await input.fill(malformed);
    await input.press('Enter');
  }
  await page.evaluate("window.renderComposer({projectId:'local',running:true})");
  await input.fill('/lab mcp sample');
  await input.press('Enter');
  await page.evaluate("window.renderComposer({projectId:'local',permission:'read-only'})");
  await input.press('Enter');
  assert.deepEqual(await page.evaluate('window.sent'), [
    '/lab mcp sample',
    '/lab mcp inventory @0/lab-inventory.json',
  ]);
  assert.deepEqual(await page.evaluate('window.modes'), ['lab', 'lab']);
  const previous = requests.length;
  await page.evaluate(
    "window.renderComposer({projectId:'local',commandMode:'lab',runId:'offline'})",
  );
  await input.fill('');
  await page.waitForTimeout(1300);
  assert.equal(requests.length, previous);
  assert.deepEqual(errors, []);
});

test('lab workspace builder drafts validated actions, gates by policy and keeps them out of predictions', async (t) => {
  const fixture = await composerFixture(t, { loopback: true });
  if (!fixture) return;
  const { page, input, requests, errors } = fixture;
  await page.setViewportSize({ width: 360, height: 710 });
  await page.evaluate("window.renderComposer({projectId:'local',permission:'auto'})");
  const more = page.locator('[aria-controls="composer-options"]');
  await more.click();
  await page.getByRole('button', { name: '打字时续写' }).click();
  await more.click();
  await input.fill('/lab ');
  await page.getByRole('button', { name: '研究工作区' }).click();
  const action = page.getByLabel('工作区操作');
  const key = page.getByLabel('工作区编号');
  const apply = page.getByRole('button', { name: '填入草稿' });
  await expect(action.locator('option')).toHaveCount(Object.keys(workspaceLevels).length);
  await action.selectOption('status');
  await expect(key).toHaveCount(0);
  await apply.click();
  await expect(input).toHaveValue('/lab workspace status');
  await page.getByRole('button', { name: '重新选择' }).click();
  await action.selectOption('import');
  await key.fill('w8');
  await page.getByLabel('脱敏清单').fill('../lab-inventory.json');
  await expect(apply).toBeDisabled();
  await page.getByLabel('脱敏清单').fill('@1/sub/lab-inventory.json');
  await apply.click();
  await expect(input).toHaveValue('/lab workspace import W8 @1/sub/lab-inventory.json');
  await expect(page.locator('.lab-workspace')).toContainText('修改');
  await expect(page.locator('.lab-workspace')).toContainText('本人单次确认');
  await page.waitForTimeout(1300);
  assert.ok(!requests.some((x) => x.includes('/lab')));
  assert.deepEqual(await page.evaluate('window.sent'), []);
  await input.press('Enter');
  await page.getByRole('button', { name: '重新选择' }).click();
  await action.selectOption('assets');
  await key.fill('W4');
  await page.getByLabel('资产编号（可选）').fill('2');
  await expect(apply).toBeDisabled();
  await page.getByLabel('资产编号（可选）').fill('');
  await page.getByLabel('页码（可选）').fill('2');
  await expect(apply).toBeEnabled();
  await action.selectOption('finding');
  await key.fill('W3');
  await page.getByLabel('发现编号').fill('F9');
  await page.getByLabel('资产编号').fill('A2');
  await page.getByLabel('严重性').selectOption('medium');
  await page.locator('.lab-workspace').getByLabel('状态').selectOption('open');
  await expect(apply).toBeDisabled();
  await page.getByLabel('已复验').selectOption('no');
  await expect(apply).toBeEnabled();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await apply.click();
  await expect(input).toHaveValue('/lab workspace finding W3 F9 A2 medium open no');
  await page.getByRole('button', { name: '取消工作区选择' }).click();
  await expect(input).toHaveValue('/lab ');
  await page.getByRole('button', { name: '研究工作区' }).click();
  await action.selectOption('export');
  await key.fill('W1');
  await page.getByLabel('导出格式').selectOption('csv');
  await apply.click();
  await expect(input).toHaveValue('/lab workspace export W1 csv');
  await page.evaluate("window.renderComposer({projectId:'local',policy:'manage'})");
  await expect(page.locator('.lab-workspace')).toContainText('超出授权上限');
  await input.press('Enter');
  await page.evaluate("window.renderComposer({projectId:'local',policy:'inspect'})");
  for (const text of [
    '/lab workspace create W2',
    '/lab workspace',
    '/lab workspace list W1',
    '/lab workspace show W0',
    '/LAB workspace list',
    ' /lab workspace list',
  ]) {
    await input.fill(text);
    await input.press('Enter');
  }
  await input.fill('/lab workspace list');
  await input.press('Enter');
  await page.evaluate("window.renderComposer({projectId:'local',policy:'disabled'})");
  await expect(page.locator('.command-hint')).toContainText('已停用');
  await input.press('Enter');
  await input.fill('/lab mcp sample');
  await input.press('Enter');
  assert.deepEqual(await page.evaluate('window.sent'), [
    '/lab workspace import W8 @1/sub/lab-inventory.json',
    '/lab workspace list',
    '/lab mcp sample',
  ]);
  assert.deepEqual(await page.evaluate('window.modes'), ['lab', 'lab', 'lab']);
  assert.deepEqual(errors, []);
});

test('export tickets are inert in images or other messages and spent by a single local click', async (t) => {
  const fixture = await composerFixture(t, {
    loopback: true,
    extra:
      "import {Markdown} from './src/components/Markdown';import {bootstrap} from './src/api';" +
      'window.report=async (text,labSource)=>{await bootstrap();root.render(<Markdown text={text} interaction={{zh:true,labSource}}/>)};',
  });
  if (!fixture) return;
  const { page, errors } = fixture;
  const token = '15c60c91-3c23-48a7-9eee-956dbc43e341';
  const path = '/api/lab/exports/' + token;
  const calls: unknown[] = [];
  await page.route('**/api/lab/exports/**', (route) => {
    const r = route.request();
    calls.push([r.method(), r.headers()['x-csrf-token'], r.postData() ? r.postDataJSON() : {}]);
    return route.fulfill({
      body: 'fixture',
      contentType: 'application/octet-stream',
      headers: { 'Content-Disposition': 'attachment; filename="lab-W1-v3.md"' },
    });
  });
  const text =
    '[下载报告](' +
    path +
    ') ![预加载](' +
    path +
    ') [非法地址](' +
    path +
    '?extra) [绝对地址](' +
    page.url().slice(0, -1) +
    path +
    ')';
  await page.evaluate('window.report(' + JSON.stringify(text) + ')');
  await expect(page.locator('.markdown')).toContainText('下载报告');
  await expect(page.locator('.markdown :is(button,a,img)')).toHaveCount(0);
  const source = { conversationId: 'local', runId: 'lab-run' };
  await page.evaluate('window.report(' + JSON.stringify(text) + ',' + JSON.stringify(source) + ')');
  const button = page.locator('.markdown button');
  await expect(button).toHaveCount(1);
  await expect(page.locator('.markdown :is(a,img)')).toHaveCount(0);
  await button.evaluate((el) => (el as HTMLElement).click());
  assert.deepEqual(calls, []);
  const saving = page.waitForEvent('download', { timeout: 8000 });
  await button.click();
  const file = await saving;
  assert.equal(file.suggestedFilename(), 'lab-W1-v3.md');
  assert.deepEqual(calls, [['POST', 'mock', source]]);
  await expect(button).toBeDisabled();
  assert.deepEqual(errors, []);
});
