import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopLogin } from './menus.mjs';

const name = 'Amadeus Desktop';
const shared = 'D:\\Agent Demo';
const launcher = shared + '\\.desktop-runtime\\AmadeusLauncher.exe';
const installed = 'C:\\Apps\\Amadeus Test\\Amadeus.exe';

function fixture(packaged = false) {
  const writes = [],
    prompts = [],
    errors = [],
    reads = [];
  const state = { items: [], response: 0, owned: true, writable: true };
  const system = {
    root: packaged ? 'C:\\Apps\\Amadeus Test\\resources\\app' : shared,
    execPath: packaged ? installed : 'D:\\Agent Demo\\node_modules\\electron\\electron.exe',
    platform: 'win32',
    env: packaged ? {} : { AMADEUS_BACKEND_URL: 'http://127.0.0.1:8810' },
    regularFile: () => true,
    ownsLoginSlot: async () => state.owned,
  };
  const dialog = {
    showMessageBox: async (options) => {
      prompts.push(options);
      return { response: state.response };
    },
    showErrorBox: (_title, message) => errors.push(message),
  };
  const app = {
    isPackaged: packaged,
    commandLine: { hasSwitch: () => false },
    getLoginItemSettings: (options) => {
      reads.push(options);
      return { launchItems: state.items, openAtLogin: false };
    },
    setLoginItemSettings: (options) => {
      writes.push(options);
      if (state.writable) state.items = options.openAtLogin ? [{ ...options, scope: 'user' }] : [];
    },
  };
  return {
    app,
    dialog,
    system,
    create: () => desktopLogin(app, dialog, system),
    state,
    writes,
    prompts,
    errors,
    reads,
  };
}

for (const packaged of [false, true])
  test(
    'native login only after confirmation for ' +
      (packaged ? 'the installed executable' : 'the shared launcher'),
    async () => {
      const { create, state, writes, prompts, errors, reads } = fixture(packaged);
      const path = packaged ? installed : launcher;
      const { item } = create();
      assert.equal(item.checked, false);
      assert.equal(item.enabled, true);
      assert.deepEqual(reads, [{ path, args: [] }]);
      assert.equal(writes.length, 0);
      await item.click(item);
      assert.equal(prompts[0].defaultId, 0);
      assert.equal(prompts[0].cancelId, 0);
      assert.ok(prompts[0].detail.includes(path));
      if (!packaged) assert.match(prompts[0].detail, /8810.*RAG.*语音/);
      assert.equal(writes.length, 0);
      state.response = 1;
      await item.click(item);
      assert.equal(item.checked, true);
      assert.deepEqual(writes, [{ name, path, args: [], openAtLogin: true, enabled: true }]);
      assert.equal(create().item.checked, true);
      await item.click(item);
      assert.deepEqual(writes[1], { name, path, args: [], openAtLogin: false, enabled: false });
      assert.equal(item.checked, false);
      assert.deepEqual(errors, []);
    },
  );

test('custom profiles, remote attachments, portable binaries and redirected files are ineligible', () => {
  for (const env of [
    { AMADEUS_DESKTOP_USER_DATA: 'D:\\custom' },
    { AGENTDEMO_DATA_DIR: 'D:\\custom' },
    { AMADEUS_BACKEND_URL: 'http://127.0.0.1:9911' },
    { AMADEUS_DESKTOP_STANDALONE: '1' },
  ]) {
    const f = fixture();
    Object.assign(f.system.env, env);
    assert.equal(f.create(), undefined);
    assert.deepEqual(f.reads, []);
  }
  for (const update of [
    { execPath: 'C:\\Elsewhere\\Amadeus.exe' },
    { execPath: 'C:\\Apps\\Amadeus Test\\Other.exe' },
    { root: '\\\\host\\share\\resources\\app' },
    { platform: 'linux' },
    { env: { AMADEUS_NODE_BINARY: 'C:\\custom.exe' } },
    { env: { AMADEUS_BACKEND_URL: 'http://127.0.0.1:8810' } },
  ]) {
    const f = fixture(true);
    Object.assign(f.system, update);
    assert.equal(f.create(), undefined);
  }
  const f = fixture(true);
  f.system.regularFile = (path) => !path.endsWith('Uninstall Amadeus.exe');
  assert.equal(f.create().item.enabled, false);
  f.app.commandLine.hasSwitch = () => true;
  assert.equal(f.create(), undefined);
});

test('do not rewrite other launch entries, unseen name collisions or changes during consent', async () => {
  const f = fixture();
  const entry = { name, path: launcher, args: [], scope: 'user', enabled: true };
  f.state.response = 1;
  for (const change of [
    { name: 'Different' },
    { path: installed },
    { args: ['--repair'] },
    { scope: 'machine' },
  ]) {
    f.state.items = [{ ...entry, ...change }];
    const { item } = f.create();
    assert.equal(item.enabled, false);
    await item.click(item);
  }
  f.state.items = [];
  f.state.owned = false;
  const { item } = f.create();
  await item.click(item);
  assert.equal(f.errors.length, 1);
  f.system.ownsLoginSlot = async () => {
    f.state.items = [entry];
    return true;
  };
  await item.click(item);
  assert.equal(item.checked, true);
  assert.deepEqual(f.writes, []);
});

test('honors Windows disabled state, prevents duplicate clicks and verifies the actual write', async () => {
  const f = fixture();
  f.state.items = [{ name, path: launcher, args: [], scope: 'user', enabled: false }];
  const { item, refresh } = f.create();
  assert.equal(item.checked, false);
  assert.match(item.label, /Windows 已禁用/);
  f.state.response = 1;
  f.state.writable = false;
  await Promise.all([item.click(item), item.click(item)]);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.errors.length, 1);
  assert.equal(item.checked, false);
  f.state.response = 2;
  f.state.writable = true;
  await item.click(item);
  assert.equal(f.writes.at(-1).openAtLogin, false);
  f.app.getLoginItemSettings = () => {
    throw Error('probe unavailable');
  };
  refresh(item);
  assert.equal(item.enabled, false);
});

test('login remains tray-only and NSIS preserves the owned entry across updates', () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
  const main = read('./main.mjs'),
    installer = read('./installer.nsh');
  assert.match(main, /const login = desktopLogin\(app, dialog\)/);
  assert.doesNotMatch(read('./preload.cjs'), /loginItem|desktopLogin|amadeus-login/i);
  assert.ok(installer.includes('!define AMADEUS_LOGIN_NAME "' + name + '"'));
  assert.match(
    installer,
    /amadeusVerified:[\s\S]*\$AmadeusPreviousExe != ""[\s\S]*\$R0 ==[\s\S]*WriteRegStr HKCU/,
  );
  const uninstall = installer.split('!macro customUnInstall')[1];
  assert.match(
    uninstall,
    /\$\{IfNot\} \$\{isUpdated\}[\s\S]*ReadRegStr[\s\S]*\$R0 ==[\s\S]*APP_EXECUTABLE_FILENAME[\s\S]*DeleteRegValue HKCU[\s\S]*StartupApproved/,
  );
  assert.doesNotMatch(uninstall, /DeleteRegKey|HKLM/);
});
