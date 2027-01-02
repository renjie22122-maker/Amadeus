import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

// Keep native actions in the main process; renderer commands carry no arguments.
export function desktopMenus({
  command,
  hide,
  openData,
  openBackups,
  showUninstaller,
  quit,
  about,
  toggleDot,
}) {
  return [
    {
      label: 'File',
      submenu: [
        { label: 'New chat', click: () => command('new-chat') },
        { label: 'New workspace…', click: () => command('new-project') },
        { type: 'separator' },
        { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => command('settings') },
        { label: 'Open data folder', click: openData },
        ...(openBackups ? [{ label: 'Upgrade backups / 升级备份', click: openBackups }] : []),
        ...(showUninstaller
          ? [{ label: 'Show uninstaller / 查看卸载程序', click: showUninstaller }]
          : []),
        { type: 'separator' },
        { label: 'Hide to tray (keep tasks running)', click: hide },
        { label: 'Quit Amadeus', accelerator: 'CmdOrCtrl+Q', click: quit },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Search chats', click: () => command('search') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Floating personal agent', click: toggleDot },
        { label: 'Toggle sidebar', accelerator: 'CmdOrCtrl+B', click: () => command('sidebar') },
        { label: 'Site map', click: () => command('siteMap') },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'reload' },
      ],
    },
    {
      label: 'Go',
      submenu: [
        ['personal', 'Personal agent'],
        ['spaces', 'Spaces'],
        ['background', 'Scheduled & background tasks'],
        ['plugins', 'Plugins'],
        ['assistants', 'Assistants'],
        ['codeReview', 'Code review'],
        ['security', 'Security integrations'],
        ['knowledge', 'Knowledge'],
        ['memory', 'Memory'],
        ['chatConnections', 'Channels'],
      ].map(([id, label]) => ({ label, click: () => command(id) })),
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Feature guide', click: () => command('siteMap') },
        { label: 'Integration availability', click: () => command('security') },
        { label: 'About Amadeus', click: about },
      ],
    },
  ];
}

// Main-process only. No renderer IPC, supplied command line or path from settings.
// Keep the installed value name in sync with the ownership checks in installer.nsh.
const loginName = 'Amadeus Desktop';
const equalPath = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
function regularFile(path) {
  return statSync(path).isFile() && equalPath(realpathSync.native(path), path);
}
function target(app, system) {
  const { env, root, execPath } = system;
  if (
    system.platform !== 'win32' ||
    env.AMADEUS_DESKTOP_USER_DATA ||
    env.AGENTDEMO_DATA_DIR ||
    env.AMADEUS_DESKTOP_STANDALONE === '1' ||
    app.commandLine.hasSwitch('user-data-dir') ||
    !/^[a-z]:\\/i.test(root) ||
    /["\r\n]/.test(root) ||
    root !== win32.normalize(root)
  )
    return;
  if (app.isPackaged) {
    const install = win32.dirname(execPath);
    if (
      env.AMADEUS_BACKEND_URL ||
      env.AMADEUS_NODE_BINARY ||
      !equalPath(root, win32.join(install, 'resources', 'app')) ||
      !equalPath(execPath, win32.join(install, 'Amadeus.exe'))
    )
      return;
    return { path: execPath, marker: win32.join(install, 'Uninstall Amadeus.exe') };
  }
  if (env.AMADEUS_BACKEND_URL !== 'http://127.0.0.1:8810') return;
  return {
    path: win32.join(root, '.desktop-runtime', 'AmadeusLauncher.exe'),
    marker: win32.join(root, 'Start-Amadeus-Desktop.ps1'),
  };
}

// Electron lists entries for the requested executable only. Check the *name*
// separately before writing so a different path or hidden switches cannot be
// mistaken for an available slot. The fixed probe returns only a boolean.
async function ownsLoginSlot(path, present) {
  const windows = process.env.SystemRoot;
  if (!windows || !/^[a-z]:\\/i.test(windows)) return false;
  const { stdout } = await promisify(execFile)(
    win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      String.raw`
      $ErrorActionPreference = 'Stop'
      $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
      $name = $env:AMADEUS_LOGIN_NAME
      if (!$key -or $key.GetValueNames() -notcontains $name) { 'absent' }
      elseif ($key.GetValueKind($name) -eq [Microsoft.Win32.RegistryValueKind]::String) {
        $value = $key.GetValue($name)
        if ($value -eq ('"' + $env:AMADEUS_LOGIN_EXE + '"') -or $value -eq $env:AMADEUS_LOGIN_EXE) { 'owned' }
      }
    `,
    ],
    {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 4096,
      env: {
        SystemRoot: windows,
        WINDIR: windows,
        AMADEUS_LOGIN_NAME: loginName,
        AMADEUS_LOGIN_EXE: path,
      },
    },
  );
  return stdout.trim() === (present ? 'owned' : 'absent');
}

export function desktopLogin(
  app,
  dialog,
  system = {
    platform: process.platform,
    env: process.env,
    execPath: process.execPath,
    root: win32.resolve(import.meta.dirname, '..'),
    regularFile,
    ownsLoginSlot,
  },
) {
  if (system.platform !== 'win32') return;
  const entry = target(app, system);
  if (!entry) return;
  const { path, marker } = entry;
  const label = '登录 Windows 时启动 Amadeus';
  function state() {
    try {
      if (!system.regularFile(path) || !system.regularFile(marker)) return 'unavailable';
      const { launchItems } = app.getLoginItemSettings({ path, args: [] });
      if (!launchItems.length) return 'off';
      const [item] = launchItems;
      if (
        launchItems.length !== 1 ||
        item.name !== loginName ||
        item.scope !== 'user' ||
        !equalPath(item.path, path) ||
        !Array.isArray(item.args) ||
        item.args.length
      )
        return 'conflict';
      return item.enabled ? 'on' : 'disabled';
    } catch {
      return 'unavailable';
    }
  }
  let busy = false;
  function refresh(item) {
    const current = state();
    item.enabled = !busy && current !== 'unavailable' && current !== 'conflict';
    item.checked = current === 'on';
    item.label =
      label +
      ({
        disabled: '（Windows 已禁用）',
        unavailable: '（不可用）',
        conflict: '（已有其他启动项）',
      }[current] ?? '');
    return current;
  }
  async function click(item) {
    // Electron flips checkbox state before click. Show only the OS-confirmed state.
    const before = refresh(item);
    if (!item.enabled) return;
    busy = true;
    item.enabled = false;
    try {
      const result = await dialog.showMessageBox({
        type: 'question',
        title: 'Amadeus',
        defaultId: 0,
        cancelId: 0,
        buttons: [
          '取消',
          before === 'on' ? '关闭登录启动' : '开启登录启动',
          ...(before === 'disabled' ? ['移除启动项'] : []),
        ],
        message:
          before === 'on'
            ? '关闭登录启动？当前任务不受影响。'
            : '登录 Windows 时自动打开 Amadeus？',
        detail:
          (app.isPackaged
            ? '按常规方式打开独立安装版及其本地后台。'
            : '按常规方式打开桌面版，启动或复用本机 8810 共享后台，也可能启动已配置的本地 RAG 和语音服务。') +
          '\n不会启动 Qwen4。符合持续值守设置的任务可能自动接续并产生模型费用。\n\n' +
          path,
      });
      if (result.response !== 1 && !(before === 'disabled' && result.response === 2)) return;
      const enable = before !== 'on' && result.response === 1;
      if (!(await system.ownsLoginSlot(path, before !== 'off')) || state() !== before)
        throw Error('login slot changed');
      app.setLoginItemSettings({
        name: loginName,
        path,
        args: [],
        openAtLogin: enable,
        enabled: enable,
      });
      if (state() !== (enable ? 'on' : 'off')) throw Error('not confirmed');
    } catch {
      dialog.showErrorBox(
        'Amadeus',
        '未能确认登录启动设置。请检查 Windows 设置中的“启动应用”、同名启动项及安装路径。',
      );
    } finally {
      busy = false;
      refresh(item);
    }
  }
  const item = { id: 'amadeus-login', label, type: 'checkbox', click };
  refresh(item);
  return { item, refresh };
}
