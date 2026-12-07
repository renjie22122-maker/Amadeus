import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import {
  commandReceipts,
  inspectComfyOutput,
  registerOutputs,
  pendingOutputs,
} from '../server/services/external-output-watch.js';
import { Store } from '../server/storage/store.js';
const id = '59d4dd53-a395-4ec1-a81d-c196902db02d';
const task = { id: 'watch', conversationId: 'c' };
function fixture(
  body: Buffer,
  filename = 'frame.png',
  status = { completed: true, status_str: 'success' },
) {
  const paths: string[] = [];
  const request: typeof fetch = async (url, options) => {
    paths.push(String(url));
    assert.equal(options?.method || 'GET', 'GET');
    return String(url).includes('/history/')
      ? Response.json({
          [id]: {
            status,
            outputs: { '1': { files: [{ type: 'output', filename, subfolder: 'batch' }] } },
          },
        })
      : new Response(new Uint8Array(body));
  };
  return { request, paths };
}
test('queue acceptance cannot wake; readable output can; corrupt output cannot', async () => {
  assert.equal(await inspectComfyOutput(id, async () => Response.json({})), null);
  const queued = fixture(Buffer.alloc(0), 'frame.png', { completed: false, status_str: 'running' });
  assert.equal(await inspectComfyOutput(id, queued.request), null);
  assert.equal(queued.paths.length, 1);
  const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  assert.deepEqual(await inspectComfyOutput(id, fixture(png).request), ['batch/frame.png']);
  await assert.rejects(inspectComfyOutput(id, fixture(Buffer.from('not png')).request));
  await assert.rejects(inspectComfyOutput(id, fixture(png, '../escape.png').request));
});
test('video verification requires a decodable frame', async (t) => {
  let clip: Buffer;
  try {
    clip = execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=s=16x16',
      '-frames:v',
      '2',
      '-c:v',
      'mpeg4',
      '-f',
      'mp4',
      '-movflags',
      'frag_keyframe+empty_moov',
      'pipe:1',
    ]);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      t.skip('ffmpeg not installed');
      return;
    }
    throw error;
  }
  assert.deepEqual(await inspectComfyOutput(id, fixture(clip, 'clip.mp4').request), [
    'batch/clip.mp4',
  ]);
  await assert.rejects(inspectComfyOutput(id, fixture(clip.subarray(0, 20), 'clip.mp4').request));
});
test('duplicate stdout and reports reuse the durable receipt after consumption', () => {
  const store = new Store(':memory:');
  try {
    assert.deepEqual(commandReceipts('a prompt_id ' + id + '\nother prompt_id ' + id), [id]);
    registerOutputs(store, task, [id, id]);
    const [watch] = pendingOutputs(store, task);
    store.put('output-watch', { ...watch, state: 'consumed' });
    registerOutputs(store, task, [id]);
    assert.equal(pendingOutputs(store, task).length, 0);
  } finally {
    store.close();
  }
});

test('portable adapter consumes only manifest-owned local paths and requires matching receipt', async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const paths: string[] = [];
  const result = await inspectComfyOutput(
    id,
    async (url) => {
      paths.push(String(url));
      return String(url).endsWith('/0')
        ? new Response(new Uint8Array(png))
        : Response.json({
            id,
            status: 'completed',
            artifacts: [{ name: 'preview.png', url: 'https://example.invalid/ignored' }],
          });
    },
    8177,
  );
  assert.deepEqual(result, ['preview.png']);
  assert.deepEqual(paths, [
    'http://127.0.0.1:8177/jobs/' + id,
    'http://127.0.0.1:8177/jobs/' + id + '/artifacts/0',
  ]);
  await assert.rejects(
    inspectComfyOutput(id, async () => Response.json({ id: 'other', status: 'completed' }), 8177),
    /mismatch/,
  );
  assert.deepEqual(commandReceipts('output_job_id ' + id, true), [id]);
});
