import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const read = (path) => readFileSync(path, 'utf8');
const readJSON = (path) => JSON.parse(read(path));
const setup = (version) => 'Amadeus-Setup-' + version + '-x64.exe';

function parts(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version))
    throw Error('Expected a Windows desktop version such as 0.1.5');
  const numbers = version.split('.').map(Number);
  if (numbers.join('.') !== version || numbers.some((n) => n > 65535))
    throw Error('Invalid Windows version ' + version);
  return numbers;
}

function compare(a, b) {
  const x = parts(a),
    y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// The checksum file also records a successful local release if the user moves
// the installer out of release/ or switches to an older checkout.
export function releaseVersion(current, files, argv) {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  parts(current);
  if (args.length === 1 && args[0] === '--current') return current;
  let highest = current;
  for (const name of files) {
    const v = /^Amadeus-Setup-(\d+\.\d+\.\d+)-x64\.exe(?:\.sha256)?$/i.exec(name)?.[1];
    if (v && compare(v, highest) > 0) highest = v;
  }
  if (args.length === 0) {
    const [major, minor, patch] = parts(highest);
    if (patch === 65535)
      throw Error('Patch limit reached. Choose a higher minor or major version.');
    return [major, minor, patch + 1].join('.');
  }
  if (args.length !== 2 || args[0] !== '--version')
    throw Error('Usage: node desktop/release.mjs [--current | --version X.Y.Z]');
  if (compare(args[1], highest) < 0) throw Error('Refusing a release older than ' + highest);
  return args[1];
}

function build(root, stage, version) {
  const run = (...args) =>
    execFileSync(process.execPath, args, {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    });
  run('node_modules/typescript/bin/tsc', '--noEmit');
  run('scripts/build-server.mjs', '--stage', basename(stage));
  // Electron reads this staged version too. Leave the live build and source
  // manifest untouched while compiling, validating and running the installer builder.
  const info = join(stage, 'build/server/build-info.json');
  writeFileSync(info, JSON.stringify({ ...readJSON(info), version }));
  run('node_modules/vite/bin/vite.js', 'build', '--outDir', join(stage, 'dist'));
  run('scripts/smoke-server.mjs', join(stage, 'build'));
  run('desktop/package.mjs', '--stage', basename(stage));
  const resources = join(stage, 'release/win-unpacked/resources');
  execFileSync(join(resources, 'runtime/node.exe'), [join(resources, 'verify-install.mjs')], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
}

async function validate(output, version) {
  const app = join(output, 'win-unpacked/resources/app');
  for (const path of ['package.json', 'build/server/build-info.json'])
    if (readJSON(join(app, path)).version !== version)
      throw Error('Desktop version mismatch in ' + path);
  const name = setup(version);
  const file = join(output, name);
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw Error('Missing desktop installer');
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  const metadata = join(output, 'latest.yml');
  if (
    existsSync(metadata) &&
    !read(metadata)
      .split(/\r?\n/)
      .includes('sha512: ' + sha512.digest('base64'))
  )
    throw Error('Installer checksum differs from latest.yml');
  writeFileSync(file + '.sha256', sha256.digest('hex') + '  ' + name + '\n', { flag: 'wx' });
}

function publish(root, stage, source, current, version, argv) {
  const manifest = join(root, 'package.json');
  if (read(manifest) !== source)
    throw Error('package.json changed during the build. Retry with the updated configuration.');
  const output = join(stage, 'release');
  const release = join(root, 'release');
  if (!existsSync(release)) mkdirSync(release);
  if (!lstatSync(release).isDirectory()) throw Error('Expected a local release directory');
  const files = readdirSync(release);
  if (releaseVersion(current, files, argv) !== version)
    throw Error(
      'Another installer was produced during this build. Retry to select the next patch.',
    );
  const name = setup(version);
  const repeat = files.some((f) =>
    [name, name + '.sha256'].some((n) => n.toLowerCase() === f.toLowerCase()),
  );
  if (repeat && version !== current)
    throw Error('Version already released. Choose a new release version.');
  if (repeat) {
    const dir = join(release, 'rebuild-' + version + '-' + basename(stage).slice(-6));
    renameSync(output, dir);
    return join(dir, name);
  }

  // Move generated scratch output aside until both the installer and version
  // are committed. Never overwrite a versioned installer or checksum.
  const previous = join(stage, 'previous');
  mkdirSync(previous);
  const undo = [];
  function move(from, to) {
    renameSync(from, to);
    undo.push(() => renameSync(to, from));
  }
  try {
    for (const f of ['win-unpacked', 'latest.yml', 'builder-debug.yml']) {
      const from = join(output, f),
        to = join(release, f);
      if (!existsSync(from)) continue;
      if (existsSync(to)) {
        const stat = lstatSync(to);
        if (
          f === 'win-unpacked'
            ? !stat.isDirectory() ||
              readJSON(join(to, 'resources/app/package.json')).name !== 'amadeus'
            : !stat.isFile()
        )
          throw Error('Unexpected release output ' + f);
        move(to, join(previous, f));
      }
      move(from, to);
    }
    for (const f of [name, name + '.sha256']) {
      const file = join(release, f);
      copyFileSync(join(output, f), file, constants.COPYFILE_EXCL);
      undo.push(() => unlinkSync(file));
    }
    if (version !== current) {
      const next = source.replace(
        /("version"\s*:\s*")[^"]+"/,
        (_, prefix) => prefix + version + '"',
      );
      if (JSON.parse(next).version !== version || read(manifest) !== source)
        throw Error('Cannot safely update package.json');
      const temp = join(stage, 'next-package.json');
      writeFileSync(temp, next, { flag: 'wx' });
      renameSync(temp, manifest);
    }
  } catch (error) {
    const errors = [error];
    for (const rollback of undo.reverse()) {
      try {
        rollback();
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Recovery files retained in ' + stage);
    throw error;
  }
  return join(release, name);
}

export async function releaseDesktop(root, argv, compile = build) {
  root = realpathSync(root);
  const source = read(join(root, 'package.json'));
  const current = JSON.parse(source).version;
  const dir = join(root, 'release');
  const version = releaseVersion(current, existsSync(dir) ? readdirSync(dir) : [], argv);
  const stage = mkdtempSync(join(root, '.tmp-amadeus-'));
  const lock = join(root, '.tmp-desktop-release.lock');
  let retain = false;
  try {
    console.log('Building Amadeus Desktop ' + version);
    await compile(root, stage, version);
    await validate(join(stage, 'release'), version);
    // Hold the exclusive lock only across the final local renames.
    mkdirSync(lock);
    try {
      return publish(root, stage, source, current, version, argv);
    } catch (error) {
      retain = error instanceof AggregateError;
      throw error;
    } finally {
      rmdirSync(lock);
    }
  } finally {
    // A scanner can briefly hold a generated file after publication. Never
    // report a failed build after the version and installer were committed.
    if (!retain && dirname(stage) === root && realpathSync(stage) === stage) {
      try {
        rmSync(stage, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
      } catch (error) {
        console.warn('Could not clean desktop staging directory', stage, error.message);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(
    'Desktop installer:',
    await releaseDesktop(resolve(import.meta.dirname, '..'), process.argv.slice(2)),
  );
