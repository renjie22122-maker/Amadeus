import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { McpHub } from '../server/services/mcp.js';
import { Store } from '../server/storage/store.js';
import { interactionResult } from '../server/tools/interaction-result.js';
import { installMcp } from '../server/tools/mcp-tools.js';
import { randomBytes, createHash } from 'node:crypto';
import { previewDocument } from '../src/markdown-rich.js';
import { acceptance, reportImage } from '../server/services/browser-qa.js';
import { browserManual } from '../server/services/browser-policy.js';
import { renderBrowserReport } from '../server/services/browser-report.js';

test('responsive checks bound resize and redaction inputs, recording approval depends on actual action', async () => {
  const defaults = acceptance.parse({});
  assert.deepEqual(
    defaults.sizes.map((s) => s.width),
    [360, 768, 1440],
  );
  assert.equal(defaults.screenshots, false);
  for (const bad of [
    { sizes: [{ width: 30000, height: 800 }] },
    { sizes: [] },
    { checks: [{ selector: 'a >> b' }] },
    { screenshots: 'yes' },
    { settleMs: 8000 },
  ])
    assert.equal(acceptance.safeParse(bad).success, false);
  assert.equal(browserManual('browser', 'browser_record_start'), true);
  assert.equal(browserManual('browser', 'browser_record_finish'), true);
  assert.equal(browserManual('browser', 'browser_acceptance'), false);
  assert.equal(browserManual('browser', 'browser_acceptance', { screenshots: true }), true);
  assert.equal(browserManual('browser', 'browser_click', { recordingId: 'abc' }), true);
  assert.equal(browserManual('browser', 'browser_click', {}), false);
  assert.equal(browserManual(undefined, 'browser_record_finish'), false);
  const payload: any = {
    results: [{ checks: [], passed: false, width: 360, height: 800, overflowPx: 1 }],
    diagnostics: {},
  };
  const html = renderBrowserReport(payload, [], '<script>x</script>');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes("default-src 'none'"));
  assert.throws(() => renderBrowserReport(payload, ['javascript:bad'], 'c'));
  const error = await interactionResult(
    {} as any,
    { builtin: 'browser', name: 'Browser' },
    'browser_acceptance',
    { structuredContent: { kind: 'responsive', summary: payload, snapshots: ['private-pixel'] } },
  );
  assert.equal(error.outcome.code, 'BROWSER_EVIDENCE_UNAVAILABLE');
  assert.ok(!error.content.includes('private-pixel'));
});

test('six large thumbnails and the maximum check matrix fit the workbench HTML cap', async () => {
  const sharp = (await import('sharp')).default;
  const source = await sharp(randomBytes(1200 * 900 * 3), {
    raw: { width: 1200, height: 900, channels: 3 },
  })
    .jpeg({ quality: 82 })
    .toBuffer();
  assert.ok(source.length > 256 * 1024);
  const frame = await reportImage(source, 6);
  const hash = createHash('sha256').update(frame).digest('hex');
  const data = {
    results: Array(6).fill({
      width: 1200,
      height: 900,
      overflowPx: 0,
      checks: Array(12).fill({ state: 'inViewport', observed: 'ambiguous', passed: false }),
      passed: false,
      sha256: hash,
    }),
    diagnostics: {},
  };
  const report = renderBrowserReport(data as any, Array(6).fill(frame.toString('base64')), 'r');
  assert.ok(Buffer.byteLength(report) < 256 * 1024);
});

test('bundled browser capture forces a new human approval before any dispatch, including in trusted mode', async () => {
  const tools = new Map<string, any>();
  installMcp({ add: (definition: any) => tools.set(definition.name, definition) } as any);
  const server = { name: 'Browser', id: 'b', builtin: 'browser', enabled: true };
  const received: any[] = [];
  const ctx: any = {
    store: { list: () => [] },
    run: { depth: 0 },
    conversation: { id: 'c', permission: 'trusted' },
    config: { get: () => ({ mcp: [server] }) },
    inputs: {
      request: async (_: unknown, _type: unknown, input: any) => {
        received.push(input);
        throw Error('denied');
      },
    },
    mcp: { call: () => assert.fail('must not dispatch') },
  };
  for (const [tool, arguments_] of [
    ['browser_acceptance', { screenshots: true }],
    ['browser_record_start', {}],
    ['browser_scroll', { recordingId: 'id' }],
    ['browser_record_finish', {}],
  ]) {
    await assert.rejects(
      tools
        .get('mcp_call')
        .run({ serverId: 'b', tool, arguments: arguments_, reason: 'consent' }, ctx),
      /denied/,
    );
  }
  ctx.store.list = () => [{ conversationId: 'c' }];
  await assert.rejects(
    tools.get('mcp_call').run(
      {
        serverId: 'b',
        tool: 'browser_acceptance',
        arguments: {},
        reason: 'no external chat delivery',
      },
      ctx,
    ),
    { code: 'BROWSER_LOCAL_ONLY' },
  );
  assert.equal(received.length, 4);
  assert.ok(received.every((item) => item.forceManual && item.mcpManualApproval));
});

test(
  'loopback only: viewport restoration, private evidence, one captured interaction and WebM delivery',
  {
    skip:
      process.env.AGENTDEMO_BROWSER_TEST !== '1'
        ? 'Opt in with AGENTDEMO_BROWSER_TEST=1 and an installed browser'
        : false,
    timeout: 60000,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'browser-evidence-'));
    const store = new Store(join(dir, 'temp.sqlite'));
    const hub = new McpHub();
    const foreign = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<button onclick="this.innerText=123">Another origin</button>');
    });
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    const http = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (_req.url?.startsWith('/protected')) {
        res.end('<input type="password" value="never-retain-secret">');
        return;
      }
      if (_req.url?.startsWith('/otp')) {
        res.end('<input autocomplete="one-time-code" value="123456">');
        return;
      }
      if (_req.url?.startsWith('/card')) {
        res.end('<input autocomplete="cc-number">');
        return;
      }
      res.end(`<meta name="viewport" content="width=device-width"><title>never-retain-secret</title>
    <style>body{margin:0;min-width:425px}input{position:absolute;left:10px;top:100px;height:44px;width:120px}</style>
    <input value="never-retain-secret"><button onclick="this.innerText='Clicked '+(++window.counter)">Test</button>
    <script>window.counter=0;console.error('never-retain-secret');</script>`);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await hub.close();
      await new Promise<void>((r) => http.close(() => r()));
      await new Promise<void>((r) => foreign.close(() => r()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const server: any = {
      id: 'demo',
      builtin: 'browser',
      name: 'Browser',
      command: '',
      enabled: true,
      args: [],
      browser: { allowedHosts: ['127.0.0.1'] },
    };
    const ctx: any = {
      store,
      conversation: { id: 'c' },
      run: { id: 'r' },
      signal: new AbortController().signal,
    };
    const call = async (name: string, args: Record<string, unknown> = {}, fail = false) => {
      const response: any = await hub.call(server, name, args, ctx.signal, 'c');
      assert.equal(!!response.isError, fail, JSON.stringify(response.content).slice(0, 300));
      return response;
    };
    const read = (raw: any) => JSON.parse(raw.content[0].text);
    await call('browser_navigate', {
      url: 'http://127.0.0.1:' + (http.address() as any).port + '/?never-retain-secret',
    });
    await call('browser_viewport', { tabId: '2', width: 640, height: 540 }, true);
    const tabId = '1';
    const initial = read(await call('browser_viewport', { tabId, width: 640, height: 540 }));
    assert.equal(initial.before.width, 1280);
    const stats = await call('browser_diagnostics', { tabId });
    assert.doesNotMatch(JSON.stringify(stats), /never-retain-secret/);
    assert.ok(read(stats).diagnostics.consoleErrors >= 1);
    const result = await call('browser_acceptance', {
      tabId,
      sizes: [
        { width: 360, height: 600 },
        { width: 800, height: 500 },
      ],
      checks: [{ selector: 'button', state: 'inViewport' }],
      screenshots: true,
    });
    const summary = read(result);
    assert.equal(summary.passed, false);
    assert.deepEqual(
      summary.results.map((r: any) => r.passed),
      [false, true],
    );
    const report = await interactionResult(ctx, server, 'browser_acceptance', result);
    assert.equal(report.outcome.code, 'BROWSER_CHECK_FAILED');
    assert.doesNotMatch(report.content, /snapshots|never-retain-secret|base64/);
    const attachment = store.get<any>('attachment', JSON.parse(report.content).delivery.id);
    assert.equal(attachment.deliveryRunId, 'r');
    const html = readFileSync(attachment.path, 'utf8');
    assert.ok(html.includes('data:image/jpeg;base64,'));
    assert.ok(!html.includes('never-retain-secret'));
    const { chromium } = await import('playwright');
    const viewer = await chromium.launch({
      headless: true,
      ...(process.platform === 'win32' ? { channel: 'msedge' } : {}),
    });
    try {
      const workbench = await viewer.newPage({
        offline: true,
        viewport: { width: 320, height: 750 },
      });
      await workbench.route('**/*', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><iframe sandbox="allow-scripts"></iframe>',
        }),
      );
      await workbench.goto('http://127.0.0.1:' + (http.address() as any).port + '/preview');
      await workbench.locator('iframe').evaluate((el, source) => {
        (el as HTMLIFrameElement).srcdoc = source;
      }, previewDocument(html));
      const frame = workbench.frameLocator('iframe');
      await frame.locator('article').first().waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(await frame.locator('article').count(), 2);
      await frame
        .locator('img')
        .first()
        .evaluate((el) => (el as HTMLImageElement).decode());
      assert.equal(await frame.locator('script').count(), 0);
      assert.ok(await frame.locator('html').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    } finally {
      await viewer.close();
    }

    const pixel = await (
      await import('sharp')
    )
      .default(Buffer.from(result.structuredContent.snapshots[0], 'base64'))
      .extract({ left: 55, top: 121, width: 1, height: 1 })
      .raw()
      .toBuffer();
    assert.ok(pixel[0] < 55 && pixel[1] < 55 && pixel[2] < 75, 'input was masked');
    const resized = read(await call('browser_viewport', { tabId, width: 640, height: 540 }));
    assert.deepEqual(resized.before, { width: 640, height: 540 });
    const invalid = await call(
      'browser_acceptance',
      { tabId, sizes: [{ width: 320, height: 500 }], checks: [{ selector: '[' }] },
      true,
    );
    assert.doesNotMatch(JSON.stringify(invalid), /never-retain-secret/);
    const restored = read(await call('browser_viewport', { tabId, width: 640, height: 540 }));
    assert.deepEqual(restored.before, { width: 640, height: 540 });
    const passed = await call('browser_acceptance', {
      tabId,
      sizes: [{ width: 640, height: 540 }],
      checks: [{ selector: 'button' }],
    });
    assert.equal(read(passed).passed, true);
    assert.equal(passed.structuredContent.snapshots.length, 0);
    const { recordingId } = read(await call('browser_record_start', { tabId }));
    const other: any = await hub.call(
      server,
      'browser_record_finish',
      { recordingId },
      ctx.signal,
      'other',
    );
    assert.ok(other.isError);
    const click = await call('browser_click', { selector: 'button', recordingId });
    assert.ok(read(click).frames >= 2);
    assert.doesNotMatch(JSON.stringify(click), /never-retain-secret/);
    const video = await call('browser_record_finish', { recordingId });
    assert.deepEqual(
      read(video).segments.map((s: any) => s.action),
      ['browser_click'],
    );
    const recording = await interactionResult(ctx, server, 'browser_record_finish', video);
    assert.equal(recording.outcome.code, 'OK');
    assert.doesNotMatch(recording.content, /never-retain-secret|base64/);
    assert.equal(JSON.parse(recording.content).delivery.mime, 'video/webm');
    assert.ok(
      JSON.parse(recording.content).delivery.bytes > 500,
      'Encoded length ' + JSON.parse(recording.content).delivery.bytes,
    );
    await call('browser_record_finish', { recordingId }, true);
    const expired = await call('browser_click', { selector: 'button', recordingId }, true);
    assert.equal(
      (await interactionResult(ctx, server, 'browser_click', expired)).outcome.status,
      'not_started',
    );
    assert.match(read(await call('browser_snapshot')).text, /Clicked 1/);
    const pending = read(await call('browser_record_start', { tabId }));
    await call('browser_navigate', {
      url: 'http://127.0.0.1:' + (foreign.address() as any).port + '/next',
    });
    await call('browser_click', { selector: 'button', recordingId: pending.recordingId }, true);
    assert.match(read(await call('browser_snapshot')).text, /Another origin/);
    await call('browser_record_discard', { recordingId: pending.recordingId });
    for (const suffix of ['protected', 'otp', 'card', 'login']) {
      await call('browser_navigate', {
        url: 'http://127.0.0.1:' + (http.address() as any).port + '/' + suffix,
      });
      const blocked = await call(
        'browser_acceptance',
        { tabId, sizes: [{ width: 640, height: 480 }], screenshots: true },
        true,
      );
      assert.equal(
        (await interactionResult(ctx, server, 'browser_acceptance', blocked)).outcome.code,
        'BROWSER_SENSITIVE_CAPTURE',
      );
      assert.doesNotMatch(JSON.stringify(blocked), /never-retain-secret|base64/);
      await call('browser_record_start', { tabId }, true);
    }
    await call('browser_close');
  },
);
