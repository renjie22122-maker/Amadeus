import { build, Platform, Arch } from 'electron-builder';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { prepareInstallation } from './install-manifest.mjs';

const root = resolve(import.meta.dirname, '..');
if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Build the Windows x64 installer on Windows x64 with Node 24+.');
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node 24+ is required.');
const runtime = join(root, '.desktop-runtime');
await mkdir(runtime, { recursive: true });
// Preserve the standalone Node ABI used to install native backend dependencies.
await copyFile(process.execPath, join(runtime, 'node.exe'));
const notice = join(runtime, 'NODE-LICENSE.txt');
const local = ['LICENSE', 'LICENSE.txt', 'LICENSE.md']
  .map((name) => join(dirname(process.execPath), name))
  .concat(join(runtime, 'node-' + process.version + '-LICENSE'))
  .find((path) => existsSync(path));
if (local) await copyFile(local, notice);
else {
  // The Windows MSI omits the separate file. Retrieve only the pinned Node release notice.
  const license = execFileSync(
    'curl.exe',
    [
      '--fail',
      '--silent',
      '--show-error',
      '--max-time',
      '120',
      'https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE',
    ],
    { windowsHide: true },
  );
  if (!license.includes('Node.js') || !license.includes('Permission is hereby granted'))
    throw Error('Invalid Node license');
  await writeFile(notice, license);
}
await writeFile(
  join(runtime, 'version.json'),
  JSON.stringify({ node: process.version, arch: process.arch }),
);
const png = await sharp(join(import.meta.dirname, 'brand.svg'))
  .resize(256, 256)
  .png()
  .toBuffer();
const ico = Buffer.alloc(22);
ico.writeUInt16LE(1, 2);
ico.writeUInt16LE(1, 4);
ico.writeUInt16LE(1, 10);
ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18);
await writeFile(join(runtime, 'icon.ico'), Buffer.concat([ico, png]));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
await build({
  targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
  publish: 'never',
  config: {
    appId: 'io.amadeus.desktop',
    productName: 'Amadeus',
    electronVersion: manifest.devDependencies.electron,
    electronDist: dirname(createRequire(import.meta.url)('electron')),
    directories: { output: 'release', buildResources: '.desktop-runtime' },
    extraMetadata: { main: 'desktop/main.mjs', author: 'Amadeus contributors' },
    asar: false,
    afterPack: async ({ appOutDir }) => prepareInstallation(root, join(appOutDir, 'resources')),
    npmRebuild: false,
    files: [
      'build/**/*',
      'dist/**/*',
      'desktop/main.mjs',
      'desktop/menus.mjs',
      'desktop/backend.mjs',
      'desktop/preload.cjs',
      'desktop/icon.png',
      'desktop/boot.html',
      'desktop/boot.css',
      'desktop/boot.js',
      'package.json',
      'LICENSE',
      '!node_modules/onnxruntime-node/bin/napi-v3/darwin/**/*',
      '!node_modules/onnxruntime-node/bin/napi-v3/linux/**/*',
      '!node_modules/onnxruntime-node/bin/napi-v3/win32/arm64/**/*',
    ],
    extraResources: [
      {
        from: '.desktop-runtime',
        to: 'runtime',
        filter: ['node.exe', 'NODE-LICENSE.txt', 'version.json'],
      },
    ],
    win: {
      target: 'nsis',
      icon: '.desktop-runtime/icon.ico',
      artifactName: 'Amadeus-Setup-${version}-${arch}.${ext}',
    },
    nsis: {
      // Direct extraction checks the result instead of staging 26k files
      // and relying on a second Windows shell copy into the chosen folder.
      differentialPackage: false,
      useZip: true,
      include: join(import.meta.dirname, 'installer.nsh'),
      shortcutName: 'Amadeus (Standalone)',
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      runAfterFinish: false,
      deleteAppDataOnUninstall: false,
    },
  },
});
