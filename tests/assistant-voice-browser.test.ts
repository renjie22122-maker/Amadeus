import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';
import { uiStyles } from './ui-styles.js';

test('voice guidance is opt-in, draft-only and releases local or recorded audio on teardown', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (error) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw error;
    return t.skip(String(error));
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      contents: `
        import {createRoot} from 'react-dom/client';
        import {AssistantVoice} from './src/components/AssistantVoice';
        const calls = window.calls = [];
        const utterances = window.utterances = [];
        window.pack = 'available';
        window.SpeechRecognition = class {
          static async available(options) {
            if (!options.processLocally || options.langs[0] !== 'zh-CN') throw Error('unsafe engine');
            return window.pack;
          }
          get processLocally(){return this.local}
          set processLocally(value){this.local=value}
          start(){
            calls.push(this.processLocally && this.interimResults && this.continuous ? 'local' : 'unsafe');
            window.hear = (...words) => this.onresult({results:words.map(transcript=>[{transcript}])});
            this.onstart();
          }
          stop(){calls.push('pause');this.onend()}
          abort(){calls.push('release')}
        };
        Object.defineProperty(navigator,'mediaDevices',{value:{
          getUserMedia(){
            calls.push('record');
            const stream={getTracks:()=>[{stop:()=>calls.push('off')}]};
            return window.delay ? new Promise(resolve=>window.grant=()=>resolve(stream)) : Promise.resolve(stream);
          }
        }});
        window.MediaRecorder = class {
          static isTypeSupported(){return true}
          mimeType='audio/webm';
          start(){this.state='recording'}
          stop(){
            this.state='inactive';
            this.ondataavailable({data:new Blob(['test'])});
            queueMicrotask(()=>this.onstop());
          }
        }
        const root=createRoot(document.getElementById('root'));
        window.render=(id='first',disabled=false)=>root.render(
          <section className="operation-console">
            <AssistantVoice zh transcriptionId="speech" conversationId={id} disabled={disabled}
              onText={text=>utterances.push([id,text])} />
          </section>
        );
        window.render();
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    jsx: 'automatic',
    outdir: 'fixture',
    write: false,
  });
  const page = await browser.newPage({
    viewport: { width: 320, height: 640 },
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests: string[] = [];
  const uploadIds: string[] = [];
  await page.route('**/*', (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<main style="padding:16px" id="root"></main>',
      });
    requests.push(req.method() + ' ' + path);
    if (path === '/api/conversations/second/transcribe') {
      uploadIds.push(req.headers()['x-operation-id']);
      if (uploadIds.length === 1) return route.abort('failed');
      return route.fulfill({ json: { id: 'clip' } });
    }
    if (path === '/api/conversations/second/media/clip')
      return route.fulfill({ json: { id: 'clip', status: 'completed', text: 'next' } });
    return route.abort();
  });
  await page.goto('http://127.0.0.1/');
  await page.addStyleTag({ content: uiStyles() });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const calls = () => page.evaluate(() => (window as any).calls);
  const drafts = () => page.evaluate(() => (window as any).utterances);
  const fits = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await expect(button('本机听写')).toBeVisible();
  assert.deepEqual(await calls(), []);
  await button('本机听写').click();
  await page.evaluate("window.hear('interim'); window.render()");
  await expect(page.getByText('interim')).toBeVisible();
  await page.evaluate("window.hear('look ', 'here')");
  await button('暂停听写').click();
  await fits();
  assert.deepEqual(await drafts(), []);
  await button('继续听写').click();
  await page.evaluate("window.hear('again')");
  await button('暂停听写').click();
  await button('加入草稿').click();
  assert.deepEqual(await drafts(), [['first', 'look here\nagain']]);
  assert.deepEqual(await calls(), ['local', 'pause', 'local', 'pause']);
  await button('本机听写').click();
  await page.evaluate("window.dispatchEvent(new Event('pagehide'));window.hear('late')");
  await expect(button('本机听写')).toBeVisible();
  assert.equal((await calls()).at(-1), 'release');
  await button('本机听写').click();
  await button('改用分段录音').click();
  assert.equal((await calls()).at(-1), 'release');
  await button('录制一段').click();
  await button('停止录音').click();
  await button('丢弃').click();
  assert.deepEqual(requests, []);
  await page.evaluate("window.pack='downloadable';window.render('second')");
  await expect(button('改用本机听写')).toHaveCount(0);
  await expect(button('本机听写')).toHaveCount(0);
  await button('录制一段').click();
  await button('停止录音').click();
  await expect(button('上传并转文字')).toBeVisible();
  await fits();
  assert.deepEqual(requests, []);
  await button('上传并转文字').click();
  await expect(page.getByRole('alert')).toBeVisible();
  assert.equal(uploadIds.length, 1);
  await button('上传并转文字').click();
  await expect.poll(drafts).toEqual([
    ['first', 'look here\nagain'],
    ['second', 'next'],
  ]);
  await button('录制一段').click();
  await expect(button('停止录音')).toBeVisible();
  await page.evaluate(`Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));delete document.hidden`);
  await expect(button('录制一段')).toBeEnabled();
  assert.equal((await calls()).at(-1), 'off');
  await page.evaluate('window.delay=true');
  await button('录制一段').click();
  await page.evaluate("window.render('third',true)");
  await expect(button('录制一段')).toHaveCount(0);
  await page.evaluate('window.grant()');
  assert.deepEqual((await calls()).slice(-8), [
    'record',
    'off',
    'record',
    'off',
    'record',
    'off',
    'record',
    'off',
  ]);
  assert.ok(uploadIds[0]);
  assert.equal(uploadIds[0], uploadIds[1]);
  assert.deepEqual(requests, [
    'POST /api/conversations/second/transcribe',
    'POST /api/conversations/second/transcribe',
    'GET /api/conversations/second/media/clip',
  ]);
  assert.deepEqual(errors, []);
});
