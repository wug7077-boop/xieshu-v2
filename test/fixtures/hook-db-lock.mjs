import assert from 'node:assert/strict';
import { once } from 'node:events';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

if (!isMainThread && workerData?.hookDbLock) {
  const db = new DatabaseSync(workerData.filename);
  db.exec('BEGIN EXCLUSIVE');
  parentPort.postMessage('locked');
  const releaseLater = () => setTimeout(() => db.close(), workerData.durationMs);
  if (workerData.waitForRead) parentPort.once('message', releaseLater);
  else releaseLater();
}

export async function withExclusiveLock(filename, durationMs, callback, {mock} = {}) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { hookDbLock: true, filename, durationMs, waitForRead: Boolean(mock) } });
  let intercept;
  try {
    await once(worker, 'message');
    if (!mock) return await callback();

    // Start the release timer only after the hook's own connection encounters SQLITE_BUSY.
    const prepare = DatabaseSync.prototype.prepare;
    let sawBusy = false;
    intercept = mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (this.location() === filename && !sawBusy) {
        const {timeout} = prepare.call(this, 'PRAGMA busy_timeout').get();
        this.exec('PRAGMA busy_timeout = 0');
        try {
          assert.throws(() => prepare.call(this, sql), {errcode: 5});
          sawBusy = true;
        } finally {
          this.exec('PRAGMA busy_timeout = ' + timeout);
          worker.postMessage('release-after-delay');
        }
      }
      return prepare.call(this, sql);
    });
    const result = await callback();
    assert.ok(sawBusy, 'hook must read the locked database');
    return result;
  } finally {
    intercept?.mock.restore();
    await worker.terminate();
  }
}
