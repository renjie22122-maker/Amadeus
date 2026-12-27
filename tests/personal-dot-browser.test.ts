import test from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { composerFixture } from './composer-fixture.js';

test('floating assistant scopes drafts, modes, takeover, capture and voice to the visible chat', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, errors } = fixture;
  await page.setViewportSize({ width: 360, height: 590 });
  const chats = [
    { id: 'one', title: '项目甲' },
    { id: 'two', title: '项目乙' },
  ];
  let current = chats[0],
    running = true;
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await page.route('**/api/personal/dot**', (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice('/api/personal/dot'.length);
    if (path === '/status') return route.fulfill({ json: { active: running, bound: true } });
    if (!path)
      return route.fulfill({
        json: {
          bound: true,
          identity: { conversationId: current.id, name: 'Amadeus' },
          title: current.title,
          active: running,
          run: running
            ? { id: 'job', status: 'running', startedAt: Date.now() - 62000, step: 4 }
            : null,
          board: running ? { total: 4, done: 2, blocked: 1 } : null,
          pending: running ? 1 : 0,
          approvals: running ? 1 : 0,
          events: [{ type: 'assistant.message', id: 1, text: '上次对话' }],
          modelName: 'Fixture',
          profileId: 'profile',
          permission: 'ask',
          computerEnabled: current.id === 'one',
        },
      });
    if (path === '/conversations') return route.fulfill({ json: chats });
    if (path === '/projects') return route.fulfill({ json: [] });
    if (req.method() === 'POST') {
      const body = req.postDataJSON();
      posts.push({ path, body });
      if (path === '/binding') current = chats.find((c) => c.id === body.conversationId)!;
      if (path === '/one/runs/job/takeover') running = false;
      return route.fulfill({ json: { ok: true } });
    }
    errors.push('Unexpected request ' + path);
    return route.abort();
  });
  await page.route('**/api/media/services', (route) => route.fulfill({ json: [] }));
  await page.evaluate(`
    window.signals=[];
    window.amadeusDesktop={
      platform:'win32',openWritingApps:async()=>{},
      setDotCollapsed:async value=>{window.signals.push(value?'fold':'expand');return true},
      onCommand:fn=>{window.notifyDot=fn;return ()=>{}},
      openAgent:id=>window.signals.push('main:'+id),
      captureContext:()=>new Promise(resolve=>{window.signals.push('capture');window.finishCapture=()=>resolve('data:image/png;base64,AA==')})
    };
    window.AudioContext=class {async resume(){} async close(){}};
    Object.defineProperty(navigator,'mediaDevices',{value:{
      getUserMedia:()=>new Promise(resolve=>{
        window.signals.push('mic');
        window.grant=()=>resolve({getTracks:()=>[{stop:()=>window.signals.push('off')}]});
      })
    }});
    localStorage.setItem('agentdemo.draft.one','main-only');
    window.dot();
  `);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const text = page.getByRole('textbox', { name: '发送消息' });
  const tab = button('展开 Amadeus Dot');
  const signals = () => page.evaluate(() => (window as any).signals as string[]);
  const fits = async () =>
    assert.ok(
      await page
        .locator('.personal-dot')
        .evaluate(
          (el) => el.scrollWidth === el.clientWidth && el.scrollHeight <= el.clientHeight + 1,
        ),
    );
  await tab.click();
  await expect(text).toBeEnabled();
  await expect(text).toHaveValue('');
  await expect(page.getByText('计划 2/4 · 受阻 1')).toBeVisible();
  const tools = page.locator('.dot-tools');
  assert.ok(
    await tools.evaluate((el) => el.scrollWidth === el.clientWidth && el.clientHeight < 38),
  );
  await tools.getByRole('combobox').selectOption('摘要');
  await expect(page.getByRole('heading', { name: '摘要' })).toBeVisible();
  await button('聊天').click();
  await fits();
  await button('待处理 1 · 审批 1').click();
  assert.deepEqual(await signals(), ['expand', 'main:one']);
  assert.equal(posts.length, 0);
  await button('停止并接管').click();
  await expect(page.getByText('随时可以聊')).toBeVisible();
  assert.deepEqual(posts.slice(), [{ path: '/one/runs/job/takeover', body: {} }]);

  const choose = async (title: string) => {
    await button('会话').click();
    await page.getByRole('textbox', { name: '搜索会话' }).fill(title);
    await button(title).click();
    await expect(text).toBeEnabled();
  };
  await text.fill('甲的草稿');
  await button('选择屏幕或窗口截图').click();
  await choose('项目乙');
  await page.evaluate('window.finishCapture()');
  await expect(page.getByAltText('待发送的屏幕截图')).toHaveCount(0);
  await expect(text).toHaveValue('');
  await text.fill('乙的草稿');
  await button('操作电脑').click();
  await expect(button('发送')).toBeDisabled();
  await button('操作电脑').click();
  await expect(text).toHaveValue('乙的草稿');
  await choose('项目甲');
  await expect(text).toHaveValue('甲的草稿');
  await text.press('Escape');
  await expect(tab).toBeVisible();
  await page.evaluate("window.notifyDot('dot-expand')");
  await expect(text).toBeEnabled();
  await expect(text).toHaveValue('甲的草稿');
  await button('旁聊').click();
  await expect(page.getByRole('dialog', { name: '临时旁聊' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(text).toHaveValue('甲的草稿');
  await button('指给我看').click();
  await expect(text).toHaveValue('/guide 甲的草稿');
  await button('操作电脑').click();
  await expect(text).toHaveValue('/computer 甲的草稿');
  assert.equal(posts.length, 3);
  await button('发送').click();
  await expect(text).toHaveValue('');
  assert.equal(posts[3].path, '/one/message');
  assert.equal(posts[3].body.commandMode, 'computer');
  assert.equal(posts[3].body.text, '/computer 甲的草稿');
  assert.deepEqual(posts[3].body.attachmentIds, []);
  assert.equal(await page.evaluate(() => localStorage.getItem('agentdemo.draft.one')), 'main-only');
  await button('改写').click();
  const original = page.getByRole('textbox', { name: '原文' });
  await original.fill('保留写作材料');
  await button('读者反馈').click();
  await expect(original).toHaveValue('保留写作材料');
  await button('收起到屏幕边缘').click();
  await tab.click();
  await expect(original).toHaveValue('保留写作材料');
  await button('聊天').click();
  await button('语音对话').click();
  await expect(button('说话')).toBeVisible();
  assert.ok(!(await signals()).includes('mic'));
  await button('说话').click();
  await expect.poll(signals).toContain('mic');
  await page.evaluate("window.notifyDot('dot-collapse')");
  await expect(tab).toBeVisible();
  await page.evaluate('window.grant()');
  await expect.poll(signals).toContain('off');
  await tab.click();
  await expect(text).toBeEnabled();
  await fits();
  assert.equal(posts.length, 4);
  assert.deepEqual(errors, []);
});

test('Dot edge strip fits both sides and reports hover before expanding on click', async (t) => {
  const fixture = await composerFixture(t);
  if (!fixture) return;
  const { page, errors } = fixture;
  await page.setViewportSize({ width: 10, height: 72 });
  await page.route('**/api/personal/dot/status', (route) =>
    route.fulfill({ json: { bound: true, active: true, pending: 12, approvals: 1 } }),
  );
  await page.evaluate(`
    window.edgeSignals = [];
    window.amadeusDesktop = {
      onCommand(fn) { window.notifyDot = fn; return () => {}; },
      dotTab(action) { window.edgeSignals.push(action); },
      async setDotCollapsed(value) {
        window.edgeSignals.push(value ? 'collapse' : 'expand');
        return true;
      }
    };
    window.dot();
  `);
  const tab = page.locator('button.dot-tab');
  const signals = () => page.evaluate(() => (window as any).edgeSignals as string[]);
  const fits = async (width: number) => {
    await expect(tab).toHaveCSS('width', width + 'px');
    await expect(tab).toHaveCSS('height', '72px');
    const metrics = await tab.evaluate((el) => ({
      pageWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      left: el.getBoundingClientRect().left,
      right: el.getBoundingClientRect().right,
    }));
    assert.deepEqual(metrics, { pageWidth: width, bodyWidth: width, left: 0, right: width });
  };
  await expect(tab).toHaveAttribute('data-edge', 'right');
  await page.waitForFunction(() => typeof (window as any).notifyDot === 'function');
  await fits(10);
  await page.evaluate("window.notifyDot('dot-edge-left')");
  await expect(tab).toHaveAttribute('data-edge', 'left');
  await fits(10);
  // React derives pointerenter/leave from the bubbling pointerover/out events.
  // The mocked shell resizes only when the test applies its viewport change.
  await tab.dispatchEvent('pointerover', { pointerType: 'mouse', isPrimary: true });
  await expect.poll(signals).toContain('enter');
  await page.setViewportSize({ width: 36, height: 72 });
  await fits(36);
  const badge = tab.locator('[data-state="pending"]');
  await expect(badge).toHaveText('12');
  await expect(badge).toBeVisible();
  await expect(badge).toBeInViewport({ ratio: 1 });
  await page.evaluate("window.notifyDot('dot-edge-right')");
  await expect(tab).toHaveAttribute('data-edge', 'right');
  await fits(36);
  await tab.dispatchEvent('pointerout', { pointerType: 'mouse', isPrimary: true });
  await expect.poll(signals).toContain('leave');
  // On Windows the native window stays 36 DIP and the shell clips all but the strip.
  await page.evaluate("window.notifyDot('dot-strip')");
  await expect(tab).toHaveCSS('width', '10px');
  await expect(tab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(tab).toHaveCSS('border-left-width', '0px');
  await expect(badge).toHaveCSS('height', '36px');
  await expect(tab.locator('svg')).toBeHidden();
  assert.equal((await tab.boundingBox())?.x, 26);
  await page.evaluate("window.notifyDot('dot-edge-left')");
  await expect(tab).toHaveAttribute('data-edge', 'left');
  assert.equal((await tab.boundingBox())?.x, 0);
  await page.mouse.move(5, 25);
  await expect(tab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(tab).toHaveCSS('border-right-width', '0px');
  await page.mouse.down();
  await page.mouse.move(15, 45);
  await page.mouse.up();
  await expect.poll(signals).toContain('drag');
  await expect.poll(signals).toContain('drop');
  await page.evaluate("window.notifyDot('dot-peek')");
  await fits(36);
  await expect(tab.locator('svg')).toBeVisible();
  await page.setViewportSize({ width: 10, height: 72 });
  await fits(10);
  assert.ok(!(await signals()).includes('expand'));
  await tab.click();
  await expect.poll(signals).toContain('expand');
  await page.setViewportSize({ width: 360, height: 590 });
  await expect(tab).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
  assert.deepEqual(errors, []);
});
