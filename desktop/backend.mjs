import { spawn } from 'node:child_process';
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
