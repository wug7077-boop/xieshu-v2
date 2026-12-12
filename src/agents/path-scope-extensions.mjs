import { lstatSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canExtendScope, validateScopeExtension } from '../domain/path-policy.mjs';

export const scopeExtensionLedger = common => path.join(common, 'xieshu-v2', 'scope-extensions.sqlite');

export class ScopeExtensionLedgerUnreadable extends Error {
  constructor(cause) {
    super('扩窗台账不可读', {cause});
  }
}

function statIfPresent(filename) {
  try { return lstatSync(filename); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/** Reject links in the two ledger path components under the trusted Git common directory. */
export function inspectScopeExtensionLedger(common) {
  const filename = scopeExtensionLedger(common);
  const parent = statIfPresent(path.dirname(filename));
  const file = statIfPresent(filename);
  if (parent && !parent.isDirectory() || file && (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077))) {
    throw new Error('扩窗台账须位于 Git 公共目录的常规目录内，且为 0600 普通文件');
  }
  return {filename, exists: Boolean(file)};
}

export function hasScopeExtensionTable(db) {
  const schema = db.prepare('SELECT name, type FROM sqlite_schema').all();
  if (!schema.length) return false;
  if (!schema.some(({name, type}) => name === 'scope_extensions' && type === 'table')) {
    throw new Error('扩窗台账缺少扩窗表');
  }
  return true;
}

/** Readers share one table and never create or modify it. */
export function readScopeExtensions(common, repository, policy) {
  if (policy && !canExtendScope(policy)) return [];
  try {
    const {filename, exists} = inspectScopeExtensionLedger(common);
    if (!exists) return [];
    const db = new DatabaseSync(filename, {readOnly: true, timeout: 5_000});
    try {
      // An interrupted first append leaves an empty database. Observe schema and grants in one snapshot.
      db.exec('BEGIN');
      if (!hasScopeExtensionTable(db)) return [];
      const select = `SELECT repository, task_id AS taskId, version, path, policy_digest AS policyDigest,
        authorized_at AS authorizedAt, authorized_by AS authorizedBy FROM scope_extensions WHERE repository=?`;
      const records = policy
        ? db.prepare(select + ' AND task_id=? AND version=? AND policy_digest=? ORDER BY rowid')
          .all(repository, policy.taskId, policy.version, policy.digest)
        : db.prepare(select + ' ORDER BY rowid').all(repository);
      if (policy) for (const record of records) validateScopeExtension(policy, record);
      return records;
    } finally { db.close(); }
  } catch (error) { throw new ScopeExtensionLedgerUnreadable(error); }
}
