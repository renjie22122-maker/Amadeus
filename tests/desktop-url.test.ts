import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopSession } from '../server/services/desktop-session.js';
import { checkDesktopHost, desktopUrl } from '../server/services/desktop-url.js';
import { desktopAction } from '../server/services/desktop-native.js';

test('desktop handoff canonicalizes public HTTPS and rejects unsafe targets before DNS', () => {
  assert.equal(desktopUrl('HTTPS://WWW.BING.COM:443'), 'https://www.bing.com/');
  assert.equal(
    desktopUrl('https://example.org/看?q=birds%20and%20bees'),
    'https://example.org/%E7%9C%8B?q=birds%20and%20bees',
  );
  for (const candidate of [
    null,
    'about:blank',
    'file:///C:/example.txt',
    'ms-settings:display',
    'http://www.bing.com/',
    'https://me:password@www.bing.com',
    'https://@www.bing.com',
    'https://www.bing.com:8810',
    'https://www.bing.com/?a=1&access_token=123',
    'https://www.bing.com/#%61piKey=123',
    'https://localhost',
    'https://localhost.',
    'https://router.local',
    'https://files.lan',
    'https://192.168.0.1',
    'https://2130706433',
    'https://0177.0.0.1',
    'https://0x7f000001',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://example.org.//',
    'https://example.org/\n',
    'https://example.org/%0A',
    'https://example.org/%22',
    'https://example.org\\x',
    'https:////example.org',
    'https://example.org/%invalid',
    'https://example.org/' + 'a'.repeat(2048),
  ])
    assert.throws(() => desktopUrl(candidate), { code: 'DESKTOP_URL' }, String(candidate));
});

test('desktop handoff checks every DNS answer, rejects failure and respects cancellation', async () => {
  const controller = new AbortController();
  const target = 'https://example.org/';
  const check = (...addresses: string[]) =>
    checkDesktopHost(target, controller.signal, async (host) => {
      assert.equal(host, 'example.org');
      return addresses.map((address) => ({ address }));
    });
  await check('93.184.216.34', '2606:4700:4700::1111');
  await assert.rejects(check(), { code: 'DESKTOP_URL' });
  for (const denied of [
    '127.0.0.1',
    '100.64.1.1',
    '169.254.1.1',
    '10.0.0.1',
    '192.168.1.2',
    '203.0.113.12',
    '::1',
    'fe80::1',
    'fc00::1',
    '2002:7f00:1::1',
    '2001:0db8::5',
    '::ffff:127.0.0.1',
  ])
    await assert.rejects(check('93.184.216.34', denied), { code: 'DESKTOP_URL' });
  await assert.rejects(
    checkDesktopHost(target, controller.signal, async () => {
      throw Error('no answer');
    }),
    { code: 'DESKTOP_DNS' },
  );
  const pending = checkDesktopHost(target, controller.signal, async () => new Promise(() => {}));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('standalone desktop sessions and ungated helpers cannot launch a browser', async () => {
  const session = createDesktopSession(async () => assert.fail('no dispatch permitted'));
  const request = { action: 'open_url', url: 'https://example.org/' };
  await assert.rejects(session(request), /open_url|Invalid|Unrecognized/);
  await assert.rejects(desktopAction(request), { code: 'DESKTOP_URL' });
});

test('a refused activation returns the original receipt without sampling the inactive window', async () => {
  const failure = {
    action: 'activate',
    failed: true,
    code: 'ACTIVATION_DENIED',
    activated: false,
    inputDispatched: false,
    restoreRequested: true,
  };
  const session = createDesktopSession(async (request) => {
    assert.equal(request.action, 'activate');
    return failure;
  });
  assert.deepEqual(
    await session({ action: 'activate', windowId: '42', observeAfter: true, visualAfter: true }),
    failure,
  );
});
