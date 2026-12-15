import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareInstallation } from './install-manifest.mjs';
import { verifyInstallation, verifyStartup } from './verify-install.mjs';
import { desktopMenus } from './menus.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'Amadeus 安装检测 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const resources = join(dir, 'resources');
  const service = 'build/server/services/review-command.js';
  function put(file, value = 'original') {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  for (const name of [
    'build/server/main.js',
    service,
    'dist/index.html',
    'desktop/main.mjs',
    'desktop/backend.mjs',
    'desktop/menus.mjs',
    'desktop/preload.cjs',
    'desktop/boot.html',
    'desktop/boot.js',
    'desktop/boot.css',
    'desktop/icon.png',
    'package.json',
  ]) {
    put(join(dir, name));
    put(join(resources, 'app', name));
  }
  put(join(resources, 'app/node_modules/module/index.js'));
  put(join(resources, 'runtime/node.exe'));
  const cli = () =>
    spawnSync(process.execPath, [join(resources, 'verify-install.mjs')], {
      encoding: 'utf8',
      cwd: tmpdir(),
    });
  return { dir, resources, put, cli, service: join(resources, 'app', service) };
}

test('an incomplete staging directory cannot be used as its own reference', (t) => {
  const { dir, resources, service } = fixture(t);
  rmSync(service);
  assert.throws(
    () => prepareInstallation(dir, resources),
    /Missing file: app\/build\/server\/services\/review-command.js/,
  );
});

test('installer detects missing files and same-length changes across the application', (t) => {
  const { dir, resources, service, put, cli } = fixture(t);
  prepareInstallation(dir, resources);
  assert.equal(cli().status, 0);
  put(service, 'tampered');
  assert.throws(() => verifyInstallation(resources), /File mismatch.*review-command/);
  rmSync(service);
  const error = cli();
  assert.equal(error.status, 1);
  assert.match(error.stderr, /Missing file.*review-command/);
  assert.ok(!error.stderr.includes(dir));
  put(service);
  assert.equal(cli().status, 0);
  rmSync(join(resources, 'app/node_modules/module/index.js'));
  assert.throws(() => verifyInstallation(resources), /Missing file.*node_modules/);
});

test('invalid or missing manifests cannot report success', (t) => {
  const { dir, resources, cli, put } = fixture(t);
  prepareInstallation(dir, resources);
  const path = join(resources, 'install-files.json');
  for (const data of ['[]', '{}', '[["app/../outside",null]]', '{']) {
    put(path, data);
    assert.equal(cli().status, 1);
  }
  rmSync(path);
  assert.equal(cli().status, 1);
});

test('startup verifies the staged server modules without traversing dependencies', async (t) => {
  const { dir, resources, service, put } = fixture(t);
  const stage = join(dir, 'staged-build');
  const names = ['server/main.js', 'worker/document.mjs', 'worker/parser.cjs'];
  for (const name of names) {
    put(join(stage, name), name);
    put(join(resources, 'app/build', name), name);
  }
  rmSync(service);
  prepareInstallation(dir, resources, stage);
  rmSync(join(resources, 'app/node_modules/module/index.js'));
  assert.equal(await verifyStartup(resources), names.length);
  assert.throws(() => verifyInstallation(resources), /Missing file.*node_modules/);
  for (const name of names) {
    const path = 'app/build/' + name;
    const file = join(resources, path);
    put(file, 'x'.repeat(name.length));
    await assert.rejects(verifyStartup(resources), { code: 'INSTALL_MISMATCH', path });
    rmSync(file);
    await assert.rejects(verifyStartup(resources), { code: 'ENOENT', path });
    put(file, name);
  }
});

test('startup rejects an absent or unverified main entry and invalid owned paths', async (t) => {
  const { resources, put } = fixture(t);
  const path = 'install-files.json';
  const main = 'app/build/server/main.js';
  const sha = 'a'.repeat(64);
  await assert.rejects(verifyStartup(resources), { code: 'ENOENT', path });
  for (const data of [
    [],
    [[main, null]],
    [[main, 0]],
    [
      [main, sha],
      [main, sha],
    ],
    [
      [main, sha],
      ['app/build/../other.js', sha],
    ],
  ]) {
    put(join(resources, path), JSON.stringify(data));
    await assert.rejects(verifyStartup(resources), { code: 'INSTALL_MANIFEST', path });
  }
});

test('temporary startup locks recover, persistent denial never passes or leaks a path', async (t) => {
  const { dir, resources, service, put } = fixture(t);
  prepareInstallation(dir, resources);
  const read = fs.promises.readFile;
  let attempts = 0,
    blocked = 1;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file === service && ++attempts <= blocked)
      throw Object.assign(Error('blocked ' + service), { code: 'EPERM' });
    return read(file, ...args);
  });
  assert.equal(await verifyStartup(resources), 2);
  assert.equal(attempts, 2);
  put(service, 'tampered');
  attempts = 0;
  await assert.rejects(verifyStartup(resources), { code: 'INSTALL_MISMATCH' });
  assert.equal(attempts, 2);
  attempts = 0;
  blocked = Infinity;
  await assert.rejects(verifyStartup(resources), (error) => {
    assert.equal(error.code, 'EPERM');
    assert.equal(error.path, 'app/build/server/services/review-command.js');
    assert.ok(!error.message.includes(dir));
    return true;
  });
  assert.equal(attempts, 5);
});

test('installer shares one bounded read budget across manifest and modules', (t) => {
  const { dir, resources, service } = fixture(t);
  prepareInstallation(dir, resources);
  let transient = true;
  const pauses = [];
  t.mock.method(Atomics, 'wait', (_buffer, _index, _value, delay) => {
    pauses.push(delay);
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === join(resources, 'install-files.json') && transient) {
      transient = false;
      throw Object.assign(Error('busy'), { code: 'EBUSY' });
    }
    if (file === service) throw Object.assign(Error('private path ' + file), { code: 'EACCES' });
    return readFileSync(file, ...args);
  });
  assert.throws(() => verifyInstallation(resources), {
    code: 'EACCES',
    path: 'app/build/server/services/review-command.js',
  });
  assert.deepEqual(pauses, [100, 300, 700, 1200]);
});

test('the packaged desktop can reveal the uninstaller without launching it', () => {
  let shown = 0;
  const item = (showUninstaller) =>
    desktopMenus({ showUninstaller })[0].submenu.find((m) => m.label?.includes('Show uninstaller'));
  assert.equal(item(undefined), undefined);
  item(() => shown++).click();
  assert.equal(shown, 1);
  const nsis = readFileSync(new URL('./installer.nsh', import.meta.url), 'utf8');
  assert.match(nsis, /customUnInstall/);
  assert.match(nsis, /UNINSTALL_REGISTRY_KEY/);
  assert.match(nsis, /verify-install\.mjs/);
});
