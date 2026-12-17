import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function userRegistryPath(home = homedir()) {
  return path.join(home, '.local/state/xieshu/projects/registry.sqlite');
}

// Never silently create a second registry during an upgrade. A directory
// symlink left for older releases may refer to the same database.
export function selectRegistryPath(home, commonDir) {
  const target = userRegistryPath(home);
  if (!commonDir) return target;
  const legacy = path.join(commonDir, 'xieshu-v2/projects/registry.sqlite');
  const old = statSync(legacy, {throwIfNoEntry: false});
  if (!old) return target;
  const current = statSync(target, {throwIfNoEntry: false});
  if (!current) return legacy;
  if (realpathSync(legacy) !== realpathSync(target)) {
    throw new Error('用户目录与旧控制树存在不同登记库，请明确指定 XIESHU_PROJECT_STATE');
  }
  return target;
}
