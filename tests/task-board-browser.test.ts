import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('historical task progress opens the right panel and continuation requires a deliberate click', async (t) => {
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
        import {TaskBoardPanel} from './src/components/TaskBoardPanel';
        import {TaskProgress} from './src/components/TaskProgress';
        const app = createRoot(document.getElementById('root'));
        const prior = {id:'old',status:'interrupted',conversationId:'local'};
        const recent = {id:'new',status:'completed',conversationId:'local'};
        const task = {id:'pending',status:'running',title:'Long title '+ 'A'.repeat(300),
          acceptance:'Check results',evidence:[],dependsOn:[],owner:'old'};
        const board = {id:'old',revision:11,tasks:[task],canContinue:true};
        const detail = {conversation:{id:'local'},runs:[prior,recent],previousTaskBoards:[board],
          taskBoard:{id:'new',revision:0,tasks:[]},events:[],inputs:[],unknownEffects:[]};
        window.sent=[];
        async function send(id, revision) {
          window.sent.push([id,revision]);
          if(window.sent.length===1) throw new Error('Plan changed');
          return new Promise(resolve=>window.finish=resolve);
        }
        function inspect(id) {
          const row=document.getElementById('plan-task-'+id);
          row.closest('details').open=true;
          row.focus();
        }
        const mount=()=>app.render(<><TaskBoardPanel detail={detail} language="zh" onContinue={send}/>
          <TaskProgress detail={detail} run={recent} zh onInspect={inspect}/></>);
        window.mount=mount;
        mount();`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    write: false,
  });
  const page = await browser.newPage({ viewport: { width: 330, height: 720 } });
  await page.setContent('<!doctype html><main id="root" style="padding:12px"></main>');
  await page.addStyleTag({ content: uiStyles() });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const link = page.locator('.task-progress-toggle');
  const summary = page.locator('.task-board > summary');
  const button = page.locator('.task-board-action button');
  await expect(link).toContainText('第 1 轮');
  await expect(button).toBeHidden();
  await link.click();
  await expect(summary).toBeFocused();
  await expect(button).toBeVisible();
  await summary.click();
  await page.evaluate(() => (window as any).mount());
  await expect(button).toBeHidden();
  await link.click();
  assert.deepEqual(await page.evaluate(() => (window as any).sent), []);
  await button.click();
  await expect(page.getByRole('alert')).toContainText('Plan changed');
  await expect(button).toBeEnabled();
  await button.evaluate((el) => {
    (el as HTMLButtonElement).click();
    (el as HTMLButtonElement).click();
  });
  await expect(button).toBeDisabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => (window as any).sent), [
    ['old', 11],
    ['old', 11],
  ]);
  await page.evaluate(() => (window as any).finish());
  await expect(button).toHaveText('已接续');
  await expect(button).toBeDisabled();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
