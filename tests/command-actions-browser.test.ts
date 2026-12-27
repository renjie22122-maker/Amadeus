import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('local command dialogs only change drafts or send explicitly confirmed operations', async (t) => {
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
  const roots = ['D:/Project', 'E:/Workspace/' + '第二个目录项目'.repeat(4)];
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import {createRoot} from 'react-dom/client';
        import {CommandActions} from './src/components/CommandActions';
        import {parseCommand} from './src/commands';
        const root=createRoot(document.getElementById('root'));
        const roots=${JSON.stringify(roots)};
        const conversation={id:'chat',title:'Demo',profileId:'model',projectId:'proj'};
        const detail={conversation,attachments:[{messageEventId:1,name:'note.md'}],
          events:[
            {id:1,type:'user.message',data:{text:'question'}},
            {id:2,type:'assistant.message',data:{final:true,text:'<b>plain text</b>'}}
          ],runs:[]};
        const state={settings:{profiles:[{id:'model',name:'Test'}]},projects:[{id:'proj',name:'Test',folders:roots}],runs:[]};
        const writes=window.writes=[];
        const drafts=window.drafts=[];
        const failure=window.failure=[];
        const entries={
          '@0/.':[{name:'first.txt',type:'file'}],
          '@1/.':[{name:'源代码',type:'directory'}],
          '@1/源代码':[{name:'entry point.ts',type:'file'},{name:'other.ts',type:'file'}],
        };
        window.fetch=async(url,{method,body})=>{
          const path=url.split('?')[0];
          if(method==='GET'){
            if(path==='/api/conversations/chat/files'){
              const ref=new URL(url,location.href).searchParams.get('path');
              if(entries[ref])return Response.json({roots,path:ref,entries:entries[ref],truncated:false});
            }
            if(path==='/api/conversations/chat/commands')return Response.json([
              {id:'old',status:'completed',command:'past'},
              {id:'a',status:'running',command:'first job'},
              {id:'b',status:'waiting_approval',command:'second job'}
            ]);
            if(path==='/api/conversations/chat')return Response.json(detail);
          }else{
            const payload=JSON.parse(body);
            writes.push({method,path,payload});
            if(path==='/api/conversations/chat' && method==='PATCH')return Response.json({});
            if(path==='/api/conversations/chat/commands/cancel')return Response.json(payload.ids.map(id=>({id,status:'cancelled'})));
            if(path==='/api/conversations/chat/compact')return Response.json({compacted:true,beforeTokens:9876,afterTokens:543});
            if(path==='/api/conversations/chat/workspace-command')return Response.json({path:payload.root+'/AGENTS.md'});
          }
          failure.push(url);
          throw Error('Unexpected request '+url);
        };
        const unexpected=()=>failure.push('Unexpected navigation or execution');
        window.fixtureOpen=text=>{
          const {id,task}=parseCommand(text);
          root.render(<CommandActions command={{id,argument:task,scope:'chat'}} zh state={state} detail={detail}
            dismiss={()=>root.render(null)} draft={value=>drafts.push(value)} refresh={async()=>{}}
            start={unexpected} navigate={unexpected} display={unexpected}/>);
        };
      `,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    outdir: 'fixture',
  });
  const page = await browser.newPage({
    viewport: { width: 320, height: 650 },
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (r) =>
    r.request().url() === 'http://127.0.0.1/'
      ? r.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' })
      : r.abort(),
  );
  await page.goto('http://127.0.0.1/');
  await page.addStyleTag({ content: uiStyles() });
  for (const f of bundle.outputFiles) {
    if (f.path.endsWith('.css')) await page.addStyleTag({ content: f.text });
    else await page.addScriptTag({ content: f.text });
  }
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const writes = () => page.evaluate(() => (window as any).writes);
  const drafts = () => page.evaluate(() => (window as any).drafts);
  const open = async (text: string) => {
    await expect(dialog).toHaveCount(0);
    await page.evaluate((text) => (window as any).fixtureOpen(text), text);
    await expect(dialog).toBeVisible();
  };
  const close = async () => {
    await button('关闭').click();
    await expect(dialog).toHaveCount(0);
  };
  const fits = async () => {
    const dimensions = await dialog.evaluate((d) =>
      [d, d.querySelector('.modal')!].map((el) => [el.scrollWidth, el.clientWidth]),
    );
    assert.ok(
      dimensions.every(([width, available]) => width <= available + 1),
      JSON.stringify(dimensions),
    );
  };

  await open('/mention');
  await expect(button('first.txt')).toBeVisible();
  await dialog.getByRole('combobox').selectOption('@1');
  await button('源代码').click();
  await expect(button('entry point.ts')).toBeVisible();
  await button('↑ @1/源代码').click();
  await button('源代码').click();
  await expect(button('other.ts')).toBeVisible();
  await dialog.getByRole('textbox', { name: '筛选' }).fill('ENTRY');
  await expect(button('other.ts')).toHaveCount(0);
  await fits();
  await button('entry point.ts').click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(await drafts(), ['"@1/源代码/entry point.ts"']);
  assert.deepEqual(await writes(), []);

  await open('/rename proposed');
  const title = dialog.getByRole('textbox');
  await expect(title).toHaveValue('proposed');
  await title.fill('   ');
  await expect(button('保存标题')).toBeDisabled();
  await title.fill('  final title  ');
  assert.deepEqual(await writes(), []);
  await button('保存标题').click();
  await expect(dialog).toHaveCount(0);
  const chat = '/api/conversations/chat';
  assert.deepEqual(await writes(), [
    { method: 'PATCH', path: chat, payload: { title: 'final title' } },
  ]);

  await open('/compact');
  await fits();
  await close();
  assert.equal((await writes()).length, 1);
  await open('/compact');
  await button('压缩上下文').click();
  await expect(dialog).toContainText('9876 → 543');
  await close();
  assert.deepEqual((await writes())[1], { method: 'POST', path: chat + '/compact', payload: {} });

  await open('/stop');
  const stop = button('确认停止选中命令');
  await expect(stop).toBeDisabled();
  await expect(dialog.getByRole('checkbox')).toHaveCount(2);
  await dialog.getByRole('checkbox', { name: /second job/ }).check();
  await expect(stop).toBeEnabled();
  await button('刷新').click();
  await expect(stop).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /first job/ }).check();
  assert.equal((await writes()).length, 2);
  await stop.click();
  await expect(dialog).toContainText('a · cancelled');
  await close();
  assert.deepEqual((await writes())[2], {
    method: 'POST',
    path: chat + '/commands/cancel',
    payload: { ids: ['a'] },
  });

  await open('/init');
  await dialog.getByRole('combobox').selectOption('1');
  await fits();
  assert.equal((await writes()).length, 3);
  await button('确认创建').click();
  await expect(dialog).toContainText(roots[1] + '/AGENTS.md');
  await close();
  assert.deepEqual((await writes())[3], {
    method: 'POST',
    path: chat + '/workspace-command',
    payload: { command: 'init', projectId: 'proj', folder: 1, root: roots[1], confirmed: true },
  });

  await open('/raw');
  const raw = dialog.locator('pre');
  await expect(raw).toContainText('# Demo');
  await expect(raw).toContainText('note.md');
  await expect(raw).toContainText('<b>plain text</b>');
  await expect(raw.locator('b')).toHaveCount(0);
  await fits();
  await close();

  await open('/presets');
  const presetName = dialog.locator('form input');
  await dialog.locator('textarea').fill('Summarize the project.');
  for (const invalid of ['with space', 'with/slash']) {
    await presetName.fill(invalid);
    await button('保存新模板').click();
    assert.equal(await page.evaluate(() => localStorage.getItem('amadeus.prompts')), null);
  }
  await presetName.fill('status');
  await button('保存新模板').click();
  await expect(button('/prompts:status')).toBeVisible();
  await presetName.fill('status');
  await expect(button('保存新模板')).toBeDisabled();
  await fits();
  await close();
  await open('/presets');
  await button('/prompts:status').click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(await drafts(), ['"@1/源代码/entry point.ts"', 'Summarize the project.']);
  await open('/presets');
  await button('移除').click();
  await expect(button('/prompts:status')).toHaveCount(0);
  await close();
  assert.equal((await writes()).length, 4);
  assert.deepEqual(await page.evaluate(() => (window as any).failure), []);
  assert.deepEqual(errors, []);
});
