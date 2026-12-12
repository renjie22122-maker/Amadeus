import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import sharp from 'sharp';
import { createApp } from '../server/http/app.ts';
import { deliverFile } from '../server/services/file-delivery.ts';

test(
  'one process disclosure per run preserves all progress and external user steering',
  { skip: process.env.AMADEUS_TEST_WORKBENCH !== '1' },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workbench-ui-'));
    let app: Awaited<ReturnType<typeof createApp>>['app'] | undefined,
      browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const created = await createApp({
        directory,
        dist: resolve(process.env.AMADEUS_TEST_UI_DIST || 'dist'),
      });
      app = created.app;
      const c = {
        id: 'workbench',
        title: 'Workbench check',
        projectId: null,
        profileId: created.config.get().defaultProfileId,
        permission: 'ask',
        reasoning: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        pinned: false,
        archived: false,
        parentId: null,
        forkEvent: null,
        skillIds: [],
        knowledge: false,
        memory: false,
      };
      created.store.put('conversation', c);
      created.store.put('conversation', { ...c, id: 'workbench-other', title: 'Another chat' });
      created.store.put('run', {
        id: 'r',
        conversationId: c.id,
        status: 'completed',
        parentRunId: null,
        depth: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        error: null,
        checkpoints: [],
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        modelCalls: 1,
        estimatedUsd: 0,
        maxSteps: 10,
        profileId: c.profileId,
        reasoning: 'auto',
      });
      created.store.event(c.id, 'r', 'user.message', { text: 'Create a report' });
      created.store.event(c.id, 'r', 'assistant.message', {
        text: 'Intermediate progress hidden until expanded',
        final: false,
      });
      for (const [id, answer] of [
        ['approved', 'Approved fixture'],
        ['denied', 'Denied fixture'],
      ]) {
        const input = {
          id,
          conversationId: c.id,
          runId: 'r',
          kind: 'approval',
          status: 'answered',
          answer,
          payload: { command: 'fixture operation', reason: 'Synthetic approval' },
          createdAt: Date.now(),
        };
        created.store.put('input', input);
        created.store.event(c.id, 'r', 'input.requested', { ...input, status: 'pending' });
      }
      created.store.event(c.id, 'r', 'tool.completed', {
        name: 'fixture_failed_attempt',
        outcome: { status: 'failed' },
        result: 'Historical attempt failed',
      });
      created.store.event(c.id, 'r', 'tool.started', {
        name: 'mcp_call',
        arguments: { tool: 'screenshot', serverId: 'browser', content: 'LONG'.repeat(10000) },
      });
      const image = await sharp({
        create: { width: 640, height: 360, channels: 3, background: '#345678' },
      })
        .png()
        .toBuffer();
      await deliverFile(created.store, c.id, 'r', 'capture.png', [image], undefined, {
        event: 'interaction.frame',
        adapter: 'Fixture browser',
        capability: 'browser',
        tool: 'screenshot',
      });
      await deliverFile(created.store, c.id, 'r', 'report.md', [
        Buffer.from(
          '# Report preview\n\n**Verified** content.\n\n<script>window.pwned=true</script>',
        ),
      ]);
      created.store.event(c.id, 'r', 'user.message', {
        text: 'Keep my follow-up outside',
        steering: true,
      });
      for (let i = 0; i < 20; i++) {
        created.store.event(c.id, 'r', 'effect.started', { id: 'effect-' + i });
        created.store.event(c.id, 'r', 'model.started', { model: 'fixture' });
        created.store.event(c.id, 'r', 'usage.updated', { inputTokens: i });
      }
      created.store.event(c.id, 'r', 'assistant.message', {
        text: 'Second progress after steering',
        final: false,
      });
      created.store.event(c.id, 'r', 'assistant.message', {
        text: 'Final report ready',
        final: true,
      });
      await deliverFile(created.store, c.id, 'r', 'interactive.HTML', [
        Buffer.from(
          `<!doctype html><html><head><style>h1{color:rgb(12,34,56)}</style></head><body><h1>Rendered HTML</h1><button onclick="document.querySelector('h1').textContent='Clicked'">Try interaction</button><script>try{parent.pwned=true}catch{};fetch('/api/config').catch(()=>{});</script></body></html>`,
        ),
      ]);
      await deliverFile(created.store, c.id, 'r', 'large.htm', [
        Buffer.from('<h1>Incomplete HTML must not run</h1>' + ' '.repeat(270000)),
      ]);
      await deliverFile(created.store, c.id, 'r', 'formula.tex', [Buffer.from(String.raw`E=mc^2`)]);
      await deliverFile(created.store, c.id, 'r', 'drawing.svg', [
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40" fill="red"/></svg>',
        ),
      ]);
      const { generateDocument, documentInput } =
        await import('../server/services/document-generation.js');
      for (const [format, contents] of Object.entries({
        docx: { blocks: [{ type: 'paragraph', text: 'Document preview fixture' }] },
        pptx: { slides: [{ title: 'Slide preview fixture', body: 'Visible slide text' }] },
        xlsx: {
          sheets: [
            { name: 'First', rows: [['Sheet preview fixture']] },
            { name: 'Second', rows: [[12345]] },
          ],
        },
        pdf: {
          blocks: [
            { type: 'paragraph', text: 'PDF first page' },
            { type: 'pageBreak' },
            { type: 'paragraph', text: 'Second PDF page' },
          ],
        },
      })) {
        const name = 'preview.' + format;
        const bytes = await generateDocument(
          documentInput.parse({ format, path: name, ...contents }),
          new AbortController().signal,
        );
        await deliverFile(created.store, c.id, 'r', name, [bytes]);
      }
      await app.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({ channel: 'msedge', headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(() => {
        if (window !== window.top) return;
        localStorage.setItem('agentdemo.language', 'en');
        localStorage.setItem('agentdemo.chat', 'workbench');
      });
      await page.goto('http://127.0.0.1:' + (app.server.address() as { port: number }).port);
      await page.getByText('Final report ready', { exact: true }).waitFor();
      assert.equal(
        await page
          .getByText('Intermediate progress hidden until expanded', { exact: true })
          .count(),
        0,
      );
      assert.equal(await page.locator('.completed-process').count(), 1);
      assert.equal(await page.locator('.activity').count(), 0);
      assert.equal(await page.locator('.input-card').count(), 0);
      assert.match(await page.locator('.process-toggle').innerText(), /2 approvals/);
      assert.equal(await page.locator('.process-segment .message.user').count(), 0);
      await page.getByText('Keep my follow-up outside', { exact: true }).waitFor();
      const assertCollapsedUsers = async () => {
        assert.deepEqual(
          await page.locator('.collapsed-user-messages .message-body').allTextContents(),
          ['Create a report', 'Keep my follow-up outside'],
        );
        assert.ok(
          await page.evaluate(() => {
            const users = document.querySelector('.collapsed-user-messages')!;
            const history = document.querySelector('.completed-process')!;
            return !!(users.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING);
          }),
        );
      };
      await assertCollapsedUsers();
      await page.locator('.completed-process .process-toggle').first().click();
      await page
        .getByText('Intermediate progress hidden until expanded', { exact: true })
        .waitFor();
      await page.getByText('Second progress after steering', { exact: true }).waitFor();
      assert.equal(await page.locator('.process-segment .input-card.answered').count(), 2);
      assert.equal(await page.locator('.input-card[open]').count(), 0);
      await page.locator('#input-approved > summary').click();
      assert.equal(await page.locator('#input-approved[open]').count(), 1);
      const ordered = await page.locator('.conversation-width .message-body').allTextContents();
      assert.ok(
        ordered.findIndex((t) => t.includes('Intermediate progress')) <
          ordered.findIndex((t) => t.includes('Keep my follow-up outside')),
      );
      assert.ok(
        ordered.findIndex((t) => t.includes('Keep my follow-up outside')) <
          ordered.findIndex((t) => t.includes('Second progress after steering')),
      );
      assert.ok((await page.locator('.process-segment .activity').count()) >= 1);
      assert.equal(await page.locator('.process-segment .activity[open]').count(), 0);
      await page.locator('.process-segment .activity > summary').first().click();
      await page
        .locator('.process-segment .activity-full details')
        .first()
        .waitFor({ state: 'visible' });
      await page.locator('.process-segment .activity-full details > summary').first().click();
      if (process.env.AMADEUS_WORKBENCH_SCREENSHOT)
        await page.screenshot({ path: process.env.AMADEUS_WORKBENCH_SCREENSHOT });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const box = await page.locator('.conversation-scroll').boundingBox();
      assert.ok(box && box.x + box.width <= 1441);
      await page.locator('.process-segment .activity > summary').first().click();
      assert.equal(await page.locator('.process-segment .message.user').count(), 0);
      await page.locator('.completed-process .process-toggle').first().click();
      await assertCollapsedUsers();
      assert.equal(await page.locator('.activity').count(), 0);
      assert.equal(await page.locator('.input-card').count(), 0);
      await page.getByRole('button', { name: '打开 / Open · report.md', exact: true }).click();
      await page.getByRole('heading', { name: 'Report preview', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => (window as any).pwned), undefined);
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      assert.ok(
        (await page.locator('.workbench-body pre').textContent())?.includes('# Report preview'),
      );
      await page
        .getByRole('button', { name: '打开 / Open · interactive.HTML', exact: true })
        .click();
      const htmlFrame = page.frameLocator('.workbench iframe');
      await htmlFrame.getByRole('heading', { name: 'Rendered HTML' }).waitFor();
      assert.equal(
        await htmlFrame.locator('h1').evaluate((el) => getComputedStyle(el).color),
        'rgb(12, 34, 56)',
      );
      assert.equal(
        await page.locator('.workbench iframe').getAttribute('sandbox'),
        'allow-scripts',
      );
      await htmlFrame.getByRole('button', { name: 'Try interaction' }).click();
      await htmlFrame.getByRole('heading', { name: 'Clicked' }).waitFor();
      assert.equal(await page.evaluate(() => (window as any).pwned), undefined);
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      assert.match(await page.locator('.workbench-body pre').innerText(), /<!doctype html>/);
      await page
        .locator('.workbench')
        .getByRole('button', { name: 'Preview', exact: true })
        .click();
      await htmlFrame.getByRole('heading', { name: 'Rendered HTML' }).waitFor();
      await page.locator('.workbench').getByRole('button', { name: 'Edit', exact: true }).click();
      await page
        .getByRole('textbox', { name: 'Edit file content' })
        .fill('<h1>User revised page</h1>');
      page.once('dialog', (dialog) => dialog.dismiss());
      await page.getByRole('button', { name: 'Close panel', exact: true }).click();
      assert.equal(
        await page.getByRole('textbox', { name: 'Edit file content' }).inputValue(),
        '<h1>User revised page</h1>',
      );
      for (const target of [
        page.locator('.sidebar-tools').getByRole('button', { name: 'Settings', exact: true }),
        page.locator('[data-conversation-id="workbench-other"] .chat-select'),
      ]) {
        page.once('dialog', (dialog) => dialog.dismiss());
        await target.click();
        assert.equal(
          await page.getByRole('textbox', { name: 'Edit file content' }).inputValue(),
          '<h1>User revised page</h1>',
        );
      }
      await page.getByRole('button', { name: 'Save new version' }).click();
      await htmlFrame.getByRole('heading', { name: 'User revised page' }).waitFor();
      const revisions = created.store.list<any>('attachment-revision');
      assert.equal(revisions.length, 1);
      const original = created.store.get<any>('attachment', revisions[0].parentId);
      const originalText = await app.inject({
        method: 'GET',
        url: '/api/attachments/' + original.id + '?view=text',
        headers: {
          cookie: (await page.context().cookies()).map((c) => c.name + '=' + c.value).join('; '),
        },
      });
      assert.match(originalText.json().text, /Rendered HTML/);
      await page.getByRole('button', { name: '打开 / Open · large.htm', exact: true }).click();
      await page.locator('.workbench-body pre').waitFor();
      assert.equal(await page.locator('.workbench iframe').count(), 0);
      assert.match(
        await page.locator('.workbench-body').innerText(),
        /Truncated HTML is not executed/,
      );
      await page.getByRole('button', { name: '打开 / Open · formula.tex', exact: true }).click();
      await page.locator('.workbench .katex').waitFor();
      await page.locator('.workbench').getByRole('button', { name: 'Source', exact: true }).click();
      assert.equal(await page.locator('.workbench pre').innerText(), 'E=mc^2');
      await page.getByRole('button', { name: '打开 / Open · drawing.svg', exact: true }).click();
      await page.frameLocator('.workbench iframe').locator('svg circle').waitFor();
      assert.equal(await page.locator('.workbench iframe').getAttribute('sandbox'), '');
      for (const [ext, expected] of [
        ['docx', 'Document preview fixture'],
        ['pptx', 'Slide preview fixture'],
        ['xlsx', 'Sheet preview fixture'],
      ]) {
        const card = page.getByRole('button', {
          name: '打开 / Open · preview.' + ext,
          exact: true,
        });
        await card.click({ button: 'right' });
        const menu = page.getByRole('group', { name: '附件文件菜单' });
        await menu.getByText('预览 / Preview', { exact: true }).click();
        await page.locator('.workbench').getByText(expected, { exact: true }).waitFor();
      }
      await page.getByRole('combobox', { name: 'Document section' }).selectOption('1');
      await page.locator('.workbench').getByText('12345', { exact: true }).waitFor();
      await page.getByRole('button', { name: '打开 / Open · preview.pdf', exact: true }).click();
      await page.waitForFunction(() => {
        const c = document.querySelector('.workbench canvas') as HTMLCanvasElement;
        return c && c.width > 300 && c.getContext('2d')!.getImageData(0, 0, 1, 1).data[3] > 0;
      });
      await page.locator('.workbench').getByRole('button', { name: 'Next', exact: true }).click();
      await page.locator('.workbench').getByText('2 / 2', { exact: true }).waitFor();
      const divider = page.getByRole('separator', { name: 'Resize workbench' });
      const start = (await page.locator('.workbench').boundingBox())!;
      await divider.focus();
      await divider.press('ArrowLeft');
      assert.ok((await page.locator('.workbench').boundingBox())!.width > start.width);
      await page.getByRole('button', { name: 'Operations', exact: true }).click();
      await page.getByAltText('Captured tool frame').waitFor();
      await page.waitForFunction(
        () => (document.querySelector('.workbench-image') as HTMLImageElement)?.naturalWidth > 0,
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: 'Close panel', exact: true }).click();
      assert.equal(await page.locator('.workbench').count(), 0);
      const open = page.getByRole('button', { name: 'Open sidebar' });
      await open.click();
      await page.keyboard.press('Escape');
      await open.waitFor();
      await open.click();
      await page.locator('[data-conversation-id="workbench-other"] .chat-select').click();
      await page.locator('.welcome').waitFor();
      assert.equal(await page.locator('.sidebar').count(), 0);
      await open.click();
      await page
        .locator('.sidebar-tools')
        .getByRole('button', { name: 'Settings', exact: true })
        .click();
      await page.getByRole('button', { name: 'Assistant name', exact: true }).click();
      const assistantName = page.locator('#settings-general input');
      await assistantName.fill('Unsaved test name');
      await page.getByText('Unsaved changes', { exact: true }).waitFor();
      await open.click();
      const firstChat = page.locator('[data-conversation-id="workbench"] .chat-select');
      page.once('dialog', (dialog) => dialog.dismiss());
      await firstChat.click();
      assert.equal(await assistantName.inputValue(), 'Unsaved test name');
      page.once('dialog', (dialog) => dialog.accept());
      await firstChat.click();
      await page.getByText('Final report ready', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      console.log(
        'PASS workbench collapse/expand, Markdown/source, safe HTML, capture view, mobile close; synthetic screenshot only.',
      );
    } finally {
      if (browser) await browser.close();
      if (app) await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
