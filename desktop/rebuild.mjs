import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Indexers can briefly hold newly written files open on Windows. This is a dedicated build process.
function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}
// Keep the previous pair until both new directories have been published.
export function publish(root, stage, move = rename) {
  const previous = join(stage, 'previous');
  mkdirSync(previous);
  const undo = [];
  try {
    for (const name of ['build', 'dist']) {
      const current = join(root, name),
        saved = join(previous, name);
      if (existsSync(current)) {
        move(current, saved);
        undo.push(() => rename(saved, current));
      }
      move(join(stage, name), current);
      undo.push(() => rename(current, join(stage, name)));
    }
  } catch (error) {
    const failures = [error];
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Build rollback incomplete');
    throw error;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, '..');
  const stage = mkdtempSync(join(root, '.tmp-amadeus-'));
  function run(...args) {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (result.error || result.status !== 0)
      throw result.error || Error('Build step failed: ' + args[0]);
  }
  let changing = false;
  try {
    run('node_modules/typescript/bin/tsc', '--noEmit');
    run('scripts/build-server.mjs', '--stage', basename(stage));
    run('node_modules/vite/bin/vite.js', 'build', '--outDir', join(stage, 'dist'));
    run('scripts/smoke-server.mjs', join(stage, 'build'));
    if (!existsSync(join(stage, 'dist', 'index.html'))) throw Error('Missing UI entry');
    if (process.argv[2]) writeFileSync(join(stage, 'dist', '.agentdemo-build'), process.argv[2]);
    changing = true;
    publish(root, stage);
    changing = false;
  } finally {
    // Retain recovery files on a failed rename, even if Windows also prevented rollback.
    if (!changing) rmSync(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    else console.error('Retained recovery directory:', stage);
  }
}
