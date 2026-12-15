import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareInstallation } from './install-manifest.mjs';
import { verifyInstallation } from './verify-install.mjs';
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
