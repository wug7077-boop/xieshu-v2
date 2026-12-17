import { homedir } from 'node:os';
import path from 'node:path';

export function userRegistryPath(home = homedir()) {
  return path.join(home, '.local/state/xieshu/projects/registry.sqlite');
}

// Every entry point uses the same trusted user location, even outside Git.
export function registryPath(filename, env = process.env) {
  const override = filename || env.XIESHU_PROJECT_STATE;
  if (!override) return userRegistryPath(env.HOME || homedir());
  if (!path.isAbsolute(override)) throw new Error('XIESHU_PROJECT_STATE 需为可信控制端的绝对路径');
  return override;
}
