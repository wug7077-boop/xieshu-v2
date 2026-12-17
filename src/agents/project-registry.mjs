import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { registryPath } from './registry-location.mjs';

export async function projectStorePath() {
  return registryPath();
}

// Enforce the registry role even if another caller omits (or changes) its role label.
export function assertWorkspaceWritable(filename, workspaceIdentity, gitDir) {
  if (!filename || !statSync(filename, {throwIfNoEntry: false})) return;
  const registry = new DatabaseSync(filename, {readOnly: true, timeout: 5000});
  try {
    if (!registry.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resource_bindings'").get()) return;
    if (registry.prepare(`SELECT 1 FROM resource_bindings WHERE resource_kind='readonly-workspace' AND state='active'
      AND (resource_key=? OR json_extract(data,'$.gitDir')=?) LIMIT 1`).get(workspaceIdentity, gitDir)) {
      throw Object.assign(new Error('只读验收工作树不能获取 writer claim'), {status: 422, code: 'guard-floor-violation'});
    }
  } finally { registry.close(); }
}
