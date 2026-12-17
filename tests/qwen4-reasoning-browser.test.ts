import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('Qwen4 and DeepSeek share one reasoning control across model changes and live requests', async (t) => {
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
      contents: `
      import {createRoot} from 'react-dom/client';
      import {useRef,useState} from 'react';
      import {Composer} from './src/components/Composer';
      import {Activity} from './src/components/Message';
      import {SettingsPage} from './src/pages/Settings';
      import {qwen4Efforts} from './shared/model-metadata';
      import './src/chat-ux.css';
      const local={id:'local',name:'Qwen4 本地 · 1M 超长',model:'Qwen4',transport:'openai-chat',
        baseUrl:'http://localhost:9999',reasoningFormat:'qwen4',reasoning:'none',efforts:qwen4Efforts,
        contextWindow:1048576,maxOutputTokens:8192,timeoutMs:300000,prices:{},vision:false};
      const cloud={...local,id:'cloud',name:'Cloud',model:'Cloud model',baseUrl:'https://cloud.invalid',
        reasoningFormat:'deepseek',reasoning:'high',efforts:['auto','high','max']};
      const settings={profiles:[local,cloud],defaultProfileId:'local',commandBackend:'approval-host',
        mcp:[],embedding:{},editVersion:'1'};
      const c={id:'chat',profileId:local.id,reasoning:'none',permission:'ask'};
      function App(){
        const [conversation,setConversation]=useState(),[run,setRun]=useState();
        window.start=()=>setRun({id:'task',conversationId:c.id,profileId:conversation.profileId,reasoning:'auto',
          depth:0,status:'running',effectiveReasoning:conversation.profileId==='local'?'low':undefined});
        window.finish=()=>setRun(null);
        const update=async (patch,id)=>{
          window.last={patch,id};
          setConversation(current=>({...current,...patch}));
        };
        return <>{run && <Activity zh t={s=>s} events={[{id:1,type:'model.started',
          data:{model:'Qwen4',effectiveReasoning:run.effectiveReasoning}}]}/>}
          <Composer ready zh t={s=>s} draft="" draftRef={useRef(null)} upload={useRef(null)}
          state={{settings}} conversation={conversation} running={!!run} run={run}
          profile={settings.profiles.find(p=>p.id===conversation?.profileId)}
          ensureConversation={async()=>{if(!conversation)setConversation(c);return c.id}}
          action={fn=>fn()} update={update}/></>;
      }
      const root=createRoot(document.getElementById('root'));
      root.render(<App/>);
      window.settings=()=>root.render(<SettingsPage settings={settings} language="zh" t={s=>s}
        notify={text=>window.notice=text} refresh={async()=>{}}/>);`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    jsx: 'automatic',
    outdir: 'fixture',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => {
    t.diagnostic(error.message);
    errors.push(error.message);
  });
  let saved: any;
  await page.route('**/*', (route) => {
    const req = route.request();
    if (req.url() === 'https://fixture.invalid/' && req.isNavigationRequest())
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><main class="app" id="root" style="display:block;padding-top:350px"></main>',
      });
    if (req.url() === 'https://fixture.invalid/api/settings/video-accounts')
      return route.fulfill({ json: { accounts: [], revision: 0, conversations: [] } });
    if (req.url() === 'https://fixture.invalid/api/settings' && req.method() === 'PATCH') {
      saved = req.postDataJSON();
      return route.fulfill({
        json: { ...saved, embedding: {}, mcp: [], defaultProfileId: 'local', editVersion: '2' },
      });
    }
    return route.abort();
  });
  await page.goto('https://fixture.invalid/');
  await page.addStyleTag({ content: uiStyles() });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const effort = page.locator('.composer-controls').getByRole('button', { name: /^思考/ });
  const more = button('更多输入选项');
  const checkPlacement = async () => {
    await expect(effort).toBeVisible();
    await expect(page.locator('.composer-controls .control-chip').nth(1)).toContainText('思考');
    await expect(more).toHaveAttribute('title', '输入建议与协作');
    await more.click();
    await expect(page.locator('#composer-options')).toContainText('输入建议');
    await expect(page.locator('#composer-options')).toContainText('协作');
    await expect(page.getByRole('button', { name: /^思考/ })).toHaveCount(1);
    await more.click();
  };
  const expected = ['自动', '关闭', '轻度', '充分', '极高'];
  await expect(effort).toContainText('关闭');
  await effort.click();
  await expect(page.locator('.effort-stops button')).toHaveText(expected);
  await button('自动').click();
  assert.deepEqual(await page.evaluate('window.last'), {
    id: 'chat',
    patch: { reasoning: 'auto' },
  });
  await page.evaluate('window.start()');
  await expect(page.locator('.activity-preview')).toContainText('Qwen4 · 推理 · 轻度');
  await expect(effort).toContainText(/自动.*轻度/);
  await effort.click();
  await expect(page.locator('.control-description')).toContainText('按任务');
  await expect(page.locator('.control-note')).toContainText('下一次主模型请求');
  for (const [label, reasoning] of [
    ['轻度', 'low'],
    ['充分', 'high'],
    ['极高', 'max'],
    ['关闭', 'none'],
  ]) {
    await button(label).click();
    await expect(effort).toContainText(label);
    assert.deepEqual(await page.evaluate('window.last'), {
      id: 'chat',
      patch: { reasoning, liveRunId: 'task' },
    });
    await effort.click();
  }
  await page.keyboard.press('Escape');
  await page.evaluate('window.finish()');
  await button('Qwen4 本地 · 1M 超长').click();
  await page.locator('.model-option').filter({ hasText: 'Cloud' }).click();
  assert.deepEqual(await page.evaluate('window.last'), {
    id: 'chat',
    patch: { profileId: 'cloud', reasoning: 'auto' },
  });
  await page.keyboard.press('Escape');
  await checkPlacement();
  await expect(effort).toContainText('自动');
  await page.evaluate('window.start()');
  await effort.click();
  await expect(page.locator('.effort-stops button')).toHaveText(['自动', '充分', '极高']);
  await expect(page.locator('.control-description')).toContainText('默认推理设置');
  await expect(page.locator('.control-note')).toContainText('下一次主模型请求');
  await button('充分').click();
  await expect(effort).toContainText('充分');
  assert.deepEqual(await page.evaluate('window.last'), {
    id: 'chat',
    patch: { reasoning: 'high', liveRunId: 'task' },
  });
  await page.evaluate('window.finish()');
  await page.setViewportSize({ width: 360, height: 740 });
  await checkPlacement();
  await button('Cloud').click();
  await page.locator('.model-option').filter({ hasText: 'Qwen4' }).click();
  assert.deepEqual(await page.evaluate('window.last'), {
    id: 'chat',
    patch: { profileId: 'local', reasoning: 'none' },
  });
  await page.keyboard.press('Escape');
  await checkPlacement();
  await effort.click();
  const bounds = await page.locator('.control-popover').boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 360);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1000, height: 780 });
  await page.evaluate('window.settings()');
  const format = page.getByRole('combobox', { name: /Reasoning protocol/ });
  const initial = page.getByRole('combobox', { name: /默认推理强度/ });
  await expect(format).toHaveValue('qwen4');
  await format.selectOption('none');
  await expect(initial).toHaveCount(0);
  await format.selectOption('qwen4');
  await expect(initial.locator('option')).toHaveText(expected);
  await expect(initial).toHaveValue('none');
  await initial.selectOption('auto');
  await button('save').click();
  await expect.poll(() => page.evaluate('window.notice')).toBe('设置已保存');
  assert.equal(saved.profiles[0].reasoning, 'auto');
  assert.equal(saved.profiles[0].reasoningFormat, 'qwen4');
  assert.deepEqual(saved.profiles[0].efforts, ['auto', 'none', 'low', 'high', 'max']);
  assert.equal(saved.profiles[1].reasoning, 'high');
  assert.deepEqual(errors, []);
});
