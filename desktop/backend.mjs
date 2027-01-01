import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { appendFileSync, mkdirSync, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const logName = 'desktop-server-errors.log';

// Standalone ports change at every launch. Store only renderer-owned composer entries,
// partitioned by Electron profile and data directory. The renderer never supplies a path.
export function createComposerVault(profile, directory, storage) {
  const digest = (value) => createHash('sha256').update(value).digest('hex');
  const root = join(profile, 'composer-' + digest(directory));
  const disabled = join(root, 'memory-only');
  const memory = new Map();
  const secure =
    storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text';
  function check() {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Invalid draft directory');
  }
  function exists(path) {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 12_000_000)
        throw Error('Invalid draft');
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  check();
  let persistent = secure && !exists(disabled);
  function save(path, data, flush = true) {
    const temp = join(root, randomUUID() + '.tmp');
    try {
      writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush });
      renameSync(temp, path);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {}
      throw error;
    }
  }
  return {
    secure,
    get persistent() {
      return persistent;
    },
    setPersistent(enabled) {
      check();
      if (enabled && secure) {
        if (exists(disabled)) unlinkSync(disabled);
        persistent = true;
      } else {
        save(disabled, '');
        persistent = false;
        for (const file of readdirSync(root)) {
          if (/^(?:[a-f0-9]{64}\.bin|[a-f0-9-]{36}\.tmp)$/.test(file)) unlinkSync(join(root, file));
        }
      }
    },
    entry(dot, key, value) {
      const allowed = dot
        ? /^amadeus\.(?:draft|pending)\.dot\.[a-zA-Z0-9_-]{1,128}$/
        : /^(?:agentdemo\.draft|amadeus\.pending)\.[a-zA-Z0-9_-]{1,128}$/;
      if (typeof key !== 'string' || !allowed.test(key)) throw Error('Invalid composer key');
      if (
        value !== undefined &&
        value !== null &&
        (typeof value !== 'string' ||
          value.length > (key.startsWith('amadeus.pending.') ? 1_600_000 : 200_000))
      )
        throw Error('Invalid composer value');
      const hash = digest(key);
      if (value === undefined && memory.has(hash)) return memory.get(hash);
      if (!persistent) {
        if (value === null) memory.delete(hash);
        else if (value !== undefined) memory.set(hash, value);
        return memory.get(hash) ?? null;
      }
      check();
      const path = join(root, hash + '.bin');
      if (value === undefined) {
        if (!exists(path)) return null;
        const data = JSON.parse(storage.decryptString(readFileSync(path)));
        if (data.key !== key || data.directory !== directory || typeof data.value !== 'string')
          throw Error('Wrong composer entry');
        return data.value;
      }
      if (value === null) {
        if (exists(path)) unlinkSync(path);
      } else {
        save(
          path,
          storage.encryptString(JSON.stringify({ key, directory, value })),
          key.startsWith('amadeus.pending.'),
        );
      }
      memory.delete(hash);
      return value;
    },
  };
}
const fileLabel = (name) =>
  /^(?:(?:build|node_modules)\/(?:[\w@+-][\w@+.-]*\/)*[\w@+-][\w@+.-]*|(?:install-files\.json|verify-install\.mjs))$/.test(
    name,
  )
    ? '（' + name.slice(0, 200) + '）'
    : '';

function fileFailure(code, file) {
  if (code === 'EPERM' || code === 'EACCES')
    return Object.assign(
      new Error(
        '系统拒绝读取 Amadeus 安装文件' +
          file +
          '，错误码 ' +
          code +
          '。请检查安装目录的读取权限和安全软件的保护历史。请保留个人数据，无需单独安装 Node.js。',
      ),
      { code: 'DESKTOP_MODULE_DENIED' },
    );
  if (code === 'EBUSY')
    return Object.assign(
      new Error('Amadeus 安装文件' + file + '正被占用（EBUSY）。请等待文件释放后再打开应用。'),
      { code: 'DESKTOP_MODULE_BUSY' },
    );
  const missing = ['ENOENT', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(code);
  return Object.assign(
    new Error(
      (missing ? 'Amadeus 后台缺少必要文件' : 'Amadeus 安装文件校验失败') +
        file +
        '。请检查安全软件的保护历史，使用可信的完整安装包重新安装并等待安装完成。请保留个人数据目录，无需单独安装 Node.js。',
    ),
    { code: missing ? 'DESKTOP_MODULE_MISSING' : 'DESKTOP_INSTALL_INVALID' },
  );
}

// The installer ships this verifier separately from the application's dependency
// graph. Retry only its reads, never a service that may already have begun work.
export async function verifyPackagedStartup(resources, directory) {
  let loading = true;
  try {
    const verifier = await import(pathToFileURL(join(resources, 'verify-install.mjs')).href);
    loading = false;
    await verifier.verifyStartup(resources);
  } catch (error) {
    const name = loading ? 'verify-install.mjs' : String(error?.path ?? '').replace(/^app\//, '');
    const failure = fileFailure(error?.code, fileLabel(name));
    try {
      const logs = join(directory, 'logs');
      mkdirSync(logs, { recursive: true });
      appendFileSync(
        join(logs, logName),
        new Date().toISOString() + ' ' + failure.code + ' ' + failure.message + '\n',
      );
      failure.hasDesktopLog = true;
    } catch {
      // Keep the original diagnosis when the log directory is also unavailable.
    }
    throw failure;
  }
}

// Look only at stderr appended by this launch. Never copy a stack, an absolute
// installation path or unrelated log text into the startup dialog.
function startupFailure(log, offset, root) {
  try {
    const fd = openSync(log, 'r');
    let output;
    try {
      const tail = Buffer.alloc(16384);
      const start = Math.max(offset, fstatSync(fd).size - tail.length);
      output = tail.toString('utf8', 0, readSync(fd, tail, 0, tail.length, start));
    } finally {
      closeSync(fd);
    }
    // A file can become unavailable between the preflight and Node's import.
    // Never attribute an error in a user's own files to the installation.
    const open = /^Error: (EPERM|EACCES|EBUSY|ENOENT): [^\r\n]*, open '(.+)'$/m.exec(output);
    if (open && isAbsolute(open[2]) && output.includes("code: '" + open[1] + "'")) {
      const file = fileLabel(relative(root, open[2]).split(sep).join('/'));
      if (file) return fileFailure(open[1], file);
    }
    const match =
      /^Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package) '(.+)'(?: imported from .*)?$/m.exec(
        output,
      );
    if (match && /code: '(?:ERR_)?MODULE_NOT_FOUND'/.test(output)) {
      const name = isAbsolute(match[1]) ? relative(root, match[1]).split(sep).join('/') : '';
      return fileFailure('MODULE_NOT_FOUND', fileLabel(name));
    }
  } catch {
    // An unavailable or rotated log cannot diagnose this exit.
  }
  return new Error('Service exited before becoming ready. Check the desktop logs.');
}

/** Attaches a desktop window to a service the user already runs; never owns its lifetime. */
export class AttachedDesktopBackend extends EventEmitter {
  constructor(address) {
    super();
    const url = new URL(address);
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('The existing service must be a local HTTP origin.');
    this.address = url.origin;
  }
  async start() {
    const response = await fetch(this.address + '/api/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    const health = await response.json();
    if (!response.ok || health.application !== 'Amadeus' || !health.ready)
      throw new Error('The existing Amadeus service is not ready.');
    this.url = this.address;
    return this.url;
  }
  async stop() {
    this.url = undefined;
  }
}

/** Owns exactly one standalone Node service. Window visibility is not a lifecycle signal. */
export class DesktopBackend extends EventEmitter {
  constructor({ node, root, directory, readyTimeout = 90000, shutdownTimeout = 60000 }) {
    super();
    Object.assign(this, { node, root, directory, readyTimeout, shutdownTimeout });
  }
  start() {
    if (this.stopping) return Promise.reject(new Error('Service is stopping.'));
    if (this.starting) return this.starting;
    this.starting = this.launch();
    return this.starting;
  }
  async launch() {
    const logs = join(this.directory, 'logs');
    mkdirSync(logs, { recursive: true });
    const out = openSync(join(logs, 'desktop-server.log'), 'a');
    const errorLog = join(logs, logName);
    const err = openSync(errorLog, 'a');
    const env = { ...process.env, AGENTDEMO_DATA_DIR: this.directory, PORT: '0' };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    let child, errorOffset;
    try {
      errorOffset = fstatSync(err).size;
      child = spawn(this.node, [join(this.root, 'build/server/main.js')], {
        cwd: this.root,
        env,
        windowsHide: true,
        stdio: ['ignore', out, err, 'ipc'],
      });
    } finally {
      closeSync(out);
      closeSync(err);
    }
    this.child = child;
    this.exited = new Promise((resolve) => child.once('close', resolve));
    child.once('close', (code, signal) => {
      const wasReady = !!this.url;
      this.child = undefined;
      this.url = undefined;
      this.starting = undefined;
      // A launch failure already rejects start(). Only a previously ready
      // service can stop unexpectedly and require a second UI notification.
      if (wasReady) this.emit('stopped', { code, signal, expected: !!this.stopping });
    });
    child.once('error', () => {
      this.starting = undefined;
    });
    return new Promise((resolve, reject) => {
      const finish = (error, url) => {
        clearTimeout(timer);
        child.off('message', ready);
        child.off('error', failed);
        child.off('close', exited);
        if (error) reject(error);
        else {
          this.url = url;
          resolve(url);
        }
      };
      const failed = () =>
        finish(new Error('Could not start the Node service. Check the desktop logs.'));
      const exited = () =>
        finish(
          Object.assign(startupFailure(errorLog, errorOffset, this.root), { hasDesktopLog: true }),
        );
      const ready = (message) => {
        if (message?.type !== 'amadeus:ready') return;
        try {
          const url = new URL(message.url);
          if (
            url.protocol !== 'http:' ||
            url.hostname !== '127.0.0.1' ||
            !url.port ||
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash
          )
            throw new Error('Invalid service address.');
          finish(undefined, url.origin);
        } catch {
          finish(new Error('Invalid service readiness message.'));
        }
      };
      const timer = setTimeout(() => {
        // Disconnect asks even a still-booting server to close, without killing unrelated processes.
        if (child.connected) child.disconnect();
        finish(new Error('Service startup timed out. Check the desktop logs.'));
      }, this.readyTimeout);
      child.on('message', ready);
      child.once('error', failed);
      child.once('close', exited);
    });
  }
  stop() {
    if (this.stopping) return this.stopping;
    if (!this.child) return Promise.resolve();
    const child = this.child;
    this.stopping = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              'Service is still shutting down. Tasks are not force-killed; try quitting again.',
            ),
          ),
        this.shutdownTimeout,
      );
      this.exited.then(() => {
        clearTimeout(timer);
        resolve();
      });
      if (child.connected)
        child.send({ type: 'amadeus:shutdown' }, (error) => {
          if (error && child.connected) child.disconnect();
        });
    }).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }
}

// Use a fresh, private loopback connection for each step. No browser cookies,
// proxy, redirect following, user-controlled paths, or cross-port credentials.
export async function requestDesktopTakeover(backend) {
  const origin = backend.url;
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  )
    throw Error('Local Amadeus service required.');
  const signal = AbortSignal.timeout(4000);
  const send = (path, headers, address) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: address || (url.hostname === '[::1]' ? '::1' : url.hostname),
          port: url.port || 80,
          path,
          method: headers ? 'POST' : 'GET',
          headers: { Host: url.host, ...headers },
          signal,
          agent: false,
        },
        async (response) => {
          try {
            const remote = response.socket.remoteAddress;
            if (!['127.0.0.1', '::1'].includes(remote)) throw Error('Loopback required.');
            if (response.statusCode !== 200) throw Error('Desktop service refused takeover.');
            const parts = [];
            let bytes = 0;
            for await (const chunk of response) {
              bytes += chunk.length;
              if (bytes > 8 * 1024 * 1024) throw Error('Unexpected desktop response.');
              parts.push(chunk);
            }
            resolve({
              data: JSON.parse(Buffer.concat(parts).toString('utf8')),
              cookies: response.headers['set-cookie'] ?? [],
              address: remote,
            });
          } catch (error) {
            response.destroy();
            reject(error);
          }
        },
      );
      req.once('error', reject);
      req.end();
    });
  const { data, cookies, address } = await send('/api/bootstrap');
  const cookie = cookies
    .map((item) => item.split(';')[0])
    .find((v) => /^agentdemo=[a-f0-9]{64}$/.test(v));
  if (
    !cookie ||
    typeof data?.csrf !== 'string' ||
    !/^[a-f0-9]{64}$/.test(data.csrf) ||
    backend.url !== origin
  )
    throw Error('Desktop session unavailable.');
  const result = await send(
    '/api/desktop/takeover',
    { Cookie: cookie, 'X-CSRF-Token': data.csrf },
    address,
  );
  if (!Number.isSafeInteger(result.data?.stopped) || result.data.stopped < 0)
    throw Error('No valid takeover acknowledgement.');
}

// Positions are fractions of the available travel on a display, never absolute
// physical pixels. This keeps the title bar reachable after DPI/work-area changes.
const tabHeight = 72;
const tabWidth = 36;
const stripWidth = 10;
const panelWidth = 430;
const panelHeight = 760;
const ratio = (offset, range, fallback) =>
  range > 0 ? Math.min(1, Math.max(0, offset / range)) : fallback;
export function dotBounds(area, compact, position, peek = false) {
  const width = Math.min(panelWidth, area.width);
  const height = Math.min(panelHeight, area.height);
  const x = position?.x ?? 1;
  const y = position?.y ?? 0.5;
  const top = area.y + Math.round(y * (area.height - height));
  if (!compact) return { x: area.x + Math.round(x * (area.width - width)), y: top, width, height };
  const w = Math.min(peek ? tabWidth : stripWidth, area.width);
  const h = Math.min(tabHeight, area.height);
  return {
    x: area.x + (x < 0.5 ? 0 : area.width - w),
    y:
      position?.tabY === undefined
        ? top + Math.floor((height - h) / 2)
        : area.y + Math.round(position.tabY * (area.height - h)),
    width: w,
    height: h,
  };
}

export function installPersonalDot({
  owner,
  backend,
  ipcMain,
  screen,
  create,
  openAgent,
  initialPosition,
  remember,
  enabled,
  cancelCapture,
  onLoadError,
  clipTab = process.platform === 'win32',
}) {
  let dot, requestedBounds;
  let compact = true;
  let peek = false;
  let dragging = false;
  let peekTimer;
  let ready = false;
  let hidden = false;
  const fraction = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
  let position =
    Number.isSafeInteger(initialPosition?.displayId) &&
    fraction(initialPosition.x) &&
    fraction(initialPosition.y)
      ? {
          displayId: initialPosition.displayId,
          x: initialPosition.x,
          y: initialPosition.y,
          ...(fraction(initialPosition.tabY) ? { tabY: initialPosition.tabY } : {}),
        }
      : undefined;
  const available = () => dot && !dot.isDestroyed();
  const dotURL = () => backend.url + '/?surface=dot';
  function trusted(event) {
    return (
      !!backend.url &&
      available() &&
      event.sender === dot.webContents &&
      event.senderFrame === dot.webContents.mainFrame &&
      event.senderFrame?.url === dotURL()
    );
  }
  function syncStrip() {
    if (compact && available() && dot.webContents.mainFrame?.url === dotURL())
      dot.webContents.send('amadeus:command', peek || dragging ? 'dot-peek' : 'dot-strip');
  }
  function sync() {
    if (!available() || dot.webContents.mainFrame?.url !== dotURL()) return;
    syncStrip();
    if (compact)
      dot.webContents.send(
        'amadeus:command',
        position?.x < 0.5 ? 'dot-edge-left' : 'dot-edge-right',
      );
    dot.webContents.send('amadeus:command', compact ? 'dot-collapse' : 'dot-expand');
  }
  function place() {
    if (!available()) return;
    const display =
      screen.getAllDisplays().find((d) => d.id === position?.displayId) ||
      screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    if (!position) position = { displayId: display.id, x: 1, y: 0.5 };
    // Windows clamps even frameless windows to at least 32 DIP. Clip both
    // paint and hit testing inside the work area, including at monitor seams.
    const clipped = clipTab && typeof dot.setShape === 'function';
    const strip = clipped && compact && !peek;
    requestedBounds = dotBounds(display.workArea, compact, position, peek || clipped);
    dot.setBounds(requestedBounds);
    if (clipped) {
      const visible = Math.min(stripWidth, requestedBounds.width);
      dot.setShape(
        strip
          ? [
              {
                x: position.x < 0.5 ? 0 : requestedBounds.width - visible,
                y: 0,
                width: visible,
                height: requestedBounds.height,
              },
            ]
          : [],
      );
    }
  }
  function resetTab() {
    clearTimeout(peekTimer);
    peek = false;
    dragging = false;
  }
  function schedulePeek(value) {
    clearTimeout(peekTimer);
    if (peek === value) return;
    peekTimer = setTimeout(
      () => {
        if (!available() || hidden || !compact || dragging) return;
        peek = value;
        place();
        syncStrip();
      },
      value ? 100 : 550,
    );
  }
  function moveTab(drop) {
    // Only the shell reads pointer coordinates. Keep the handle on the current
    // monitor, even across a display seam with different DPI or a taskbar.
    const cursor = screen.getCursorScreenPoint();
    const { id, workArea: area } = screen.getDisplayNearestPoint(cursor);
    const dx = cursor.x - area.x;
    const dy = cursor.y - area.y;
    const x = dx < area.width / 2 ? 0 : 1;
    const tabY = ratio(dy - tabHeight / 2, area.height - tabHeight, 0.5);
    const nearEdge = Math.min(dx, area.width - dx) <= 56;
    if (!drop) {
      clearTimeout(peekTimer);
      if (!dragging) {
        dragging = true;
        if (clipTab) dot.setShape?.([]);
        syncStrip();
      }
      const bounds = dotBounds(area, true, { x, tabY }, true);
      if (!nearEdge) bounds.x = cursor.x - Math.floor(bounds.width / 2);
      dot.setBounds(bounds);
      return;
    }
    resetTab();
    position = nearEdge
      ? { displayId: id, x, tabY, y: ratio(dy - panelHeight / 2, area.height - panelHeight, 0.5) }
      : {
          displayId: id,
          x: ratio(dx - panelWidth / 2, area.width - panelWidth, 0.5),
          y: ratio(dy - 24, area.height - panelHeight, 0.5),
        };
    remember(position);
    show(nearEdge);
  }
  function moved() {
    if (!available() || !ready || compact || hidden) return;
    const actual = dot.getBounds();
    if (
      requestedBounds &&
      Math.abs(actual.x - requestedBounds.x) <= 1 &&
      Math.abs(actual.y - requestedBounds.y) <= 1
    )
      return;
    const { id, workArea } = screen.getDisplayMatching(actual);
    position = {
      displayId: id,
      x: ratio(actual.x - workArea.x, workArea.width - actual.width, 1),
      y: ratio(actual.y - workArea.y, workArea.height - actual.height, 0.5),
    };
    remember(position);
    place();
  }
  function reveal() {
    if (!available() || !ready || hidden) return;
    if (dot.isMinimized()) dot.restore();
    if (compact) {
      dot.showInactive();
      if (dot.isFocused()) dot.blur();
    } else {
      dot.show();
      dot.focus();
    }
  }
  function show(collapsed = false) {
    if (!backend.url || owner.isDestroyed()) return false;
    resetTab();
    if (collapsed) cancelCapture();
    compact = collapsed;
    hidden = false;
    if (!available()) {
      ready = false;
      const current = create();
      dot = current;
      current.once('ready-to-show', () => {
        if (current !== dot) return;
        ready = true;
        reveal();
      });
      current.on('moved', moved);
      current.once('closed', () => {
        if (current !== dot) return;
        resetTab();
        cancelCapture();
        dot = undefined;
      });
      void current.loadURL(dotURL()).catch(() => {
        if (current !== dot || current.isDestroyed()) return;
        current.destroy();
        onLoadError();
      });
    }
    place();
    sync();
    reveal();
    enabled(true);
    return true;
  }
  function hide() {
    if (!available()) return;
    resetTab();
    cancelCapture();
    compact = true;
    hidden = true;
    sync();
    dot.hide();
    enabled(false);
  }
  const toggle = () => show(!!(available() && !hidden && !compact && !dot.isMinimized()));
  ipcMain.handle('amadeus:show-dot', (event) => {
    if (
      !backend.url ||
      owner.isDestroyed() ||
      event.sender !== owner.webContents ||
      event.senderFrame !== owner.webContents.mainFrame ||
      event.senderFrame?.url !== backend.url + '/' ||
      !owner.isVisible() ||
      !owner.isFocused() ||
      owner.isMinimized()
    )
      return false;
    return show();
  });
  ipcMain.on('amadeus:dot-ready', (event) => {
    if (trusted(event)) sync();
  });
  ipcMain.handle('amadeus:dot-collapse', (event, value) => {
    if (typeof value !== 'boolean' || !trusted(event) || hidden) return false;
    return show(value);
  });
  ipcMain.on('amadeus:dot-tab', (event, action) => {
    if (!trusted(event) || !compact || hidden || !ready || dot.isMinimized()) return;
    if (action === 'drag') moveTab(false);
    else if (dragging && action === 'drop') moveTab(true);
    else if (dragging && action === 'cancel') {
      resetTab();
      place();
      syncStrip();
    } else if (!dragging && (action === 'enter' || action === 'leave')) {
      schedulePeek(action === 'enter');
    }
  });
  ipcMain.on('amadeus:open-agent', (event, id, live) => {
    if (
      !trusted(event) ||
      hidden ||
      owner.isDestroyed() ||
      owner.webContents.mainFrame?.url !== backend.url + '/'
    )
      return;
    if (id !== undefined && (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id))) return;
    openAgent(id ? (live === true ? 'open-live:' : 'open-conversation:') + id : 'personal');
  });
  function displayChanged() {
    resetTab();
    place();
    syncStrip();
  }
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, displayChanged);
    owner.once('closed', () => screen.removeListener(event, displayChanged));
  }
  return { show, toggle, hide, trusted };
}

// Keep the live renderer (including unsent drafts and open editors) in place.
export function installDesktopAssistant({
  owner,
  backend,
  ipcMain,
  globalShortcut,
  screen,
  stopPreview,
  takeover = requestDesktopTakeover,
  onTakeoverError,
  toggleDot,
}) {
  const contents = owner.webContents;
  let saved;
  function trusted() {
    return (
      !!backend.url &&
      !owner.isDestroyed() &&
      !contents.isDestroyed() &&
      contents.mainFrame?.url === backend.url + '/'
    );
  }
  function restore(releaseFocus) {
    if (!saved || owner.isDestroyed()) return;
    const previous = saved;
    saved = undefined;
    owner.setAlwaysOnTop(previous.top);
    if (owner.isMaximized()) owner.unmaximize();
    owner.setMinimumSize(...previous.minimum);
    owner.setBounds(previous.bounds);
    if (previous.maximized) owner.maximize();
    if (releaseFocus && !previous.focused && owner.isFocused()) owner.blur();
  }
  function setOpen(open) {
    if (!trusted() || !owner.isEnabled() || owner.isFullScreen()) return false;
    if (open) {
      if (!saved) {
        const focused = owner.isFocused();
        if (owner.isMinimized()) owner.restore();
        saved = {
          bounds: owner.getNormalBounds(),
          minimum: owner.getMinimumSize(),
          top: owner.isAlwaysOnTop(),
          maximized: owner.isMaximized(),
          focused,
        };
        try {
          const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
          const width = Math.min(480, area.width);
          const height = Math.min(760, area.height);
          if (saved.maximized) owner.unmaximize();
          owner.setMinimumSize(Math.min(360, width), Math.min(420, height));
          owner.setBounds({
            width,
            height,
            x: area.x + area.width - width,
            y: area.y + Math.floor((area.height - height) / 2),
          });
          owner.setAlwaysOnTop(true);
        } catch {
          restore(false);
          return false;
        }
      }
      if (owner.isMinimized()) owner.restore();
      owner.show();
      owner.focus();
    } else restore(true);
    contents.send('amadeus:command', open ? 'computer-assistant-open' : 'computer-assistant-close');
    return true;
  }
  ipcMain.handle('amadeus:assistant-open', (event, open) => {
    if (
      typeof open !== 'boolean' ||
      !trusted() ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      !owner.isVisible() ||
      owner.isMinimized() ||
      !owner.isFocused()
    )
      return false;
    return setOpen(open);
  });
  contents.on('render-process-gone', () => restore(false));
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) restore(false);
  });

  const registered = [];
  function action(label, key, click) {
    // Reserve only uncommon chords. A collision must not prevent app
    // startup or disable access from the tray/menu.
    let active = false;
    try {
      active = globalShortcut?.register(key, click) ?? false;
    } catch {
      // Global shortcuts can be unavailable in the current desktop session.
    }
    if (active) registered.push(key);
    return { label: label + ' · ' + key + (active ? '' : '（快捷键不可用）'), click };
  }
  let stopping = false;
  async function emergencyStop() {
    if (stopping) return;
    stopping = true;
    let success = false;
    try {
      if (trusted()) contents.send('amadeus:command', 'stop-live');
    } catch {}
    try {
      stopPreview?.();
    } catch {
      // A preview cleanup failure must not prevent stopping native input.
    }
    try {
      await takeover(backend);
      success = true;
    } catch {
      // The renderer can retry the same narrow, idempotent operation.
    } finally {
      stopping = false;
    }
    try {
      if (trusted())
        contents.send('amadeus:command', success ? 'computer-stopped' : 'computer-stop');
    } catch {
      // A crashed renderer cannot acknowledge or refresh; takeover is independent.
    }
    if (!success && !owner.isDestroyed()) onTakeoverError?.();
  }
  const items = [
    action('切换置顶电脑助手', 'Ctrl+Alt+Shift+A', () => {
      if (!owner.isDestroyed()) setOpen(!saved || !owner.isVisible() || owner.isMinimized());
    }),
    action('紧急停止当前电脑操作', 'Ctrl+Alt+Shift+S', emergencyStop),
    ...(toggleDot ? [action('展开或收起 Amadeus Dot', 'Ctrl+Alt+Shift+D', toggleDot)] : []),
  ];
  owner.once('closed', () => {
    for (const key of registered) globalShortcut.unregister(key);
    ipcMain.removeHandler('amadeus:assistant-open');
  });
  return {
    items,
    close() {
      if (!saved) return;
      restore(false);
      if (trusted()) contents.send('amadeus:command', 'computer-assistant-close');
    },
  };
}

// The renderer never supplies a target, sees the list, receives raw pixels from
// another window, or has access to the underlying desktop action interface.
export function installWindowPreview({
  owner,
  backend,
  ipcMain,
  dialog,
  desktopCapturer,
  nativeImage,
  desktopAction,
}) {
  const contents = owner.webContents;
  let pending, current;
  const trusted = (event) => {
    try {
      return (
        !!backend.url &&
        !owner.isDestroyed() &&
        owner.isVisible() &&
        !owner.isMinimized() &&
        !contents.isDestroyed() &&
        event.sender === contents &&
        event.senderFrame === contents.mainFrame &&
        event.senderFrame.url === backend.url + '/'
      );
    } catch {
      return false;
    }
  };
  function stop() {
    if (!current) return;
    clearTimeout(current.timer);
    current.controller.abort();
    current = undefined;
  }
  function close() {
    pending?.abort();
    stop();
  }
  for (const event of ['hide', 'minimize', 'closed']) owner.on(event, close);
  contents.on('render-process-gone', close);
  contents.on('did-start-navigation', (_event, details, _inPlace, mainFrame) => {
    if ((details?.isMainFrame ?? mainFrame) !== false) close();
  });
  ipcMain.handle('amadeus:window-stop', (event, id) => {
    if (current && id === current.id && trusted(event)) stop();
  });
  ipcMain.handle('amadeus:window-preview', async (event) => {
    if (pending || !trusted(event) || !owner.isFocused()) return null;
    stop();
    const controller = new AbortController();
    pending = controller;
    const { signal } = controller;
    const active = () => !signal.aborted && trusted(event);
    try {
      // Pin the PID before fetching the displayed title. The first native call
      // can take a while to compile. Never ask for thumbnails of other windows.
      const { windows } = await desktopAction({ action: 'windows' }, signal);
      if (!active()) return null;
      const sources = await desktopCapturer.getSources({
        types: ['window'],
        thumbnailSize: { width: 0, height: 0 },
      });
      if (!active()) return null;
      const options = [];
      for (const source of sources) {
        const windowId = /^window:([1-9]\d*):0$/.exec(source.id)?.[1];
        if (!windowId) continue;
        const target = windows.find((w) => w.windowId === windowId && !w.minimized);
        if (
          !target ||
          !Number.isSafeInteger(target.processId) ||
          target.processId <= 0 ||
          target.processId === process.pid
        )
          continue;
        const name = source.name.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
        if (name)
          options.push({
            windowId,
            processId: target.processId,
            name: name.length > 90 ? name.slice(0, 88) + '…' : name,
          });
      }
      if (!active()) return null;
      if (!options.length) throw Error('No eligible window');
      const size = 6;
      for (let page = 0; active();) {
        const group = options.slice(page * size, (page + 1) * size);
        const buttons = ['取消', ...group.map((_, i) => String(i + 1))];
        const prev = page > 0 ? buttons.push('上一页') - 1 : null;
        const next = (page + 1) * size < options.length ? buttons.push('下一页') - 1 : null;
        const { response } = await dialog.showMessageBox(owner, {
          type: 'question',
          title: 'Amadeus · 本机窗口预览',
          message:
            '选择一个窗口预览 · 第 ' + (page + 1) + '/' + Math.ceil(options.length / size) + ' 页',
          detail:
            group
              .map((item, i) => i + 1 + '  ' + item.name + '  (PID ' + item.processId + ')')
              .join('\n') +
            '\n\n仅预览所选窗口，最长 5 分钟，每秒最多一帧，不录音。手动添加可保存为附件，另行开启实时解说时会向模型发送画面。部分应用可能返回黑屏或旧画面。',
          buttons,
          defaultId: 0,
          cancelId: 0,
          signal,
        });
        if (!active() || !Number.isInteger(response) || response <= 0) return null;
        if (response === prev) {
          page--;
          continue;
        }
        if (response === next) {
          page++;
          continue;
        }
        const target = group[response - 1];
        if (!target) return null;
        const grant = { id: randomUUID(), name: target.name, expiresAt: Date.now() + 300000 };
        const timer = setTimeout(stop, 300000);
        timer.unref();
        current = {
          ...grant,
          target,
          controller,
          timer,
          frame: event.senderFrame,
          busy: false,
          next: 0,
        };
        return grant;
      }
      return null;
    } catch {
      if (!active()) return null;
      throw Error('无法列出可预览窗口。请还原目标窗口并检查 Windows 桌面组件。');
    } finally {
      pending = undefined;
    }
  });
  ipcMain.handle('amadeus:window-frame', async (event, id) => {
    const grant = current;
    if (
      !grant ||
      grant.busy ||
      grant.id !== id ||
      !trusted(event) ||
      event.senderFrame !== grant.frame
    )
      return null;
    const {
      controller: { signal },
      target: { windowId, processId },
    } = grant;
    const valid = () =>
      current === grant && trusted(event) && Date.now() < grant.expiresAt && !signal.aborted;
    grant.busy = true;
    try {
      const wait = grant.next - performance.now();
      if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
      if (!valid()) return null;
      grant.next = performance.now() + 1000;
      const result = await desktopAction(
        {
          action: 'screenshot',
          windowId,
          expectedProcessId: processId,
          captureBackend: 'print-window',
        },
        signal,
      );
      if (!valid()) return null;
      if (
        result.capture !== 'window-print' ||
        result.windowId !== windowId ||
        result.processId !== processId
      )
        throw Error('Window changed');
      const image = nativeImage.createFromBuffer(Buffer.from(result.image, 'base64'));
      if (image.isEmpty()) throw Error('No preview');
      const { width, height } = image.getSize();
      const scaled =
        Math.max(width, height) > 1280
          ? image.resize(width >= height ? { width: 1280 } : { height: 1280 })
          : image;
      return 'data:image/jpeg;base64,' + scaled.toJPEG(82).toString('base64');
    } catch {
      if (current === grant) stop();
      return null;
    } finally {
      grant.busy = false;
    }
  });
  return close;
}
