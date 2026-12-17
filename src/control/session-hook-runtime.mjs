import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';

export function linkedSessionHookLocation(cwd) {
  const [gitDir, common, top, ref] = execFileSync('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute',
    '--git-dir', '--git-common-dir', '--show-toplevel', '--symbolic-full-name', 'HEAD',
  ], { cwd, encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd().split('\n');
  const privateDir = realpathSync.native(gitDir);
  const commonDir = realpathSync.native(common);
  if (path.dirname(privateDir) !== path.join(commonDir, 'worktrees') ||
      ref?.startsWith('refs/heads/xieshu/clarification/')) return null;
  return { gitDir: privateDir, commonDir, top };
}
