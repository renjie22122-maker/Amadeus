import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleServer } from './bundle-server.mjs';

test('desktop server retains worker paths and shared code after relocation', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'Amadeus build '));
  t.after(() => rm(project, { recursive: true, force: true, maxRetries: 4 }));
  const source = join(project, 'source');
  const output = join(project, '应用 目录', 'build');
  const services = join(source, 'server', 'services');
  await mkdir(services, { recursive: true });
  await mkdir(output, { recursive: true });
  await writeFile(join(project, 'package.json'), '{"type":"module"}');
  await writeFile(join(services, 'data.cjs'), 'module.exports = 42;');
  await writeFile(join(services, 'data.js.map'), 'map');
  await writeFile(
    join(services, 'reader.js'),
    `
    import {readFileSync} from 'node:fs';
    export const data = readFileSync(new URL('./data.cjs', import.meta.url), 'utf8');
  `,
  );
  for (const file of ['main', 'interactive-mcp'])
    await writeFile(
      join(source, 'server', file + '.js'),
      "export {data} from './services/reader.js';",
    );
  for (const file of ['office-worker', 'document-worker', 'desktop-native', 'terminal-worker'])
    await writeFile(join(services, file + '.js'), "export {data} from './reader.js';");
  await bundleServer(source, output);
  await rm(source, { recursive: true });
  for (const file of [
    'main',
    'interactive-mcp',
    'services/office-worker',
    'services/terminal-worker',
    'services/document-worker',
    'services/desktop-native',
  ]) {
    const module = await import(pathToFileURL(join(output, 'server', file + '.js')).href);
    assert.equal(module.data, 'module.exports = 42;');
  }
  for (const file of ['reader.js', 'data.js.map'])
    await assert.rejects(access(join(output, 'server', 'services', file)), { code: 'ENOENT' });
  await assert.rejects(bundleServer(source, output), /empty server staging/);
});
