// Standalone Node, independent of the app's JS dependency graph. Runs on
// installation only. A partial install must fail even if main.js itself exists.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function verifyInstallation(resources) {
  const entries = JSON.parse(readFileSync(join(resources, 'install-files.json'), 'utf8'));
  if (!Array.isArray(entries) || !entries.length) throw Error('Invalid file list');
  for (const [name, expected] of entries) {
    if (
      typeof name !== 'string' ||
      !/^(?:app|runtime)\//.test(name) ||
      /[\\:\x00-\x1f]/.test(name) ||
      name.split('/').some((p) => !p || p === '.' || p === '..')
    )
      throw Error('Invalid file name');
    const path = join(resources, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw Error('Missing file: ' + name);
    if (
      typeof expected === 'string'
        ? digest(path) !== expected
        : expected === null
          ? !stat.size
          : stat.size !== expected
    )
      throw Error('File mismatch: ' + name);
  }
  return entries.length;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log('Verified ' + verifyInstallation(import.meta.dirname) + ' application files.');
  } catch (error) {
    console.error(
      /^(?:Missing file|File mismatch): /.test(error.message)
        ? error.message
        : 'Cannot read the application files.',
    );
    process.exitCode = 1;
  }
}
