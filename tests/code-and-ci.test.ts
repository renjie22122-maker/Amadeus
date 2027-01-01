import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/storage/store.js';
import { Configuration } from '../server/services/settings.js';
import { FileScope } from '../server/services/paths.js';
import { tools } from '../server/tools/registry.js';
import { githubQuery, inspectGithub, githubLogExcerpt } from '../server/tools/github-inspect.js';

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-lsp-'));
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = new Configuration(join(dir, 'settings.json'));
  const conversation: any = { id: 'test', projectId: 'project', permission: 'read-only' };
  const run: any = {
    id: 'run',
    conversationId: conversation.id,
    depth: 1,
    status: 'running',
    checkpoints: [],
  };
  store.put('conversation', conversation);
  store.put('run', run);
  const ctx: any = {
    store,
    config,
    run,
    conversation,
    files: new FileScope([dir]),
    signal: new AbortController().signal,
  };
  const registry = tools();
  const inspect = async (args: any) =>
    JSON.parse(
      (
        await registry.invoke(
          'code_intelligence',
          { path: '@0/use.ts', line: 2, column: 20, ...args },
          ctx,
        )
      ).content,
    );
  return { dir, ctx, registry, inspect };
}
test('LSP JSON-RPC follows local import, UTF-16 range, scoped references and read-only rename in a worker', async (t) => {
  const f = fixture(t);
  const text =
    "import { twice } from './lib';\nconst amount = twice(2);\nconst label: string = 42;";
  writeFileSync(join(f.dir, 'lib.ts'), 'export const twice = (n:number) => 2*n;');
  writeFileSync(join(f.dir, 'use.ts'), text);
  writeFileSync(
    join(f.dir, 'tsconfig.json'),
    '{"compilerOptions":{"plugins":[{"name":"never-execute"}]}}',
  );
  mkdirSync(join(f.dir, 'node_modules'));
  writeFileSync(join(f.dir, 'node_modules', 'other.ts'), 'import { twice } from "../lib";twice(3)');
  const d = await f.inspect({ operation: 'definition' });
  assert.equal(d.data[0].path, '@0/lib.ts');
  assert.deepEqual(d.data[0].range.start, { line: 0, character: 13 });
  const r = await f.inspect({ operation: 'references', limit: 1 });
  assert.equal(r.truncated, true);
  assert.ok(r.total >= 3);
  const n = await f.inspect({
    operation: 'rename',
    path: '@0/lib.ts',
    line: 1,
    column: 14,
    newName: 'doubleAmount',
  });
  assert.equal(n.readOnly, true);
  assert.equal(n.data.preview.length, 2);
  assert.ok(n.versions.every((x: any) => /^[0-9a-f]{64}$/.test(x.sha256)));
  assert.equal(readFileSync(join(f.dir, 'use.ts'), 'utf8'), text);
  const issues = await f.inspect({ operation: 'diagnostic' });
  assert.ok(issues.data.items.some((d: any) => d.code === 2322));
  assert.equal(
    issues.data.items.some((d: any) => d.code === 2307),
    false,
  );
  const h = await f.inspect({ operation: 'hover' });
  assert.match(h.data.contents.value, /twice/);
});
test('semantic analysis cannot leave FileScope, analyze linked files, execute plugins, or silently accept out of range positions', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, 'use.ts'), 'export const n=1;');
  for (const path of [
    '../outside.ts',
    '@0/.git/service.ts',
    '@1/other.ts',
    '@0/secret.txt',
    'C:/out.ts',
  ]) {
    await assert.rejects(f.inspect({ path, operation: 'definition' }));
  }
  await assert.rejects(f.inspect({ operation: 'definition' }), { code: 'CODE_QUERY' });
  await assert.rejects(
    f.inspect({ operation: 'rename', line: 1, column: 14, newName: 'function' }),
    { code: 'CODE_QUERY' },
  );
  linkSync(join(f.dir, 'use.ts'), join(f.dir, 'also.ts'));
  await assert.rejects(f.inspect({ operation: 'diagnostic' }), { code: 'CODE_READ' });
});
const sha = 'a'.repeat(40);
const query = (overrides: any = {}) =>
  githubQuery.parse({ repository: 'owner/repo', operation: 'diagnose', sha, ...overrides });
test('CI diagnostics verify the commit, cap follow-ups, avoid false passes and redact annotations', async () => {
  const seen: string[] = [];
  const report = await inspectGithub(query(), async (u) => {
    seen.push(u);
    assert.ok(u.startsWith('https://api.github.com/repos/owner/repo/'));
    if (u.includes('/annotations'))
      return [
        {
          path: 'a.ts',
          start_line: 8,
          annotation_level: 'failure',
          message: 'error TS2322: api_key=doNotLeak',
        },
      ];
    return {
      check_runs: [1, 2, 3, 4].map((id) => ({
        id,
        head_sha: sha,
        status: 'completed',
        conclusion: 'failure',
        output: { annotations_count: 1 },
      })),
    };
  });
  assert.equal(seen.length, 4);
  assert.equal(report.status, 'attention');
  assert.equal(report.unresolved.length, 1);
  assert.ok(report.diagnosticSuggestions.length);
  assert.doesNotMatch(JSON.stringify(report), /doNotLeak/);
  assert.equal((await inspectGithub(query(), async () => ({ check_runs: [] }))).status, 'no-data');
  await assert.rejects(
    inspectGithub(query(), async () => ({ check_runs: [{ id: 1, head_sha: 'b'.repeat(40) }] })),
  );
  assert.throws(() => query({ repository: 'owner/../repo' }));
  assert.throws(() => query({ repository: 'owner/..' }));
  assert.throws(() => query({ sha: 'main' }));
  const out = githubLogExcerpt(
    'Error token: ok\npassword: doNotLeak\n##[error]not ok 7\nhttps://example.org/log?secret=123',
  );
  assert.doesNotMatch(JSON.stringify(out), /doNotLeak|secret=/);
  assert.ok(out.matches >= 1);
});
test('issue pagination excludes PRs, run and job IDs stay bound, logs require a fresh scoped MCP catalog', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, 'ci.log'), 'start\n##[error] TS2322: token=SECRET_TEST\nnot ok 4\nend');
  const diag = JSON.parse(
    (await f.registry.invoke('diagnose_ci_log', { path: 'ci.log' }, f.ctx)).content,
  );
  assert.equal(diag.errors.length, 2);
  assert.equal(diag.lines, 4);
  assert.match(diag.errors[0], /^L2/);
  assert.doesNotMatch(JSON.stringify(diag), /SECRET_TEST/);
  await assert.rejects(
    f.registry.invoke(
      'github_mcp_read',
      { repository: 'owner/repo', serverId: 'unapproved', number: 4, operation: 'pull' },
      f.ctx,
    ),
  );
  const issues = await inspectGithub(query({ operation: 'issues', limit: 2 }), async () => [
    { number: 7, title: 'bug' },
    { number: 9, pull_request: {} },
  ]);
  assert.equal(issues.results.length, 1);
  assert.equal(issues.nextPage, 2);
  const pr = await inspectGithub(query({ operation: 'pull', number: 4 }), async () => ({
    number: 4,
    title: 'patch',
    head: { sha },
  }));
  assert.equal(pr.results[0].sha, sha);
  const jobs = await inspectGithub(query({ operation: 'jobs', number: 6 }), async () => ({
    jobs: [
      { id: 8, run_id: 6, conclusion: 'failure', steps: [{ name: 'unit', conclusion: 'failure' }] },
    ],
  }));
  assert.deepEqual(jobs.results[0].steps, ['unit']);
  await assert.rejects(
    f.registry.invoke(
      'github_job_logs',
      { serverId: 'x', repository: 'owner/repo', jobId: 8 },
      f.ctx,
    ),
  );
});
