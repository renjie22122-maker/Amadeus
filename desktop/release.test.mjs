import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseDesktop, releaseVersion } from './release.mjs';

const read = (path) => readFileSync(path, 'utf8');
const setup = (version) => 'Amadeus-Setup-' + version + '-x64.exe';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'Amadeus release '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6 }));
  const manifest = join(root, 'package.json');
  writeFileSync(manifest, '{\r\n  "name": "amadeus",\r\n  "version": "0.1.5"\r\n}\r\n');
  for (const dir of ['build', 'dist']) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'live'), 'in use');
  }
  return { root, manifest, out: join(root, 'release') };
}
function mockBuild(_root, stage, version) {
  const dir = join(stage, 'release');
  const app = join(dir, 'win-unpacked/resources/app');
  mkdirSync(join(app, 'build/server'), { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'amadeus', version }));
  writeFileSync(join(app, 'build/server/build-info.json'), JSON.stringify({ version }));
  writeFileSync(join(dir, setup(version)), version);
  writeFileSync(
    join(dir, 'latest.yml'),
    'sha512: ' + createHash('sha512').update(version).digest('base64') + '\n',
  );
}

test('release versions compare numerically and account for prior installers and archived checksums', () => {
  assert.equal(releaseVersion('0.1.5', [], []), '0.1.6');
  const files = [setup('0.1.8'), setup('0.1.10') + '.sha256', 'Amadeus-Setup-99.9.9-arm.exe'];
  assert.equal(releaseVersion('0.1.5', files, []), '0.1.11');
  assert.equal(releaseVersion('0.1.5', files, ['--current']), '0.1.5');
  assert.equal(releaseVersion('0.1.5', files, ['--', '--version', '1.0.0']), '1.0.0');
  for (const bad of ['0.1.2', '01.2.3', '1.2.3-beta', '1.2.65536', '../../temp', ''])
    assert.throws(() => releaseVersion('0.1.5', files, ['--version', bad]));
  assert.throws(() => releaseVersion('1.0.65535', [], []));
  assert.throws(() => releaseVersion('0.1.5', [], ['--unknown']));
});

test('explicit release, same-version rebuild and next patch keep the original installer and live builds', async (t) => {
  const { root, manifest, out } = fixture(t);
  const initial = read(manifest);
  const first = await releaseDesktop(root, ['--version', '0.1.5'], mockBuild);
  assert.equal(first, join(out, setup('0.1.5')));
  assert.equal(
    read(first + '.sha256'),
    createHash('sha256').update('0.1.5').digest('hex') + '  ' + setup('0.1.5') + '\n',
  );
  const rebuild = await releaseDesktop(root, ['--current'], mockBuild);
  assert.notEqual(first, rebuild);
  assert.equal(read(rebuild), '0.1.5');
  assert.equal(read(manifest), initial);
  const next = await releaseDesktop(root, [], (root, stage, version) => {
    assert.equal(read(manifest), initial);
    mockBuild(root, stage, version);
  });
  assert.equal(read(manifest), initial.replace('0.1.5', '0.1.6'));
  assert.equal(read(first), '0.1.5');
  assert.equal(read(next), '0.1.6');
  for (const dir of ['build', 'dist']) assert.equal(read(join(root, dir, 'live')), 'in use');
  assert.deepEqual(
    readdirSync(root).filter((f) => f.startsWith('.tmp-')),
    [],
  );
});

test('a failed build, bad checksum or inconsistent embedded version cannot advance the release', async (t) => {
  const { root, manifest, out } = fixture(t);
  const initial = read(manifest);
  await assert.rejects(
    releaseDesktop(root, [], () => {
      throw Error('builder failed');
    }),
    /builder failed/,
  );
  for (const target of [
    'win-unpacked/resources/app/package.json',
    'win-unpacked/resources/app/build/server/build-info.json',
    'latest.yml',
  ]) {
    await assert.rejects(
      releaseDesktop(root, [], (root, stage, version) => {
        mockBuild(root, stage, version);
        writeFileSync(join(stage, 'release', target), '{}');
      }),
      /version mismatch|checksum/,
    );
  }
  assert.equal(read(manifest), initial);
  assert.equal(existsSync(join(out, setup('0.1.6'))), false);
  const first = await releaseDesktop(root, [], mockBuild);
  assert.equal(read(first), '0.1.6');
});

test('late edits and competing releases are preserved', async (t) => {
  const { root, manifest, out } = fixture(t);
  const edited = read(manifest) + '\r\n';
  await assert.rejects(
    releaseDesktop(root, [], (root, stage, version) => {
      mockBuild(root, stage, version);
      writeFileSync(manifest, edited);
    }),
    /changed during/,
  );
  assert.equal(read(manifest), edited);
  await assert.rejects(
    releaseDesktop(root, [], (root, stage, version) => {
      mockBuild(root, stage, version);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, setup(version)), 'competing release');
    }),
    /Another installer/,
  );
  assert.equal(read(join(out, setup('0.1.6'))), 'competing release');
  assert.equal(read(manifest), edited);
});

test('publication failure restores previous generated output and leaves the manifest unchanged', async (t) => {
  const { root, manifest, out } = fixture(t);
  const initial = read(manifest);
  const prior = await releaseDesktop(root, ['--current'], mockBuild);
  const old = read(join(out, 'win-unpacked/resources/app/package.json'));
  rmSync(join(out, 'latest.yml'));
  mkdirSync(join(out, 'latest.yml'));
  await assert.rejects(releaseDesktop(root, [], mockBuild), /Unexpected release output/);
  assert.equal(read(join(out, 'win-unpacked/resources/app/package.json')), old);
  assert.equal(read(manifest), initial);
  assert.equal(read(prior), '0.1.5');
  assert.equal(existsSync(join(out, setup('0.1.6'))), false);
});
