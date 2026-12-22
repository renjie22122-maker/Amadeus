import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';

test('delivery review distinguishes held replies, blocks later parts and acts on one item only', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (error) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw error;
    return t.skip('Browser unavailable: ' + error);
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      contents: `import {createRoot} from 'react-dom/client';
        import {ChatConnectionsPage} from './src/pages/ChatConnections';
        createRoot(document.getElementById('root')).render(
          <ChatConnectionsPage zh conversations={[]} notify={message=>{throw Error(message)}} openConversation={()=>{}}/>
        );`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    outdir: 'fixture',
    write: false,
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const errors: string[] = [],
    decisions: unknown[] = [],
    prompts: string[] = [];
  let confirm = false;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', async (dialog) => {
    prompts.push(dialog.message());
    if (confirm) await dialog.accept();
    else await dialog.dismiss();
  });
  let rows = [
    { id: 'first', state: 'uncertain', text: 'First part' },
    { id: 'later', state: 'held', text: 'Later part', blocked: true },
    { id: 'separate', state: 'held', text: 'Separate reply' },
    { id: 'failed', state: 'failed', text: 'Failed reply' },
  ];
  const origin = 'http://delivery.test';
  const api = origin + '/api/chat-connections';
  // No HTTP server, local credentials or live adapters. Reject every unexpected request.
  await page.route('**/*', (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === 'GET') {
      if (url === origin + '/')
        return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
      if (url === api)
        return route.fulfill({
          json: {
            connections: [
              {
                id: 'mock',
                name: 'Mock group',
                transport: 'onebot11',
                peerType: 'group',
                accessMode: 'chat',
                enabled: true,
                status: { status: 'connected' },
                queued: 0,
                deliveries: ['held', 'uncertain', 'failed']
                  .map((state) => ({ state, count: rows.filter((r) => r.state === state).length }))
                  .concat({ state: 'sent', count: 10 }),
              },
            ],
          },
        });
      if (url === api + '/mock/deliveries')
        return route.fulfill({ json: rows.map((row) => ({ ...row, created_at: 1700000000000 })) });
    }
    if (req.method() === 'POST' && url === api + '/mock/delivery') {
      const decision = req.postDataJSON();
      decisions.push(decision);
      rows = rows.filter((row) => row.id !== decision.id);
      return route.fulfill({ json: { ok: true } });
    }
    errors.push(req.method() + ' ' + url);
    return route.abort();
  });
  await page.goto(origin);
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  await page.getByRole('button', { name: '核对发送记录 · 4' }).click();
  const panel = page.locator('.chat-delivery-review');
  const item = (text: string) => panel.getByRole('article').filter({ hasText: text });
  const held = item('Separate reply'),
    uncertain = item('First part'),
    later = item('Later part');
  await expect(held).toContainText('暂存未发');
  await expect(uncertain).toContainText('已尝试，结果未知');
  await expect(item('Failed reply')).toContainText('发送失败');
  await expect(later).toContainText('先核对同一回复的前一段');
  await expect(later.getByRole('button')).toHaveCount(0);
  const send = held.getByRole('button', { name: '发送此条' });
  await send.click();
  await uncertain.getByRole('button', { name: '重发' }).click();
  assert.deepEqual(prompts, ['将这条旧消息发到当前聊天？', '确认重发？可能重复。']);
  assert.deepEqual(decisions, []);
  confirm = true;
  await send.click();
  await expect(held).toHaveCount(0);
  assert.deepEqual(decisions, [{ id: 'separate', decision: 'retry' }]);
  await expect(uncertain).toBeVisible();
  await expect(later.getByRole('button')).toHaveCount(0);
  await item('Failed reply').getByRole('button', { name: '不再发送' }).click();
  await expect(item('Failed reply')).toHaveCount(0);
  await expect(panel.getByRole('article')).toHaveCount(2);
  await panel.getByRole('button', { name: '关闭' }).click();
  await expect(panel).toHaveCount(0);
  assert.deepEqual(decisions, [
    { id: 'separate', decision: 'retry' },
    { id: 'failed', decision: 'dismiss' },
  ]);
  assert.deepEqual(errors, []);
});
