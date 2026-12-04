import { once } from 'node:events';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

if (!isMainThread && workerData?.hookDbLock) {
  const db = new DatabaseSync(workerData.filename);
  db.exec('BEGIN EXCLUSIVE');
  parentPort.postMessage('locked');
  setTimeout(() => db.close(), workerData.durationMs);
}

export async function withExclusiveLock(filename, durationMs, callback) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { hookDbLock: true, filename, durationMs } });
  try {
    await once(worker, 'message');
    return await callback();
  } finally {
    await worker.terminate();
  }
}
