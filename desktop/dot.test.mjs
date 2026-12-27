import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { dotBounds, installPersonalDot } from './backend.mjs';

const first = { id: 1, workArea: { x: 0, y: 0, width: 1400, height: 900 } };
const second = { id: 2, workArea: { x: -1280, y: 20, width: 1280, height: 800 } };
function shell(initialPosition, clipTab = false) {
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
    getDisplayNearestPoint: ({ x }) => (x < 0 && state.displays.includes(second) ? second : first),
    getDisplayMatching: ({ x }) => (x < 0 ? second : first),
    getCursorScreenPoint: () => state.pointer || { x: 10, y: 20 },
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
    clipTab,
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
        setShape: (rects) => {
          state.shape = rects;
        },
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
  assert.equal(state.bounds.width, 10);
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

test('Dot shrinks the actual window, previews without focus and cancels stale hover timers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = shell();
  const { state, control, ipcMain, event, owner } = f;
  const tab = (action, source = event()) => ipcMain.emit('amadeus:dot-tab', source, action);
  control.show(true);
  f.dot.emit('ready-to-show');
  assert.deepEqual(state.bounds, { x: 1390, y: 414, width: 10, height: 72 });
  tab('enter', event(owner));
  tab('enter', { ...event(), senderFrame: { ...event().senderFrame } });
  tab('enter');
  tab('leave');
  t.mock.timers.tick(120);
  assert.equal(state.bounds.width, 10);
  tab('enter');
  t.mock.timers.tick(120);
  assert.deepEqual(state.bounds, { x: 1364, y: 414, width: 36, height: 72 });
  assert.ok(!state.focus);
  tab('leave');
  t.mock.timers.tick(380);
  tab('enter');
  t.mock.timers.tick(300);
  assert.equal(state.bounds.width, 36);
  tab('leave');
  t.mock.timers.tick(600);
  assert.equal(state.bounds.width, 10);
  tab('enter');
  control.toggle();
  t.mock.timers.tick(600);
  tab('drag');
  tab('drop');
  assert.equal(state.bounds.width, 430);
  assert.ok(state.focus);
  control.hide();
  tab('enter');
  t.mock.timers.tick(600);
  assert.ok(!state.visible);
  assert.deepEqual(state.saved, []);
});

test('Windows strip clips all but ten DIP from hit testing on either side of a shared seam', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const x of [0, 1]) {
    const f = shell({ displayId: x ? 2 : 1, x, y: 0.5 }, true);
    const { state, control, ipcMain, event } = f;
    const tab = (action) => ipcMain.emit('amadeus:dot-tab', event(), action);
    control.show(true);
    f.dot.emit('ready-to-show');
    const shape = [{ x: x ? 26 : 0, y: 0, width: 10, height: 72 }];
    assert.equal(state.bounds.x, x ? -36 : 0);
    assert.deepEqual(state.shape, shape);
    tab('enter');
    t.mock.timers.tick(120);
    assert.deepEqual(state.shape, []);
    assert.equal(state.commands.at(-1), 'dot-peek');
    tab('leave');
    t.mock.timers.tick(560);
    assert.deepEqual(state.shape, shape);
    assert.equal(state.commands.at(-1), 'dot-strip');
    tab('drag');
    assert.deepEqual(state.shape, []);
    tab('cancel');
    assert.deepEqual(state.shape, shape);
    control.toggle();
    assert.deepEqual(state.shape, []);
    assert.equal(state.bounds.width, 430);
  }
});

test('Dot tab drags independently on both edges, restores its height and opens on a free drop', () => {
  const f = shell();
  const { state, control, ipcMain, event } = f;
  const tab = (action, source = event()) => ipcMain.emit('amadeus:dot-tab', source, action);
  control.show(true);
  f.dot.emit('ready-to-show');
  const start = state.bounds;
  state.pointer = { x: -1275, y: 115 };
  tab('drag', event(f.owner));
  tab('drop');
  assert.deepEqual(state.bounds, start);
  tab('drag');
  assert.equal(state.bounds.x, -1280);
  tab('cancel');
  assert.deepEqual(state.bounds, start);
  tab('drag');
  tab('drop');
  assert.deepEqual(state.bounds, { x: -1280, y: 79, width: 10, height: 72 });
  assert.ok(state.commands.includes('dot-edge-left'));
  assert.equal(state.saved.length, 1);
  const restarted = shell(state.saved[0]);
  restarted.control.show(true);
  assert.deepEqual(restarted.state.bounds, state.bounds);
  control.toggle();
  assert.deepEqual(state.bounds, { x: -1280, y: 20, width: 430, height: 760 });
  control.toggle();
  assert.equal(state.bounds.y, 79);
  state.pointer = { x: 1398, y: 897 };
  tab('drag');
  tab('drop');
  assert.deepEqual(state.bounds, { x: 1390, y: 828, width: 10, height: 72 });
  assert.equal(state.commands.at(-2), 'dot-edge-right');
  state.pointer = { x: 770, y: 78 };
  tab('drag');
  tab('drop');
  assert.deepEqual(state.bounds, { x: 555, y: 54, width: 430, height: 760 });
  assert.equal(state.commands.at(-1), 'dot-expand');
  assert.equal(state.loads, 1);
  assert.ok(state.focus);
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
  api.dotTab('enter');
  window.location.search = '?surface=dot';
  api.onCommand(() => {});
  api.dotTab('untrusted-action');
  api.dotTab('enter');
  document.hidden = true;
  api.dotTab('drag');
  document.hidden = false;
  api.openAgent('invalid/path');
  api.openAgent('chat-7');
  assert.deepEqual(calls, [
    ['amadeus:show-dot'],
    ['on', 'amadeus:command'],
    ['amadeus:dot-ready'],
    ['amadeus:dot-tab', 'enter'],
    ['amadeus:open-agent', 'chat-7'],
  ]);
});
