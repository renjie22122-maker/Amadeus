import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileScope } from '../server/services/paths.js';
import { sameStamp, stamp } from '../server/services/verification.js';
import { dependencyStamp } from '../server/services/verification-inputs.js';
import {
  scanVerificationFile,
  verificationFileLimit,
} from '../server/services/verification-stream.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'verification-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'project');
  await mkdir(project);
  return { dir, project, files: new FileScope([project]) };
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

test('large versions use the full byte stream, preserve aliases and detect edits outside samples', async (t) => {
  const { files, project } = await fixture(t);
  const bytes = Buffer.alloc(8_000_017, 65);
  const name = 'large.html';
  await writeFile(join(project, name), bytes);
  const expectedHash = hash(bytes);
  let chunks = 0,
    position = 0;
  const scan = await scanVerificationFile(files, name, {
    expectedHash,
    onChunk(chunk, offset) {
      assert.equal(offset, position);
      assert.ok(chunk.length > 0 && chunk.length <= 256 * 1024);
      position += chunk.length;
      chunks++;
    },
  });
  assert.ok(chunks > 2);
  assert.equal(position, bytes.length);
  assert.deepEqual(scan, { hash: expectedHash, size: bytes.length });
  const first = await stamp(files, [name]);
  assert.equal(first.complete, true);
  assert.equal(first.files[name], expectedHash);
  assert.equal(first.files['@0/' + name], expectedHash);
  assert.equal(sameStamp(first, await stamp(files, [name])), true);
  bytes[6_321_000] = 66;
  await writeFile(join(project, name), bytes);
  assert.equal(sameStamp(first, await stamp(files, [name])), false);
  await assert.rejects(scanVerificationFile(files, name, { expectedHash }), /version mismatch/);
});

test('cross-chunk JS dependencies include partial keywords, whitespace and UTF-8 file names', async (t) => {
  const { project, files } = await fixture(t);
  class TinyReads extends FileScope {
    override async *readChunks(name: string, signal?: AbortSignal) {
      for await (const chunk of super.readChunks(name, signal))
        for (let i = 0; i < chunk.length; i++) yield chunk.subarray(i, i + 1);
    }
  }
  const tiny = new TinyReads(files.roots);
  const source =
    "import { v } from './模块.js'; require(  './part.cjs'); import   ('./value.json'); import './end.ts'; notimport './unknown.ts';";
  await writeFile(join(project, 'main.ts'), source);
  for (const dep of ['模块.ts', 'part.cjs', 'value.json', 'end.ts'])
    await writeFile(join(project, dep), '{}');
  const first = await stamp(tiny, ['main.ts']);
  assert.equal(first.complete, true);
  for (const dep of ['模块.ts', 'part.cjs', 'value.json', 'end.ts'])
    assert.equal(first.files['@0/' + dep], hash('{}'));
  await writeFile(join(project, '模块.ts'), 'changed');
  assert.equal(sameStamp(first, await stamp(tiny, ['main.ts'])), false);
  await rm(join(project, 'end.ts'));
  assert.equal((await stamp(tiny, ['main.ts'])).complete, false);
});

test('an unresolved late import cannot disappear at a block boundary in a large module', async (t) => {
  const { project, files } = await fixture(t);
  const name = 'main.js';
  const pad = ' '.repeat(20 * 256 * 1024 - 3);
  await writeFile(join(project, name), pad + "import './unavailable.js';");
  const incomplete = await stamp(files, [name]);
  assert.equal(incomplete.complete, false);
  await writeFile(join(project, 'unavailable.js'), 'export default true');
  assert.equal((await stamp(files, [name])).complete, true);
  await writeFile(join(project, name), 'import ' + pad + "'./missing.js'");
  assert.equal((await stamp(files, [name])).complete, false);
});

test('cancellation, byte limits, protected paths and empty inputs are unambiguous', async (t) => {
  const { project, files, dir } = await fixture(t);
  const name = 'output';
  const file = join(project, name);
  await writeFile(file, '');
  assert.deepEqual(await scanVerificationFile(files, name), { size: 0, hash: hash('') });
  await writeFile(file, Buffer.alloc(550_000, 2));
  const cancel = new AbortController();
  let reads = 0;
  await assert.rejects(
    scanVerificationFile(files, name, {
      signal: cancel.signal,
      onChunk() {
        reads++;
        cancel.abort();
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(reads, 1);
  await assert.rejects(dependencyStamp(files, [name], cancel.signal), { name: 'AbortError' });
  await assert.rejects(scanVerificationFile(files, name, { maxBytes: 55 }), /byte limit/);
  await truncate(file, verificationFileLimit + 1);
  await assert.rejects(scanVerificationFile(files, name), /byte limit/);
  const over = await stamp(files, [name]);
  assert.equal(over.complete, false);
  assert.equal(over.files[name], undefined);
  await writeFile(join(dir, 'outside'), 'blocked');
  await assert.rejects(scanVerificationFile(files, '../outside'), { code: 'OUTSIDE_PROJECT' });
  await assert.rejects(scanVerificationFile(files, '.git/config'), { code: 'PROTECTED_PATH' });
});

test('replacement after the last chunk and truncated streams never produce a valid observation', async (t) => {
  const { files, project } = await fixture(t);
  const name = 'report.txt';
  const file = join(project, name);
  await writeFile(file, 'old version');
  class Replaced extends FileScope {
    override async *readChunks(path: string, signal?: AbortSignal) {
      yield* super.readChunks(path, signal);
      await rename(file, join(project, 'previous.txt'));
      await writeFile(file, 'new version');
    }
  }
  class Truncated extends FileScope {
    override async *readChunks(path: string, signal?: AbortSignal) {
      for await (const chunk of super.readChunks(path, signal)) yield chunk.subarray(0, 4);
    }
  }
  await assert.rejects(scanVerificationFile(new Replaced(files.roots), name), /changed/);
  const short = await stamp(new Truncated(files.roots), [name]);
  assert.equal(short.complete, false);
  assert.equal(short.files[name], undefined);
});
