import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { installDesktopAssistant, requestDesktopTakeover } from './backend.mjs';

const toggle = 'Ctrl+Alt+Shift+A';
const stop = 'Ctrl+Alt+Shift+S';
const dot = 'Ctrl+Alt+Shift+D';
const bounds = { x: 56, y: 22, width: 1140, height: 800 };
const minimum = [800, 560];
function fixture(initial = {}, conflict = false, takeover) {
  const backend = { url: 'http://127.0.0.1:8810' };
  const messages = [];
  const keys = new Map();
  const released = [];
  const handlers = new Map();
  const state = {
    bounds,
    minimum,
    visible: true,
    focused: true,
    enabled: true,
    maximized: false,
    minimized: false,
    fullscreen: false,
    top: false,
    stops: 0,
    takeovers: 0,
    warnings: 0,
    dotToggles: 0,
    ...initial,
  };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { url: backend.url + '/' },
    isDestroyed: () => false,
    send: (...args) => messages.push(args),
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isVisible: () => state.visible,
    isEnabled: () => state.enabled,
    isFocused: () => state.focused,
    isMaximized: () => state.maximized,
    isMinimized: () => state.minimized,
    isFullScreen: () => state.fullscreen,
    isAlwaysOnTop: () => state.top,
    getNormalBounds: () => state.bounds,
    getMinimumSize: () => state.minimum,
    show: () => (state.visible = true),
    focus: () => (state.focused = true),
    blur: () => (state.focused = false),
    maximize: () => (state.maximized = true),
    unmaximize: () => (state.maximized = false),
    restore: () => (state.minimized = false),
    setBounds: (next) => (state.bounds = next),
    setMinimumSize: (...size) => (state.minimum = size),
    setAlwaysOnTop: (value) => (state.top = value),
  });
  const assistant = installDesktopAssistant({
    owner,
    backend,
    globalShortcut: {
      register(key, callback) {
        if (conflict && key === toggle) return false;
        if (conflict && key === stop) throw Error('Desktop session unavailable');
        keys.set(key, callback);
        return true;
      },
      unregister: (key) => released.push(key),
    },
    screen: {
      getCursorScreenPoint: () => ({ x: -612, y: 56 }),
      getDisplayNearestPoint: () => ({
        workArea: { x: -1280, y: 40, width: 1280, height: 680 },
      }),
    },
    ipcMain: {
      handle: (key, fn) => handlers.set(key, fn),
      removeHandler: (key) => handlers.delete(key),
    },
    stopPreview: () => state.stops++,
    toggleDot: () => state.dotToggles++,
    takeover: takeover ?? (async () => state.takeovers++),
    onTakeoverError: () => state.warnings++,
  });
  const invoke = (open, props = {}) =>
    handlers.get('amadeus:assistant-open')(
      { sender: contents, senderFrame: contents.mainFrame, ...props },
      open,
    );
  return { owner, contents, state, messages, keys, released, handlers, assistant, invoke };
}

test('assistant uses the active display and restores bounds, minimum, maximization and focus', () => {
  const { state, owner, messages, keys, released, handlers } = fixture({
    maximized: true,
    visible: false,
    focused: false,
    minimized: true,
  });
  assert.deepEqual([...keys.keys()], [toggle, stop, dot]);
  keys.get(dot)();
  assert.equal(state.dotToggles, 1);
  keys.get(toggle)();
  assert.deepEqual(state.bounds, { x: -480, y: 40, width: 480, height: 680 });
  assert.deepEqual(state.minimum, [360, 420]);
  assert.ok(state.top && state.visible && state.focused && !state.maximized && !state.minimized);
  keys.get(toggle)();
  assert.ok(!state.top && state.visible && !state.focused && state.maximized);
  assert.deepEqual(state.bounds, bounds);
  assert.deepEqual(state.minimum, minimum);
  assert.deepEqual(messages, [
    ['amadeus:command', 'computer-assistant-open'],
    ['amadeus:command', 'computer-assistant-close'],
  ]);
  owner.emit('closed');
  assert.deepEqual(released, [toggle, stop, dot]);
  assert.equal(handlers.size, 0);
});

test('IPC is restricted to a focused main frame at the application URL', () => {
  const { state, contents, invoke, messages } = fixture({ top: true });
  assert.equal(invoke('yes'), false);
  assert.equal(invoke(true, { sender: {} }), false);
  assert.equal(invoke(true, { senderFrame: { ...contents.mainFrame } }), false);
  contents.mainFrame.url += '?surface=dot';
  assert.equal(invoke(true), false);
  contents.mainFrame.url = 'http://127.0.0.1:8810/';
  for (const key of ['visible', 'focused', 'enabled', 'minimized', 'fullscreen']) {
    state[key] = !state[key];
    assert.equal(invoke(true), false);
    state[key] = !state[key];
  }
  assert.deepEqual(messages, []);
  assert.equal(invoke(true), true);
  assert.equal(invoke(true), true);
  assert.equal(invoke(false), true);
  assert.deepEqual(state.bounds, bounds);
  assert.ok(state.focused && state.top);
});

test('stop reaches the service even while the app renderer is hidden or unavailable', async () => {
  const { state, contents, keys, messages } = fixture({
    visible: false,
    focused: false,
    enabled: false,
  });
  await keys.get(stop)();
  contents.mainFrame.url += 'attachments/custom';
  await keys.get(stop)();
  assert.equal(state.stops, 2);
  assert.equal(state.takeovers, 2);
  assert.equal(state.warnings, 0);
  assert.deepEqual(messages, [
    ['amadeus:command', 'stop-live'],
    ['amadeus:command', 'computer-stopped'],
  ]);
  assert.ok(!state.visible && !state.focused);
});

test('a failed stop requests a renderer fallback and a warning, and suppresses duplicate in-flight requests', async () => {
  const { state, keys, messages } = fixture({}, false, async () => {
    throw Error('unavailable');
  });
  await Promise.all([keys.get(stop)(), keys.get(stop)()]);
  assert.equal(state.stops, 1);
  assert.equal(state.warnings, 1);
  assert.deepEqual(messages, [
    ['amadeus:command', 'stop-live'],
    ['amadeus:command', 'computer-stop'],
  ]);
});

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('native stop uses only the original service and does not follow redirects or forward unrelated cookies', async (t) => {
  const csrf = 'a'.repeat(64);
  const cookie = 'agentdemo=' + 'b'.repeat(64);
  const requests = [];
  const foreign = await serve(t, (_req, res) => {
    requests.push('foreign');
    res.end();
  });
  let redirect;
  const backend = {
    url: await serve(t, (req, res) => {
      requests.push([req.method, req.url, req.headers.cookie, req.headers['x-csrf-token']]);
      if (req.url === redirect) {
        res.writeHead(307, { Location: foreign + '/redirected' });
        res.end();
        return;
      }
      if (req.url === '/api/bootstrap') {
        res.setHeader('Set-Cookie', [
          'other=unrelated',
          cookie + '; HttpOnly; SameSite=Strict; Path=/',
        ]);
        res.end(JSON.stringify({ csrf }));
      } else res.end(JSON.stringify({ stopped: 0 }));
    }),
  };
  await requestDesktopTakeover(backend);
  assert.deepEqual(requests, [
    ['GET', '/api/bootstrap', undefined, undefined],
    ['POST', '/api/desktop/takeover', cookie, csrf],
  ]);
  redirect = '/api/desktop/takeover';
  await assert.rejects(requestDesktopTakeover(backend));
  redirect = '/api/bootstrap';
  await assert.rejects(requestDesktopTakeover(backend));
  assert.equal(requests.length, 5);
  for (const url of [
    'https://example.invalid',
    backend.url + '/resource',
    backend.url + '?next=' + foreign,
  ]) {
    await assert.rejects(requestDesktopTakeover({ url }));
  }
  assert.equal(requests.length, 5);
});

test('unavailable shortcuts retain menu actions and release no unowned keys', () => {
  const { owner, released, state, assistant } = fixture({}, true);
  for (const item of assistant.items.slice(0, 2)) assert.match(item.label, /快捷键不可用/);
  assert.doesNotMatch(assistant.items[2].label, /快捷键不可用/);
  assistant.items[0].click();
  assert.ok(state.top);
  assistant.items[1].click();
  assert.equal(state.stops, 1);
  assistant.close();
  assert.deepEqual(state.bounds, bounds);
  owner.emit('closed');
  assert.deepEqual(released, [dot]);
});

test('a renderer reload or crash cannot strand the window in compact mode', () => {
  const { state, contents, invoke } = fixture();
  invoke(true);
  contents.emit('did-start-navigation', { isMainFrame: false });
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.ok(state.top);
  contents.emit('did-start-navigation', { isMainFrame: true });
  assert.ok(!state.top);
  invoke(true);
  contents.emit('render-process-gone');
  assert.deepEqual(state.bounds, bounds);
  assert.deepEqual(state.minimum, minimum);
});

test('preload requires a visible top-level gesture to pin the assistant', async () => {
  const calls = [];
  const window = { top: {} };
  const document = { hidden: false };
  const navigator = { userActivation: { isActive: true } };
  let api;
  runInNewContext(await readFile(new URL('./preload.cjs', import.meta.url), 'utf8'), {
    window,
    navigator,
    document,
    process: { platform: 'win32' },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_, bridge) => (api = bridge) },
      ipcRenderer: { invoke: (...args) => calls.push(args) },
    }),
  });
  assert.equal(await api.setAssistantOpen(true), false);
  window.top = window;
  document.hidden = true;
  assert.equal(await api.setAssistantOpen(true), false);
  document.hidden = false;
  assert.equal(await api.setAssistantOpen('true'), false);
  navigator.userActivation.isActive = false;
  assert.equal(await api.setAssistantOpen(true), false);
  navigator.userActivation.isActive = true;
  await api.setAssistantOpen(true);
  navigator.userActivation.isActive = false;
  await api.setAssistantOpen(false);
  assert.deepEqual(calls, [
    ['amadeus:assistant-open', true],
    ['amadeus:assistant-open', false],
  ]);
});
