import { copyFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, verifyInstallation } from './verify-install.mjs';

function* files(root, prefix = '') {
  for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? prefix + '/' + item.name : item.name;
    if (item.isDirectory()) yield* files(root, name);
    else if (item.isFile()) yield name;
    else throw Error('Unexpected link in package: ' + name);
  }
}

export function prepareInstallation(
  root,
  resources,
  buildRoot = join(root, 'build'),
  distRoot = join(root, 'dist'),
) {
  const entries = new Map();
  // Anchor owned code to the build inputs, not just to what survived packaging.
  for (const [folder, base] of [
    ['build', buildRoot],
    ['dist', distRoot],
  ]) {
    for (const name of files(base)) {
      if (name.endsWith('.csproj') || name.endsWith('.map')) continue;
      entries.set(
        'app/' + folder + '/' + name,
        /\.exe$/i.test(name) ? null : digest(join(base, name)),
      );
    }
  }
  for (const name of [
    'desktop/main.mjs',
    'desktop/backend.mjs',
    'desktop/menus.mjs',
    'desktop/preload.cjs',
    'desktop/boot.html',
    'desktop/boot.js',
    'desktop/boot.css',
    'desktop/icon.png',
  ]) {
    entries.set('app/' + name, digest(join(root, name)));
  }
  for (const name of [
    'app/package.json',
    'runtime/node.exe',
    'app/build/server/main.js',
    'app/dist/index.html',
  ]) {
    if (!entries.has(name)) entries.set(name, null);
  }
  // Check dependency presence and size without hashing the entire Electron
  // installation. PE signatures can legitimately change after afterPack.
  for (const name of files(resources, 'app/node_modules')) {
    entries.set(
      name,
      /\.(?:exe|node|dll)$/i.test(name) ? null : statSync(join(resources, name)).size,
    );
  }
  copyFileSync(
    join(import.meta.dirname, 'verify-install.mjs'),
    join(resources, 'verify-install.mjs'),
  );
  writeFileSync(join(resources, 'install-files.json'), JSON.stringify([...entries]));
  console.log('Desktop payload verified:', verifyInstallation(resources), 'files');
}
