import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { chromium } from 'playwright';

test('copy buttons preserve source and recover when clipboard access fails', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (error) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw error;
    t.skip('Browser unavailable: ' + error);
    return;
  }
  t.after(() => browser.close());
  const code = 'if (ok) {\n  console.log("中文 & <文本>");\n}\n';
  const html = '<p>原始 &amp; HTML</p>\n';
  const text = ['示例', '```js', code + '```', '', '```html', html + '```'].join('\n');
  const file = { id: 'abc', name: '说明.txt', mime: 'text/plain', sha256: 'ab'.repeat(32) };
  const event = { type: 'user.message', id: 1, createdAt: 0, data: { text, attachments: [file] } };
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import { Message } from './src/components/Message';
        createRoot(document.getElementById('root')).render(
          <Message event={${JSON.stringify(event)}} zh t={key => key} />
        );`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    bundle: true,
    write: false,
    platform: 'browser',
  });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('http://127.0.0.1/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }),
  );
  await page.goto('http://127.0.0.1/copy-test');

  // Intercept both APIs before mounting so the test never touches the OS clipboard.
  const mock = (api: 'allow' | 'deny' | 'missing', legacy: boolean) =>
    page.evaluate(
      ({ api, legacy }) => {
        const writes: string[] = [];
        (window as any).writes = writes;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value:
            api === 'missing'
              ? undefined
              : {
                  async writeText(value: string) {
                    if (api === 'deny') throw new DOMException('Blocked', 'NotAllowedError');
                    writes.push(value);
                  },
                },
        });
        document.execCommand = (command) => {
          if (command !== 'copy' || !legacy) return false;
          const field = document.activeElement;
          if (!(field instanceof HTMLTextAreaElement)) return false;
          writes.push(field.value.slice(field.selectionStart, field.selectionEnd));
          return true;
        };
      },
      { api, legacy },
    );
  const writes = () => page.evaluate(() => (window as any).writes);
  await mock('allow', false);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const normal = page.locator('.code-bar button');
  const preview = page.locator('.preview-utilities .preview-icon').first();
  const message = page.locator('.message-actions button').first();
  await normal.click();
  await normal.locator('.lucide-check').waitFor();
  await preview.click();
  await message.click();
  for (const name of [/复制文件名/, /复制本机链接/, /复制 SHA-256/]) {
    await page.getByRole('button', { name: /File actions/ }).click();
    await page.getByRole('button', { name }).click();
  }
  assert.deepEqual(await writes(), [
    code,
    html,
    text,
    file.name,
    'http://127.0.0.1/api/attachments/abc',
    file.sha256,
  ]);

  await mock('deny', true);
  await normal.click();
  assert.deepEqual(await writes(), [code]);
  assert.equal(await normal.evaluate((el) => document.activeElement === el), true);
  await mock('missing', true);
  await preview.click();
  assert.deepEqual(await writes(), [html]);
  assert.equal(await page.locator('textarea').count(), 0);

  // A keyboard-triggered copy must not move the cursor or erase a draft selection.
  const selection = await normal.evaluate(async (button: HTMLButtonElement) => {
    const input = document.createElement('textarea');
    input.value = 'keep my draft';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(5, 7, 'backward');
    button.click();
    await Promise.resolve();
    const result = [
      document.activeElement === input,
      input.selectionStart,
      input.selectionEnd,
      input.selectionDirection,
      input.value,
    ];
    input.remove();
    return result;
  });
  assert.deepEqual(selection, [true, 5, 7, 'backward', 'keep my draft']);
  assert.deepEqual(await writes(), [html, code]);

  await mock('deny', false);
  await normal.click();
  const manual = page.locator('dialog[open] textarea[readonly]');
  await manual.waitFor();
  assert.equal(
    await manual.evaluate(
      (field: HTMLTextAreaElement) =>
        field === document.activeElement &&
        field.value.slice(field.selectionStart, field.selectionEnd),
    ),
    code,
  );
  assert.equal(await normal.locator('.lucide-check').count(), 0);
  await page.keyboard.press('Escape');
  await manual.waitFor({ state: 'hidden' });
  assert.deepEqual(await writes(), []);
  assert.deepEqual(errors, []);
});
