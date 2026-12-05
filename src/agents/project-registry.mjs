import { statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { command } from './native-orca.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function projectStorePath({required = true} = {}) {
  if (process.env.XIESHU_PROJECT_STATE) {
    if (!path.isAbsolute(process.env.XIESHU_PROJECT_STATE)) throw new Error('XIESHU_PROJECT_STATE 需为可信控制端的绝对路径');
    return process.env.XIESHU_PROJECT_STATE;
  }
  try {
    const git = await command('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], root);
    return path.join(git.trim(), 'xieshu-v2', 'projects', 'registry.sqlite');
  } catch (error) {
    if (required) throw error;
    return null;
  }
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
