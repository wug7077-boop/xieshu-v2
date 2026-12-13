import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const repoConfigFiles = {
  claude: '.claude/settings.json',
  antigravity: '.agents/hooks.json',
};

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

/**
 * 廉价预检仓库中是否可能存在仓级 Hook 配置。
 * 只有在磁盘上确实存在对应仓级配置文件/目录时，运行时 Hook 才按需加载
 * session-hook-config.mjs（及其传递依赖 codex-hook-trust.mjs / smol-toml）。
 */
export function repoHookConfigMaybePresent(top, agent) {
  if (typeof top !== 'string' || !top) return false;
  try {
    if (agent === 'codex') {
      return Boolean(statSync(path.join(top, '.codex'), { throwIfNoEntry: false })?.isDirectory());
    }
    const relative = repoConfigFiles[agent];
    if (!relative) return false;
    return Boolean(lstatSync(path.join(top, relative), { throwIfNoEntry: false }));
  } catch {
    return false;
  }
}

export async function hasActiveRepoSessionHookRuntime(top, agent, definition, optionsOrFactory) {
  if (!repoHookConfigMaybePresent(top, agent)) return false;
  const { hasActiveRepoSessionHook, userHookCodexRegistry } = await import('./session-hook-config.mjs');
  const options = typeof optionsOrFactory === 'function' ? optionsOrFactory(userHookCodexRegistry) : optionsOrFactory;
  if (!options) return false;
  return hasActiveRepoSessionHook(top, agent, definition, options);
}
