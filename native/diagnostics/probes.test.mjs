import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

function sample(t, ext, source, lines = '0', outside = false) {
  const root = mkdtempSync(join(tmpdir(), 'probe 单元-'));
  const java = ext === 'java';
  const file = join(root, java ? 'Demo.java' : '开发 示例.' + ext);
  writeFileSync(file, source);
  const helper = join(root, 'Helper.java');
  if (java)
    writeFileSync(
      helper,
      'public class Helper { public static void doit(){ System.out.println("private-value"); } }',
    );
  t.after(() => {
    unlinkSync(file);
    if (java) unlinkSync(helper);
    rmdirSync(root);
  });
  const python = ext === 'py';
  const bin = java ? process.env.AMADEUS_TEST_JAVA : python ? 'python' : process.execPath;
  const args = java
    ? ['--source', '17', join(import.meta.dirname, 'AmadeusProbe.java')]
    : python
      ? ['-I', '-B', join(import.meta.dirname, 'python-probe.py')]
      : [join(import.meta.dirname, 'node-probe.cjs')];
  const { status, stdout, stderr, error } = spawnSync(bin, [...args, file, lines], {
    cwd: outside ? import.meta.dirname : root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 12000,
    maxBuffer: 128 * 1024,
  });
  assert.ifError(error);
  const records = stdout.split(/\r?\n/).filter((s) => s.startsWith('AMADEUS_PROBE='));
  assert.equal(records.length, 1, JSON.stringify({ status, stdout, stderr }));
  const report = records[0];
  assert(Buffer.byteLength(report) < 8192);
  assert(!report.includes('private-value'));
  assert(!report.includes(root));
  assert(!report.includes('开发'));
  const data = JSON.parse(report.slice('AMADEUS_PROBE='.length));
  assert.equal(data.exitCode, status);
  assert.equal(data.version, 1);
  assert.equal(data.runtime, java ? 'java' : python ? 'python' : 'node');
  assert(data.cpuMs >= 0 && data.elapsedMs >= 0 && data.peakBytes >= 0);
  return { data, stdout, status };
}

const javaOptions = { skip: !process.env.AMADEUS_TEST_JAVA };
test('JDK 17 measures an approved single-file entry and samples main only', javaOptions, (t) => {
  const { data, stdout, status } = sample(
    t,
    'java',
    [
      'package sample;',
      'public class Demo {',
      '  public static void main(String[] args) throws Exception {',
      '    Thread.sleep(200);',
      '    System.out.println("finished");',
      '  }',
      '}',
    ].join('\n'),
  );
  assert.equal(status, 0, JSON.stringify(data));
  assert(data.hotLines.some((x) => x.line === 4 && x.count > 0));
  assert.equal(data.status, 'ok');
  assert.match(stdout, /finished/);
});
test('JDK 17 reports runtime line and type only', javaOptions, (t) => {
  const { data, status } = sample(
    t,
    'java',
    'public class Demo { public static void main(String[] args){\nthrow new IllegalStateException("private-value"); }}',
  );
  assert.equal(status, 1);
  assert.equal(data.exceptions[0].kind, 'IllegalStateException');
  assert.equal(data.exceptions[0].line, 2);
});
test('JDK 17 ignores adjacent source files', javaOptions, (t) => {
  const { data, status, stdout } = sample(
    t,
    'java',
    'public class Demo { public static void main(String[] args){\nHelper.doit(); }}',
  );
  assert.equal(status, 1);
  assert.equal(data.exceptions[0].kind, 'CompileError');
  assert.equal(data.exceptions[0].line, 2);
  assert(!stdout.includes('private-value'));
});
test('JDK 17 rejects unsupported breakpoints instead of invoking the target', javaOptions, (t) => {
  const { data, status, stdout } = sample(
    t,
    'java',
    'public class Demo { public static void main(String[] args){System.out.println("private-value"); }}',
    '1',
  );
  assert.equal(status, 2);
  assert.equal(data.status, 'invalid');
  assert(!stdout.includes('private-value'));
});

for (const ext of ['py', 'cjs']) {
  test(ext + ' caps high-volume line events and cleans up', (t) => {
    const src =
      ext === 'py'
        ? "for i in range(10025):\n    x = i\nprint('finished')"
        : "for(let i=0;i<10025;i++){\n  const x = i;\n} console.log('finished');";
    const { status, data, stdout } = sample(t, ext, src, '2');
    assert.equal(status, 0);
    assert.equal(data.truncated, true, JSON.stringify(data));
    assert(data.hits[0].count > 0 && data.hits[0].count <= 2048);
    assert.match(stdout, /finished/);
  });
}

for (const ext of ['py', 'cjs', 'mjs']) {
  const py = ext === 'py';
  test(ext + ' normal entry, repeated line, immediate resume, caught exception', (t) => {
    const src = py
      ? [
          "assert __name__ == '__main__'",
          'def step(i):',
          "    print('step', i)",
          'for i in range(3): step(i)',
          'try: raise ValueError("private-value")',
          'except ValueError: pass',
        ]
      : [
          ext === 'mjs'
            ? "if(!import.meta.main || process.execArgv.length) throw Error('entry');"
            : "if(require.main !== module) throw Error('entry');",
          'function step(i){',
          "  console.log('step',i);",
          '} for (let i=0;i<3;i++) step(i);',
          'try {throw new TypeError("private-value")} catch {}',
        ];
    const { data, stdout, status } = sample(t, ext, src.join('\n'), '3,599');
    assert.equal(status, 0, JSON.stringify(data));
    assert.equal(data.status, 'ok');
    assert(data.peakBytes > 0);
    assert.match(stdout, /step 2/);
    assert.equal(data.hits[0].count, 3, JSON.stringify(data));
    assert.equal(data.hits[0].frames[0], 3);
    assert.equal(data.hits[1].count, 0);
    assert(
      data.exceptions.some((x) => x.line === 5),
      JSON.stringify(data),
    );
  });
  test(ext + ' uncaught error', (t) => {
    const src = py
      ? 'x=1\nraise ValueError("private-value")'
      : 'const x=1;\nthrow new Error("private-value");';
    const { data, status } = sample(t, ext, src);
    assert.equal(status, 1);
    assert.equal(data.status, 'error');
    assert(
      data.exceptions.some((e) => e.line === 2),
      JSON.stringify(data),
    );
  });
  test(ext + ' malformed entry emits an error report', (t) => {
    const { status, data } = sample(t, ext, 'broken(');
    assert.equal(status, 1);
    assert.equal(data.status, 'error');
    assert(data.exceptions.length > 0);
  });
  test(ext + ' maximum breakpoint list and bounded diagnostics', (t) => {
    const src = Array.from({ length: 32 }, (_, i) => (py ? 'x = ' + i : 'var x = ' + i + ';')).join(
      '\n',
    );
    const { status, data } = sample(
      t,
      ext,
      src,
      Array.from({ length: 32 }, (_, i) => i + 1).join(','),
    );
    assert.equal(status, 0);
    assert.equal(data.hits.length, 32);
    assert.equal(data.hits[31].count, 1);
  });
  test(ext + ' preserves explicit exit', (t) => {
    const { status, data } = sample(t, ext, py ? 'raise SystemExit(7)' : 'process.exit(7)');
    assert.equal(status, 7);
    assert.equal(data.status, 'exit');
  });
  test(ext + ' rejects malformed lines and outside source without running', (t) => {
    const src = py ? "print('private-value')" : "console.log('private-value')";
    for (const [lines, outside] of [
      ['1,a', false],
      ['0', true],
    ]) {
      const { status, stdout, data } = sample(t, ext, src, lines, outside);
      assert.equal(status, 2);
      assert.equal(data.status, 'invalid');
      assert(!stdout.includes('private-value'));
    }
  });
}
