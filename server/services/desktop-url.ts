import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { NotStartedError } from '../foundation/errors.js';
import { publicAddress } from './network.js';
import { sourceAllowed, type SourcePolicy } from './source-policy.js';

function denied(): never {
  throw new NotStartedError(
    'DESKTOP_URL',
    'Use a public HTTPS URL on port 443 without credentials or sensitive parameters. No browser launch was requested.',
  );
}

// Validate before approval without making a DNS query. Approve and dispatch exactly
// the same ASCII serialization, including any internationalized host and path.
export function desktopUrl(input: unknown, policy?: SourcePolicy) {
  if (
    typeof input !== 'string' ||
    input.length > 2048 ||
    !/^https:\/\/[^/?#\\@%]+(?:[/?#]|$)/i.test(input) ||
    /[\s\p{Cc}\p{Cf}\\<>"|]/u.test(input) ||
    /%(?![\da-f]{2})/i.test(input)
  )
    denied();
  let url: URL;
  try {
    url = new URL(input);
    if (/[\p{Cc}\p{Cf}\\<>"|]/u.test(decodeURIComponent(url.href))) denied();
  } catch {
    denied();
  }
  const host = url.hostname;
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.href.length > 2048 ||
    host.length > 253 ||
    isIP(host) ||
    !host.includes('.') ||
    host.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) ||
    /\.(?:localhost|local|internal|lan|corp|home|intranet|invalid|arpa|onion|test|example)$/i.test(
      host,
    ) ||
    /(?:^|[?&#;])(?:auth|code|secret|key|pass(?:word|wd)?|(?:access[_-]?|refresh[_-]?|id[_-]?)?token|session(?:id)?|api[_-]?key|(?:x-amz-)?sig(?:nature)?)=/i.test(
      decodeURIComponent(url.search + url.hash),
    ) ||
    !sourceAllowed(url.href, policy)
  )
    denied();
  return url.href;
}

export type DesktopLookup = (host: string) => Promise<readonly { address: string }[]>;

// Preflight only. The default browser resolves DNS itself and may follow
// redirects. This is not a sandbox or a guarantee about the final page.
export async function checkDesktopHost(
  url: string,
  signal: AbortSignal,
  resolveHost: DesktopLookup = (host) => lookup(host, { all: true, verbatim: true }),
) {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const addresses = await new Promise<Awaited<ReturnType<DesktopLookup>>>((resolve, reject) => {
    const cancel = () => reject(deadline.reason);
    deadline.addEventListener('abort', cancel, { once: true });
    resolveHost(new URL(url).hostname)
      .then(resolve, reject)
      .finally(() => deadline.removeEventListener('abort', cancel));
  }).catch(() => {
    signal.throwIfAborted();
    throw new NotStartedError('DESKTOP_DNS', 'Public DNS resolution failed. Browser not launched.');
  });
  signal.throwIfAborted();
  if (
    addresses.length === 0 ||
    !addresses.every(({ address }) => {
      if (!publicAddress(address)) return false;
      if (isIP(address) === 4)
        return !/^(?:192\.0\.(?:0|2)|192\.88\.99|198\.51\.100|203\.0\.113)\./.test(address);
      const [prefix, subnet] = address.split(':').map((part) => parseInt(part || '0', 16));
      return prefix !== 0x2002 && !(prefix === 0x2001 && (subnet < 0x200 || subnet === 0xdb8));
    })
  )
    denied();
}
