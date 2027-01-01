import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';

test('local window preview never submits by default, commentary sends only changed frames and releases on stop, hide and emergency stop', async (t) => {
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
    import {WindowPreview} from './src/components/WindowPreview';
    const calls=window.calls=[];
    const canvas=document.createElement('canvas');
    canvas.width=320;
    canvas.height=180;
    const ctx=canvas.getContext('2d');
    window.paint=color=>{
      ctx.fillStyle=color;
      ctx.fillRect(0,0,canvas.width,canvas.height);
      window.frameImage=canvas.toDataURL('image/jpeg');
    };
    window.paint('#ffffff');
    let next=0;
    window.amadeusDesktop={
      async startWindowPreview(){
        calls.push('choose');
        return {id:String(++next),name:'fixture',expiresAt:Date.now()+300000};
      },
      async windowFrame(){ return window.frameImage; },
      async stopWindowPreview(id){calls.push('off '+id);}
    };
    Object.defineProperty(navigator,'mediaDevices',{value:{
      getDisplayMedia(){calls.push('unexpected screen');throw Error()},
      getUserMedia(){calls.push('unexpected microphone');throw Error()}
    }});
    Object.defineProperty(window,'speechSynthesis',{value:new EventTarget()});
    window.speechSynthesis.getVoices=()=>[];
    window.SpeechRecognition=window.webkitSpeechRecognition=undefined;
    const controls={
      preferenceId:'test',preferences:{enabled:true,speed:'balanced',instructions:''},
      compact:false,canDraft:true,conversationId:'conversation',profileId:'model',version:'settings',
      modelLabel:'Mock vision',vision:true,append:()=>calls.push('unexpected draft')
    };
    createRoot(document.getElementById('root')).render(
      <WindowPreview zh controls={controls} canAttach
        onAttach={async()=>calls.push('unexpected attachment')} notify={m=>calls.push(m)}/>
    );
   `,
      loader: 'tsx',
      resolveDir: process.cwd(),
    },
    jsx: 'automatic',
    bundle: true,
    outdir: 'fixture',
    write: false,
  });
  const page = await browser.newPage({
    serviceWorkers: 'block',
    viewport: { width: 360, height: 720 },
  });
  const errors: string[] = [];
  const frames: {
    profileId: string;
    includeContext?: boolean;
    live: { version: string; auto: boolean; frame: string };
  }[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.route('**/*', (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path === '/')
      return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
    if (path === '/api/media/services' && req.method() === 'GET')
      return route.fulfill({ json: [] });
    if (path === '/api/conversations/conversation/side-question' && req.method() === 'POST') {
      frames.push(req.postDataJSON());
      return route.fulfill({ json: { answer: '样例答复' + frames.length, truncated: false } });
    }
    errors.push(req.method() + ' ' + path);
    return route.abort();
  });
  await page.clock.install();
  await page.goto('http://127.0.0.1/');
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const calls = () => page.evaluate<string[]>('window.calls');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const choose = async () => {
    await button('选择窗口').click();
    await expect(button('开启变化解说')).toBeEnabled();
  };
  const start = async (n: number) => {
    await button('开启变化解说').click();
    await expect(button('停止解说')).toBeVisible();
    await page.clock.fastForward(10500);
    await expect.poll(() => frames.length).toBe(n);
    await expect(page.getByText('样例答复' + n, { exact: false }).first()).toBeVisible();
  };
  const paint = async (color: string) => {
    await page.evaluate((c) => (window as any).paint(c), color);
    await page.clock.fastForward(1600);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector('img')?.src === (window as any).frameImage &&
            document.querySelector('img')!.complete,
        ),
      )
      .toBe(true);
    await page.clock.fastForward(11000);
  };
  await expect(button('选择窗口')).toBeVisible();
  assert.deepEqual(await calls(), []);
  await choose();
  await paint('#111111');
  assert.equal(frames.length, 0);
  await start(1);
  await page.clock.fastForward(11000);
  await paint('#111111');
  assert.equal(frames.length, 1);
  await paint('#ffffff');
  await expect.poll(() => frames.length).toBe(2);
  assert.notEqual(frames[0].live.frame, frames[1].live.frame);
  for (const f of frames) {
    assert.equal(f.profileId, 'model');
    assert.equal(f.includeContext ?? false, false);
    assert.equal(f.live.version, 'settings');
    assert.equal(f.live.auto, true);
    assert.match(f.live.frame, /^data:image\/jpeg;base64,/);
  }
  await button('停止解说').click();
  await paint('#222222');
  assert.equal(frames.length, 2);
  await start(3);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(button('选择窗口')).toBeVisible();
  await page.clock.fastForward(22000);
  assert.equal(frames.length, 3);
  assert.deepEqual(await calls(), ['choose', 'off 1']);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await choose();
  await start(4);
  await page.evaluate(() => window.dispatchEvent(new Event('amadeus-stop-live')));
  await expect(button('选择窗口')).toBeVisible();
  await page.clock.fastForward(22000);
  assert.equal(frames.length, 4);
  assert.deepEqual(await calls(), ['choose', 'off 1', 'choose', 'off 2']);
  assert.deepEqual(errors, []);
});
