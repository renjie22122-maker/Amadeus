import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const { installWindowPreview } = await import(
  new URL('../desktop/backend.mjs', import.meta.url).href
);

function shell(...choices: number[]) {
  const backend = { url: 'http://127.0.0.1:8810' };
  const mainFrame = { url: backend.url + '/' };
  const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false });
  const owner = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => false,
    isFocused: (): boolean => true,
    isVisible: () => true,
    isMinimized: () => false,
  });
  const event = { sender, senderFrame: mainFrame };
  type Handler = (from: typeof event, id?: string) => Promise<any>;
  const handlers = new Map<string, Handler>();
  const windows = Array.from({ length: 9 }, (_, i) => ({
    windowId: String(i + 1),
    processId: i === 8 ? process.pid : process.pid + 1 + i,
    minimized: i === 7,
  }));
  const captures: Record<string, unknown>[] = [];
  const pages: string[] = [];
  const fixture = {
    owner,
    event,
    captures,
    pages,
    alter: {} as Record<string, unknown>,
    onCapture: (_signal: AbortSignal) => {},
    invoke: (key: string, id?: string, from = event) =>
      handlers.get('amadeus:window-' + key)!(from, id),
  };
  installWindowPreview({
    owner,
    backend,
    ipcMain: { handle: (key: string, handler: Handler) => handlers.set(key, handler) },
    desktopCapturer: {
      async getSources(query: unknown) {
        assert.deepEqual(query, { types: ['window'], thumbnailSize: { width: 0, height: 0 } });
        return [
          { id: 'screen:1:0', name: 'entire desktop' },
          { id: 'window:1:1', name: 'same application' },
          { id: 'window:99:0', name: 'missing' },
          ...windows.map(({ windowId }) => ({
            id: 'window:' + windowId + ':0',
            name: 'Window\n\u202E' + windowId,
          })),
        ];
      },
    },
    dialog: {
      async showMessageBox(
        parent: unknown,
        options: { detail: string; defaultId: number; cancelId: number },
      ) {
        assert.equal(parent, owner);
        assert.equal(options.defaultId, 0);
        assert.equal(options.cancelId, 0);
        assert.match(options.detail, /仅预览所选窗口，最长 5 分钟.*不录音/);
        assert.match(options.detail, /手动添加可保存为附件，另行开启实时解说时会向模型发送画面/);
        pages.push(options.detail);
        return { response: choices.shift() };
      },
    },
    async desktopAction(action: Record<string, unknown>, signal: AbortSignal) {
      if (action.action === 'windows') return { windows };
      captures.push(action);
      fixture.onCapture(signal);
      return {
        capture: 'window-print',
        windowId: action.windowId,
        processId: action.expectedProcessId,
        image: 'dGVzdA==',
        ...fixture.alter,
      };
    },
    nativeImage: {
      createFromBuffer(data: Buffer) {
        assert.equal(data.toString(), 'test');
        return {
          isEmpty: () => false,
          getSize: () => ({ width: 2400, height: 800 }),
          resize: (bounds: unknown) => {
            assert.deepEqual(bounds, { width: 1280 });
            return {
              toJPEG: (quality: number) => {
                assert.equal(quality, 82);
                return Buffer.from('mock');
              },
            };
          },
        };
      },
    },
  });
  return fixture;
}

test('desktop preview requires active main frame and explicit native choice, never a display fallback', async () => {
  const { invoke, event, pages, owner, captures } = shell(0, 40);
  assert.equal(
    await invoke('preview', undefined, { ...event, senderFrame: { ...event.senderFrame } }),
    null,
  );
  event.senderFrame.url += '?surface=dot';
  assert.equal(await invoke('preview'), null);
  event.senderFrame.url = 'https://example.org/';
  assert.equal(await invoke('preview'), null);
  event.senderFrame.url = 'http://127.0.0.1:8810/';
  owner.isFocused = () => false;
  assert.equal(await invoke('preview'), null);
  owner.isFocused = () => true;
  assert.equal(pages.length, 0);
  const chooser = invoke('preview');
  assert.equal(await invoke('preview'), null);
  assert.equal(await chooser, null);
  assert.equal(await invoke('preview'), null);
  assert.equal(await invoke('frame', 'window:1:0'), null);
  assert.equal(pages.length, 2);
  assert.deepEqual(captures, []);
});

test('picker pages show eligible titles only and frame reads bind to one HWND/PID, even after focus changes', async () => {
  const { invoke, owner, event, captures, pages } = shell(7, 2, 7, 1);
  const grant = await invoke('preview');
  assert.deepEqual(Object.keys(grant).sort(), ['expiresAt', 'id', 'name']);
  assert.equal(grant.name, 'Window 7');
  assert.equal(pages.length, 4);
  assert.doesNotMatch(pages.join(''), /desktop|same application|missing|Window [89]|\u202E/);
  owner.isFocused = () => false;
  assert.equal(await invoke('frame', 'wrong'), null);
  assert.equal(
    await invoke('frame', grant.id, { ...event, senderFrame: { ...event.senderFrame } }),
    null,
  );
  const frame = invoke('frame', grant.id);
  assert.equal(await invoke('frame', grant.id), null);
  assert.equal(await frame, 'data:image/jpeg;base64,bW9jaw==');
  const delayed = invoke('frame', grant.id);
  await invoke('stop', grant.id);
  assert.equal(await delayed, null);
  assert.equal(await invoke('frame', grant.id), null);
  assert.deepEqual(captures, [
    {
      action: 'screenshot',
      windowId: '7',
      expectedProcessId: process.pid + 7,
      captureBackend: 'print-window',
    },
  ]);
});

test('stale, mismatched or non-window capture is discarded and closes the grant', async () => {
  for (const result of [
    { capture: 'visible-screen' },
    { windowId: '2' },
    { processId: process.pid },
  ]) {
    const state = shell(1);
    state.alter = result;
    const { id } = await state.invoke('preview');
    assert.equal(await state.invoke('frame', id), null);
    assert.equal(await state.invoke('frame', id), null);
    assert.equal(state.captures.length, 1);
  }
  const state = shell(1);
  state.onCapture = (signal) => {
    state.owner.emit('hide');
    assert.ok(signal.aborted);
  };
  const { id } = await state.invoke('preview');
  assert.equal(await state.invoke('frame', id), null);
});

test('revocation survives replacement, minimize, navigation, process exit and timeout', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { owner, invoke, event, captures } = shell(1, 2, 3, 4, 5, 6);
  const first = await invoke('preview');
  const second = await invoke('preview');
  assert.equal(await invoke('frame', first.id), null);
  await invoke('stop', first.id);
  owner.emit('minimize');
  assert.equal(await invoke('frame', second.id), null);
  for (const key of ['did-start-navigation', 'render-process-gone']) {
    const { id } = await invoke('preview');
    event.sender.emit(key, {}, { isMainFrame: true });
    assert.equal(await invoke('frame', id), null);
  }
  const last = await invoke('preview');
  assert.equal(last.expiresAt, 301000);
  t.mock.timers.tick(300000);
  assert.equal(await invoke('frame', last.id), null);
  assert.deepEqual(captures, []);
});

test('isolated preload previews require a visible top-level Windows user gesture', async () => {
  const source = await readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  const calls: unknown[][] = [];
  const window = { top: {} };
  const document = { hidden: false };
  const navigator = { userActivation: { isActive: false } };
  function preload(platform: string) {
    let api!: { startWindowPreview?: () => Promise<unknown> };
    runInNewContext(source, {
      window,
      document,
      navigator,
      process: { platform },
      require: () => ({
        ipcRenderer: {
          invoke: async (...args: unknown[]) => {
            calls.push(args);
          },
        },
        contextBridge: {
          exposeInMainWorld: (_key: string, value: typeof api) => {
            api = value;
          },
        },
      }),
    });
    return api;
  }
  assert.equal(preload('linux').startWindowPreview, undefined);
  const start = preload('win32').startWindowPreview!;
  assert.equal(await start(), null);
  navigator.userActivation.isActive = true;
  assert.equal(await start(), null);
  window.top = window;
  document.hidden = true;
  assert.equal(await start(), null);
  document.hidden = false;
  navigator.userActivation.isActive = false;
  assert.equal(await start(), null);
  navigator.userActivation.isActive = true;
  await start();
  assert.deepEqual(calls, [['amadeus:window-preview']]);
});
