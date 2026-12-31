import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { _electron as electron } from '@playwright/test';
import { Store } from '../build/server/storage/store.js';
import { Configuration } from '../build/server/services/settings.js';
import { McpHub } from '../build/server/services/mcp.js';

// Real app, real Node service, isolated data and a local durable MCP task. No model/account needed.
const directory = mkdtempSync(join(tmpdir(), 'amadeus-desktop-smoke-'));
let desktop,
  completed = false,
  submissions = 0,
  polls = 0;
let stage = 'initialization';
function enter(name) {
  stage = name;
  console.log('Desktop smoke:', name);
}
// Native dialogs and Electron main-process RPC are outside Playwright locator deadlines.
const deadline = setTimeout(() => {
  console.error('Desktop smoke exceeded its 3 minute deadline during ' + stage);
  desktop?.process().kill('SIGKILL');
  process.exit(1);
}, 180000);
deadline.unref();
const remote = createServer(async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  if (message.id === undefined) {
    res.writeHead(202);
    res.end();
    return;
  }
  let result;
  if (message.method === 'initialize')
    result = {
      protocolVersion: '2025-11-25',
      serverInfo: { name: 'fixture', version: '1' },
      capabilities: { tasks: { requests: { tools: { call: {} } } } },
    };
  else if (message.method === 'tasks/get') {
    polls++;
    result = {
      taskId: 'durable',
      status: completed ? 'completed' : 'working',
      createdAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
      ttl: 600000,
      pollInterval: 1000,
    };
  } else if (message.method === 'tasks/result')
    result = { content: [{ type: 'text', text: 'completed-while-hidden' }] };
  else {
    submissions++;
    res.writeHead(500);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
});
try {
  await new Promise((r) => remote.listen(0, '127.0.0.1', r));
  const data = join(directory, 'agent');
  const config = new Configuration(join(directory, 'settings-seed.json'));
  config.save({
    ...config.get(),
    mcp: [
      {
        id: 'fixture',
        name: 'Fixture',
        enabled: true,
        transport: 'http',
        url: `http://127.0.0.1:${remote.address().port}/mcp`,
        command: '',
        args: [],
      },
    ],
  });
  const { mkdirSync, copyFileSync } = await import('node:fs');
  mkdirSync(data);
  copyFileSync(join(directory, 'settings-seed.json'), join(data, 'settings.json'));
  const store = new Store(join(data, 'agent.sqlite'));
  const run = { id: 'run', conversationId: 'chat', status: 'interrupted', checkpoints: [] };
  store.put('conversation', {
    id: 'chat',
    title: 'Desktop task fixture',
    permission: 'ask',
    archived: false,
    createdAt: Date.now(),
  });
  store.put('run', run);
  const code = 'const message = "中文";\n';
  store.event('chat', 'run', 'assistant.message', { text: '```js\n' + code + '```', final: true });
  const effectId = store.beginEffect('run', 'mcp_background', { jobId: 'job' });
  store.put('mcp-job', {
    id: 'job',
    conversationId: 'chat',
    runId: 'run',
    serverId: 'fixture',
    tool: 'fixture',
    status: 'unknown',
    effectId,
    remoteTask: { taskId: 'durable', status: 'working' },
    recovery: {
      binding: new McpHub().recoveryBinding(config.get().mcp[0]),
      protocol: '2025-11-25',
    },
  });
  const attachmentFolder = join(data, 'attachments', 'desktop-fixture');
  mkdirSync(attachmentFolder, { recursive: true });
  copyFileSync(join(directory, 'settings-seed.json'), join(attachmentFolder, 'example.json'));
  const still = { id: 'still', name: 'icon.png', mime: 'image/png' };
  const stillPath = join(attachmentFolder, still.name);
  copyFileSync(join(import.meta.dirname, 'icon.png'), stillPath);
  store.put('attachment', {
    ...still,
    conversationId: 'chat',
    path: stillPath,
    messageEventId: -1,
  });
  store.event('chat', 'run', 'file.attached', { attachment: still });
  store.put('attachment', {
    id: 'desktop-fixture',
    conversationId: 'chat',
    name: 'example.json',
    path: join(attachmentFolder, 'example.json'),
  });
  store.close();
  const packaged = process.argv[2];
  const executablePath = packaged ? resolve(packaged) : createRequire(import.meta.url)('electron');
  const args = packaged ? [] : [resolve('desktop/main.mjs')];
  const env = {
    ...process.env,
    AMADEUS_NODE_BINARY: process.execPath,
    AMADEUS_DISABLE_GLOBAL_SHORTCUTS: '1',
    AMADEUS_DESKTOP_USER_DATA: join(directory, 'shell'),
    AGENTDEMO_DATA_DIR: data,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.AMADEUS_BACKEND_URL;
  delete env.AMADEUS_SHOW_DOT;
  delete env.AMADEUS_DOT;
  if (packaged) delete env.AMADEUS_NODE_BINARY;
  const launch = async () => {
    desktop = await electron.launch({ executablePath, args, env, timeout: 90000 });
    desktop.context().setDefaultTimeout(30000);
    const main = await desktop.firstWindow({ timeout: 90000 });
    await main.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 90000 });
    await main.waitForLoadState('domcontentloaded');
    await main.locator('.desktop-titlebar').waitFor();
    const response = await fetch(new URL('/api/health', main.url()), {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.application, 'Amadeus');
    assert.equal(health.ready, true);
    return main;
  };
  enter('launch');
  const page = await launch();
  async function checkEmbeddedFullscreen(allow) {
    await page.evaluate((policy) => {
      const frame = document.createElement('iframe');
      frame.name = 'fullscreen-probe';
      frame.allow = policy;
      document.body.append(frame);
    }, allow);
    const probe = page.frame({ name: 'fullscreen-probe' });
    assert.ok(probe);
    assert.equal(
      await probe.evaluate(() =>
        Promise.race([
          document.documentElement.requestFullscreen().then(
            () => true,
            () => false,
          ),
          new Promise((resolve) => setTimeout(() => resolve(!!document.fullscreenElement), 1000)),
        ]),
      ),
      false,
      'Embedded previews must not inherit app fullscreen permission',
    );
    await page.locator('iframe[name=fullscreen-probe]').evaluate((frame) => frame.remove());
  }
  enter('preview fullscreen policy');
  await checkEmbeddedFullscreen("fullscreen 'none'");
  enter('clipboard and notification permissions');
  // Check the actual Electron session without replacing the user's clipboard.
  assert.deepEqual(
    await page.evaluate(async () => {
      const status = async (nav, name) => (await nav.permissions.query({ name })).state;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      try {
        return await Promise.all([
          status(navigator, 'clipboard-write'),
          status(navigator, 'clipboard-read'),
          status(frame.contentWindow.navigator, 'clipboard-write'),
          status(navigator, 'notifications'),
        ]);
      } finally {
        frame.remove();
      }
    }),
    ['granted', 'denied', 'denied', 'denied'],
  );
  await desktop.evaluate(({ dialog }) => {
    const original = dialog.showMessageBox;
    let requests = 0;
    dialog.showMessageBox = async () => {
      if (++requests === 1) return { response: 0 };
      dialog.showMessageBox = original;
      return { response: 1 };
    };
  });
  const attention = page.locator('.attention-bar');
  await attention.locator('summary').click();
  const enable = attention.getByRole('button', {
    name: /启用系统通知|Enable desktop notifications/,
  });
  await enable.click();
  await attention
    .getByRole('status')
    .filter({ hasText: /未授权|Not allowed/ })
    .waitFor();
  assert.equal(await page.evaluate(() => Notification.permission), 'denied');
  await enable.click();
  await attention
    .getByRole('button', { name: /关闭系统通知|Disable desktop notifications/ })
    .click();
  assert.equal(await page.evaluate(() => localStorage.getItem('agentdemo.notifications')), 'no');
  await attention.locator('summary').click();
  enter('copy highlighted code and whole conversation');
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (text) => {
        window.copiedText = text;
      },
    });
  });
  const chat = page.locator('[data-conversation-id="chat"]');
  await chat.locator('.chat-select').click();
  enter('attachment viewer fullscreen');
  await page.locator('.local-media-attachment img[alt="icon.png"]').click();
  const viewer = page.locator('dialog[open] .media-viewer');
  await viewer.getByRole('button', { name: /^(原始尺寸|Actual size)$/ }).click();
  assert.ok(
    await viewer
      .locator('img')
      .evaluate((img) => img.clientWidth === img.naturalWidth && img.naturalWidth > 0),
  );
  await viewer.getByRole('button', { name: /^(全屏|Full screen)$/ }).click();
  await page.waitForFunction(() => document.fullscreenElement?.classList.contains('media-shell'));
  await viewer.getByRole('button', { name: /^(退出全屏|Exit full screen)$/ }).click();
  await page.waitForFunction(() => !document.fullscreenElement);
  await viewer.getByRole('button', { name: /^(关闭查看器|Close viewer)$/ }).click();
  // A denied request reaching Electron can remain pending. Real previews block
  // it at the iframe policy first. Test the shell's second guard separately.
  enter('same-origin iframe permission');
  await checkEmbeddedFullscreen('fullscreen *');
  enter('copy code');
  await page.locator('.code-bar button').click();
  assert.equal(await page.evaluate(() => window.copiedText), code);
  await chat.locator('.chat-more').click();
  await page.getByRole('button', { name: /复制整个对话|Copy entire conversation/ }).click();
  await page.waitForFunction(() => window.copiedText?.startsWith('# Desktop task fixture'));
  assert.ok((await page.evaluate(() => window.copiedText)).includes(code));
  await page.evaluate(() => {
    delete navigator.clipboard.writeText;
    delete window.copiedText;
  });
  enter('floating assistant and emergency takeover menu');
  const assistantMenu = (label) =>
    desktop.evaluate(
      ({ Menu }, prefix) =>
        Menu.getApplicationMenu()
          .items.find((item) => item.label === 'View')
          .submenu.items.find((item) => item.label.startsWith(prefix))
          .click(),
      label,
    );
  await page.evaluate(() => {
    window.removeAssistantListener = window.amadeusDesktop.onCommand((name) => {
      if (name === 'computer-stop' || name === 'computer-stopped') window.stopCommand = name;
    });
  });
  await assistantMenu('切换置顶电脑助手');
  await page.locator('.assistant-restore').waitFor({ state: 'attached' });
  await page.locator('.operation-console').waitFor();
  if (process.platform === 'win32') {
    const panel = page.locator('.desktop-assistant');
    await panel.waitFor();
    await panel.locator('.assistant-heading button[aria-expanded]').click();
    await panel.locator('form select').selectOption('careful');
    await panel.locator('form button[type=submit]').click();
    await panel.locator('.assistant-heading .on').waitFor();
    assert.equal(
      await page.evaluate(
        async () => (await (await fetch('/api/settings')).json()).desktopAssistant.speed,
      ),
      'careful',
    );
  }
  assert.equal(
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isAlwaysOnTop()),
    true,
  );
  // This isolated backend has no computer tasks. Exercise actual stop routing
  // via the menu without registering shortcuts, sending input or taking a screenshot.
  await assistantMenu('紧急停止当前电脑操作');
  await page.waitForFunction(() => window.stopCommand);
  assert.equal(await page.evaluate(() => window.stopCommand), 'computer-stopped');
  await page.evaluate(() => {
    window.removeAssistantListener();
    delete window.removeAssistantListener;
    delete window.stopCommand;
  });
  await assistantMenu('切换置顶电脑助手');
  await page.locator('.assistant-restore').waitFor({ state: 'detached' });
  assert.deepEqual(
    await desktop.evaluate(({ BrowserWindow }) => {
      const owner = BrowserWindow.getAllWindows()[0];
      return [owner.isAlwaysOnTop(), ...owner.getMinimumSize()];
    }),
    [false, 800, 560],
  );
  if (!(await chat.isVisible())) await assistantMenu('Toggle sidebar');
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.flatMap((item) => item.submenu?.items || [])
      .find((item) => item.label === 'Settings')
      .click(),
  );
  enter('settings');
  await page.locator('button[aria-controls="settings-execution"]').click();
  const recoveryMode = page.getByRole('combobox', {
    name: /模型中断后的延长重试|Extended model retries/,
  });
  assert.equal(await recoveryMode.inputValue(), 'long');
  await recoveryMode.selectOption('always');
  await recoveryMode.selectOption('standard');
  await recoveryMode.selectOption('long');
  const interpretation = page.getByRole('checkbox', {
    name: /协作理解需求|Collaborative interpretation/,
  });
  await interpretation.check();
  await interpretation.uncheck();
  assert.equal(await page.locator('.desktop-menus button').count(), 5);
  assert.equal(await page.locator('.sidebar-tools > button').count(), 6);
  assert.equal(await page.locator('.chat-navigation .workspace-navigation button svg').count(), 8);
  assert.deepEqual(await page.evaluate(() => Object.keys(window.amadeusDesktop).sort()), [
    'captureContext',
    'composerEntry',
    'dotTab',
    'onCommand',
    'openAgent',
    'openMenu',
    'openWritingApps',
    'platform',
    'revealAttachment',
    'setAssistantOpen',
    'setDotCollapsed',
    'showDot',
    ...(process.platform === 'win32'
      ? ['startWindowPreview', 'stopWindowPreview', 'windowFrame']
      : []),
  ]);
  if (process.platform === 'win32') {
    // Exercise the actual IPC without opening a picker or capturing any window.
    assert.equal(
      await page.evaluate(() => window.amadeusDesktop.windowFrame('no-preview-granted')),
      null,
      'A window frame requires an active user-selected preview',
    );
  }
  assert.equal(
    await page.evaluate(() => window.amadeusDesktop.captureContext()),
    null,
    'Main window cannot invoke dot-only screen capture',
  );
  assert.equal(await page.evaluate(() => window.amadeusDesktop.setDotCollapsed(true)), false);
  await assert.rejects(page.evaluate(() => window.amadeusDesktop.revealAttachment('../outside')));
  // Exercise the actual IPC, session and HTTP route without opening Explorer during CI.
  await desktop.evaluate(({ shell }) => {
    shell.showItemInFolder = (path) => {
      globalThis.revealedFixture = path;
    };
  });
  await page.evaluate(() => window.amadeusDesktop.revealAttachment('desktop-fixture'));
  // Windows runner TEMP can use an 8.3 alias while Electron passes the expanded path.
  const revealed = await desktop.evaluate(() => globalThis.revealedFixture);
  assert.equal(
    realpathSync.native(revealed),
    realpathSync.native(join(attachmentFolder, 'example.json')),
  );
  assert.deepEqual(
    await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map((item) => item.label)),
    ['File', 'Edit', 'View', 'Go', 'Help'],
  );
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.find((item) => item.label === 'Go')
      .submenu.items.find((item) => item.label === 'Plugins')
      .click(),
  );
  await page
    .locator('.workspace-hub h1')
    .filter({ hasText: /Plugins|插件/ })
    .waitFor();
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.find((item) => item.label === 'View')
      .submenu.items.find((item) => item.label === 'Site map')
      .click(),
  );
  await page
    .locator('.workspace-hub h1')
    .filter({ hasText: /Site map|功能导航/ })
    .waitFor();
  await page.screenshot({ path: '.diagnostics/desktop-navigation.png' });
  enter('security overview and local SARIF summary');
  await page.route('**/api/security/protection', (route) =>
    route.fulfill({ json: { status: 'unavailable' } }),
  );
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.find((item) => item.label === 'Go')
      .submenu.items.find((item) => item.label === 'Security integrations')
      .click(),
  );
  await page.locator('.security-center .protection-grid > section').nth(3).waitFor();
  await page.locator('.security-center input[type=file]').setInputFiles({
    name: 'example.sarif',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        version: '2.1.0',
        runs: [{ tool: { driver: { name: 'Sample' } }, results: [{ level: 'warning' }] }],
      }),
    ),
  });
  await page.locator('.security-center [aria-live]').filter({ hasText: 'warning 1' }).waitFor();
  await page.keyboard.press('Control+k');
  await page.waitForFunction(
    () => document.querySelector('.sidebar .search input') === document.activeElement,
  );
  await page.screenshot({ path: '.diagnostics/desktop-smoke.png' });
  await page.locator('.brand button').click();
  await page.keyboard.press('Control+k');
  await page.locator('.sidebar .search input').waitFor();
  await page.waitForFunction(
    () => document.querySelector('.sidebar .search input') === document.activeElement,
  );
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 600));
  await page.locator('.sidebar-bottom button').last().click();
  await page.screenshot({ path: '.diagnostics/desktop-light-compact.png' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1280, 860),
  );
  await page.keyboard.press('Control+Shift+o');
  await page.locator('.chat-link.active').waitFor();
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.find((item) => item.label === 'View')
      .submenu.items.find((item) => item.label === 'Floating personal agent')
      .click(),
  );
  enter('open Dot');
  const dotPage =
    desktop.windows().find((candidate) => candidate !== page) ||
    (await desktop.waitForEvent('window', { timeout: 30000 }));
  const tab = dotPage.getByRole('button', { name: '展开 Amadeus Dot' });
  await dotPage.locator('.personal-dot').waitFor({ state: 'attached' });
  assert.equal(
    await dotPage.evaluate(
      () => window.amadeusDesktop.composerEntry('amadeus.draft.dot.fixture', 'dot-secret').ok,
    ),
    true,
  );
  assert.equal(
    await dotPage.evaluate(() => window.amadeusDesktop.composerEntry('agentdemo.draft.fixture').ok),
    false,
  );
  const edgeTab = dotPage.locator('button.dot-tab');
  async function checkDotPixels(width) {
    // Inspect only our isolated renderer, not the desktop underneath it.
    // Wait for Chromium to composite the resize, including the hover transition.
    const deadline = Date.now() + 3500;
    let sample;
    do {
      const box = await edgeTab.boundingBox();
      if (!box) throw Error('Missing Dot tab');
      const left = (await edgeTab.getAttribute('data-edge')) === 'left';
      sample = await desktop.evaluate(
        async ({ BrowserWindow }, { box, left }) => {
          const dot = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().endsWith('/?surface=dot'),
          );
          const image = await dot.webContents.capturePage();
          const pixels = image.toBitmap();
          const { width, height } = image.getSize();
          const scale = Math.sqrt(pixels.length / (4 * width * height));
          const stride = Math.round(width * scale);
          const ratio = stride / dot.getContentBounds().width;
          const alpha = (x, y) =>
            pixels[4 * (Math.floor(y * ratio) * stride + Math.floor(x * ratio)) + 3];
          const edge = left ? box.x + box.width - 2 : box.x + 1;
          const center = box.x + box.width / 2;
          return {
            corner: alpha(edge, 1),
            end: alpha(center, 7),
            middle: alpha(center, box.height / 2),
          };
        },
        { box, left },
      );
      if (
        sample.corner <= 5 &&
        sample.middle >= 220 &&
        (width === 10 ? sample.end <= 5 : sample.end >= 220)
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('Dot alpha at ' + width + ' DIP ' + JSON.stringify(sample));
  }
  async function checkEdgeTab(width) {
    await dotPage.waitForFunction(
      (target) => {
        const button = document.querySelector('button.dot-tab');
        return (
          button?.getClientRects().length &&
          document.querySelector('.personal-dot')?.hidden &&
          Math.abs(button.getBoundingClientRect().width - target) <= 1 &&
          Math.abs(innerHeight - 72) <= 1
        );
      },
      width,
      { polling: 50, timeout: 6000 },
    );
    const { bounds, area } = await desktop.evaluate(({ BrowserWindow, screen }) => {
      const dot = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith('/?surface=dot'),
      );
      const bounds = dot.getContentBounds();
      return { bounds, area: screen.getDisplayMatching(bounds).workArea };
    });
    // Fractional Windows display scales can round the position by one DIP.
    const nativeWidth = process.platform === 'win32' ? 36 : width;
    assert.ok(Math.abs(bounds.width - nativeWidth) <= 1, 'Dot content width: ' + bounds.width);
    assert.ok(Math.abs(bounds.height - 72) <= 1, 'Dot content height: ' + bounds.height);
    const tabBox = await edgeTab.boundingBox();
    const left = bounds.x - area.x + tabBox.x;
    const right = area.width - left - tabBox.width;
    assert.ok(Math.min(Math.abs(left), Math.abs(right)) <= 2, 'Dot must dock to a work area edge');
    if (process.platform === 'win32') await checkDotPixels(width);
  }
  // Moving the physical pointer onto a ten-DIP edge is unreliable on desktop
  // runners. Deliver both native and React pointer transitions to the button.
  // The renderer, IPC, delayed collapse and native window resizing remain real.
  async function tabPointer(inside) {
    for (const type of inside ? ['pointerover', 'pointerenter'] : ['pointerout', 'pointerleave'])
      await edgeTab.dispatchEvent(type, { pointerType: 'mouse', isPrimary: true });
  }
  await dotPage.locator('.personal-dot:not([hidden])').waitFor();
  await dotPage.getByRole('button', { name: '收起到屏幕边缘' }).click();
  await tab.click();
  await dotPage.locator('.personal-dot:not([hidden])').waitFor();
  if (process.platform === 'win32') {
    enter('open native writing settings');
    await dotPage.getByRole('button', { name: '应用辅助' }).click();
    const parent = await desktop.evaluate(() => process.pid);
    const probe = `$p=Get-CimInstance Win32_Process -Filter "Name='AmadeusWriting.exe' AND ParentProcessId=${parent}"; if ($p) {(Get-Process -Id $p.ProcessId).MainWindowTitle}`;
    let visible = false;
    for (let i = 0; i < 12 && !visible; i++) {
      await new Promise((r) => setTimeout(r, 250));
      visible = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', probe],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 },
      ).includes('Amadeus Dot');
    }
    assert.ok(visible, 'The real Windows writing settings window must open from Dot');
  }
  enter('Dot conversation and writing');
  await dotPage.getByRole('button', { name: '会话', exact: true }).click();
  await dotPage.getByRole('button', { name: '新建会话' }).click();
  await dotPage.getByText('随时可以聊').waitFor();
  const source = dotPage.getByRole('textbox', { name: '原文', exact: true });
  await dotPage.getByRole('button', { name: '改写', exact: true }).click();
  await source.fill('First paragraph.');
  await dotPage.getByRole('button', { name: '读者反馈', exact: true }).click();
  await dotPage.getByLabel('目标读者').selectOption('客户');
  assert.equal(await source.inputValue(), 'First paragraph.');
  await dotPage.getByRole('button', { name: '翻译', exact: true }).click();
  await dotPage.getByLabel('目标语言').selectOption('英语');
  await dotPage.route('**/api/personal/dot/writing', (route) => {
    const body = route.request().postDataJSON();
    assert.equal(body.option, '英语');
    assert.equal(body.source, 'First paragraph.');
    return route.fulfill({ json: { value: 'Revised paragraph.' } });
  });
  await dotPage.getByRole('button', { name: '翻译原文' }).click();
  await dotPage.getByRole('button', { name: '采纳到原文' }).click();
  assert.equal(await source.inputValue(), 'Revised paragraph.');
  await dotPage.getByRole('button', { name: '撤销上次采纳' }).click();
  enter('Dot edge tab, hover and draft recovery');
  await assistantMenu('展开或收起 Amadeus Dot');
  await tab.waitFor();
  await tabPointer(false);
  await checkEdgeTab(10);
  await tabPointer(true);
  await checkEdgeTab(36);
  await tabPointer(false);
  await checkEdgeTab(10);
  await tab.click();
  await dotPage.locator('.personal-dot:not([hidden])').waitFor();
  await source.waitFor();
  assert.equal(await source.inputValue(), 'First paragraph.');
  await dotPage.getByRole('button', { name: '聊天', exact: true }).click();
  await dotPage.getByRole('button', { name: '打开助手与后台任务' }).click();
  await page.locator('.personal-agent').waitFor();
  await page.screenshot({ path: '.diagnostics/personal-agent.png' });
  await dotPage.screenshot({ path: '.diagnostics/personal-dot.png' });
  enter('return to main window');
  await dotPage.close();
  const url = new URL(page.url()).origin;
  const bootFile = packaged
    ? join(dirname(executablePath), 'resources/app/desktop/boot.html')
    : resolve('desktop/boot.html');
  await desktop.evaluate(
    ({ BrowserWindow }, file) => BrowserWindow.getAllWindows()[0].loadFile(file),
    bootFile,
  );
  await page.locator('#stage').waitFor();
  await page.waitForFunction(() => document.getElementById('elapsed').textContent.length > 0);
  await page.screenshot({ path: '.diagnostics/desktop-startup.png' });
  await desktop.evaluate(
    ({ BrowserWindow }, address) => BrowserWindow.getAllWindows()[0].loadURL(address),
    url,
  );
  await page.locator('.desktop-titlebar').waitFor();
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  assert.equal(await page.evaluate(() => typeof window.process), 'undefined');
  const preferences = await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences(),
  );
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  console.log('Desktop ready; checking second instance.');
  enter('single instance');
  const second = spawn(executablePath, args, { env, windowsHide: true, stdio: 'ignore' });
  const secondExit = await Promise.race([
    once(second, 'exit'),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Second instance did not exit')), 20000);
      timer.unref();
    }),
  ]);
  assert.equal(secondExit[0], 0);
  assert.equal(
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
    1,
  );
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    false,
  );
  assert.equal((await fetch(url + '/api/health')).status, 200);
  console.log('Window hidden; completing task.');
  completed = true;
  const inspect = new Store(join(data, 'agent.sqlite'));
  try {
    for (let i = 0; i < 100 && inspect.get('mcp-job', 'job').status !== 'completed'; i++)
      await new Promise((r) => setTimeout(r, 100));
    assert.equal(inspect.get('mcp-job', 'job').status, 'completed');
    assert.equal(inspect.unknownEffects('chat').length, 0);
  } finally {
    inspect.close();
  }
  assert.ok(polls > 0);
  assert.equal(submissions, 0);
  await desktop.evaluate(({ app }) => app.emit('activate'));
  assert.equal(
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    true,
  );
  console.log('Task completed; quitting desktop.');
  const encrypted = await desktop.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      safeStorage.getSelectedStorageBackend?.() !== 'basic_text',
  );
  assert.equal(
    await page.evaluate(
      () => window.amadeusDesktop.composerEntry('agentdemo.draft.fixture', 'main-secret').ok,
    ),
    true,
  );
  assert.equal(
    await page.evaluate(() => window.amadeusDesktop.composerEntry('amadeus.draft.dot.fixture').ok),
    false,
  );
  await desktop.close();
  desktop = undefined;
  await assert.rejects(fetch(url + '/api/health'));
  // Start fresh Electron and Node processes with the same isolated profile.
  // An OS-assigned port may be reused after the previous service shuts down.
  enter('cold relaunch with saved conversation');
  const reopened = await launch();
  const reopenedUrl = new URL(reopened.url()).origin;
  if (encrypted) {
    assert.equal(
      await reopened.evaluate(
        () => window.amadeusDesktop.composerEntry('agentdemo.draft.fixture').value,
      ),
      'main-secret',
    );
    await desktop.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()
        .items.find((item) => item.label === 'View')
        .submenu.items.find((item) => item.label === 'Floating personal agent')
        .click(),
    );
    const again =
      desktop.windows().find((p) => p !== reopened) ||
      (await desktop.waitForEvent('window', { timeout: 30000 }));
    await again.locator('.personal-dot').waitFor({ state: 'attached' });
    assert.equal(
      await again.evaluate(
        () => window.amadeusDesktop.composerEntry('amadeus.draft.dot.fixture').value,
      ),
      'dot-secret',
    );
    await reopened.bringToFront();
  }
  await reopened.keyboard.press('Control+k');
  await reopened.locator('[data-conversation-id="chat"] .chat-select').click();
  await reopened.locator('.code-bar button').waitFor();
  assert.equal(submissions, 0);
  await desktop.close();
  desktop = undefined;
  await assert.rejects(fetch(reopenedUrl + '/api/health'));
  const after = new Store(join(data, 'agent.sqlite'));
  assert.equal(after.get('mcp-job', 'job').status, 'completed');
  after.close();
  console.log(
    'Desktop passed: isolated renderer, single instance, background task completion, graceful exit, cold relaunch and persisted conversation.',
  );
} finally {
  enter('cleanup');
  await desktop?.close();
  remote.closeAllConnections();
  await new Promise((r) => remote.close(r));
  rmSync(directory, { recursive: true, force: true });
  clearTimeout(deadline);
}
