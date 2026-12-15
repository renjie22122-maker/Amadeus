import { promptId, readBounded } from './external-output-watch.js';

export type Observation = 'running' | 'queued' | 'missing' | 'unavailable' | 'failed' | 'finished';

// Status only. No prompt, command output, filename or server-provided URL is
// passed to the model. A finished history row still needs local file verification.
export async function observeQueue(
  id: string,
  signal: AbortSignal,
  request = fetch,
): Promise<Observation> {
  if (!promptId.test(id)) throw Error('Invalid receipt.');
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  async function get(path: string) {
    const chunks: Buffer[] = [];
    await readBounded(
      await request('http://127.0.0.1:8188' + path, {
        method: 'GET',
        redirect: 'error',
        signal: bounded,
      }),
      4 * 1024 * 1024,
      async (bytes) => {
        chunks.push(Buffer.from(bytes));
      },
    );
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  try {
    const history = await get('/history/' + id);
    if (!history || typeof history !== 'object' || Array.isArray(history)) return 'unavailable';
    const entry = history[id];
    if (entry?.prompt && entry.prompt[1] !== id) return 'unavailable';
    const status = entry?.status;
    if (
      status?.status_str === 'error' ||
      status?.messages?.some((m: unknown[]) =>
        ['execution_interrupted', 'execution_error'].includes(String(m?.[0])),
      )
    )
      return 'failed';
    if (status?.completed === true && status.status_str === 'success') return 'finished';
    const queue = await get('/queue');
    const contains = (rows: unknown[]) => rows.some((row) => Array.isArray(row) && row[1] === id);
    if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue.queue_pending))
      return 'unavailable';
    if (contains(queue.queue_running)) return 'running';
    if (contains(queue.queue_pending)) return 'queued';
    return 'missing';
  } catch {
    signal.throwIfAborted();
    return 'unavailable';
  }
}
