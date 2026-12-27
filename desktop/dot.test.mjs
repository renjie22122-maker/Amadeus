import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { dotBounds, installPersonalDot } from './backend.mjs';

const first = { id: 1, workArea: { x: 0, y: 0, width: 1400, height: 900 } };
const second = { id: 2, workArea: { x: -1280, y: 20, width: 1280, height: 800 } };
function shell(initialPosition) {
  const backend = { url: 'http://127.0.0.1:8810' };
  const ipcMain = Object.assign(new EventEmitter(), {
    handle(name, fn) {
      this.on(name, fn);
    },
    call(name, ...args) {
      return this.listeners(name)[0](...args);
    },
  });
  const state = {
    windows: 0,
    loads: 0,
    saved: [],
    modes: [],
    commands: [],
    main: [],
    captures: 0,
    displays: [first, second],
  };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => state.displays,
    getDisplayNearestPoint: () => first,
    getDisplayMatching: ({ x }) => (x < 0 ? second : first),
    getCursorScreenPoint: () => ({ x: 10, y: 20 }),
  });
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => true,
    webContents: { mainFrame: { url: backend.url + '/' } },
  });
  let dot;
  const control = installPersonalDot({
    owner,
    backend,
    screen,
    ipcMain,
    initialPosition,
    create() {
      state.windows++;
      dot = Object.assign(new EventEmitter(), {
        webContents: {
          mainFrame: { url: '' },
          send: (channel, command) => {
            assert.equal(channel, 'amadeus:command');
            state.commands.push(command);
          },
        },
        isDestroyed: () => false,
        isMinimized: () => false,
        isFocused: () => state.focus,
        showInactive: () => {
          state.visible = true;
        },
        show: () => {
          state.visible = true;
        },
        focus: () => {
          state.focus = true;
        },
        blur: () => {
          state.focus = false;
        },
        hide: () => {
          state.visible = false;
        },
        getBounds: () => state.bounds,
        setBounds: (b) => {
          state.bounds = b;
        },
        async loadURL(url) {
          state.loads++;
          dot.webContents.mainFrame.url = url;
        },
      });
      return dot;
    },
    cancelCapture: () => state.captures++,
    enabled: (value) => state.modes.push(value),
    remember: (position) => state.saved.push(position),
    openAgent: (command) => state.main.push(command),
    onLoadError: () => assert.fail('Unexpected load error'),
  });
  const event = (win = dot) => ({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  });
  return {
    owner,
    state,
    screen,
    ipcMain,
    control,
    event,
    get dot() {
      return dot;
    },
  };
}

test('Dot reuse, fold, show and hide preserve one renderer and synchronize late subscribers', () => {
  const fixture = shell();
  const { owner, state, ipcMain, control, event } = fixture;
  const open = () => ipcMain.call('amadeus:show-dot', event(owner));
  assert.equal(open(), true);
  fixture.dot.emit('ready-to-show');
  assert.ok(state.visible && state.focus);
  assert.equal(open(), true);
  control.toggle();
  assert.equal(state.commands.at(-1), 'dot-collapse');
  assert.equal(state.bounds.width, 36);
  assert.equal(state.focus, false);
  control.toggle();
  assert.equal(state.bounds.width, 430);
  state.commands = [];
  ipcMain.emit('amadeus:dot-ready', event());
  assert.deepEqual(state.commands, ['dot-expand']);
  control.hide();
  assert.equal(state.visible, false);
  assert.equal(state.modes.at(-1), false);
  assert.equal(state.captures, 2);
  assert.equal(open(), true);
  assert.equal(state.windows, 1);
  assert.equal(state.loads, 1);
  assert.ok(state.focus && state.visible);
});

test('Dot navigation accepts only the trusted surface and a single conversation identifier', () => {
  const fixture = shell();
  const { owner, state, ipcMain, control, event } = fixture;
  control.show();
  fixture.dot.emit('ready-to-show');
  assert.equal(ipcMain.call('amadeus:show-dot', event()), false);
  assert.equal(ipcMain.call('amadeus:dot-collapse', event(owner), true), false);
  assert.equal(ipcMain.call('amadeus:dot-collapse', event(), 'true'), false);
  const send = (id, source = event()) => ipcMain.emit('amadeus:open-agent', source, id);
  send(undefined);
  send('conversation-42');
  send('bad/path');
  send('bad:command');
  send('a'.repeat(129));
  send('fake', { ...event(), senderFrame: { ...event().senderFrame } });
  fixture.dot.webContents.mainFrame.url = 'http://127.0.0.1:8810/not-dot';
  send('fake');
  assert.deepEqual(state.main, ['personal', 'open-conversation:conversation-42']);
});

test('Dot remembers the expanded position and remains visible across DPI and display changes', () => {
  const fixture = shell();
  const { state, control, screen } = fixture;
  control.show();
  fixture.dot.emit('ready-to-show');
  state.bounds = { x: -1500, y: 200, width: 430, height: 760 };
  fixture.dot.emit('moved');
  assert.deepEqual(state.saved, [{ displayId: 2, x: 0, y: 1 }]);
  assert.deepEqual(state.bounds, { x: -1280, y: 60, width: 430, height: 760 });
  control.toggle();
  assert.equal(state.bounds.x, -1280);
  control.toggle();
  assert.equal(state.bounds.y, 60);
  const restart = shell(state.saved[0]);
  restart.control.show();
  assert.deepEqual(restart.state.bounds, state.bounds);
  state.displays = [first];
  screen.emit('display-removed');
  assert.equal(state.bounds.x, 0);
  assert.equal(state.bounds.y, 140);
  state.displays = [first, { id: 2, workArea: { x: -320, y: 22, width: 320, height: 500 } }];
  screen.emit('display-metrics-changed');
  assert.deepEqual(state.bounds, { x: -320, y: 22, width: 320, height: 500 });
  const hostile = shell({ displayId: 2, x: 1.05, y: -100 });
  hostile.control.show();
  assert.deepEqual(hostile.state.bounds, dotBounds(first.workArea, false));
});

test('preload requires an active main-window gesture to reveal Dot and synchronizes after registration', async () => {
  const window = { location: { search: '' } };
  window.top = window;
  const calls = [];
  let api;
  const navigator = { userActivation: { isActive: false } };
  const document = { hidden: false };
  runInNewContext(await readFile(new URL('./preload.cjs', import.meta.url), 'utf8'), {
    window,
    navigator,
    document,
    process: { platform: 'win32' },
    require: () => ({
      contextBridge: {
        exposeInMainWorld: (_, value) => {
          api = value;
        },
      },
      ipcRenderer: {
        invoke: async (...args) => {
          calls.push(args);
          return true;
        },
        send: (...args) => calls.push(args),
        on: (name) => calls.push(['on', name]),
      },
    }),
  });
  assert.equal(await api.showDot(), false);
  navigator.userActivation.isActive = true;
  document.hidden = true;
  assert.equal(await api.showDot(), false);
  document.hidden = false;
  assert.equal(await api.showDot(), true);
  window.location.search = '?surface=dot';
  api.onCommand(() => {});
  api.openAgent('invalid/path');
  api.openAgent('chat-7');
  assert.deepEqual(calls, [
    ['amadeus:show-dot'],
    ['on', 'amadeus:command'],
    ['amadeus:dot-ready'],
    ['amadeus:open-agent', 'chat-7'],
  ]);
});
