import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

async function openBoard(t: TestContext, scenario: 'history' | 'multiple' | 'paged' = 'history') {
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
        import {TaskBoardPanel,inspectTaskBoard} from './src/components/TaskBoardPanel';
        import {TaskProgress} from './src/components/TaskProgress';
        const app = createRoot(document.getElementById('root'));
        const prior = {id:'old',status:'interrupted',conversationId:'local'};
        const recent = {id:'new',status:'completed',conversationId:'local'};
        const task = {id:'pending',status:'running',title:'Long title '+ 'A'.repeat(300),
          acceptance:'Check results',evidence:[],dependsOn:[],owner:'old'};
        const board = {id:'old',revision:11,tasks:[task],canContinue:true};
        let detail = {conversation:{id:'local'},runs:[prior,recent],previousTaskBoards:[board],
          taskBoard:{id:'new',revision:0,tasks:[]},events:[],inputs:[],unknownEffects:[]};
        const oldest = {id:'first',status:'failed',conversationId:'local'};
        const archive = {id:'first',revision:7,canContinue:true,
          tasks:[{...task,title:'Older work',owner:'first'}]};
        const current = {id:'new',revision:17,canContinue:true,tasks:[
          {...task,owner:'new',title:'Current draft',acceptance:'Check draft'},
          {...task,owner:null,id:'proof',title:'Current verification',status:'pending',
            acceptance:'Check verification',dependsOn:['pending']}]};
        if (${scenario === 'multiple'}) detail = {...detail, runs:[oldest,prior,{...recent,status:'running'}],
          taskBoard:current,previousTaskBoards:[board,archive]};
        if (${scenario === 'paged'}) detail = {...detail,
          runs:[{...prior,id:'past'},{...prior,id:'cursor'},oldest,prior,recent],
          taskBoard:current,previousTaskBoards:[board,archive,{...archive,id:'cursor'}],
          nextTaskBoardCursor:'cursor'};
        window.sent=[];
        async function send(id, revision) {
          window.sent.push([id,revision]);
          if(window.sent.length===1) throw new Error('Plan changed');
          return new Promise(resolve=>window.finish=resolve);
        }
        const mount=()=>app.render(<><TaskBoardPanel detail={detail} language="zh" onContinue={send}/>
          <TaskProgress detail={detail} run={detail.runs.at(-1)} zh onInspect={inspectTaskBoard}/></>);
        window.mount=mount;
        window.refresh=()=>{
          detail={...detail,runs:[oldest,prior,{...recent,status:'interrupted'}],
            previousTaskBoards:[board,{...archive,revision:8,
              tasks:[{...archive.tasks[0],title:'Older work updated'}]}]};
          mount();
        };
        window.nextTurn=()=>{
          detail={...detail,runs:[...detail.runs,{...recent,id:'next',status:'running'}],
            previousTaskBoards:[current,...detail.previousTaskBoards],
            taskBoard:{id:'next',revision:1,tasks:[{...task,owner:'next',title:'New turn'}]}};
          mount();
        };
        mount();`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    write: false,
  });
  const page = await browser.newPage({ viewport: { width: 330, height: 720 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('https://board.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><main id="root" style="padding:12px"></main>',
    }),
  );
  await page.goto('https://board.test/');
  await page.addStyleTag({ content: uiStyles() });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return page;
}

test('historical task progress opens the right panel and continuation requires a deliberate click', async (t) => {
  const page = await openBoard(t);
  if (!page) return;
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

test('one board at a time, selection and expanded rows survive live updates until the next turn', async (t) => {
  const page = await openBoard(t, 'multiple');
  if (!page) return;
  const panel = page.locator('details.task-board');
  const summary = panel.locator(':scope > summary');
  const picker = panel.locator('select.task-board-picker');
  const rows = panel.locator('details.task-board-row');
  const action = panel.locator('.task-board-action button');
  const sent = () => page.evaluate(() => (window as any).sent);
  await expect(panel).toHaveCount(1);
  await summary.click();
  await expect(picker).toHaveValue('new');
  await expect(picker.locator('option')).toHaveCount(3);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Current draft');
  await rows.first().locator('summary').click();
  await expect(rows.first()).toHaveJSProperty('open', true);
  await expect(rows.last()).toHaveJSProperty('open', false);
  await rows.first().locator('summary').click();
  await expect(rows.first()).toHaveJSProperty('open', false);

  // The selected historical row deliberately shares its task ID with the main board.
  await picker.selectOption('first');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Older work');
  await expect(action).toBeDisabled();
  await rows.first().locator('summary').click();
  // The same immutable replacement of conversation details used after an SSE refresh.
  await page.evaluate(() => (window as any).refresh());
  await expect(rows.first()).toContainText('Older work updated');
  await expect(picker).toHaveValue('first');
  await expect(rows.first()).toHaveJSProperty('open', true);
  await expect(action).toBeEnabled();
  assert.deepEqual(await sent(), []);
  await action.click();
  await expect(page.getByRole('alert')).toContainText('Plan changed');
  assert.deepEqual(await sent(), [['first', 8]]);

  // The progress shortcut targets the main board even when history is selected and closed.
  await summary.click();
  await page.locator('.task-progress-toggle').click();
  await page.locator('.task-progress-item').filter({ hasText: 'Current verification' }).click();
  await expect(panel).toHaveJSProperty('open', true);
  await expect(picker).toHaveValue('new');
  await expect(rows.last()).toHaveJSProperty('open', true);
  await expect(rows.last()).toContainText('Current verification');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await picker.selectOption('old');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Long title');
  await rows.first().locator('summary').click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.evaluate(() => (window as any).nextTurn());
  await expect(panel).toHaveCount(1);
  await expect(picker).toHaveValue('next');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('New turn');
  await expect(rows.first()).toHaveJSProperty('open', false);
  assert.deepEqual(await sent(), [['first', 8]]);
});

test('loading a fourth historical board leaves the selected board and row untouched', async (t) => {
  const page = await openBoard(t, 'paged');
  if (!page) return;
  const requests: string[] = [];
  await page.route('https://board.test/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    requests.push(req.method() + ' ' + url.pathname + url.search);
    await route.fulfill({
      json: {
        previousTaskBoards: [
          {
            id: 'past',
            revision: 5,
            canContinue: true,
            tasks: [
              {
                id: 'pending',
                status: 'pending',
                owner: null,
                title: 'Fourth historical board',
                acceptance: 'Check prior work',
                evidence: [],
                dependsOn: [],
              },
            ],
          },
        ],
        nextTaskBoardCursor: null,
      },
    });
  });
  const picker = page.locator('select.task-board-picker');
  const row = page.locator('details.task-board-row');
  const more = page.getByRole('button', { name: '加载更早计划' });
  await page.locator('details.task-board > summary').click();
  await expect(picker.locator('option')).toHaveCount(4);
  await picker.selectOption('old');
  await row.locator('summary').click();
  await expect(row).toHaveJSProperty('open', true);
  assert.deepEqual(requests, []);
  await more.click();
  await expect(picker.locator('option')).toHaveCount(5);
  await expect(more).toHaveCount(0);
  assert.deepEqual(requests, ['GET /api/conversations/local/task-boards?beforeRunId=cursor']);
  await expect(picker).toHaveValue('old');
  await expect(row).toHaveJSProperty('open', true);
  await picker.selectOption('past');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Fourth historical board');
  await expect(row).toHaveJSProperty('open', false);
  assert.deepEqual(await page.evaluate(() => (window as any).sent), []);
  await page.locator('.task-board-action button').click();
  await expect(page.getByRole('alert')).toContainText('Plan changed');
  assert.deepEqual(await page.evaluate(() => (window as any).sent), [['past', 5]]);
});
