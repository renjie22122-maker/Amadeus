import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import dns from 'node:dns/promises';
import https from 'node:https';
import { publicAddress } from '../server/services/network.js';
import {
  githubTarget,
  githubLocalProxy,
  githubPublicJson,
  githubRoute,
} from '../server/services/github-public.js';
import { inspectGithub, githubQuery } from '../server/tools/github-inspect.js';

const url = 'https://api.github.com/repos/owner/repo/issues?state=open&per_page=15&page=1';
const addr = (address: string) => ({ address, family: address.includes(':') ? 6 : 4 });
test('fake DNS is not general public access and mixed private results stay blocked', () => {
  for (const ip of ['198.18.0.22', '198.19.2.1', '2001:2::81', '2001:0002:0000::1', '2001:db8::1'])
    assert.equal(publicAddress(ip), false, ip);
  assert.equal(githubRoute([addr('198.18.0.22'), addr('2001:2::42')]), 'local-proxy');
  assert.equal(githubRoute([addr('8.8.8.8')]), 'direct');
  for (const ip of [
    '127.0.0.1',
    '10.12.13.14',
    '::1',
    '::ffff:7f00:1',
    '169.254.10.10',
    '2001:db8::3',
  ])
    assert.throws(() => githubRoute([addr('198.18.0.42'), addr(ip)]));
  assert.throws(() => githubRoute([]));
});
test('only a local manual HTTP proxy and a canonical fixed GitHub endpoint are eligible', async () => {
  for (const x of [
    '127.0.0.1:7897',
    'http://localhost:7897/',
    'http=proxy.example:80;https=127.0.0.1:7897',
  ])
    assert.equal(githubLocalProxy(x), 'http://127.0.0.1:7897');
  for (const x of [
    'http://u:p@127.0.0.1:1234',
    'https://localhost:1234',
    'http=127.0.0.1:7897',
    '127.0.0.1:8810',
    'localhost:65536',
    '127.0.0.1:4321/path',
    'http://localhost.example:4321',
    'socks5://127.0.0.1:7777',
  ])
    assert.equal(githubLocalProxy(x), undefined);
  for (const altered of [
    url.replace('https', 'http'),
    url.replace('.com', '.com.evil.test'),
    url.replace('api.', 'person@api.'),
    url.replace('issues', '../issues'),
    url.replace('issues', 'contents'),
    url + '&token=test',
    url + '#x',
    url.replace('repo/issues', 'repo%2fissues'),
  ])
    assert.throws(() => githubTarget(altered));
  const routes = new Set<string>();
  for (const op of githubQuery.shape.operation.options) {
    await inspectGithub(
      githubQuery.parse({
        repository: 'owner/repo',
        operation: op,
        number: 12,
        sha: 'f'.repeat(40),
      }),
      async (u) => {
        assert.equal(githubTarget(u).hostname, 'api.github.com');
        routes.add(u);
        if (op === 'issues' || op === 'pulls' || op === 'annotations') return [];
        return { number: 12, check_runs: [], jobs: [], workflow_runs: [] };
      },
    );
  }
  assert.equal(routes.size, 8);
});
test('public route uses no credential, does not follow redirects and enforces evidence filters', async (t) => {
  const policy = {
    id: 'test',
    blockedHosts: [] as string[],
    blockedPatterns: [],
    contentPatterns: ['unwanted'],
    discardSynthesis: false,
  };
  const signal = AbortSignal.timeout(5000);
  let body = '{"ok":true}',
    status = 200,
    requests = 0;
  const resolve = t.mock.method(dns, 'lookup', async () => [addr('8.8.8.8')]);
  t.mock.method(https, 'get', ((target: URL, options: any, cb: (res: unknown) => void) => {
    requests++;
    assert.equal(target.href, url);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.servername, 'api.github.com');
    assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'User-Agent']);
    const res = Object.assign(Readable.from([Buffer.from(body)]), {
      statusCode: status,
      headers: {
        location: 'https://unrelated.test',
        'content-type': 'application/json; charset=utf-8',
      },
    });
    queueMicrotask(() => cb(res));
    return new EventEmitter();
  }) as any);
  await assert.rejects(
    githubPublicJson(url, signal, { ...policy, blockedHosts: ['github.com'] }),
    /excluded/i,
  );
  assert.equal(resolve.mock.callCount(), 0);
  assert.deepEqual(await githubPublicJson(url, signal, policy), { ok: true });
  body = '{"unwanted":true}';
  await assert.rejects(githubPublicJson(url, signal, policy), /withheld/i);
  status = 302;
  await assert.rejects(githubPublicJson(url, signal), /redirect/i);
  status = 200;
  body = 'x'.repeat(2000000);
  await assert.rejects(githubPublicJson(url, signal), /too large/i);
  await assert.rejects(githubPublicJson(url, AbortSignal.abort()));
  assert.equal(requests, 4);
});
test('GitHub MCP launcher settings expose only reviewed tools and no credential variables', () => {
  const launcher = createRequire(import.meta.url)('../scripts/github-mcp-readonly.cjs');
  const config = launcher.settings();
  assert.equal(config.allowedTools.length, 22);
  assert.deepEqual(config.manualApprovalTools, config.allowedTools);
  for (const name of [
    'get_job_logs',
    'actions_get',
    'actions_list',
    'pull_request_read',
    'issue_read',
  ])
    assert.ok(config.allowedTools.includes(name));
  assert.ok(
    config.allowedTools.every((n: string) =>
      /^(?:list_|get_|search_|actions_(get|list)$|pull_request_read$|issue_read$)/.test(n),
    ),
  );
  assert.equal(config.envFromHost, undefined);
  assert.equal(config.bearerTokenEnv, undefined);
  assert.equal(config.args.length, 1);
});
