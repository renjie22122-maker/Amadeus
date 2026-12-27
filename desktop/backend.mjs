import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const logName = 'desktop-server-errors.log';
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
            '\n\n仅预览所选窗口，最长 5 分钟，每秒最多一帧，不录音。仅手动添加的帧会进入会话。部分应用可能返回黑屏或旧画面。',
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
}
