import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';

test('draft recovery, idempotent retry and microphone teardown survive a conversation change', async (t) => {
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const entry = await build({
    stdin: {
      contents: `
        import React,{useState} from 'react';
        import {createRoot} from 'react-dom/client';
        import {useComposerActions} from './src/hooks/useComposerActions';
        import {VoiceInput} from './src/components/VoiceInput';
        import {PersonalDot} from './src/components/PersonalDot';
        function Fixture(){
          const [id, select] = useState('first');
          const c = useComposerActions({
            selected:id, detail:{conversation:{id}, attachments:[{id:'attachment'}]},
            load:async()=>{},refresh:async()=>{},notify:()=>{},stick:{current:true},
            updateQueue:{current:Promise.resolve()},commitAttachments:()=>{},zh:false,
          });
          return <>
            <textarea value={c.draft} onChange={e=>c.setDraft(e.target.value)}/>
            <button onClick={()=>c.send('resume prompt')}>Continue</button>
            <button onClick={()=>c.attachText('long text')}>Paste</button>
            {c.pasteFailure && <button onClick={c.restorePaste}>Restore</button>}
            <button onClick={()=>c.send()}>Send</button>
            {c.pending && <button onClick={c.retrySend}>Retry</button>}
            <button onClick={()=>select('second')}>Switch</button>
            <output>{id} {c.sending || c.uploading ? 'busy':'ready'}</output>
            <VoiceInput key={id} enabled conversationId={id} onText={c.setDraft}/>
          </>;
        }
        window.amadeusDesktop = {
          setDotCollapsed: async () => true,
          captureContext: async () => 'data:image/png;base64,iVBORw0KGgo=',
        };
        createRoot(document.getElementById('root')).render(location.hash === '#dot' ? <PersonalDot/> : <Fixture/>);
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    outdir: 'fixture',
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (error) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw error;
    t.skip('Browser unavailable: ' + String(error));
    return;
  }
  try {
    const page = await browser.newPage();
    // Use Playwright's standard 30-second action timeout on cold hosted Edge instances.
    const posts: any[] = [];
    const dotPosts: any[] = [];
    let screenshots = 0;
    let finishUpload!: () => void;
    const slowUpload = new Promise<void>((resolve) => {
      finishUpload = resolve;
    });
    await page.route('http://127.0.0.1/**', async (route) => {
      const url = route.request().url();
      if (url.endsWith('/api/bootstrap')) return route.fulfill({ json: { csrf: 'fixture' } });
      if (url.endsWith('/api/personal/dot'))
        return route.fulfill({
          json: { identity: { conversationId: 'dot-chat', name: 'Fixture' }, events: [] },
        });
      if (url.endsWith('/upload?conversationId=dot-chat')) {
        screenshots++;
        return route.fulfill({ json: { id: 'screenshot-id' } });
      }
      if (url.endsWith('/dot-chat/message')) {
        dotPosts.push(route.request().postDataJSON());
        if (dotPosts.length === 2) return route.abort('failed');
        return route.fulfill({ json: { eventId: dotPosts.length } });
      }
      if (url.includes('/api/upload')) {
        await slowUpload;
        return route.fulfill({ status: 422, json: { error: 'Could not save' } });
      }
      if (url.endsWith('/message')) {
        posts.push(route.request().postDataJSON());
        if (posts.length === 2) return route.abort('failed');
        return route.fulfill({ json: { eventId: 3 } });
      }
      return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    });
    const mount = async (surface = '') => {
      await page.goto('http://127.0.0.1/' + surface);
      await page.addScriptTag({ content: entry.outputFiles[0].text });
    };
    await mount();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const field = page.locator('textarea');
    // An old composer without the mode envelope must never route a lab draft as chat.
    await field.fill('/lab workspace list');
    await button('Send').click();
    assert.equal(await field.inputValue(), '/lab workspace list');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('amadeus.pending.first')), null);
    assert.equal(posts.length, 0);
    await field.fill('draft');
    await button('Continue').click();
    await page.waitForFunction(
      () =>
        document.querySelector('output')?.innerText === 'first ready' &&
        !sessionStorage.getItem('amadeus.pending.first'),
    );
    assert.equal(posts[0].origin, 'resume');
    assert.deepEqual(posts[0].attachmentIds, []);
    assert.equal(await field.inputValue(), 'draft');
    await button('Paste').click();
    await page.getByText('first busy').waitFor();
    await button('Send').click();
    assert.equal(posts.length, 1);
    finishUpload();
    await button('Restore').click();
    assert.equal(await field.inputValue(), 'draftlong text');
    await button('Send').click();
    await button('Retry').waitFor();
    await mount();
    await field.fill('new draft');
    await button('Retry').click();
    await page.waitForFunction(() => !sessionStorage.getItem('amadeus.pending.first'));
    assert.deepEqual(posts[1].attachmentIds, ['attachment']);
    assert.deepEqual(posts[1], posts[2]);
    assert.equal(await field.inputValue(), 'new draft');
    await page.evaluate(`(() => {
      const w = window;
      w.stopped = 0;
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: () => new Promise((resolve) => {
        w.grant = () => resolve({getTracks:()=>[{stop:()=>{w.stopped++;}}]});
      })});
    })()`);
    await button('Voice input').click();
    await page.waitForFunction(() => !!(window as any).grant);
    await button('Switch').click();
    await page.getByText('second ready').waitFor();
    await page.evaluate(() => (window as any).grant());
    await page.waitForFunction(() => (window as any).stopped === 1);
    assert.equal(await field.inputValue(), '');
    assert.equal(
      await page.evaluate(() => localStorage.getItem('agentdemo.draft.first')),
      'new draft',
    );
    // The compact surface must never consume pending attachments from the main chat window.
    await mount('dot#dot');
    await button('展开 Amadeus Dot').click();
    const dotField = page.getByRole('textbox', { name: '发送消息' });
    await dotField.fill('text only');
    await button('发送').click();
    await page.waitForFunction(
      () =>
        (document.querySelector('textarea[aria-label="发送消息"]') as HTMLTextAreaElement)
          ?.value === '',
    );
    assert.deepEqual(dotPosts[0].attachmentIds, []);
    assert.equal(dotPosts[0].origin, 'user');
    await button('选择屏幕或窗口截图').click();
    await button('移除截图').waitFor();
    await dotField.fill('send screenshot');
    await button('发送').click();
    await button('重试原请求').waitFor();
    await mount('retry#dot');
    await button('展开 Amadeus Dot').click();
    await button('重试原请求').click();
    await page.waitForFunction(() => !sessionStorage.getItem('amadeus.pending.dot.dot-chat'));
    assert.deepEqual(dotPosts[1].attachmentIds, ['screenshot-id']);
    assert.ok(dotPosts[1].clientMessageId);
    assert.notEqual(dotPosts[0].clientMessageId, dotPosts[1].clientMessageId);
    assert.deepEqual(dotPosts[1], dotPosts[2]);
    assert.equal(screenshots, 1);
  } finally {
    await browser.close();
  }
});
