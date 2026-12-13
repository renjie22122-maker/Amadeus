import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publish } from './rebuild.mjs';

for (const failure of [0, 1, 2, 3, 4]) {
  test('publish build pair with rename failure at step ' + failure, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'amadeus publish '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const stage = join(root, 'stage');
    for (const dir of [root, stage])
      for (const name of ['build', 'dist']) {
        mkdirSync(join(dir, name), { recursive: true });
        writeFileSync(join(dir, name, 'marker'), dir === root ? 'old' : 'new');
      }
    let step = 0;
    const operation = () =>
      publish(root, stage, (a, b) => {
        if (++step === failure) throw Error('locked');
        renameSync(a, b);
      });
    if (failure) assert.throws(operation, /locked/);
    else operation();
    for (const name of ['build', 'dist'])
      assert.equal(readFileSync(join(root, name, 'marker'), 'utf8'), failure ? 'old' : 'new');
  });
}
