import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

async function openBoard(
  t: TestContext,
  scenario:
    | 'history'
    | 'multiple'
    | 'paged'
    | 'review'
    | 'supplement'
    | 'live'
    | 'rescope'
    | 'cancelled' = 'history',
) {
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
        if (${scenario === 'live'}) detail = {...detail,
          runs:[oldest,prior,{...recent,status:'running'}],
          inputs:[{status:'pending'}], previousTaskBoards:[{...board,previousVerified:1},archive]};
        if (${scenario === 'paged'}) detail = {...detail,
          runs:[{...prior,id:'past'},{...prior,id:'cursor'},oldest,prior,recent],
          taskBoard:current,previousTaskBoards:[board,archive,{...archive,id:'cursor'}],
          nextTaskBoardCursor:'cursor'};
        if (${scenario === 'review'}) detail = {...detail,
          runs:[oldest,prior,{...recent,status:'running'}],
          previousTaskBoards:[board,archive].map(p=>({...p,canRecheck:true,modelReviewEnabled:false,tasks:[
            {...p.tasks[0],status:'done',gap:'artifact-check'}]}))};
        if (${scenario === 'supplement'}) detail={...detail,previousTaskBoards:[{...board,canRecheck:true,
          canSupplement:true,modelReviewEnabled:true,modelReviewState:'limited',
          tasks:[{...task,status:'done',gap:'artifact-check'}]}]};
        if (${scenario === 'rescope'}) {
          const entry={userEventId:27,revision:14,reason:'Use the interactive preview',replacementIds:['pending']};
          detail={...detail,
            taskBoard:{...current,canContinue:false,tasks:current.tasks.map(t=>({...t,status:'done'})),
              superseded:[
                {...entry, task:{...task,id:'legacy',title:'Legacy export',status:'blocked',note:'Prior finding',evidence:[22,26],verification:{eventId:29}}},
                {...entry, task:{...task,id:'audit',title:'Legacy QA',status:'pending'}},
                {...entry, userEventId:31,revision:16,reason:'Keep the preview local',replacementIds:['proof'],
                 task:{...task,id:'publish',title:'Publish to '+ 'X'.repeat(250),status:'done'}}
              ]},
            previousTaskBoards:[{...board,superseded:[{...entry,userEventId:4,revision:8,reason:'Previous goal',task:{...task,id:'legacy',title:'Old request'}}]}]};
        }
        if (${scenario === 'cancelled'}) {
          const entry={userEventId:27,revision:14,reason:'User cancelled delivery',replacementIds:[],
            task:{...task,id:'withdrawn',title:'Cancelled export',status:'blocked',evidence:[24]}};
          const cancelled={...current,tasks:[],canRecheck:true,canSupplement:true,modelReviewEnabled:true,
            previousVerified:1,superseded:[entry]};
          detail={...detail,taskBoard:cancelled};
          window.changeTurn=()=>{detail={...detail, taskBoard:{id:'empty',revision:0,tasks:[]},
            previousTaskBoards:[cancelled,board], runs:[prior,recent,{...recent,id:'empty'}]};mount()};
        }
        window.reviews=[];
        async function review(id, automatic,revision,supplement) {
          window.reviews.push([...arguments]);
          const previous = detail.previousTaskBoards.find(p=>p.id===id);
          if(!previous) throw new Error('No such board');
          const pending = (automatic || previous.canSupplement && !supplement) && id==='old';
          const result = {...previous,canSupplement:supplement ? false : previous.canSupplement,tasks:previous.tasks.map(task=>({...task,
            gap:pending?'artifact-check':undefined,
            autoReview:{state:pending?'candidate':'verified',checkedAt:1700000000000,
              laterRunId:'new',evidence:pending?[]:[411],references:[301],matched:id==='old'?0:1,total:1,
              recheck:id==='old' && !pending ? {state:'passed',reason:'Current report passed',
                files:2,bytes:8100000,segmented:1,receipts:[489,501],
                checkedPaths:['@0/long/'+ 'folder'.repeat(42) + '/report.html','@0/input.txt']} : undefined}
          }))};
          detail={...detail,previousTaskBoards:detail.previousTaskBoards.map(p=>p.id===id?result:p)};
          mount();
          return {board:result};
        }
        window.settings=[];
        async function changeModel(id,enabled,revision,shareProjectChecks) {
          window.settings.push(shareProjectChecks===undefined?[id,enabled,revision]:[id,enabled,revision,shareProjectChecks]);
          detail={...detail,previousTaskBoards:detail.previousTaskBoards.map(p=>({
            ...p,modelReviewEnabled:enabled,
            shareProjectChecks:enabled && (shareProjectChecks??p.shareProjectChecks??false),
            modelReviewState:p.id===id?'complete':undefined,
            tasks:p.id===id?p.tasks.map(task=>({...task,autoReview:{
              ...task.autoReview,model:{verdict:'supported',reason:'Check independent evidence'}
            }})):p.tasks
          }))};
          mount();
          return {board:detail.previousTaskBoards.find(p=>p.id===id)};
        }
        window.sent=[];
        async function send(id, revision) {
          window.sent.push([id,revision]);
          if(window.sent.length===1) throw new Error('Plan changed');
          return new Promise(resolve=>window.finish=resolve);
        }
        const mount=()=>app.render(<><TaskBoardPanel detail={detail} language="zh" onContinue={send}
          onRecheck={(...args)=>review(...args)} onModelReviewChange={changeModel}/>
          <TaskProgress detail={detail} run={detail.runs.at(-1)} zh onInspect={inspectTaskBoard}/></>);
        window.mount=mount;
        window.startPlan=()=>{detail={...detail, taskBoard:current};mount()};
        window.inspect=inspectTaskBoard;
        window.idle=()=>{detail={...detail,runs:[oldest,prior,recent]};mount()};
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
  const body =
    '<!doctype html><main id="root" style="padding:12px"></main><style>#root .task-progress {margin-top:360px}</style>';
  if (scenario === 'paged') {
    await page.route('https://board.test/', (route) =>
      route.fulfill({ contentType: 'text/html', body }),
    );
    await page.goto('https://board.test/');
  } else await page.setContent(body);
  await page.addStyleTag({ content: uiStyles() });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return page;
}

test('historical progress previews in place and continuation requires a deliberate click', async (t) => {
  const page = await openBoard(t);
  if (!page) return;
  const link = page.locator('.task-progress-toggle');
  const summary = page.locator('.task-board > summary');
  const button = page.locator('.task-board-action button');
  await expect(link).toContainText('第 1 轮');
  await expect(button).toBeHidden();
  await link.click();
  await expect(link).toHaveAttribute('aria-expanded', 'true');
  await expect(button).toBeHidden();
  await expect(page.locator('.task-progress-item')).toContainText('已暂停');
  await link.press('Escape');
  await expect(link).toBeFocused();
  await expect(link).toHaveAttribute('aria-expanded', 'false');
  await link.click();
  await page.getByRole('button', { name: '查看完整计划' }).click();
  await expect(summary).toBeFocused();
  await expect(button).toBeVisible();
  await summary.click();
  await page.evaluate(() => (window as any).mount());
  await expect(button).toBeHidden();
  await link.click();
  await page.locator('.task-progress-details').click();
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

test('scope changes preserve evidence outside active counts, actions and task shortcuts', async (t) => {
  const page = await openBoard(t, 'rescope');
  if (!page) return;
  const board = page.locator('details.task-board');
  const summary = board.locator(':scope > summary');
  const archive = board.locator('.task-board-changes');
  const toggle = archive.locator(':scope > summary');
  const picker = board.locator('.task-board-picker');
  await expect(summary).toContainText('已完成 2/2');
  await expect(summary).not.toContainText('受阻');
  await expect(page.locator('.task-progress-toggle')).toContainText('2/2');
  await summary.click();
  await expect(board.locator('.task-board-row')).toHaveCount(2);
  await expect(board.locator('.task-board-action')).toHaveCount(0);
  await expect(toggle).toContainText('已移出 3 项');
  await expect(archive).toHaveJSProperty('open', false);
  await toggle.click();
  const groups = archive.locator('.task-board-change');
  await expect(groups).toHaveCount(2);
  await expect(groups.first()).toContainText('用户消息 #31');
  await expect(groups.last()).toContainText('Use the interactive preview');
  await expect(groups.last()).toContainText('改为 · Current draft');
  await expect(archive.locator('[data-task-id],button,a')).toHaveCount(0);
  await archive.getByText('Legacy export', { exact: true }).click();
  await expect(archive.getByText('移出时 · 受阻', { exact: false })).toBeVisible();
  await expect(archive.getByText('证据事件 · 22, 26')).toBeVisible();
  await page.evaluate(() => (window as any).mount());
  await expect(archive.getByText('核验事件 · 29')).toBeVisible();
  await expect(archive.getByText('Prior finding')).toBeVisible();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await picker.selectOption('old');
  await expect(archive).toHaveJSProperty('open', false);
  await toggle.click();
  await expect(archive).toContainText('Previous goal');
  await expect(archive).not.toContainText('Legacy export');
  await picker.selectOption('new');
  await expect(archive).toHaveJSProperty('open', false);
  await summary.click();
  await page.evaluate(() => (window as any).inspect({ boardId: 'new', taskId: 'legacy' }));
  await expect(board).toHaveJSProperty('open', false);
  await page.evaluate(() => (window as any).inspect({ boardId: 'new', taskId: 'proof' }));
  await expect(board.locator('[data-task-id="proof"] > summary')).toBeFocused();
  await expect(archive).toHaveJSProperty('open', false);
  assert.deepEqual(await page.evaluate(() => [(window as any).sent, (window as any).reviews]), [
    [],
    [],
  ]);
});

test('fully cancelled plans retain history across turns without completion counts or review actions', async (t) => {
  const page = await openBoard(t, 'cancelled');
  if (!page) return;
  const board = page.locator('details.task-board');
  const summary = board.locator(':scope > summary');
  const changes = board.locator('.task-board-changes');
  const link = page.locator('.task-progress-toggle');
  for (const prior of [false, true]) {
    if (prior) await page.evaluate(() => (window as any).changeTurn());
    await expect(summary).toContainText(prior ? '此前计划变更' : '任务计划');
    await expect(summary).toContainText('已取消 1 项');
    await expect(link).toContainText('已取消 1 项');
    await expect(link).not.toContainText('0/0');
    await expect(page.locator('.task-progress-counts')).toHaveCount(0);
    await link.click();
    await expect(page.locator('.task-progress-panel')).toContainText('已无活动任务');
    await page.locator('.task-progress-details').click();
    await expect(summary).toBeFocused();
    await expect(board).not.toContainText(/已完成|全部 0 项|1\/0|0\/0|改为 ·|已替换/);
    await expect(
      board.locator('.task-board-action, .task-board-review, .task-board-row'),
    ).toHaveCount(0);
    await changes.locator(':scope > summary').click();
    await expect(changes.getByText('已取消', { exact: true })).toBeVisible();
    await expect(changes.getByText('User cancelled delivery')).toBeVisible();
    await changes.getByText('Cancelled export', { exact: true }).click();
    await expect(changes.getByText('证据事件 · 24')).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await board.locator('.task-board-picker').selectOption('old');
    await expect(board.locator('.task-board-action')).toBeVisible();
  }
  assert.deepEqual(await page.evaluate(() => [(window as any).sent, (window as any).reviews]), [
    [],
    [],
  ]);
});

test('a live turn without a board previews history without switching the transcript or mixing task IDs', async (t) => {
  const page = await openBoard(t, 'live');
  if (!page) return;
  const panel = page.locator('details.task-board');
  const summary = panel.locator(':scope > summary');
  const picker = panel.locator('select.task-board-picker');
  const link = page.locator('.task-progress-toggle');
  const preview = page.locator('.task-progress-panel');
  await expect(link).toContainText('本轮暂无任务板');
  await expect(link).toContainText('预览第 2 轮');
  await summary.click();
  await picker.selectOption('first');
  await summary.click();
  await link.click();
  await expect(panel).toHaveJSProperty('open', false);
  await expect(picker).toHaveValue('first');
  await expect(preview).toContainText('第 2 轮');
  await expect(preview).toContainText('上次产物核验通过 1/1');
  await expect(preview).not.toContainText('等待你的处理');
  await expect(preview).toContainText('已暂停');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(() => (window as any).mount());
  await expect(preview).toBeVisible();
  await link.click();
  await expect(preview).toBeHidden();
  await link.click();
  await page.locator('.task-progress-item').click();
  await expect(picker).toHaveValue('old');
  await expect(panel).toHaveJSProperty('open', true);
  await expect(panel.locator('.task-board-row')).toHaveJSProperty('open', true);
  await expect(panel.locator('.task-board-row > summary')).toBeFocused();
  await expect(preview).toBeHidden();
  await link.click();
  await page.evaluate(() => (window as any).startPlan());
  await expect(link).toHaveAttribute('aria-expanded', 'false');
  await expect(link).not.toContainText('预览第');
  await page.evaluate(() => (window as any).inspect({ boardId: 'old', taskId: 'pending' }));
  await expect(panel).toHaveJSProperty('open', false);
  await expect(picker).toHaveValue('new');
  await link.click();
  await expect(preview).toContainText('Current draft');
  await expect(preview).not.toContainText('Long title');
  await page.mouse.click(3, 3);
  await expect(preview).toBeHidden();
  assert.deepEqual(await page.evaluate(() => [(window as any).sent, (window as any).reviews]), [
    [],
    [],
  ]);
});

test('idle evidence checks stay read-only and preserve the selected plan after verification', async (t) => {
  const page = await openBoard(t, 'review');
  if (!page) return;
  const panel = page.locator('details.task-board');
  const summary = panel.locator(':scope > summary');
  const picker = panel.locator('select.task-board-picker');
  const row = panel.locator('details.task-board-row');
  const reviews = () => page.evaluate(() => (window as any).reviews);
  await expect(summary).toContainText('全部 1 项待复核');
  assert.deepEqual(await reviews(), []);
  await page.evaluate(() => (window as any).idle());
  await expect(row).toContainText('后续提及（仅线索） · 301');
  await expect(panel).toHaveJSProperty('open', false);
  await expect(summary).toContainText('全部 1 项待复核');
  await summary.click();
  await row.locator('summary').click();
  await expect(row).toContainText('已有产物，缺少匹配的验收证据');
  await expect(row).not.toContainText('核对证据事件');
  await page.evaluate(() => (window as any).mount());
  assert.deepEqual(await reviews(), [['old', true, 11]]);
  const model = panel.getByRole('checkbox', { name: '自动用会话模型复核存疑项' });
  const sharing = panel.getByRole('checkbox', { name: '与同项目对话共享检查回执' });
  await expect(sharing).toHaveCount(0);
  await expect(panel.locator('.task-board-supplement')).toHaveCount(0);
  await expect(model).not.toBeChecked();
  await expect(panel.locator('#task-board-model-notice')).toContainText('产物片段');
  await expect(panel.locator('#task-board-model-notice')).toContainText('验收条件');
  await expect(panel.locator('#task-board-model-notice')).toContainText('相关后续记录');
  await expect(panel.locator('#task-board-model-notice')).toContainText('可能产生费用');
  assert.deepEqual(await page.evaluate(() => (window as any).settings), []);
  await model.check();
  await expect(sharing).not.toBeChecked();
  await expect(panel.locator('#task-board-sharing-notice')).toContainText('不会共享聊天内容');
  await sharing.check();
  await expect(sharing).toBeChecked();
  await sharing.uncheck();
  await expect(model).toBeChecked();
  await sharing.check();
  await expect(row).toContainText('模型建议复用');
  await expect(row).toContainText('Check independent evidence');
  await expect(summary).toContainText('全部 1 项待复核');
  await model.uncheck();
  await expect(sharing).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => (window as any).settings), [
    ['old', true, 11],
    ['old', true, 11, true],
    ['old', true, 11, false],
    ['old', true, 11, true],
    ['old', false, 11, false],
  ]);
  await panel.getByRole('button', { name: '只读复查' }).click();
  await expect(row).toContainText('核对证据事件 · 411');
  await expect(row).toHaveJSProperty('open', true);
  await expect(row).not.toContainText('匹配 0/1');
  await expect(row.locator(':scope > summary')).toContainText('新版核验通过');
  await expect(row).toContainText('核验回执 · 489, 501');
  await expect(row).toContainText('分段读取 1 个');
  await expect(row).toContainText('8.1 MB');
  await expect(row).toContainText('自动计入完成进度');
  const paths = row.locator('.task-board-checked-paths');
  await expect(paths).toHaveJSProperty('open', false);
  await paths.locator('summary').click();
  await expect(paths.locator('code')).toHaveCount(2);
  await page.evaluate(() => (window as any).mount());
  await expect(paths).toHaveJSProperty('open', true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await expect(summary).not.toContainText('未完成');
  await expect(summary).toContainText('其中自动核验 1');
  await expect(panel.locator('.task-board-action')).toHaveCount(0);
  await expect(page.locator('.task-progress-toggle')).not.toContainText('未完成');
  await picker.selectOption('first');
  await expect(row.locator('summary')).toContainText('自动核验通过');
  await expect(row).toContainText('匹配 1/1');
  await expect(picker).toHaveValue('first');
  await expect(picker.locator('option')).toHaveCount(2);
  await expect(picker.locator('option[value="old"]')).toContainText('已核对');
  assert.deepEqual(await reviews(), [
    ['old', true, 11],
    ['old', false, 11],
    ['first', true, 7],
  ]);
  // Changing a conversation-wide permission refreshes a previously viewed
  // board only when the user returns to it. A normal rerender stays idempotent.
  await model.check();
  await sharing.check();
  await page.evaluate(() => (window as any).mount());
  assert.equal((await reviews()).length, 3);
  await picker.selectOption('old');
  await expect(summary).toContainText('全部 1 项待复核');
  assert.equal((await reviews()).length, 4);
  assert.deepEqual((await reviews()).at(-1), ['old', true, 11]);
  assert.deepEqual(await page.evaluate(() => (window as any).sent), []);
});

test('only a deliberate extra-check click sets the paid supplement flag, even on a double click', async (t) => {
  const page = await openBoard(t, 'supplement');
  if (!page) return;
  const panel = page.locator('details.task-board');
  const reviews = () => page.evaluate(() => (window as any).reviews);
  await panel.locator(':scope > summary').click();
  const extra = panel.getByRole('button', { name: '补充核验一次 · 可能计费' });
  await expect(panel.locator('.task-board-evidence')).toHaveCount(1);
  await expect(extra).toBeEnabled();
  await expect(panel.locator('#task-board-supplement-notice')).toContainText('单独计费');
  await expect(panel.locator('#task-board-supplement-notice')).toContainText('24 小时内限 1 次');
  await page.evaluate(() => (window as any).mount());
  assert.deepEqual(await reviews(), [['old', true, 11]]);
  await panel.getByRole('button', { name: '只读复查' }).click();
  await expect(extra).toBeEnabled();
  assert.deepEqual(await reviews(), [
    ['old', true, 11],
    ['old', false, 11],
  ]);
  await extra.evaluate((el) => {
    (el as HTMLButtonElement).click();
    (el as HTMLButtonElement).click();
  });
  await expect(extra).toHaveCount(0);
  await page.evaluate(() => (window as any).mount());
  assert.deepEqual(await reviews(), [
    ['old', true, 11],
    ['old', false, 11],
    ['old', false, 11, true],
  ]);
  assert.deepEqual(await page.evaluate(() => (window as any).sent), []);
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
