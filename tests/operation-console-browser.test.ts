import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('operation console scopes history, separates local preview from attachments and releases capture', async (t) => {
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
      contents: `
   import {createRoot} from 'react-dom/client';
   import {OperationConsole} from './src/components/OperationConsole';
   import {MediaViewerProvider} from './src/components/MediaViewer';
   const root=createRoot(document.getElementById('root'));
   const calls=window.calls=[];
   const rect={x:80,y:100,width:400,height:80};
   const observation=(screenshotId)=>({screenshotId,width:800,height:400});
   function frame(id,runId,token,visual){return {id,runId,type:'interaction.frame',createdAt:id,data:{adapter:'computer',tool:'computer_action',attachment:{id:'frame-'+id},observation:{...observation(token),visual}}}}
   function point(id,runId,token,x,width=800){return {id,runId,type:'interaction.point',data:{observation:{...observation(token),width,point:{x,y:300}}}}}
   const events=[
     point(1,'first','older',600),
     frame(2,'first','older',{status:'changed',frames:3,region:rect}),
     point(3,'first','older',160),
     point(4,'other','older',240),
     point(5,'first','unrelated',480),
     point(6,'first','older',560,980),
     point(7,'second','newer',480),
     frame(8,'second','newer'),
     point(9,'other','newer',400),
     point(10,'second','older',480),
     {id:11,type:'tool.started',runId:'first',createdAt:1000,data:{name:'mcp_call',arguments:{tool:'computer_action',arguments:{action:'observe'}}}}
   ];
   // This fixture can never invoke the machine's picker, microphone or screen capture.
   Object.defineProperty(navigator,'mediaDevices',{value:{getDisplayMedia(){calls.push('unexpected-capture');throw Error('Unexpected capture')}}});
   const canvas=document.createElement('canvas');
   canvas.width=128;canvas.height=64;
   const fake=canvas.toDataURL('image/jpeg');
   let sequence=0;
   window.amadeusDesktop={
     startWindowPreview:async()=>{
       const id='fake-'+(++sequence);
       calls.push('choose:'+id);
       const selected={id,name:'Simulated app',expiresAt:Date.now()+300000};
       if(window.delayed)return new Promise(resolve=>window.acceptPicker=()=>resolve(selected));
       return selected;
     },
     windowFrame:async id=>{calls.push('preview:'+id);return fake;},
     stopWindowPreview:async id=>{calls.push('release:'+id);}
   };
   const tools={
     run:{id:'second',commandMode:'computer'},active:true,canAttach:true,
     adapters:[{builtin:'computer',enabled:true},{builtin:'browser',enabled:true}],
     onCompose:mode=>calls.push('draft:'+mode),
     onTakeover:async()=>{calls.push('takeover')},
     onSettings:()=>calls.push('settings'),notify:()=>{},
     onAttach:async file=>{calls.push(file instanceof File&&file.type==='image/jpeg'&&file.size>0?'attachment':'bad-file')}
   };
   function close(){calls.push('close');root.render(null)}
   window.renderConsole=(changes={})=>root.render(
     <MediaViewerProvider zh>
       <aside className="workbench" style={{height:'calc(100dvh - 60px)'}}>
         <header><button onClick={close}>关闭面板</button></header>
         <div className="workbench-body"><OperationConsole zh events={events} tools={{...tools,...changes}} close={close}/></div>
       </aside>
     </MediaViewerProvider>);
   window.renderConsole();
 `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    write: false,
    outdir: 'fixture',
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const origin = 'http://operation.test';
  await page.route('**/*', (route) => {
    const request = route.request(),
      url = request.url();
    if (request.method() === 'GET') {
      if (url === origin + '/')
        return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
      if ([2, 8].some((n) => url === origin + '/api/attachments/frame-' + n + '?preview=1'))
        return route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="gray"/></svg>',
        });
    }
    errors.push(request.method() + ' ' + url);
    return route.abort();
  });
  await page.goto(origin);
  await page.addStyleTag({ content: uiStyles() });
  await page.addScriptTag({
    content: bundle.outputFiles.find((f: any) => f.path.endsWith('.js')).text,
  });
  const calls = () => page.evaluate<string[]>(() => (window as any).calls);
  const button = (name: string | RegExp) => page.getByRole('button', { name });
  const frame = page.getByRole('combobox', { name: '画面记录' });
  const marker = page.locator('.operation-point'),
    region = page.locator('.operation-region');
  await expect(frame).toHaveValue('8');
  await expect(marker).toHaveCount(0);
  await expect(region).toHaveCount(0);
  await frame.selectOption('2');
  await expect(marker).toBeVisible();
  await expect(region).toBeVisible();
  assert.deepEqual(await marker.evaluate((el) => [el.style.left, el.style.top]), ['20%', '75%']);
  assert.deepEqual(
    await region.evaluate((el) => [el.style.left, el.style.top, el.style.width, el.style.height]),
    ['10%', '25%', '50%', '20%'],
  );
  await expect(page.getByText(/画面已变化/)).toBeVisible();
  await button('回到最新').click();
  await expect(marker).toHaveCount(0);
  await expect(region).toHaveCount(0);
  assert.deepEqual(await calls(), []);
  await button(/指给我看/).click();
  await button(/操作电脑/).click();
  await button(/浏览网页/).click();
  assert.deepEqual(await calls(), ['draft:guide', 'draft:computer', 'draft:browser']);
  await button(/我来接管/).click();
  assert.equal((await calls()).at(-1), 'takeover');
  await page.evaluate(() => (window as any).renderConsole({ run: { id: 'second' } }));
  await expect(button(/我来接管/)).toHaveCount(0);
  await expect(button('添加到草稿')).toHaveCount(0);
  await button('选择窗口').click();
  await expect(button('定格画面')).toBeEnabled();
  await expect(button('添加到草稿')).toHaveCount(0);
  assert.equal((await calls()).includes('preview:fake-1'), true);
  await button('定格画面').click();
  await expect(button('添加到草稿')).toBeEnabled();
  assert.equal((await calls()).at(-1), 'release:fake-1');
  assert(!(await calls()).includes('attachment'));
  await page.evaluate(() => (window as any).renderConsole({ canAttach: false }));
  await expect(button('添加到草稿')).toBeDisabled();
  await page.evaluate(() => (window as any).renderConsole());
  await button('添加到草稿').click();
  await expect(button('选择窗口')).toBeVisible();
  assert.equal((await calls()).at(-1), 'attachment');
  await page.setViewportSize({ width: 375, height: 700 });
  await button('选择窗口').click();
  await expect(button('定格画面')).toBeEnabled();
  for (const selector of [
    '.workbench-body',
    '.operation-console',
    '.operation-modes',
    '.operation-record',
    '.window-preview',
  ])
    assert(
      await page.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      selector + ' fits narrow screen',
    );
  await button('关闭面板').click();
  await expect.poll(calls).toContain('release:fake-2');
  await page.evaluate(() => {
    (window as any).delayed = true;
    (window as any).renderConsole();
  });
  await button('选择窗口').click();
  await button('关闭面板').click();
  await page.evaluate(() => (window as any).acceptPicker());
  await expect.poll(calls).toContain('release:fake-3');
  const log = await calls();
  assert.deepEqual(
    log.filter((e) => e.startsWith('release:')),
    ['release:fake-1', 'release:fake-2', 'release:fake-3'],
  );
  assert(!log.includes('preview:fake-3'));
  assert(!log.includes('unexpected-capture'));
  assert.equal(log.filter((e) => e === 'attachment').length, 1);
  assert.deepEqual(errors, []);
});
