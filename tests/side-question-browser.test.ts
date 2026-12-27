import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('side questions require explicit submission, copy plain text and discard local state on close', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (error) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw error;
    return t.skip(String(error));
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import {createRoot} from 'react-dom/client';
        import {SideQuestion} from './src/components/SideQuestion';
        const root=createRoot(document.getElementById('root'));
        const calls=window.calls=[];
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copy=text}});
        window.fetch=async (url,init)=>{
          const body=JSON.parse(init.body);
          calls.push({url,method:init.method,...body});
          if(body.question==='slow')await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>{
            window.cancelled=true;
            reject(init.signal.reason);
          }));
          return Response.json({answer:'<b>'+body.question+'</b>'});
        };
        window.openSide=initialQuestion=>root.render(<SideQuestion zh conversationId="chat" profileId="profile" initialQuestion={initialQuestion} modelName="Example" onDismiss={()=>root.render(null)}/>);
        window.openSide('how?');
      `,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    outdir: 'fixture',
  });
  const page = await browser.newPage({
    viewport: { width: 320, height: 610 },
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) =>
    route.request().url() === 'http://127.0.0.1/'
      ? route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' })
      : route.abort(),
  );
  await page.goto('http://127.0.0.1/');
  await page.addStyleTag({ content: uiStyles() });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = page.getByRole('textbox', { name: '旁聊问题' });
  const calls = () => page.evaluate(() => (window as any).calls);
  await expect(field).toHaveValue('how?');
  assert.deepEqual(await calls(), []);
  await button('提问').click();
  await expect(page.getByText('<b>how?</b>')).toBeVisible();
  await expect(page.locator('dialog b')).toHaveCount(0);
  assert.deepEqual(await calls(), [
    {
      method: 'POST',
      url: '/api/conversations/chat/side-question',
      question: 'how?',
      profileId: 'profile',
      includeContext: false,
      history: [],
    },
  ]);
  await button('复制回答').click();
  assert.equal(await page.evaluate(() => (window as any).copy), '<b>how?</b>');
  await field.fill('more');
  await page.getByRole('checkbox').check();
  await field.press('Control+Enter');
  await expect(page.getByText('<b>more</b>')).toBeVisible();
  assert.deepEqual((await calls())[1].history, [{ question: 'how?', answer: '<b>how?</b>' }]);
  assert.equal((await calls())[1].includeContext, true);
  assert.ok(
    await page.locator('.modal.side-question').evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await field.fill('slow');
  await button('提问').click();
  await button('取消提问').click();
  await expect(button('提问')).toBeEnabled();
  assert.equal((await calls()).length, 3);
  assert.equal(await page.evaluate(() => (window as any).cancelled), true);
  await page.evaluate(() => {
    (window as any).cancelled = false;
  });
  await button('提问').click();
  await expect(button('取消提问')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
  assert.equal(await page.evaluate(() => (window as any).cancelled), true);
  await page.evaluate("window.openSide('')");
  await expect(field).toHaveValue('');
  await expect(page.getByRole('log')).toHaveCount(0);
  await expect(page.getByRole('checkbox')).not.toBeChecked();
  await button('关闭并清除旁聊').click();
  await expect(field).toHaveCount(0);
  assert.equal((await calls()).length, 4);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  assert.deepEqual(errors, []);
});
