// Standalone Node/Electron module. Its checks must not depend on the server's
// import graph, which may itself be incomplete or temporarily inaccessible.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const manifest = 'install-files.json';
const entry = 'app/build/server/main.js';
const ownedCode = /^app\/build\/.+\.[cm]?js$/i;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function digest(file) {
  return sha256(fs.readFileSync(file));
}

class VerificationError extends Error {
  constructor(code, path) {
    const label = {
      EPERM: 'Access denied (EPERM)',
      EACCES: 'Access denied (EACCES)',
      EBUSY: 'File in use (EBUSY)',
      ENOENT: 'Missing file',
      INSTALL_MISMATCH: 'File mismatch',
      INSTALL_MANIFEST: 'Invalid file list',
      INSTALL_UNREADABLE: 'Cannot read file',
    }[code];
    super(label + ': ' + path);
    this.code = code;
    this.path = path;
  }
}

// Share one delay budget across a check, not per file. Retry only the read,
// never an integrity failure, a missing file or any application operation.
function retryPolicy() {
  const delays = [100, 300, 700, 1200];
  return (error, name) => {
    if (error instanceof VerificationError) throw error;
    if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
      if (delays.length) return delays.shift();
      throw new VerificationError(error.code, name);
    }
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      throw new VerificationError('ENOENT', name);
    throw new VerificationError('INSTALL_UNREADABLE', name);
  };
}

function entries(raw, startup = false) {
  const invalid = () => new VerificationError('INSTALL_MANIFEST', manifest);
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(list)) throw invalid();
  const files = new Map();
  for (const pair of list) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') throw invalid();
    const [name, expected] = pair;
    const code = ownedCode.test(name);
    if (startup && !code) continue;
    if (
      !/^(?:app|runtime)\//.test(name) ||
      /[\\:\x00-\x1f\x7f]/.test(name) ||
      name.split('/').some((p) => !p || p === '.' || p === '..') ||
      files.has(name) ||
      (code && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
    )
      throw invalid();
    files.set(name, expected);
  }
  if (!files.has(entry)) throw invalid();
  return files;
}

// Check just the owned server modules on launch. Keep Electron responsive
// during lock retries and avoid walking the entire dependency tree.
export async function verifyStartup(resources) {
  const retry = retryPolicy();
  async function read(name, operation) {
    for (;;) {
      try {
        return await operation(join(resources, name));
      } catch (error) {
        await sleep(retry(error, name));
      }
    }
  }
  const files = entries(await read(manifest, (file) => fs.promises.readFile(file, 'utf8')), true);
  for (const [name, expected] of files) {
    await read(name, async (path) => {
      if (
        !(await fs.promises.lstat(path)).isFile() ||
        sha256(await fs.promises.readFile(path)) !== expected
      )
        throw new VerificationError('INSTALL_MISMATCH', name);
    });
  }
  return files.size;
}

// The installer runs this standalone synchronous check after extraction.
export function verifyInstallation(resources) {
  const retry = retryPolicy();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  function read(name, operation) {
    for (;;) {
      try {
        return operation(join(resources, name));
      } catch (error) {
        Atomics.wait(pause, 0, 0, retry(error, name));
      }
    }
  }
  const files = entries(read(manifest, (file) => fs.readFileSync(file, 'utf8')));
  for (const [name, expected] of files) {
    read(name, (path) => {
      const stat = fs.lstatSync(path);
      if (
        !stat.isFile() ||
        (typeof expected === 'string'
          ? digest(path) !== expected
          : expected === null
            ? !stat.size
            : stat.size !== expected)
      )
        throw new VerificationError('INSTALL_MISMATCH', name);
    });
  }
  return files.size;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log('Verified ' + verifyInstallation(import.meta.dirname) + ' application files.');
  } catch (error) {
    console.error(
      error instanceof VerificationError ? error.message : 'Cannot read the application files.',
    );
    process.exitCode = 1;
  }
}
