import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { Store } from '../storage/store.js';
import { pendingReceipt, watchWindowMs } from '../foundation/job-receipt.js';

export const promptId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
export function commandReceipts(stdout: string, portable = false) {
  const handoff = portable ? undefined : pendingReceipt(stdout);
  return [
    ...new Set(
      Array.from(
        stdout.matchAll(
          new RegExp(
            '(?:^|\\s)' +
              (portable ? 'output_job_id' : 'prompt_id') +
              '\\s+(' +
              uuid +
              ')(?=\\s|$)',
            'gi',
          ),
        ),
        (m) => m[1],
      ).concat(handoff ? [handoff] : []),
    ),
  ];
}
type Owner = { id: string; conversationId: string; externalQueuePort?: number | null };
type Watch = {
  id: string;
  scheduleId: string;
  conversationId: string;
  prompt: string;
  port?: number | null;
  state: 'pending' | 'ready' | 'failed' | 'consumed';
  tries: number;
  next: number;
  files?: string[];
  error?: string;
  firstMiss?: number;
};
export function registerOutputs(store: Store, task: Owner, ids: string[]) {
  if (ids.length > 128 || ids.some((id) => !promptId.test(id)))
    throw Error('Invalid external queue receipt.');
  store.transaction(() => {
    for (const prompt of new Set(ids)) {
      const id =
        task.id + ':' + (task.externalQueuePort ? task.externalQueuePort + ':' : '') + prompt;
      if (!store.maybe('output-watch', id))
        store.put<Watch>('output-watch', {
          id,
          scheduleId: task.id,
          conversationId: task.conversationId,
          port: task.externalQueuePort,
          prompt,
          state: 'pending',
          tries: 0,
          next: 0,
        });
    }
  });
}
export function registerCommandOutputs(store: Store, task: Owner, runId: string) {
  const rows = store.db
    .prepare(
      "SELECT json_extract(data,'$.stdout') AS stdout FROM records WHERE kind='command-job' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=? AND json_extract(data,'$.runId')=?",
    )
    .all(task.conversationId, runId);
  const receipts = new Set(
    rows.flatMap((row) => commandReceipts(String(row.stdout || ''), !!task.externalQueuePort)),
  );
  if (receipts.size) registerOutputs(store, task, [...receipts]);
  return receipts;
}
export function pendingOutputs(store: Store, task: Owner): Watch[] {
  return (
    store.db
      .prepare(
        "SELECT data FROM records WHERE kind='output-watch' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.conversationId') END=? AND json_extract(data,'$.scheduleId')=? AND json_extract(data,'$.state')!='consumed'",
      )
      .all(task.conversationId, task.id) as { data: string }[]
  ).map((row) => JSON.parse(row.data));
}
const validMediaName = (name: string) =>
  /\.(png|jpe?g|gif|webp|avif|bmp|mp4|mov|m4v|mkv|webm|avi)$/i.test(name);
const origin = 'http://127.0.0.1:8188';
export async function readBounded(
  response: Response,
  max: number,
  write: (chunk: Uint8Array) => Promise<void>,
) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error('Output endpoint HTTP ' + response.status);
  }
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > max) throw Error('Output exceeds verification byte limit.');
    await write(chunk);
  }
  if (
    !size ||
    (response.headers.has('content-length') &&
      !response.headers.has('content-encoding') &&
      size !== Number(response.headers.get('content-length')))
  )
    throw Error('Incomplete output response.');
}
// GET-only fixed loopback adapter. Never follows a provider-supplied URL or filesystem path.
export async function inspectComfyOutput(
  id: string,
  request: typeof fetch = fetch,
  port?: number | null,
): Promise<string[] | null> {
  if (!promptId.test(id)) throw Error('Invalid queue receipt.');
  if (port != null && (!Number.isInteger(port) || port < 1 || port > 65535))
    throw Error('Invalid local queue port');
  const get = (path: string) =>
    request((port ? 'http://127.0.0.1:' + port : origin) + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
    });
  const chunks: Buffer[] = [];
  await readBounded(
    await get(port ? '/jobs/' + id : '/history/' + id),
    4 * 1024 * 1024,
    async (bytes) => {
      chunks.push(Buffer.from(bytes));
    },
  );
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  const outputs = new Map<string, string>();
  if (port) {
    if (payload.id !== id) throw new TerminalOutputError('Queue receipt mismatch.');
    if (['failed', 'cancelled', 'unknown'].includes(payload.status))
      throw new TerminalOutputError('External queue reports ' + payload.status);
    if (['queued', 'running'].includes(payload.status)) return null;
    if (payload.status !== 'completed' || !Array.isArray(payload.artifacts))
      throw new TerminalOutputError('Invalid external completion manifest.');
    for (const [index, item] of payload.artifacts.entries()) {
      if (
        typeof item.name !== 'string' ||
        item.name.length > 255 ||
        /[\\/:\x00-\x1f]/.test(item.name) ||
        !validMediaName(item.name) ||
        outputs.has(item.name)
      )
        throw new TerminalOutputError('Invalid or duplicate output filename.');
      outputs.set(item.name, '/jobs/' + id + '/artifacts/' + index);
    }
  } else {
    const history = payload[id];
    if (!history) return null;
    if (
      history.status?.status_str === 'error' ||
      history.status?.messages?.some((m: any) =>
        ['execution_error', 'execution_interrupted'].includes(m?.[0]),
      )
    )
      throw new TerminalOutputError('Queue reports unsuccessful generation.');
    if (history.status?.completed !== true || history.status?.status_str !== 'success') return null;

    for (const node of Object.values(history.outputs || {}))
      for (const entries of Object.values(node || {})) {
        if (!Array.isArray(entries)) continue;
        for (const file of entries) {
          if (file?.type !== 'output' || typeof file.filename !== 'string') continue;
          const sub = String(file.subfolder || '').replaceAll('\\', '/');
          if (
            /[/\\:\x00-\x1f]/.test(file.filename) ||
            file.filename === '..' ||
            sub.split('/').some((part) => part === '..' || /[:\x00-\x1f]/.test(part)) ||
            sub.startsWith('/')
          )
            throw new TerminalOutputError('Invalid output reference.');
          const key = (sub ? sub + '/' : '') + file.filename;
          if (!validMediaName(key)) continue;
          outputs.set(
            key,
            '/view?' +
              new URLSearchParams({ filename: file.filename, subfolder: sub, type: 'output' }),
          );
        }
      }
  }
  if (!outputs.size || outputs.size > 128)
    throw new TerminalOutputError('Successful history contains no final image or video.');
  for (const [name, params] of outputs) {
    const dir = await mkdtemp(join(tmpdir(), 'amadeus-output-'));
    try {
      const path = join(dir, 'artifact');
      const handle = await open(path, 'wx');
      try {
        await readBounded(await get(params), 1024 ** 3, async (bytes) => {
          await handle.writeFile(bytes);
        });
      } finally {
        await handle.close();
      }
      if (/\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(name)) {
        const format = /\.(mp4|mov|m4v)$/i.test(name)
          ? 'mov'
          : /\.avi$/i.test(name)
            ? 'avi'
            : 'matroska';
        const { stdout } = await promisify(execFile)(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-xerror',
            '-nostdin',
            '-threads',
            '1',
            '-protocol_whitelist',
            'file',
            '-f',
            format,
            '-i',
            path,
            '-map',
            '0:v:0',
            '-frames:v',
            '1',
            '-vf',
            'scale=1:1',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            'pipe:1',
          ],
          { encoding: 'buffer', timeout: 30000, maxBuffer: 65536, windowsHide: true },
        );
        if (stdout.length !== 3) throw Error('Video has no decodable frame.');
      } else {
        await sharp(path, { failOn: 'error', limitInputPixels: 100000000 })
          .resize(1, 1)
          .raw()
          .toBuffer();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return [...outputs.keys()];
}
class TerminalOutputError extends Error {}
export class OutputMonitor {
  private busy = false;
  private closed = false;
  close() {
    this.closed = true;
  }
  constructor(
    private store: Store,
    private inspect = inspectComfyOutput,
  ) {}
  poll(watches: Watch[], now: number) {
    const watch = watches.find((w) => w.state === 'pending' && w.next <= now);
    if (!watch || this.busy || this.closed) return;
    this.busy = true;
    void this.inspect(watch.prompt, fetch, watch.port)
      .then((files) => {
        if (files) Object.assign(watch, { state: 'ready', files, error: undefined });
        else {
          watch.firstMiss ??= now;
          if (now - watch.firstMiss >= watchWindowMs)
            throw new TerminalOutputError(
              'Receipt still absent or incomplete after 72 hours. Inspect the existing queue job.',
            );
          watch.next = now + (now - watch.firstMiss > 3600000 ? 120000 : 15000);
          watch.tries = 0;
          delete watch.error;
        }
      })
      .catch((error) => {
        watch.error = String(error.message || error).slice(0, 300);
        watch.tries++;
        watch.firstMiss ??= now;
        if (error instanceof TerminalOutputError || now - watch.firstMiss >= watchWindowMs)
          watch.state = 'failed';
        else watch.next = now + Math.min(300000, 10000 * 2 ** Math.min(5, watch.tries - 1));
      })
      .finally(() => {
        this.busy = false;
        if (!this.closed && this.store.maybe<Watch>('output-watch', watch.id)?.state === 'pending')
          this.store.put('output-watch', watch);
      });
  }
}
