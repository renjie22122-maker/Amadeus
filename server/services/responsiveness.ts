import { Worker } from 'node:worker_threads';
import type { Store } from '../storage/store.js';

/** Keep SQLite's potentially slow WAL copy off the HTTP/model/scheduler thread.
 * Never relax synchronous mode, force readers to release locks, or fake readiness. */
export function serviceResponsiveness(store: Store, background: boolean) {
  const threshold = Number(
    store.db.prepare('PRAGMA wal_autocheckpoint').get()?.wal_autocheckpoint ?? 1000,
  );
  let closed = false,
    pending = false,
    last = performance.now(),
    lastCheckpoint = 0;
  let mode: 'automatic' | 'background' | 'fallback' = 'automatic';
  let worker: Worker | undefined;
  let checkpoint:
    { elapsedMs: number; pages: number; flushed: number; busy: number; at: number } | undefined;
  let failures = 0,
    peakDelayMs = 0,
    lastStallAt = 0,
    lastDelayMs = 0;
  const fallback = () => {
    if (closed || mode === 'fallback') return;
    mode = 'fallback';
    failures++;
    try {
      store.db.exec('PRAGMA wal_autocheckpoint=' + threshold);
    } catch {
      /* store closed */
    }
    worker?.postMessage('close');
  };
  const tick = () => {
    const now = performance.now();
    lastDelayMs = Math.round(Math.max(0, now - last - 500));
    last = now;
    if (lastDelayMs >= 500) lastStallAt = Date.now();
    peakDelayMs = Math.max(peakDelayMs, lastDelayMs);
    if (mode !== 'background' || closed) return;
    if (pending) {
      if (now - lastCheckpoint > 60000) fallback();
      return;
    }
    if (now - lastCheckpoint < 5000) return;
    pending = true;
    lastCheckpoint = now;
    worker?.postMessage('checkpoint');
  };
  const timer = setInterval(tick, 500);
  timer.unref();
  if (background && store.path !== ':memory:' && store.path) {
    try {
      worker = new Worker(new URL('./wal-worker.cjs', import.meta.url), {
        workerData: { path: store.path },
        execArgv: [],
      });
      worker.on('error', fallback);
      worker.on('exit', fallback);
      worker.on('message', (m) => {
        if (closed || mode === 'fallback') return;
        if (m.kind === 'ready') {
          try {
            store.db.exec('PRAGMA wal_autocheckpoint=0');
            mode = 'background';
          } catch {
            fallback();
          }
        } else if (m.kind === 'result') {
          pending = false;
          checkpoint = {
            elapsedMs: m.elapsedMs,
            pages: m.pages,
            flushed: m.flushed,
            busy: m.busy,
            at: Date.now(),
          };
        } else fallback();
      });
      worker.unref();
    } catch {
      fallback();
    }
  }
  return {
    status: () => ({ mode, lastDelayMs, peakDelayMs, lastStallAt, checkpoint, failures }),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (mode === 'background') store.db.exec('PRAGMA wal_autocheckpoint=' + threshold);
      if (!worker || worker.threadId === -1) return;
      const w = worker;
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => void w.terminate().finally(resolve), 5000);
        w.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
        w.postMessage('close');
      });
    },
  };
}
