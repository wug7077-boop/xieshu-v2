import { createHash } from 'node:crypto';

export const repositoryKey = repository => repository.toLowerCase();

export function ownerIsDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission errors and unknown failures do not prove the owner has exited.
    return error.code === 'ESRCH';
  }
}

export const schemaInventory = ddl => Array.from(ddl
  .matchAll(/CREATE (?:UNIQUE )?(TABLE|INDEX|TRIGGER) IF NOT EXISTS (\w+)/g),
  ([, type, name]) => type.toLowerCase() + ':' + name);

// Nested writes can roll back independently if a caller handles their error.
export function atomicWrite(db, action) {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT registry_write' : 'BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec(nested ? 'RELEASE registry_write' : 'COMMIT');
    return result;
  } catch (error) {
    if (nested) db.exec('ROLLBACK TO registry_write; RELEASE registry_write');
    else if (db.isTransaction) db.exec('ROLLBACK');
    // SQLite implements RESTRICT via a trigger. Expose the same FK error as child writes.
    if (error.errcode === 1811 && error.message === 'FOREIGN KEY constraint failed') {
      throw Object.assign(new Error(error.message, {cause: error}), {
        code: error.code, errcode: 787, errstr: error.errstr,
      });
    }
    throw error;
  }
}

export function payloadDigest(payload, expectedVersion) {
  // Sort object keys recursively while retaining JSON optional-field and array semantics.
  const canonical = JSON.stringify(payload, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  const hash = createHash('sha256');
  // Domain-separate the optional precondition from every possible JSON payload.
  if (expectedVersion !== undefined) hash.update('version:' + JSON.stringify(expectedVersion) + '\0');
  return hash.update(canonical).digest('hex');
}

export function readSnapshot(db, read) {
  const nested = db.isTransaction;
  if (!nested) db.exec('BEGIN');
  try {
    const result = read();
    if (typeof result?.then === 'function') throw new TypeError('登记库快照必须同步读取');
    return result;
  } finally {
    if (!nested) db.exec('ROLLBACK'); // A read transaction has nothing to commit.
  }
}

// Capture both the resume boundary and state on one deferred SQLite read snapshot.
