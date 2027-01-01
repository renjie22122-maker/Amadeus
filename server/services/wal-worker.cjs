const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.path);
db.exec('PRAGMA busy_timeout=0');
const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
parentPort.on('message', (command) => {
  if (command === 'close') {
    db.close();
    parentPort.close();
    return;
  }
  const start = performance.now();
  try {
    const row = checkpoint.get();
    parentPort.postMessage({
      kind: 'result',
      elapsedMs: Math.ceil(performance.now() - start),
      pages: row.log,
      flushed: row.checkpointed,
      busy: row.busy,
    });
  } catch {
    parentPort.postMessage({ kind: 'failed' });
  }
});
parentPort.postMessage({ kind: 'ready' });
