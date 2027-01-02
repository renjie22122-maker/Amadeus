import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('command controls distinguish host review from isolation and test only saved settings', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (e) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw e;
    return t.skip('Browser unavailable: ' + e);
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      contents: `
      import {createRoot} from 'react-dom/client';
      import {SettingsPage} from './src/pages/Settings';
      import {SecurityControl} from './src/components/SecurityControl';
      import {Activity,ModelRetryNotice} from './src/components/Message';
      const settings={commandBackend:'approval-host',mcp:[],embedding:{},profiles:[],defaultProfileId:'',editVersion:'1'};
      const root=createRoot(document.getElementById('root'));
      root.render(<SettingsPage settings={settings} initialSection="execution" language="zh" t={s=>s}
        notify={text=>window.notice=text} refresh={async()=>{}}/>);
      window.chat=policy=>root.render(<SecurityControl zh={false} settings={{...settings,hostCommandPolicy:policy}}
          conversation={{permission:'trusted',projectId:'demo'}} onChange={()=>{}}/>);
      window.continuous=(zh,enabled=true)=>root.render(<>
        <Activity zh={zh} t={s=>s} events={[
          ...['scope','handoff','work','verify'].map((action,id)=>({
            id,type:'plan.autocontinue',createdAt:1,data:{action,attempt:id+1,checked:2,remaining:3,taskId:'asset-'.repeat(12)}
          })),
          {id:4,type:'plan.resumed',createdAt:2,data:{phase:'transport',steps:6,attempt:2,checked:2,remaining:3}},
          {id:5,type:'plan.resumed',createdAt:3,data:{phase:'queued',steps:0,attempt:1,member:true}},
          {id:6,type:'plan.resumed',createdAt:4,data:{phase:'model',steps:1,attempt:1,checked:2,remaining:3,member:true}},
          {id:7,type:'plan.resumed',createdAt:5,data:{phase:'waiting',steps:12,attempt:2,checked:2,remaining:3,team:{members:4,waiting:2}}},
          {id:8,type:'plan.resumed',createdAt:6,data:{phase:'model',steps:2,attempt:1,revision:0,checked:0,remaining:0,team:{members:3,waiting:0}}}
        ]}/>
        <ModelRetryNotice zh={zh} event={{type:'model.reconnecting',data:{
          plugin:true,resumed:true,attempt:3,maxAttempts:36,retryAt:new Date(2038,0,1,0,5,15).getTime()
        }}}/>
        <SecurityControl zh={zh} settings={{...settings,recoveryPlugin:{mode:'all',resumeOnRestart:true,resumePlans:enabled}}}
          conversation={{permission:'auto',continuousReview:true,projectId:'demo'}} onChange={()=>{}}/>
      </>);`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'fixture',
    jsx: 'automatic',
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 768 },
    timezoneId: 'Asia/Shanghai',
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let saved,
    checks = 0;
  await page.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== 'https://fixture.invalid') return route.abort();
    if (req.isNavigationRequest())
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><main id="root"></main>',
      });
    if (url.pathname === '/api/settings/video-accounts')
      return route.fulfill({ json: { accounts: [], revision: 0, conversations: [] } });
    if (url.pathname === '/api/settings' && req.method() === 'PATCH') {
      saved = req.postDataJSON();
      return route.fulfill({
        json: {
          ...req.postDataJSON(),
          embedding: {},
          mcp: [],
          profiles: [],
          defaultProfileId: '',
          editVersion: '2',
        },
      });
    }
    if (url.pathname === '/api/execution/check') {
      checks++;
      assert.deepEqual(req.postDataJSON(), {});
      return route.fulfill({
        json: {
          backend: 'docker',
          ready: true,
          stdout: 'hidden-output',
          checks: [
            { id: 'start', status: 'passed' },
            { id: 'network', status: 'unverified' },
          ],
          policy: {
            backend: 'docker',
            network: 'deny',
            workspace: 'snapshot',
            limits: { memoryMiB: 512, pids: 128, cpus: 2 },
          },
          policyDigest: 'abc1234567890abc',
        },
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
  const run = page.getByRole('button', { name: '检查已保存的执行环境' });
  const save = page.getByRole('button', { name: 'save', exact: true });
  await expect(page.getByRole('radio', { name: /宿主执行 · 无沙箱/ })).toBeChecked();
  const workspace = page.getByRole('combobox', { name: /协作成员的可写工作区/ });
  await workspace.selectOption('git');
  await expect(workspace).toHaveValue('git');
  await page.getByRole('combobox', { name: /宿主命令限制/ }).selectOption('manual');
  await expect(workspace).toHaveValue('copy');
  await expect(workspace.locator('option[value="git"]')).toHaveJSProperty('disabled', true);
  await page
    .getByRole('group', { name: '持续目标累计预算' })
    .getByRole('spinbutton', { name: '模型请求次数' })
    .fill('45');
  await expect(page.locator('.execution-guard')).toContainText('持续值守时会暂缓');
  await page.getByRole('radio', { name: /Docker/ }).check();
  await page.getByRole('combobox', { name: /Docker 工作区/ }).selectOption('snapshot');
  await expect(run).toBeDisabled();
  const memory = page.getByRole('spinbutton', { name: /内存/ });
  await memory.fill('100');
  await save.click();
  await expect(memory).toHaveAttribute('aria-invalid', 'true');
  assert.equal(saved, undefined);
  await memory.fill('512');
  const recovery = page.getByRole('group', { name: '自动恢复插件' });
  const mode = recovery.getByRole('combobox');
  const restart = recovery.getByRole('checkbox', { name: /后台重启后/ });
  const resume = recovery.getByRole('checkbox', { name: '重启后接续任务板' });
  await expect(mode).toHaveValue('off');
  await expect(resume).toHaveCount(0);
  await mode.selectOption('unattended');
  await expect(resume).toHaveCount(0);
  await restart.check();
  await expect(resume).not.toBeChecked();
  await expect(resume).toHaveAccessibleDescription(/安全检查点.*Swarm.*子任务.*额外模型费用/);
  await resume.check();
  await restart.uncheck();
  await expect(resume).toHaveCount(0);
  await restart.check();
  await expect(resume).not.toBeChecked();
  await resume.check();
  await mode.selectOption('off');
  await expect(resume).toHaveCount(0);
  await mode.selectOption('all');
  await expect(resume).not.toBeChecked();
  await resume.check();
  const retries = recovery.locator('#recovery-retryMax');
  const minutes = recovery.locator('#recovery-windowMinutes');
  await expect(retries).toHaveValue('8');
  await expect(minutes).toHaveValue('90');
  await retries.fill('37');
  await minutes.fill('4321');
  await expect(retries).toHaveAttribute('aria-invalid', 'true');
  await expect(minutes).toHaveAttribute('aria-invalid', 'true');
  await save.click();
  assert.equal(saved, undefined);
  await retries.fill('36');
  await minutes.fill('4320');
  await save.click();
  await expect(run).toBeEnabled();
  assert.deepEqual(saved, {
    memberWorkspace: 'copy',
    goalBudget: { maxRequests: 45 },
    hostCommandPolicy: 'manual',
    commandBackend: 'docker',
    dockerWorkspace: 'snapshot',
    dockerLimits: { memoryMiB: 512, pids: 128, cpus: 2 },
    recoveryPlugin: {
      mode: 'all',
      resumeOnRestart: true,
      resumePlans: true,
      retryMax: 36,
      continueMax: 2,
      windowMinutes: 4320,
    },
  });
  assert.equal(checks, 0);
  await run.click();
  const report = page.locator('.execution-report');
  await expect(report).toContainText('未验证');
  await expect(report).toContainText('不会写回');
  await expect(report).toContainText('512 MiB');
  await expect(report).not.toContainText('hidden-output');
  assert.equal(checks, 1);
  assert.equal(
    await page
      .locator('.execution-modes,.docker-limits,.execution-report')
      .evaluateAll((els) => els.every((el) => el.scrollWidth <= el.clientWidth + 1)),
    true,
  );
  await page.getByRole('button', { name: '恢复资源默认值' }).click();
  await expect(memory).toHaveValue('1024');
  await expect(report).toHaveCount(0);
  await page.evaluate('window.chat("manual")');
  const permissions = page.locator('[data-command-control="permissions"]');
  await expect(permissions).toHaveAttribute('title', /No sandbox/);
  await permissions.click();
  await expect(page.locator('.execution-guard')).toContainText('needs manual approval');
  await page.evaluate('window.chat("deny")');
  await expect(page.locator('.execution-guard')).toContainText('blocked in every chat');
  await expect(page.locator('option[value="approval-host"]')).toHaveJSProperty('disabled', true);
  await page.clock.setFixedTime(new Date('2037-12-31T23:58:00+08:00'));
  for (const zh of [true, false]) {
    await page.evaluate((locale) => (window as any).continuous(locale), zh);
    const activity = page.locator('.activity');
    await expect(activity.locator('.activity-preview')).toContainText(
      zh
        ? 'Swarm 重启后接续 #2 · 接续子任务 4 个 · 全组等待中 2 个'
        : 'Swarm resumed after restart #2 · Subtasks resumed 4 · Waiting across team 2',
    );
    await activity.locator(':scope > summary').click();
    const labels = activity.locator('.plan-step-label');
    await expect(labels).toHaveCount(9);
    await expect(labels.nth(3)).toContainText(
      zh
        ? '自动接续 #4 · 核验已有产物 · 剩余 3 项 · 已核对 2 项'
        : 'Auto-continue #4 · Check existing outputs · 3 remaining · 2 checked',
    );
    await expect(labels.nth(4)).toContainText(
      zh
        ? '重启后接续 #2 · 连接重试 · 保留 6 步 · 剩余 3 项 · 已核对 2 项'
        : 'Resumed after restart #2 · Connection retry · 6 steps retained · 3 remaining · 2 checked',
    );
    await expect(labels.nth(5)).toContainText(
      zh ? '已排队，等待首次模型请求' : 'Queued for the first model request',
    );
    await expect(labels.nth(6)).toContainText(
      zh ? '子任务重启后接续 #1 · 模型请求' : 'Subtask resumed after restart #1 · Model request',
    );
    await expect(labels.nth(6)).not.toContainText(/剩余|remaining/);
    await expect(labels.last()).toContainText(zh ? '暂无任务板' : 'No task board');
    await expect(labels.last()).not.toContainText(/剩余|remaining/);
    await expect(labels.nth(7)).toContainText(
      zh
        ? '主任务 · 等待协作成员 · 保留 12 步 · 剩余 3 项'
        : 'Lead · Waiting for teammates · 12 steps retained · 3 remaining',
    );
    await expect(activity).not.toContainText('undefined');
    await expect(page.locator('.run-result')).toContainText(/2038.*00:05:15/);
    await expect(labels.first()).toContainText(zh ? '核对最新目标' : 'Check the latest goal');
    await expect(labels.nth(1)).toContainText(zh ? '接手未完成' : 'Pick up unfinished');
    await expect(labels.nth(2)).toContainText(zh ? '继续未完成' : 'Continue open work');
    assert.ok(
      await labels.evaluateAll((els) => els.every((el) => el.scrollWidth <= el.clientWidth + 1)),
    );
    await activity.locator(':scope > summary').click();
    await permissions.click();
    const panel = page.locator('.security-control');
    await expect(panel.getByRole('switch')).toBeChecked();
    await expect(panel).toContainText(
      zh ? '自动接续可执行的任务' : 'this run’s permissions and budget',
    );
    await expect(panel).toContainText(
      zh ? '不会唤醒历史任务' : 'manually stopped work stay stopped',
    );
    await expect(panel).toContainText(
      zh ? '重启接续已开启。Swarm' : 'Restart recovery is on. Swarm',
    );
    await page.evaluate((locale) => (window as any).continuous(locale, false), zh);
    await expect(panel).toContainText(zh ? '重启接续未开启' : 'Restart recovery is off');
    await page.keyboard.press('Escape');
  }
  await page.clock.setFixedTime(new Date('2038-01-01T00:01:00+08:00'));
  await page.evaluate('window.continuous(true)');
  await expect(page.locator('.run-result')).toContainText('预计重试时间 00:05:15');
  assert.deepEqual(errors, []);
});
