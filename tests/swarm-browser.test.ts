import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';
test('swarm prioritizes decisions, isolates rounds, and only requests selected activity by default', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (e) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw e;
    return t.skip(String(e));
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      contents: `import {createRoot} from 'react-dom/client';
    import {SwarmPanel} from './src/components/SwarmPanel';
    import {useSwarmViews} from './src/hooks/useSwarmViews';
    const root=createRoot(document.getElementById('root'));
    function run(id,conversationId,status,parentRunId=null){return {id,conversationId,status,parentRunId,createdAt:1,updatedAt:2,modelCalls:3}}
    const old=run('old','main','completed'),lead=run('lead','main','running');
    const state={runs:[old,run('prior','archive','completed','old'),lead,run('editor','editor-chat','running','lead'),run('critic','review-chat','waiting_user','lead'),run('library','ref-chat','completed','editor')],
      conversations:[{id:'main',title:'联合调研'},{id:'archive',title:'上一轮成员'},{id:'editor-chat',title:'文稿编辑'},{id:'review-chat',title:'核验员'},{id:'ref-chat',title:'资料整理'}]};
    const task={id:'draft',title:'核对来源并编辑草稿',status:'done',gap:'artifact-check',acceptance:'需要检查引用',dependsOn:[],evidence:[],owner:'editor'};
    const detail={conversation:state.conversations[0],events:[],runs:[old,lead],taskBoard:{id:'lead',tasks:[task,{...task,id:'review',title:'独立复核',owner:'critic',dependsOn:['draft'],status:'running'}]},
      teamSpace:{id:'lead',roles:{reviewer:'critic'},closed:{},messages:[{id:'a',at:100,sender:'editor',recipients:['critic'],text:'请核验初稿'}]}};
    const mount=(empty=false)=>root.render(<SwarmPanel key={String(empty)} state={empty?{...state,runs:[lead]}:state} detail={detail} runId="lead" zh t={s=>s} notify={()=>{}} onClose={()=>root.render(null)} onCompose={()=>window.composed=true}/>);
    mount();window.showEmpty=()=>mount(true);
    function TestMembers({done}) {
      const members=Array.from({length:70},(_,i)=>run('member'+i,'child'+i,i===69 && !done?'running':'completed'));
      const {views,error}=useSwarmViews(members,true);
      return <output id="member-count">{Object.keys(views).length} {views.member69?.runs?.[0]?.status} {error}</output>;
    }
    window.members=done=>root.render(<TestMembers done={done}/>);
   `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    bundle: true,
    write: false,
    outdir: 'fixture',
  });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const requests: string[] = [],
    writes: string[] = [],
    errors: string[] = [];
  const origin = 'http://swarm.test';
  let finalRead = false;
  let finalAttempts = 0;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => void d.dismiss());
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin && url.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
    if (route.request().method() !== 'GET') writes.push(url.pathname);
    if (url.origin !== origin || !url.pathname.startsWith('/api/conversations/'))
      return route.abort();
    const id = url.pathname.split('/').at(-1),
      runId = url.searchParams.get('runId');
    requests.push(runId || '');
    if (runId?.startsWith('member')) {
      if (runId === 'member69' && finalRead && ++finalAttempts === 1)
        return route.fulfill({ status: 503, json: { error: 'transient' } });
      const status = runId === 'member69' && !finalRead ? 'running' : 'completed';
      return route.fulfill({
        json: { conversation: { id }, runs: [{ id: runId, status }], events: [] },
      });
    }
    return route.fulfill({
      json: {
        conversation: { id },
        taskBoard: { id: runId, tasks: [] },
        streams: [],
        events: [
          {
            id: 1,
            runId: 'other',
            conversationId: id,
            type: 'assistant.message',
            data: { text: 'unrelated text' },
            createdAt: 2,
          },
          {
            id: 2,
            runId,
            conversationId: id,
            type: 'assistant.message',
            data: { text: '来自 ' + runId + ' 的反馈' },
            createdAt: 3,
          },
          ...(runId === 'editor'
            ? [
                {
                  id: 3,
                  runId,
                  conversationId: id,
                  type: 'plan.resumed',
                  data: { phase: 'queued', steps: 0, attempt: 1, member: true },
                  createdAt: 4,
                },
              ]
            : []),
        ],
        inputs:
          runId === 'critic'
            ? [
                {
                  conversationId: id,
                  runId,
                  kind: 'question',
                  status: 'pending',
                  id: 'pending',
                  payload: { question: '请提供最终版本' },
                },
              ]
            : [],
      },
    });
  });
  await page.goto(origin);
  await page.addStyleTag({ content: uiStyles() });

  await page.addScriptTag({
    content: bundle.outputFiles.find((f: any) => f.path.endsWith('.js')).text,
  });
  const panel = page.getByRole('dialog');
  await expect(panel.getByText('请提供最终版本', { exact: true })).toBeVisible();
  await expect(panel.getByText('0/2', { exact: true })).toBeVisible();
  await expect(panel.getByText('unrelated text')).toHaveCount(0);
  assert.deepEqual([...new Set(requests)], ['critic']);
  const search = panel.getByRole('searchbox');
  await search.fill('编辑');
  await expect(panel.getByText('来自 editor 的反馈')).toBeVisible();
  await panel.getByText('停止此成员').click();
  assert.deepEqual(writes, []);
  await panel.getByRole('button', { name: /^讨论/ }).click();
  await expect(panel.getByText('请核验初稿', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '文稿编辑' }).click();
  await expect(panel.getByText('来自 editor 的反馈')).toBeVisible();
  await page.setViewportSize({ width: 375, height: 680 });
  await expect(panel.getByRole('searchbox')).toBeVisible();
  await expect(panel.locator('.swarm-split')).toHaveCSS('display', 'grid');
  const editorLog = panel.locator('.swarm-inspector .activity');
  await expect(editorLog.locator('.activity-preview')).toContainText('子任务重启后接续 #1');
  await editorLog.locator(':scope > summary').click();
  await expect(editorLog.locator('.plan-step-label')).toHaveText(
    '子任务重启后接续 #1 · 已排队，等待首次模型请求 · 保留 0 步',
  );
  await expect(editorLog.locator('.plan-step-label')).toBeVisible();
  for (const selector of ['.swarm-modal', '.swarm-top', '.swarm-focus', '.swarm-title']) {
    assert(
      await page.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      selector + ' fits narrow screen',
    );
  }
  await panel.getByRole('combobox').selectOption('old');
  await expect(panel.getByText('来自 prior 的反馈')).toBeVisible();
  await expect(panel.getByText('文稿编辑')).toHaveCount(0);
  await expect(panel.getByText(/子任务重启后接续/)).toHaveCount(0);
  await expect(panel.getByText('停止此成员')).toHaveCount(0);
  await page.evaluate(() => (window as any).showEmpty());
  await panel.getByText('编写协作任务').click();
  assert(await page.evaluate(() => (window as any).composed));
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await page.evaluate(() => (window as any).members(false));
  await expect(page.locator('#member-count')).toContainText('70 running', { timeout: 20000 });
  requests.length = 0;
  finalRead = true;
  await page.evaluate(() => (window as any).members(true));
  await expect(page.locator('#member-count')).toContainText('部分成员');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.locator('#member-count')).toContainText('70 completed');
  assert.deepEqual(requests, ['member69', 'member69']);
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
});
