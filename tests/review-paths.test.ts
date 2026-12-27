import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileScope, sameWorkspaceRoot } from '../server/services/paths.js';
import { inspectReviewSources } from '../server/services/review-evidence.js';

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'review-paths-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const roots = [join(base, 'first'), join(base, 'second')];
  await Promise.all(roots.map((root) => mkdir(root)));
  const files = new FileScope(roots);
  async function put(name: string, content: string, folder = 0) {
    const file = join(roots[folder], name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  // The command is only input to the evidence collector. No shell or script is started.
  const inspect = (command: string, folder = 0) =>
    inspectReviewSources(files, { cwd: roots[folder], command, backend: 'approval-host' });
  return { put, inspect, files };
}

test('workspace matching respects drive, share and POSIX path boundaries', () => {
  assert.ok(sameWorkspaceRoot('D:\\项目', 'd:/项目/'));
  assert.ok(sameWorkspaceRoot('\\\\host\\share\\Project', '//HOST/share/project/'));
  assert.ok(sameWorkspaceRoot('//host/share/project', '\\\\host\\share\\Project'));
  assert.ok(sameWorkspaceRoot('/home/Project', '/home/Project/'));
  assert.ok(!sameWorkspaceRoot('/home/Project', '/home/project'));
  assert.ok(!sameWorkspaceRoot('/home/Project', '//home/Project'));
  assert.ok(!sameWorkspaceRoot('\\\\host\\share\\Project', '\\\\other\\share\\Project'));
  assert.ok(!sameWorkspaceRoot('\\\\host\\share\\Project', '\\\\host\\other\\Project'));
  assert.ok(!sameWorkspaceRoot('D:\\项目', 'D:\\项目\\sub'));
  assert.ok(!sameWorkspaceRoot('relative', 'relative'));
});

test('review evidence cannot infer a command workspace from the process directory', async (t) => {
  const files = new FileScope([process.cwd()]);
  const reads = t.mock.method(files, 'readBytes', async () => Buffer.from('fixture'));
  for (const cwd of ['.', '', 'scripts/..']) {
    assert.deepEqual(await inspectReviewSources(files, { cwd, command: 'python main.py' }), []);
  }
  assert.equal(reads.mock.callCount(), 0);
  const matched = await inspectReviewSources(files, {
    cwd: files.roots[0],
    command: 'python main.py',
  });
  assert.equal(matched[0].status, 'read');
});

test('Windows cd /d resolves a board generator in the actual project and rechecks its bytes', async (t) => {
  const { put, inspect } = await fixture(t);
  const script = '_projects/分镜演示_20260101/scripts/gen_boards.py';
  await put('scripts/gen_boards.py', 'wrong root script');
  await put(script, 'nested script');
  const command =
    'cd /d "_projects\\分镜演示_20260101" && python -X utf8 scripts\\gen_boards.py --max 4 > production\\boards_batch1.log 2>&1';
  const first = await inspect(command);
  assert.equal(first.length, 1);
  assert.equal(first[0].status, 'read');
  assert.equal(first[0].path.replaceAll('\\', '/'), '@0/' + script);
  assert.equal(first[0].content, 'nested script');
  await put(script, 'changed nested script');
  assert.notEqual((await inspect(command))[0].sha256, first[0].sha256);
});

test('chained directory changes preserve the selected root, quoted spaces and Unicode', async (t) => {
  const { put, inspect } = await fixture(t);
  const script = '分镜 项目/场景 2/scripts/render.py';
  await put(script, 'wrong project');
  await put('scripts/render.py', 'wrong base', 1);
  await put(script, 'selected project', 1);
  const rows = await inspect('CD /D "分镜 项目" && cd "场景 2" && python scripts\\render.py', 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path.replaceAll('\\', '/'), '@1/' + script);
  assert.equal(rows[0].content, 'selected project');
});

test('a mixed Python and PowerShell audit reads the complete entry point and no data or logs', async (t) => {
  const { put, inspect, files } = await fixture(t);
  const project = '_projects/分镜演示_20260101';
  const script = project + '/scripts/film.py';
  const dispatch = '\nif __name__ == "__main__":\n    dispatch("audit")\n';
  const source = '#'.padEnd(19080 - dispatch.length, 'x') + dispatch;
  await put(script, source);
  await put('scripts/film.py', 'wrong script');
  await put(project + '/scripts/shot_tasks.json', '{"fixture":"private task input"}');
  await put(project + '/production/audit2.txt', 'previous log');
  const reads = t.mock.method(files, 'readBytes');
  const command = String.raw`cd /d "_projects\分镜演示_20260101" && python -X utf8 scripts\film.py audit scripts\shot_tasks.json > production\audit2.txt 2>&1 & powershell -NoProfile -Command "$c=Get-Content 'production\audit2.txt' -Raw -Encoding UTF8; if($c -match '通过'){Write-Output 'OK'}else{Write-Output $c.Substring([Math]::Max(0,$c.Length-1500))}"`;
  const rows = await inspect(command);
  assert.deepEqual(
    reads.mock.calls.map((call) => call.arguments[0].replaceAll('\\', '/')),
    ['@0/' + script],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'read');
  assert.equal(rows[0].required, true);
  assert.equal(rows[0].totalCharacters, 19080);
  assert.equal(rows[0].truncated, false);
  assert.ok(rows[0].content?.endsWith(dispatch));
  assert.ok(rows[0].content === source);
});

test('a corrected board preparation script is re-read ahead of a PowerShell log and wildcard listing', async (t) => {
  const { put, inspect } = await fixture(t);
  const project = '_projects/分镜演示_20260101';
  const script = project + '/scripts/prep_boards.py';
  await put('scripts/prep_boards.py', 'different script at the root');
  await put(script, '# original parser');
  await put(project + '/production/boards_batch3.log', 'previous output');
  const command = String.raw`cd /d "_projects\分镜演示_20260101" && python -X utf8 scripts\prep_boards.py && powershell -NoProfile -Command "Get-Content 'production\boards_batch3.log' -Tail 4; (Get-ChildItem '04_资产\boards' -Filter '*_v01.png').Name -join ', '"`;
  const [before] = await inspect(command);
  await put(script, '# corrected parser');
  const rows = await inspect(command);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path.replaceAll('\\', '/'), '@0/' + script);
  assert.equal(rows[0].status, 'read');
  assert.equal(rows[0].required, true);
  assert.equal(rows[0].truncated, false);
  assert.equal(rows[0].content, '# corrected parser');
  assert.notEqual(rows[0].sha256, before.sha256);
});

test('pushd and popd restore the preceding working directory for subsequent scripts', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('scene/step.py', 'outer');
  await put('scene/takes/step.py', 'inner');
  await put('step.py', 'wrong root');
  const rows = await inspect('cd scene && pushd takes && python step.py && popd && python step.py');
  assert.deepEqual(
    rows.map((row) => row.content),
    ['inner', 'outer'],
  );
});

test('quoted directory names keep literal double ampersands inside a path', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('故事 && 分镜/step.py', 'actual source');
  await put('step.py', 'wrong root');
  const rows = await inspect('cd /d "故事 && 分镜" && python step.py');
  assert.deepEqual(
    rows.map((row) => row.content),
    ['actual source'],
  );
});

test('an OR branch after a conditional cd cannot guess the directory for later scripts', async (t) => {
  const { put, inspect, files } = await fixture(t);
  await put('scene/first.py', 'known');
  for (const name of ['fallback.py', 'next.py']) {
    await put(name, 'root decoy');
    await put('scene/' + name, 'nested decoy');
  }
  const reads = t.mock.method(files, 'readBytes');
  const rows = await inspect('cd scene && python first.py || python fallback.py && python next.py');
  assert.deepEqual(
    reads.mock.calls.map((call) => call.arguments[0].replaceAll('\\', '/')),
    ['@0/scene/first.py'],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ['read', 'unavailable', 'unavailable'],
  );
  assert.ok(rows.slice(1).every((row) => row.reasonCode === 'ambiguous'));
});

test('script-like redirection targets do not contribute executable source evidence', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('boards.py', 'script source');
  await put('old output.py', 'previous output');
  await put('error.js', 'previous error');
  const rows = await inspect('python boards.py > "old output.py" 2>error.js');
  assert.deepEqual(
    rows.map((row) => row.content),
    ['script source'],
  );
});

test('package discovery follows pre, main and post scripts under the changed directory', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('package.json', JSON.stringify({ scripts: { build: 'node decoy.js' } }));
  await put('decoy.js', 'wrong lifecycle');
  await put(
    'web/package.json',
    JSON.stringify({
      scripts: {
        prebuild: 'node before.js',
        build: 'node build.js',
        postbuild: 'node after.js',
      },
    }),
  );
  const names = ['before.js', 'build.js', 'after.js'];
  for (const name of names) await put('web/' + name, 'nested ' + name);
  const rows = await inspect('cd web && npm run build');
  assert.deepEqual(
    rows
      .filter((row) => row.status === 'read')
      .map((row) => row.path.replaceAll('\\', '/'))
      .sort(),
    ['package.json', ...names].map((name) => '@0/web/' + name).sort(),
  );
});

test('node --test discovery lists only matching tests from the effective directory', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('tests/root.test.js', 'wrong test');
  await put('web/package.json', '{}');
  await put('web/tests/module.test.js', 'nested test');
  await put('web/tests/helper.js', 'unrelated helper');
  const rows = await inspect('cd web && node --test');
  assert.ok(rows.some((row) => row.content === 'nested test'));
  assert.ok(rows.every((row) => row.path.replaceAll('\\', '/').startsWith('@0/web/')));
  assert.ok(!rows.some((row) => row.content === 'unrelated helper'));
});

test('an unavailable nested file never falls back to a same-named script in the root', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('check.py', 'wrong root');
  await put('nested/other.py', 'unrelated');
  const rows = await inspect('cd nested && python check.py');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'unavailable');
  assert.equal(rows[0].path.replaceAll('\\', '/'), '@0/nested/check.py');
});

test('out-of-scope, ambiguous and dynamic working directories cannot supply guessed source', async (t) => {
  const { put, inspect } = await fixture(t);
  await put('check.py', 'wrong root');
  await put('nested/check.py', 'ambiguous target');
  await put('check.py', 'other project', 1);
  await put('.git/check.py', 'protected path');
  for (const prefix of [
    'cd /d ..\\second &&',
    'cd /d .git &&',
    'cd /d "\\nested" &&',
    'cd /d "%PROJECT%" &&',
    'cd /d nested ||',
    'cd /d nested &',
  ]) {
    const rows = await inspect(prefix + ' python check.py');
    assert.ok(
      rows.every((row) => row.status === 'unavailable' && !row.content),
      prefix,
    );
  }
});
