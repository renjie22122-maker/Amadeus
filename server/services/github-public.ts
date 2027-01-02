import https from 'node:https';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { publicAddress } from './network.js';
import { checkSource, checkSourceText, type SourcePolicy } from './source-policy.js';
import { NotStartedError } from '../foundation/errors.js';

const base = 'https://api.github.com';
const maxBytes = 2_000_000;
type Address = { address: string; family: number };
const denied = (message: string): never => {
  throw new NotStartedError('GITHUB_NETWORK', message);
};

// Only the HTTPS entry of a literal Windows manual proxy is relevant. Never
// evaluate PAC, forward proxy credentials or accept a destination from a tool.
export function githubLocalProxy(setting: string) {
  const value = setting.trim();
  const entries = value.split(';').map((v) => v.trim());
  const httpsEntries = entries.filter((v) => /^https=/i.test(v));
  const endpoint = httpsEntries.length === 1 ? httpsEntries[0].slice(6) : value;
  const match = /^(?:http:\/\/)?(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/?$/i.exec(endpoint);
  if (!match) return;
  const port = Number(match[1]);
  if (port < 1024 || port > 65535 || port === 8810) return;
  return 'http://127.0.0.1:' + port;
}
async function systemProxy(signal: AbortSignal) {
  const override = process.env.AMADEUS_GITHUB_PROXY?.trim();
  if (override === 'off') return;
  if (override)
    return (
      githubLocalProxy(override) ??
      denied('Invalid AMADEUS_GITHUB_PROXY. Use a local HTTP proxy or off.')
    );
  if (process.platform !== 'win32' || !process.env.SystemRoot) return;
  const exe = join(process.env.SystemRoot, 'System32', 'reg.exe');
  const read = (key: string) =>
    new Promise<string>((resolve) => {
      execFile(
        exe,
        [
          'query',
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
          '/v',
          key,
        ],
        { windowsHide: true, timeout: 2500, signal, maxBuffer: 8192 },
        (err, out) => {
          if (err) return resolve('');
          const line = out
            .split(/\r?\n/)
            .map((x) => x.trim())
            .find((x) => x.startsWith(key + ' ') || x.startsWith(key + '\t'));
          resolve(line?.replace(/^\S+\s+REG_(?:DWORD|SZ)\s+/, '').trim() || '');
        },
      );
    });
  if (Number(await read('ProxyEnable')) !== 1) return;
  return githubLocalProxy(await read('ProxyServer'));
}
export function githubRoute(addresses: Address[]) {
  if (addresses.length && addresses.every((a) => publicAddress(a.address))) return 'direct';
  if (
    addresses.length &&
    addresses.every(
      (a) =>
        publicAddress(a.address) ||
        /^198\.(?:18|19)\.\d+\.\d+$/.test(a.address) ||
        /^2001:2:(?:0:|:)/i.test(a.address),
    )
  )
    return 'local-proxy';
  return denied(
    'GitHub DNS returned a private or invalid address. Check DNS and local proxy settings.',
  );
}
export function githubTarget(input: string) {
  const url = new URL(input);
  if (
    url.origin !== base ||
    url.username ||
    url.password ||
    url.hash ||
    url.href !== input ||
    !/^\/repos\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}\/(?:issues(?:\/\d+)?|pulls(?:\/\d+)?|commits\/[a-f0-9]{40}\/check-runs|check-runs\/\d+\/annotations|actions\/runs(?:\/\d+\/jobs)?)$/i.test(
      url.pathname,
    )
  )
    return denied('Only fixed GitHub repository API routes are allowed.');
  for (const [name, value] of url.searchParams) {
    if (
      !/^(?:page|per_page|state|head_sha|filter)$/.test(name) ||
      !/^(?:[0-9]{1,3}|open|closed|all|[0-9a-f]{40}|latest)$/i.test(value) ||
      url.searchParams.getAll(name).length !== 1
    )
      return denied('Unsupported GitHub query parameter.');
  }
  return url;
}
export async function githubPublicJson(input: string, signal: AbortSignal, policy?: SourcePolicy) {
  const url = githubTarget(input);
  checkSource(input, policy);
  signal.throwIfAborted();
  const addresses = await new Promise<Address[]>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    dns
      .lookup(url.hostname, { all: true })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancel));
  });
  const route = githubRoute(addresses);
  const proxy = route === 'local-proxy' ? await systemProxy(signal) : undefined;
  signal.throwIfAborted();
  if (route === 'local-proxy') {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (!proxy)
      return denied(
        'GitHub uses synthetic DNS. Enable your local HTTP proxy or configure AMADEUS_GITHUB_PROXY for the Amadeus service.',
      );
    if (major < 24 || (major === 24 && minor < 5))
      return denied('Update Node.js to 24.5+ to use a local GitHub proxy.');
  }
  const agent = new https.Agent({
    keepAlive: false,
    proxyEnv: proxy ? { HTTPS_PROXY: proxy } : {},
  });
  try {
    const text = await new Promise<string>((resolve, reject) => {
      const req = https.get(
        url,
        {
          signal,
          agent,
          rejectUnauthorized: true,
          servername: 'api.github.com',
          timeout: 15000,
          headers: {
            'User-Agent': 'Amadeus GitHub public inspector',
            Accept: 'application/vnd.github+json',
          },
          ...(proxy
            ? {}
            : {
                lookup: (_host: string, options: any, cb: any) =>
                  options?.all
                    ? cb(null, addresses)
                    : cb(null, addresses[0].address, addresses[0].family),
              }),
        },
        (res) => {
          const fail = (msg: string) => {
            res.destroy();
            reject(new Error(msg));
          };
          if (res.statusCode !== 200)
            return fail(
              'GitHub HTTP ' +
                res.statusCode +
                '. Check repository visibility, API limits and revision. Redirects are not followed.',
            );
          if (
            !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(res.headers['content-type'] || '')
          )
            return fail('Expected GitHub JSON.');
          const chunks: Buffer[] = [];
          let length = 0;
          res.on('data', (chunk: Buffer) => {
            length += chunk.length;
            if (length >= maxBytes) return fail('GitHub response too large. Reduce the page size.');
            chunks.push(chunk);
          });
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          res.on('error', reject);
          res.on('aborted', () => reject(new Error('GitHub response interrupted.')));
        },
      );
      req.on('timeout', () => req.destroy(new Error('GitHub HTTPS timed out.')));
      req.on('error', reject);
    });
    signal.throwIfAborted();
    checkSourceText(text, policy);
    try {
      return JSON.parse(text);
    } catch {
      throw Error('Invalid JSON from GitHub.');
    }
  } finally {
    agent.destroy();
  }
}
