import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('deferred follow-up requires explicit choices and sends one fresh decision batch', async (t) => {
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
      import {DeferredFollowup, focusDeferredFollowup} from './src/components/DeferredFollowup';
      const app=createRoot(document.getElementById('root'));
      const example={kind:'approval',status:'deferred',answer:null,runId:'r'};
      const inputs=[
        {...example,id:'one',payload:{reason:'Inspect output',command:'check '+('x'.repeat(400))+' --dry-run',
          cwd:'project/'+('long'.repeat(40)),backend:'approval-host',
          autoReview:{failureCode:'REVIEW_TIMEOUT',humanMessages:[{text:'PRIVATE'}]}}},
        {...example,id:'two',kind:'question',payload:{question:'Which format?',options:['PDF','HTML']}},
        {...example,id:'three',payload:{fileChanges:[{path:'docs/report.md'}],reason:'Write report',forceManual:true}},
        {...example,id:'settled',payload:{reason:'Already resolved',deferredResolution:{kind:'file-match'}}},
        {...example,id:'pending',status:'pending',payload:{reason:'Live request'}}
      ];
      window.sent=[];
      window.jump=focusDeferredFollowup;
      const submit=async choices=>{
        window.sent.push(choices);
        if(window.sent.length===1) await new Promise((_,reject)=>window.fail=()=>reject(Error('Scope changed')));
        await new Promise(resolve=>window.finish=resolve);
      };
      window.mount=(zh=true,runId='r')=>app.render(<DeferredFollowup zh={zh}
        inputs={inputs.map(i=>({...i,runId}))} onSubmit={submit}/>);
      window.mount();`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    outdir: 'fixture',
    write: false,
  });
  const page = await browser.newPage({ viewport: { width: 330, height: 720 } });
  await page.setContent('<!doctype html><main id="root" style="padding:12px"></main>');
  await page.addStyleTag({ content: uiStyles() });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const form = page.getByRole('form');
  const heading = page.locator('summary.df-heading');
  const items = page.locator('.df-item > summary');
  await expect(heading).toContainText('已填 0 · 待填 3');
  await expect(heading).toContainText('高风险 1');
  const button = form.locator('button[type=submit]');
  await expect(button).toBeDisabled();
  const groups = form.locator('fieldset');
  await expect(groups).toHaveCount(3);
  await expect(form.locator('input:checked')).toHaveCount(0);
  await expect(form).not.toContainText(/Already resolved|Live request|PRIVATE|仅本次允许/);
  await expect(form).toContainText('审核超时');
  await expect(form).toContainText('docs/report.md');
  await expect(form.locator('pre')).toBeHidden();
  await form.locator('.df-command > summary').click();
  await expect(form.locator('pre')).toContainText('--dry-run');
  const noScroll = () => page.evaluate(() => document.body.scrollWidth <= innerWidth);
  assert.equal(await noScroll(), true);
  const one = groups.nth(0);
  const two = groups.nth(1);
  const three = groups.nth(2);
  await one.getByLabel('重新申请审批').check();
  await one.getByRole('textbox').fill('  read only  ');
  await expect(form).toContainText('其他操作沿用会话设置');
  await expect(form).not.toContainText('本次接续将改为人工审批');
  await expect(heading).toContainText('已填 1 · 待填 2');
  await items.nth(0).click();
  await expect(one).toBeHidden();
  await expect(items.nth(0)).toContainText('重新申请审批');
  await items.nth(1).click();
  await heading.click();
  await expect(form).toBeHidden();
  await page.evaluate(() => (window as any).jump('one'));
  await expect(items.nth(0)).toBeFocused();
  await expect(one.getByRole('textbox')).toHaveValue('  read only  ');
  await expect(two).toBeHidden();
  await form.getByRole('button', { name: '定位未填写项' }).click();
  await expect(items.nth(1)).toBeFocused();
  await expect(two).toBeVisible();
  await three.getByLabel('跳过此项').check();
  await two.getByLabel('补充回答').check();
  await two.getByRole('textbox').fill('   ');
  await expect(button).toBeDisabled();
  await two.getByRole('button', { name: 'PDF' }).click();
  await two.getByLabel('跳过此项').check();
  await expect(two.getByRole('textbox')).toHaveValue('');
  await two.getByLabel('补充回答').check();
  await expect(two.getByRole('textbox')).toHaveValue('PDF');
  await items.nth(1).click();
  await expect(heading).toContainText('已填 3 · 待填 0');
  await button.click();
  await heading.click();
  await expect(form).toBeHidden();
  await page.evaluate(() => (window as any).fail());
  await expect(form.getByRole('alert')).toContainText('Scope changed');
  await expect(form.getByRole('alert')).toBeFocused();
  await expect(one.getByRole('textbox')).toHaveValue('  read only  ');
  await expect(two).toBeHidden();
  await form.evaluate((el) => {
    (el as HTMLFormElement).requestSubmit();
    (el as HTMLFormElement).requestSubmit();
  });
  await expect(button).toBeDisabled();
  assert.equal(await noScroll(), true);
  const expected = [
    { inputId: 'one', action: 'review', note: 'read only' },
    { inputId: 'two', action: 'answer', note: 'PDF' },
    { inputId: 'three', action: 'skip', note: '' },
  ];
  assert.deepEqual(await page.evaluate(() => (window as any).sent), [expected, expected]);
  await page.evaluate(() => (window as any).finish());
  await expect(heading).toContainText('已提交 3 项');
  await expect(form).toBeHidden();
  await page.evaluate(() => (window as any).jump());
  await expect(heading).toBeFocused();
  await expect(form).toBeVisible();
  await expect(page.locator('.df-item[open]')).toHaveCount(0);
  await items.nth(1).click();
  await expect(two.getByRole('textbox')).toHaveValue('PDF');
  await expect(two.getByRole('textbox')).toBeDisabled();
  await expect(button).toHaveText('已提交');
  await expect(button).toBeDisabled();
  await page.setViewportSize({ width: 840, height: 760 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    (window as any).mount(false, 'new');
  });
  await expect(form.locator('input:checked')).toHaveCount(0);
  await expect(heading).toContainText('0 ready · 3 left');
  await expect(form).toContainText('Other actions use your conversation settings');
  await expect(form.getByRole('radio', { name: 'Request fresh approval' })).toHaveCount(2);
  await expect(button).toBeDisabled();
  assert.equal(await noScroll(), true);
});
