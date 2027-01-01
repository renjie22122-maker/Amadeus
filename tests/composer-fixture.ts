import type { TestContext } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from '@playwright/test';
import { uiStyles } from './ui-styles.js';
export async function composerFixture(
  t: TestContext,
  options: { loopback?: boolean; extra?: string } = {},
) {
  const origin = options.loopback ? 'http://127.0.0.1:34567' : 'https://fixture.invalid';
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(existsSync(edge) ? { executablePath: edge } : {}),
    });
  } catch (error) {
    if (process.env.AMADEUS_REQUIRE_BROWSER === '1') throw error;
    return t.skip('Browser unavailable: ' + error);
  }
  t.after(() => browser.close());
  const require = createRequire(import.meta.url);
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild');
  const bundle = await build({
    stdin: {
      contents: `
      import {createRoot} from 'react-dom/client';
      import {useRef,useState} from 'react';
      import {Composer} from './src/components/Composer';
      import {translator} from './src/i18n';
      import {BuiltinAdapters} from './src/components/ToolEcosystemSettings';
      import {PersonalDot} from './src/components/PersonalDot';
      const model={id:'model',model:'Mock',baseUrl:'https://model.invalid',transport:'openai-chat',name:'Mock',efforts:['auto']};
      const state={skills:[{id:'s',name:'illustrate',description:'Storyboards',enabled:true},{id:'h',name:'hidden',enabled:false}],settings:{profiles:[model],defaultProfileId:'model',mcp:[]}};
      localStorage.setItem('amadeus-next-prompt','on');
      window.amadeusDesktop={setDotCollapsed:async()=>true};
      window.sent=[];window.commands=[];window.modes=[];
      function App({layout}){
        const [draft,setDraft]=useState('');
        const running=!!layout?.running;
        const zh=layout?.language!=='en';
        const profile={...model,name:layout?.name||'Mock',model:layout?.model||model.model};
        const conversation={id:layout?.chat||'chat',projectId:layout?.projectId,profileId:model.id,permission:layout?.permission||'ask',skillIds:[]};
        const run={id:layout?.runId||'run',status:running?'running':'completed',conversationId:conversation.id,commandMode:layout?.commandMode};
        const events=[{id:layout?.eventId||1,type:layout?.lastUser?'user.message':'assistant.message',
          runId:run.id,conversationId:conversation.id,data:{text:'Done',final:!running}}];
        return <Composer ready zh={zh} t={layout?translator(zh?'zh':'en'):k=>k} draft={draft} setDraft={setDraft}
          draftRef={useRef(null)} upload={useRef(null)}
          state={{...state,settings:{...state.settings,profiles:[profile],labWorkspacePolicy:layout?.policy}}} conversation={conversation} profile={profile}
          running={running} detail={{conversation,events,teamSpace:layout?.member?{id:'team'}:null,attachments:[]}}
          run={run}
          onCommand={id=>window.commands.push(id)} send={async(_,mode)=>{window.modes.push(mode??null);window.sent.push(draft)}} action={fn=>fn()} />;
      }
      const root=createRoot(document.getElementById('root'));
      root.render(<App/>);
      window.renderComposer=layout=>root.render(<App layout={layout}/>);
      window.dot=()=>root.render(<PersonalDot/>);
      function Setup(){
        const [value,setValue]=useState({mcp:[]});
        return <><BuiltinAdapters value={value} setValue={setValue} zh/>{value.mcp.map((s,i)=><input key={s.id} id={'mcp-enabled-'+i} type="checkbox" readOnly checked={s.enabled}/>)}</>;
      }
      window.setup=()=>root.render(<Setup/>);
      ${options.extra ?? ''}
    `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'fixture',
    jsx: 'automatic',
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 760 } });
  const prompts: {
    mode: string;
    sourceRunId: string;
    sourceEventId: number;
    draft: string;
    destination: { model: string; baseUrl: string; transport: string };
  }[] = [];
  const requests: string[] = [],
    errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest())
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><main id="root"></main>',
      });
    if (url.pathname === '/api/bootstrap') return route.fulfill({ json: { csrf: 'mock' } });
    if (url.pathname === '/api/personal/dot')
      return route.fulfill({
        json: { identity: { conversationId: 'dot', name: 'Fixture' }, events: [] },
      });
    if (
      ['/api/composer/next-prompt', '/api/personal/dot/draft-suggestion'].includes(url.pathname)
    ) {
      const { draft, mode, sourceRunId, sourceEventId, destination } = req.postDataJSON();
      if (url.pathname === '/api/composer/next-prompt')
        prompts.push({ draft, mode, sourceRunId, sourceEventId, destination });
      requests.push(draft);
      return route.fulfill({
        json: { suggestion: draft ? draft + '，逐项检查。' : '请继续完成并检查剩余任务。' },
      });
    }
    return route.abort();
  });
  await page.goto(origin + '/');
  await page.addStyleTag({
    content:
      uiStyles() +
      readFileSync('src/desktop.css', 'utf8') +
      readFileSync('src/chat-ux.css', 'utf8'),
  });
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  return { page, input, requests, prompts, errors };
}
