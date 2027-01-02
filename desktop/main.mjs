import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  dialog,
  shell,
  ipcMain,
  safeStorage,
  desktopCapturer,
  globalShortcut,
  screen,
} from 'electron';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  DesktopBackend,
  createComposerVault,
  AttachedDesktopBackend,
  installDesktopAssistant,
  installPersonalDot,
  installWindowPreview,
  verifyPackagedStartup,
} from './backend.mjs';
import { desktopLogin, desktopMenus } from './menus.mjs';

app.setName('Amadeus');
if (process.env.AMADEUS_DESKTOP_USER_DATA)
  app.setPath('userData', resolve(process.env.AMADEUS_DESKTOP_USER_DATA));
let openDot = process.env.AMADEUS_DOT === 'open' || process.argv.includes('--show-dot');
const primary = app.requestSingleInstanceLock({ showDot: openDot });
let dotController;
let writingHelper;
let window,
  dot,
  tray,
  backend,
  quitting = false,
  quitPending = false;
function show() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
if (!primary) app.quit();
else {
  app.on('second-instance', (_event, argv, _cwd, data) => {
    if (data?.showDot === true || argv.includes('--show-dot')) {
      if (!dotController?.show()) openDot = true;
    } else show();
  });
  app.on('activate', show);
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    if (quitPending) return;
    quitPending = true;
    writingHelper?.kill();
    // Release the window's live HTTP/SSE connections before awaiting Fastify shutdown.
    if (window && !window.isDestroyed()) window.destroy();
    if (dot && !dot.isDestroyed()) dot.destroy();
    void (backend?.stop() ?? Promise.resolve())
      .then(() => {
        quitting = true;
        tray?.destroy();
        app.quit();
      })
      .catch((error) => {
        quitPending = false;
        show();
        dialog.showErrorBox('Amadeus', error.message);
      });
  });
  void app.whenReady().then(async () => {
    try {
      const root = resolve(import.meta.dirname, '..');
      const node =
        process.env.AMADEUS_NODE_BINARY ||
        join(process.resourcesPath, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
      if (
        !process.env.AMADEUS_BACKEND_URL &&
        (!existsSync(node) || resolve(node) === resolve(process.execPath))
      )
        throw new Error('A standalone Node runtime is required. Start with pnpm desktop.');
      const directory = resolve(
        process.env.AGENTDEMO_DATA_DIR || join(app.getPath('userData'), 'agent'),
      );
      backend = process.env.AMADEUS_BACKEND_URL
        ? new AttachedDesktopBackend(process.env.AMADEUS_BACKEND_URL)
        : new DesktopBackend({ node, root, directory });
      window = new BrowserWindow({
        width: 1280,
        height: 860,
        minWidth: 800,
        minHeight: 560,
        title: 'Amadeus',
        backgroundColor: '#212121',
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#212121', symbolColor: '#eeeeee', height: 38 },
        autoHideMenuBar: true,
        show: false,
        webPreferences: {
          preload: join(import.meta.dirname, 'preload.cjs'),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webviewTag: false,
          backgroundThrottling: false,
        },
      });
      const icon = nativeImage.createFromPath(join(import.meta.dirname, 'icon.png'));
      const dotPreference = join(app.getPath('userData'), 'personal-dot.json');
      const dotPosition = join(app.getPath('userData'), 'personal-dot-position.json');
      function readDotPreference(file) {
        try {
          return JSON.parse(readFileSync(file, 'utf8'));
        } catch {
          return undefined;
        }
      }
      function writeDotPreference(file, value) {
        try {
          writeFileSync(file, JSON.stringify(value));
        } catch {
          // A locked preferences directory must not interrupt the current draft.
        }
      }
      let capture;
      dotController = installPersonalDot({
        owner: window,
        backend,
        ipcMain,
        screen,
        initialPosition: readDotPreference(dotPosition),
        remember: (value) => writeDotPreference(dotPosition, value),
        enabled: (value) => writeDotPreference(dotPreference, value),
        cancelCapture: () => capture?.abort(),
        onLoadError: () => dialog.showErrorBox('Amadeus Dot', '无法打开个人助手。请稍后重新唤起。'),
        openAgent: (command) => {
          assistant.close();
          show();
          window.webContents.send('amadeus:command', command);
        },
        create: () => {
          dot = new BrowserWindow({
            width: 430,
            height: 760,
            frame: false,
            // Keep the native hit region aligned with Dot's visible edge.
            thickFrame: false,
            transparent: true,
            backgroundColor: '#00000000',
            hasShadow: false,
            resizable: false,
            show: false,
            title: 'Amadeus Dot',
            alwaysOnTop: true,
            skipTaskbar: true,
            autoHideMenuBar: true,
            webPreferences: {
              preload: join(import.meta.dirname, 'preload.cjs'),
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
              webviewTag: false,
            },
          });
          dot.setMenu(null);
          dot.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
          dot.webContents.on('will-navigate', (event) => event.preventDefault());
          dot.webContents.on('will-redirect', (event) => event.preventDefault());
          dot.webContents.on('will-attach-webview', (event) => event.preventDefault());
          dot.once('closed', () => writingHelper?.kill());
          dot.on('close', () => {
            if (!quitPending) writeDotPreference(dotPreference, false);
          });
          return dot;
        },
      });
      const vault = process.env.AMADEUS_BACKEND_URL
        ? null
        : createComposerVault(app.getPath('userData'), directory, safeStorage);
      ipcMain.on('amadeus:composer-entry', (event, key, value) => {
        let response = { ok: false };
        try {
          const isDot = dot && !dot.isDestroyed() && event.sender === dot.webContents;
          const sender = isDot ? dot : window;
          const url = new URL(event.senderFrame.url);
          if (
            sender &&
            !sender.isDestroyed() &&
            event.sender === sender.webContents &&
            event.senderFrame === sender.webContents.mainFrame &&
            backend.url &&
            url.origin === backend.url &&
            url.pathname === '/' &&
            !!isDot === (url.searchParams.get('surface') === 'dot')
          ) {
            if (vault) {
              const result = vault.entry(!!isDot, key, value);
              response = { ok: true, value: value === undefined ? result : null };
            } else response = { legacy: true };
          }
        } catch {
          /* Do not disclose paths, private data or OS errors to the renderer. */
        }
        event.returnValue = response;
      });
      ipcMain.handle('amadeus:reveal-attachment', async (event, id) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          !backend.url ||
          new URL(event.senderFrame.url).origin !== backend.url ||
          typeof id !== 'string' ||
          !/^[a-z0-9_-]{1,100}$/i.test(id)
        )
          throw new Error('Invalid attachment request.');
        const session = event.sender.session;
        const options = {
          redirect: 'error',
          credentials: 'include',
          signal: AbortSignal.timeout(30000),
        };
        const auth = await session.fetch(backend.url + '/api/bootstrap', options);
        if (!auth.ok) throw new Error('Desktop session unavailable.');
        const { csrf } = await auth.json();
        const response = await session.fetch(
          backend.url + '/api/attachments/' + id + '/local-action',
          {
            ...options,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: JSON.stringify({ action: 'locate' }),
          },
        );
        const result = await response.json();
        if (!response.ok || typeof result.path !== 'string')
          throw new Error(result.error || 'Attachment unavailable.');
        shell.showItemInFolder(result.path);
      });
      ipcMain.handle('amadeus:writing-apps', async (event) => {
        if (process.platform !== 'win32' || !dotController.trusted(event) || !dot.isVisible())
          throw Error('Dot window required');
        if (writingHelper) {
          await dialog.showMessageBox(dot, {
            message: '应用写作辅助已打开，请在任务栏切换到该窗口。',
          });
          return;
        }
        const helper = join(root, 'build', 'native', 'windows', 'AmadeusWriting.exe');
        writingHelper = spawn(helper, [backend.url, String(process.pid)], { stdio: 'ignore' });
        writingHelper.once('error', () => {
          writingHelper = undefined;
          dialog.showErrorBox('Amadeus Dot', '无法启动 Windows 应用写作辅助。');
        });
        writingHelper.once('exit', (code) => {
          writingHelper = undefined;
          if (code && !quitPending)
            dialog.showErrorBox(
              'Amadeus Dot',
              '应用写作辅助已退出，请检查桌面构建和 .NET Framework 运行环境。',
            );
        });
      });
      ipcMain.handle('amadeus:capture-context', async (event) => {
        if (capture || !dotController.trusted(event) || !dot.isVisible()) return null;
        capture = new AbortController();
        const { signal } = capture;
        const active = () => !signal.aborted && dotController.trusted(event) && dot.isVisible();
        try {
          const consent = await dialog.showMessageBox(dot, {
            message: '选择要截取的窗口或屏幕。截图先在圆点中预览，发送后才交给模型。',
            buttons: ['取消', '选择窗口或屏幕'],
            defaultId: 0,
            cancelId: 0,
            signal,
          });
          if (!active() || consent.response !== 1) return null;
          const sources = await desktopCapturer.getSources({
            types: ['window', 'screen'],
            thumbnailSize: { width: 1600, height: 1000 },
          });
          if (!active()) return null;
          const choices = sources.filter((source) => !source.thumbnail.isEmpty());
          if (!choices.length) return null;
          const choice = await dialog.showMessageBox(dot, {
            message: '截取哪个窗口或屏幕？',
            buttons: ['取消', ...choices.map((source) => source.name)],
            defaultId: 0,
            cancelId: 0,
            signal,
          });
          if (!active()) return null;
          return choices[choice.response - 1]?.thumbnail.toDataURL() || null;
        } catch {
          if (!active()) return null;
          throw Error('无法截取窗口或屏幕。');
        } finally {
          capture = undefined;
        }
      });
      const assistant = installDesktopAssistant({
        owner: window,
        backend,
        ipcMain,
        screen,
        globalShortcut:
          process.env.AMADEUS_DISABLE_GLOBAL_SHORTCUTS === '1' ? undefined : globalShortcut,
        toggleDot: dotController.toggle,
        onTakeoverError: () =>
          dialog.showErrorBox(
            'Amadeus · 紧急停止',
            '未收到后台停止确认。请立即在操作视图核对电脑任务，必要时手动停止。\nDesktop stop not confirmed. Check Operations and stop any remaining desktop tasks.',
          ),
        stopPreview:
          process.platform === 'win32'
            ? installWindowPreview({
                owner: window,
                backend,
                ipcMain,
                dialog,
                desktopCapturer,
                nativeImage,
                async desktopAction(request, signal) {
                  process.env.AGENTDEMO_DATA_DIR ||= directory;
                  const native = await import('../build/server/services/desktop-native.js');
                  return native.desktopAction(request, signal);
                },
              })
            : undefined,
      });
      function hide() {
        assistant.close();
        window.hide();
      }
      tray = new Tray(icon);
      tray.setToolTip('Amadeus · 关闭窗口后继续运行');
      const login = desktopLogin(app, dialog);
      const trayMenu = Menu.buildFromTemplate([
        { label: '打开 Amadeus', click: show },
        ...assistant.items,
        { label: '隐藏 Amadeus Dot（保留草稿）', click: dotController.hide },
        { label: '打开数据目录', click: () => void shell.openPath(directory) },
        ...(login ? [login.item] : []),
        { type: 'separator' },
        { label: '退出 Amadeus（停止本地任务）', click: () => app.quit() },
      ]);
      if (login)
        trayMenu.on('menu-will-show', () => login.refresh(trayMenu.getMenuItemById(login.item.id)));
      tray.setContextMenu(trayMenu);
      tray.on('double-click', show);
      const menus = desktopMenus({
        command: (id) => {
          if (backend.url && window.webContents.getURL().startsWith(backend.url + '/')) {
            assistant.close();
            show();
            window.webContents.send('amadeus:command', id);
          }
        },
        hide,
        openData: () => void shell.openPath(directory),
        openBackups:
          app.isPackaged && process.env.LOCALAPPDATA
            ? async () => {
                const backups = join(process.env.LOCALAPPDATA, 'Amadeus', 'Backups');
                if (existsSync(backups) && !(await shell.openPath(backups))) return;
                await dialog.showMessageBox(window, {
                  type: 'info',
                  title: 'Amadeus',
                  message: '暂无可打开的升级备份 / No upgrade backups available',
                  detail: backups,
                });
              }
            : undefined,
        showUninstaller: app.isPackaged
          ? () => {
              const file = join(process.resourcesPath, '..', 'Uninstall Amadeus.exe');
              if (existsSync(file)) shell.showItemInFolder(file);
              else
                void dialog.showMessageBox(window, {
                  type: 'info',
                  title: 'Amadeus',
                  message: '未找到卸载程序 / Uninstaller not found',
                  detail:
                    '请在 Windows 设置的“已安装的应用”中查找 Amadeus。若安装未完成，请在原专用安装目录重新安装，再卸载。请保留个人数据目录。\nCheck Installed apps in Windows Settings. If setup was incomplete, reinstall in the original dedicated app folder before uninstalling.',
                });
            }
          : undefined,
        quit: () => app.quit(),
        toggleDot: dotController.toggle,
        about: () =>
          void dialog.showMessageBox(window, {
            title: 'About Amadeus',
            message: 'Amadeus',
            detail: `Version ${app.getVersion()}\nLocal workspace and background agent. Closing the window keeps tasks running; quitting stops the local service.`,
          }),
      });
      menus
        .find((item) => item.label === 'View')
        .submenu.unshift(...assistant.items, {
          type: 'separator',
        });
      if (vault)
        menus
          .find((item) => item.label === 'Edit')
          .submenu.push(
            { type: 'separator' },
            {
              type: 'checkbox',
              enabled: vault.secure,
              checked: vault.persistent,
              label: vault.secure
                ? '加密保留草稿和未确认的发送 / Save encrypted drafts and pending sends'
                : '无系统加密服务 · 草稿仅保留到退出 / Drafts held in memory',
              click: async (item) => {
                const enabled = item.checked;
                item.checked = vault.persistent;
                if (
                  !enabled &&
                  (
                    await dialog.showMessageBox(window, {
                      type: 'question',
                      buttons: ['取消 / Cancel', '清除并关闭 / Clear and disable'],
                      defaultId: 0,
                      cancelId: 0,
                      message:
                        '将清除此资料目录内主窗口和 Dot 保存的草稿及未确认发送记录。请先确认消息是否已送达。关闭后新草稿仅保留到退出。\nClear saved drafts and pending sends in this profile? Check delivery first. New drafts last only until exit.',
                    })
                  ).response !== 1
                )
                  return;
                try {
                  vault.setPersistent(enabled);
                } catch {
                  dialog.showErrorBox(
                    'Amadeus',
                    '草稿偏好更新或清理失败。请检查本地存储。 / Check local draft storage.',
                  );
                }
                item.checked = vault.persistent;
              },
            },
          );
      Menu.setApplicationMenu(Menu.buildFromTemplate(menus));
      window.on('close', (event) => {
        if (!quitting) {
          event.preventDefault();
          hide();
        }
      });
      ipcMain.on('amadeus:menu', (event, label) => {
        if (
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          !backend.url
        )
          return;
        if (new URL(event.senderFrame.url).origin !== backend.url) return;
        if (!['File', 'Edit', 'View', 'Go', 'Help'].includes(label)) return;
        Menu.getApplicationMenu()
          ?.items.find((item) => item.label === label)
          ?.submenu?.popup({ window });
      });
      window.webContents.on('will-attach-webview', (event) => event.preventDefault());
      const external = async (value) => {
        let url;
        try {
          url = new URL(value);
        } catch {
          return;
        }
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
        const answer = await dialog.showMessageBox(window, {
          type: 'question',
          message: '在默认浏览器中打开外部链接？',
          detail: url.href,
          buttons: ['取消', '打开'],
          defaultId: 0,
          cancelId: 0,
        });
        if (answer.response === 1) await shell.openExternal(url.href);
      };
      window.webContents.setWindowOpenHandler(({ url }) => {
        void external(url);
        return { action: 'deny' };
      });
      window.webContents.on('will-navigate', (event, url) => {
        if (!backend.url || new URL(url).origin !== backend.url) {
          event.preventDefault();
          void external(url);
        }
      });
      window.webContents.on('will-redirect', (event, url) => {
        if (!backend.url || new URL(url).origin !== backend.url) event.preventDefault();
      });
      const session = window.webContents.session;
      // Copy, notifications and user-initiated fullscreen belong to the app shell.
      // Previews and attachments share the session but must not inherit its grants.
      function appPage(contents, details) {
        if (
          !backend.url ||
          window.isDestroyed() ||
          contents !== window.webContents ||
          !details.isMainFrame ||
          !details.requestingUrl
        )
          return false;
        const url = URL.parse(details.requestingUrl);
        return url?.origin === backend.url && url.pathname === '/';
      }
      let notificationsAllowed = false;
      session.setPermissionCheckHandler((contents, permission, origin, details) => {
        if (permission === 'media') return origin === backend.url;
        if (
          permission !== 'clipboard-sanitized-write' &&
          permission !== 'fullscreen' &&
          permission !== 'notifications'
        )
          return false;
        return (
          appPage(contents, details) &&
          URL.parse(origin)?.origin === backend.url &&
          (permission !== 'notifications' || notificationsAllowed)
        );
      });
      session.setPermissionRequestHandler(async (contents, permission, callback, details) => {
        if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') {
          callback(appPage(contents, details));
          return;
        }
        if (permission === 'notifications') {
          if (!appPage(contents, details)) return callback(false);
          if (!notificationsAllowed) {
            const answer = await dialog
              .showMessageBox(window, {
                message: '本次运行期间，允许 Amadeus 发送待处理任务通知？',
                buttons: ['拒绝', '允许'],
                defaultId: 0,
                cancelId: 0,
              })
              .catch(() => null);
            notificationsAllowed = answer?.response === 1;
          }
          callback(notificationsAllowed);
          return;
        }
        if (
          (contents !== window.webContents &&
            (!dot || dot.isDestroyed() || contents !== dot.webContents)) ||
          permission !== 'media' ||
          (details.requestingUrl && new URL(details.requestingUrl).origin !== backend.url) ||
          !details.mediaTypes?.length ||
          details.mediaTypes.some((type) => type !== 'audio')
        ) {
          callback(false);
          return;
        }
        const answer = await dialog.showMessageBox(window, {
          message: '允许 Amadeus 使用麦克风？',
          buttons: ['拒绝', '允许'],
          defaultId: 0,
          cancelId: 0,
        });
        callback(answer.response === 1);
      });
      backend.on('stopped', ({ expected }) => {
        if (!expected && !quitPending) {
          show();
          dialog.showErrorBox(
            'Amadeus',
            '后台服务已停止。请退出并重新打开应用；已有任务不会自动重新提交。日志保存在数据目录。',
          );
        }
      });
      await window.loadFile(join(import.meta.dirname, 'boot.html'));
      show();
      await window.webContents.executeJavaScript(
        "window.setBootStage(2, 'Starting your local service…', '正在启动本地后台服务…')",
      );
      if (app.isPackaged && backend instanceof DesktopBackend) {
        await verifyPackagedStartup(process.resourcesPath, directory);
        if (quitPending || quitting || window.isDestroyed()) return;
      }
      const url = await backend.start();
      await window.webContents.executeJavaScript(
        "window.setBootStage(3, 'Loading conversations and tools…', '正在加载会话与工具…')",
      );
      await window.loadURL(url);
      show();
      if (openDot) dotController.show();
      else if (process.env.AMADEUS_SHOW_DOT === '1' || readDotPreference(dotPreference) === true)
        dotController.show(true);
    } catch (error) {
      const title = 'Amadeus 启动失败';
      if (error.hasDesktopLog && backend instanceof DesktopBackend) {
        const answer = await dialog.showMessageBox({
          type: 'error',
          title,
          message: error.message,
          buttons: ['退出', '定位错误日志并退出'],
          defaultId: 0,
          cancelId: 0,
        });
        if (answer.response === 1)
          shell.showItemInFolder(join(backend.directory, 'logs', 'desktop-server-errors.log'));
      } else dialog.showErrorBox(title, error.message);
      app.quit();
    }
  });
}
