import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const prefix = 'xieshu-precommit-';
const marker = 'xieshu-precommit-smoke-v2\n';
const checkId = 'staged-diff';
const rule = 'xieshu.stagedDiff';
const hook = `#!/bin/sh
state=$(git config --worktree --get ${rule}) || exit 1
case "$state" in
  enabled) exec git diff --cached --check --no-ext-diff --no-textconv -- ;;
  disabled) exit 0 ;;
esac
echo 'xieshu staged-diff: invalid rule state' >&2
exit 1
`;

async function git(cwd, args, { missing = false } = {}) {
  // Keep fixture commands away from ambient Git directories, templates and user config.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  try {
    const { stdout } = await exec('git', args, { cwd, env });
    return stdout.replace(/\n$/, '');
  } catch (error) {
    if (missing && error.code === 1 && !error.stderr) return undefined;
    throw new Error(`Git fixture: ${error.stderr?.trim() || error.message}`);
  }
}

async function ifPresent(read) {
  try { return await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function init() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), prefix));
  const main = path.join(root, 'main');
  const target = path.join(root, 'target');
  const sibling = path.join(root, 'sibling');
  try {
    await git(root, ['init', '--template=', '-b', 'main', main]);
    await git(main, ['config', '--local', 'extensions.worktreeConfig', 'true']);
    await git(main, ['config', '--local', 'user.name', 'Xieshu Smoke']);
    await git(main, ['config', '--local', 'user.email', 'smoke@example.invalid']);
    await git(main, ['commit', '--allow-empty', '-m', 'Fixture baseline']);
    await git(main, ['worktree', 'add', '-b', 'target', target]);
    await git(main, ['worktree', 'add', '-b', 'sibling', sibling]);
    await writeFile(path.join(root, '.xieshu-smoke'), marker, { flag: 'wx' });
    return { root, main, target, sibling };
  } catch (error) {
    await rm(root, { recursive: true });
    throw error;
  }
}

async function openFixture(root) {
  const temp = await realpath(tmpdir());
  if (path.dirname(root) !== temp || !path.basename(root).startsWith(prefix) ||
      await ifPresent(() => realpath(root)) !== root ||
      await ifPresent(() => readFile(path.join(root, '.xieshu-smoke'), 'utf8')) !== marker) {
    throw new Error('请使用 precommit-smoke init 返回的临时 fixture 路径');
  }
  const target = path.join(root, 'target');
  const common = path.join(root, 'main', '.git');
  const [gitDir, commonDir, top] = (await git(target, [
    'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel',
  ])).split('\n');
  const extension = await git(target, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], { missing: true });
  if (top !== target || commonDir !== common || path.dirname(gitDir) !== path.join(common, 'worktrees') ||
      await realpath(gitDir) !== gitDir || extension !== 'true') {
    throw new Error('fixture 的目标工作树或 worktreeConfig 已改变');
  }
  const directory = path.join(gitDir, 'xieshu-precommit');
  const file = path.join(directory, 'pre-commit');
  const info = await ifPresent(() => lstat(directory));
  if (info && !info.isDirectory()) throw new Error('门禁目录已被替换');
  return { target, gitDir, common, directory, file };
}

async function observe(fixture) {
  const { target, gitDir, common, directory, file } = fixture;
  const entries = await git(target, ['config', '--null', '--worktree', '--get-all', 'core.hooksPath'], { missing: true });
  const local = entries?.split('\0').slice(0, -1) ?? [];
  const paths = await git(target, ['config', '--null', '--get-all', 'core.hooksPath'], { missing: true });
  const configuredPaths = paths?.split('\0').slice(0, -1) ?? [];
  const configured = await git(target, ['config', '--show-scope', '--show-origin', '--get', 'core.hooksPath'], { missing: true });
  const setting = await git(target, ['config', '--worktree', '--get', rule], { missing: true });
  const hooksPath = await git(target, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  const info = await ifPresent(() => lstat(file));
  const owned = info?.isFile() && await readFile(file, 'utf8') === hook;
  let executable = false;
  if (owned) {
    try {
      await access(file, constants.X_OK);
      executable = true;
    } catch (error) {
      if (error.code !== 'EACCES') throw error;
    }
  }
  const intended = setting === undefined ? 'uninstalled'
    : ['enabled', 'disabled'].includes(setting) ? setting : 'invalid';
  const selected = hooksPath === directory;
  const installed = selected && owned && executable;
  const effective = intended === 'uninstalled' && !selected ? 'uninstalled'
    : installed && ['enabled', 'disabled'].includes(intended) ? intended : 'unavailable';

  const defaults = await ifPresent(() => readdir(path.join(common, 'hooks'))) ?? [];
  const existingHooks = defaults.filter(name => !name.endsWith('.sample')).sort();
  return {
    status: {
      worktree: target, check: checkId, intended, effective,
      configFile: path.join(gitDir, 'config.worktree'),
      hooksPath, hooksPathSetting: configured ?? null, existingHooks,
    },
    local, configuredPaths, setting, info, owned, executable,
  };
}

async function change(fixture, action) {
  const { directory, file, gitDir, target } = fixture;
  const lock = path.join(gitDir, 'xieshu-precommit.lock');
  try { await mkdir(lock); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('fixture 正在执行另一项门禁操作');
    throw error;
  }
  try {
    const current = await observe(fixture);
    if (action === 'enable') {
      const otherFiles = (await ifPresent(() => readdir(directory)))?.some(name => name !== 'pre-commit');
      const externalPath = current.configuredPaths.length &&
        (current.configuredPaths.length !== 1 || current.local[0] !== directory ||
          current.status.hooksPath !== directory);
      if (otherFiles || (current.info && !current.owned) || current.status.existingHooks.length || externalPath) {
        throw new Error('检测到已有 hook 或 core.hooksPath，无法接管');
      }
      if (!current.executable) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const staged = path.join(lock, 'pre-commit');
        await writeFile(staged, hook, { mode: 0o700, flag: 'wx' });
        await rename(staged, file);
      }
      await git(target, ['config', '--worktree', '--replace-all', rule, 'enabled']);
      if (!current.local.includes(directory)) {
        await git(target, ['config', '--worktree', 'core.hooksPath', directory]);
      }
    } else if (action === 'disable') {
      if (current.setting !== undefined) {
        await git(target, ['config', '--worktree', '--replace-all', rule, 'disabled']);
      }
    } else {
      if (current.local.includes(directory)) {
        await git(target, ['config', '--worktree', '--fixed-value', '--unset-all', 'core.hooksPath', directory]);
      }
      if (current.setting !== undefined) await git(target, ['config', '--worktree', '--unset-all', rule]);
      if (current.owned) await unlink(file);
      try { await rmdir(directory); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    }
    return (await observe(fixture)).status;
  } finally {
    await rm(lock, { recursive: true });
  }
}

export async function precommitSmoke(action, root) {
  if (action === 'init' && root === undefined) return init();
  if (!['status', 'enable', 'disable', 'uninstall'].includes(action) || !root) {
    throw new Error('用法: node bin/project.mjs precommit-smoke init | status|enable|disable|uninstall <fixture 绝对路径>');
  }
  const fixture = await openFixture(root);
  if (action === 'status') return (await observe(fixture)).status;
  return change(fixture, action);
}
