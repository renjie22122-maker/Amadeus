import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, expect } from '@playwright/test';

test('live speech keeps the mic open during replies, stops on barge-in, releases on switch, mute and expiry', async (t) => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (e) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw e;
    return t.skip(String(e));
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const fixture = await build({
    stdin: {
      contents: `
      import {createRoot} from 'react-dom/client';
      import {LiveVoice} from './src/components/LiveVoice';
      const calls=window.calls=[];
      const sent=window.sent=[];
      const timeout=window.setTimeout.bind(window);
      window.setTimeout=(fn,ms,...args)=>{
        if(ms===20*60000)window.expire=fn;
        return timeout(fn,ms,...args);
      }
      window.AudioContext=class {
        audioWorklet={addModule:async()=>{}};
        resume=async()=>{};
        close=async()=>calls.push('close');
        createMediaStreamSource(){ return {connect(){},disconnect(){}} }
      };
      window.AudioWorkletNode=class {
        constructor(audio,id,options){
          if(options.processorOptions.raw)throw Error('unexpected raw audio');
          this.port={close(){}};
          window.talk=()=>{for(let i=0;i<7;i++)this.port.onmessage?.({data:{rms:.14}})};
        }
        connect(){} disconnect(){}
      };
      Object.defineProperty(navigator,'mediaDevices',{value:{
        getUserMedia({audio,video}){
          if(video || !audio.echoCancellation || !audio.noiseSuppression)throw Error('unsafe constraints');
          calls.push('record');
          const track=Object.assign(new EventTarget(),{readyState:'live',stop:()=>calls.push('off')});
          const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
          return window.delay ? new Promise(resolve=>window.grant=()=>resolve(stream)): Promise.resolve(stream);
        }
      }});
      window.SpeechRecognition=class {
        static async available(o){if(o.processLocally)return 'available'}
        get processLocally(){return this.local} set processLocally(v){this.local=v}
        start(track){
          if(!track||!this.local||!this.continuous||!this.interimResults)throw Error('unsafe engine');
          calls.push('listen');
          const finalRows=[];
          window.hear=(transcript,isFinal=true)=>{
            const row={0:{transcript},isFinal};
            this.onresult({results:[...finalRows,row]});
            if(isFinal)finalRows.push(row);
          };
          this.onstart();
        }
        abort(){calls.push('abort')}
      };
      const speech = Object.assign(new EventTarget(),{
        getVoices:()=>[{localService:false,lang:'zh-CN'},{localService:true,lang:'zh-CN'}],
        speak(line){if(!line.voice.localService)throw Error('not local');calls.push('read '+line.text)},
        cancel(){calls.push('silence')}
      });
      Object.defineProperty(window,'speechSynthesis',{value:speech});
      window.SpeechSynthesisUtterance=class {constructor(text){this.text=text}};
      const root=createRoot(document.getElementById('root'));
      window.render=(id='one',answer='old',disabled=false)=>root.render(
        <LiveVoice zh conversationId={id} disabled={disabled}
          reply={{id:answer,text:answer}}
          onUtterance={async text=>{
            sent.push([id,text]);
            if(text==='慢问题')await new Promise((_,reject)=>{
              window.cancelQuestion=()=>reject(new DOMException('Cancelled','AbortError'));
            });
          }}
          onInterrupt={()=>{calls.push('interrupt');window.cancelQuestion?.()}} />
      );
      window.render();
    `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    bundle: true,
    outdir: 'fixture',
    write: false,
  });
  const page = await browser.newPage({
    viewport: { width: 320, height: 640 },
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/')
      return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
    if (path === '/api/media/services') return route.fulfill({ json: [] });
    errors.push(path);
    return route.abort();
  });
  await page.goto('http://127.0.0.1/');
  for (const file of fixture.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const calls = () => page.evaluate<string[]>('window.calls');
  const sent = () => page.evaluate<string[][]>('window.sent');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(button('开启语音')).toBeEnabled();
  assert.deepEqual(await calls(), []);
  await button('开启语音').click();
  await expect(button('暂停')).toBeVisible();
  assert.deepEqual(await calls(), ['record', 'listen']);
  await page.evaluate("window.hear('草稿',false)");
  await expect(page.getByText('草稿')).toBeVisible();
  assert.deepEqual(await sent(), []);
  await page.evaluate("window.hear('继续')");
  await expect.poll(sent).toEqual([['one', '继续']]);
  await page.evaluate("window.render('one','答复')");
  await expect(button('打断朗读')).toBeVisible();
  assert.deepEqual(await calls(), ['record', 'listen', 'read 答复']);
  await page.evaluate('window.talk()');
  await expect(button('打断朗读')).toHaveCount(0);
  assert.deepEqual(await calls(), ['record', 'listen', 'read 答复', 'silence', 'interrupt']);
  await button('暂停').click();
  await expect(button('继续对话')).toBeVisible();
  assert.ok((await calls()).includes('off'));
  await button('继续对话').click();
  await expect(button('暂停')).toBeVisible();
  await page.evaluate("window.hear('慢问题')");
  await expect.poll(sent).toEqual([
    ['one', '继续'],
    ['one', '慢问题'],
  ]);
  await page.evaluate("window.talk();window.hear('新问题',false);window.render('one','过期回复')");
  await expect(page.getByText('新问题')).toBeVisible();
  assert.equal((await calls()).filter((c) => c === 'interrupt').length, 2);
  assert.equal((await calls()).includes('read 过期回复'), false);
  await page.evaluate("window.hear('新问题')");
  await expect.poll(sent).toEqual([
    ['one', '继续'],
    ['one', '慢问题'],
    ['one', '新问题'],
  ]);
  await page.evaluate("window.hear('未发送');window.render('two')");
  await expect(button('开启语音')).toBeEnabled();
  await page.evaluate("window.hear('旧会话迟到的内容')");
  assert.equal((await calls()).filter((c) => c === 'off').length, 2);
  await button('开启语音').click();
  await expect(button('暂停')).toBeVisible();
  await page.evaluate('window.expire()');
  await expect(page.getByRole('alert')).toContainText('20');
  assert.equal((await calls()).filter((c) => c === 'off').length, 3);
  await page.evaluate('window.delay=true');
  await button('开启语音').click();
  await page.waitForFunction("typeof window.grant==='function'");
  await button('停止语音').click();
  await page.evaluate('window.grant()');
  await expect.poll(async () => (await calls()).filter((c) => c === 'off').length).toBe(4);
  assert.equal((await calls()).filter((c) => c === 'listen').length, 3);
  await page.evaluate('window.delay=false');
  await button('开启语音').click();
  await expect(button('暂停')).toBeVisible();
  await page.evaluate("window.hear('末句');window.dispatchEvent(new Event('pagehide'))");
  await expect(button('开启语音')).toBeEnabled();
  assert.equal((await calls()).filter((c) => c === 'off').length, 5);
  await page.waitForTimeout(600);
  assert.deepEqual(await sent(), [
    ['one', '继续'],
    ['one', '慢问题'],
    ['one', '新问题'],
  ]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
});
