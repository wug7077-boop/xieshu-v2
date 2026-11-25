import { access, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesPathPolicyBinding } from '../domain/path-policy.mjs';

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

const shellArg = value => "'" + value.replaceAll("'", "'\\''") + "'";
const checker = fileURLToPath(new URL('./check-staged-paths.mjs', import.meta.url));
const pathHook = hook.replace('enabled) exec', 'enabled) ' +
  [process.execPath, checker].map(shellArg).join(' ') + ' "${0%/*}/path-policy.json" || exit 1\n    exec');

const actions = new Set(['status', 'enable', 'disable', 'uninstall']);

async function ifPresent(read) {
  try { return await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function observe(fixture) {
  const { target, gitDir, common, directory, file, policyFile, policy, git } = fixture;
  const entries = await git(target, ['config', '--null', '--worktree', '--get-all', 'core.hooksPath'], { missing: true });
  const local = entries?.split('\0').slice(0, -1) ?? [];
  const paths = await git(target, ['config', '--null', '--get-all', 'core.hooksPath'], { missing: true });
  const configuredPaths = paths?.split('\0').slice(0, -1) ?? [];
  const configured = await git(target, ['config', '--show-scope', '--show-origin', '--get', 'core.hooksPath'], { missing: true });
  const setting = await git(target, ['config', '--worktree', '--get', rule], { missing: true });
  const hooksPath = await git(target, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  const info = await ifPresent(() => lstat(file));
  const content = info?.isFile() && await readFile(file, 'utf8');
  const owned = content === hook || content === pathHook;
  const policyInfo = await ifPresent(() => lstat(policyFile));
  const policyMatches = policy
    ? policyInfo?.isFile() && await readFile(policyFile, 'utf8') === JSON.stringify(policy)
    : !policyInfo;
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
    : installed && (intended === 'disabled' || (policyMatches && content === (policy ? pathHook : hook))) && ['enabled', 'disabled'].includes(intended) ? intended : 'unavailable';

  const defaults = await ifPresent(() => readdir(path.join(common, 'hooks'))) ?? [];
  const existingHooks = defaults.filter(name => !name.endsWith('.sample')).sort();
  const otherHooks = (await ifPresent(() => readdir(directory)))?.some(name => name !== 'pre-commit' && name !== 'path-policy.json');
  const foreignPath = configuredPaths.length > 0 &&
    (configuredPaths.length !== 1 || local[0] !== directory || !selected);
  const conflict = Boolean(existingHooks.length || otherHooks || (info && !owned) || (policyInfo && (!policyInfo.isFile() || !owned)) || foreignPath);
  return {
    status: {
      worktree: target, check: checkId, intended, effective,
      configFile: path.join(gitDir, 'config.worktree'),
      managedHookFile: file, managedPolicyFile: policyFile,
      hooksPath, hooksPathSetting: configured ?? null, existingHooks,
      canEnable: !conflict,
      ...(policy && {pathPolicy: {version: policy.version, taskId: policy.taskId}}),
      reason: conflict ? conflictReason : effective === 'unavailable' ? '门禁路径、规则或脚本与安装状态不一致' : null,
    },
    local, setting, owned, executable, content, policyInfo, policyMatches, conflict,
  };
}

async function change(fixture, action) {
  const { directory, file, policyFile, policy, gitDir, target, git } = fixture;
  const lock = path.join(gitDir, 'xieshu-precommit.lock');
  try { await mkdir(lock); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('工作树正在执行另一项门禁操作');
    throw error;
  }
  try {
    const current = await observe(fixture);
    if (action === 'enable') {
      if (current.conflict) throw new Error(conflictReason);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const script = policy ? pathHook : hook;
      if (!current.executable || current.content !== script) {
        const staged = path.join(lock, 'pre-commit');
        await writeFile(staged, script, { mode: 0o700, flag: 'wx' });
        await rename(staged, file);
      }
      if (policy && !current.policyMatches) {
        const staged = path.join(lock, 'path-policy.json');
        await writeFile(staged, JSON.stringify(policy), {mode: 0o600, flag: 'wx'});
        await rename(staged, policyFile);
      }
      if (!policy && current.owned && current.policyInfo?.isFile()) await unlink(policyFile);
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
      if (current.owned) {
        if (current.policyInfo?.isFile()) await unlink(policyFile);
        await unlink(file);
      }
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

const extensionReason = '目标仓库须先启用 extensions.worktreeConfig';
const conflictReason = '检测到已有 hook 或 core.hooksPath，无法接管';

export async function precommitGate(action, {target, expectedGitDir, expectedCommon, policy}, git) {
  if (!actions.has(action)) throw new Error('未知提交前检查操作');
  const [gitDir, common, top] = (await git(target, [
    'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel',
  ])).split('\n');
  if (top !== target || path.dirname(gitDir) !== path.join(common, 'worktrees') ||
      await realpath(gitDir) !== gitDir || (expectedCommon && common !== expectedCommon) ||
      (expectedGitDir && gitDir !== expectedGitDir)) {
    throw new Error('目标与已绑定的 Git linked worktree 不符');
  }
  const extension = await git(target, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {missing:true});
  if (extension !== 'true') {
    if (action !== 'status') throw new Error(extensionReason);
    return {worktree: target, check: checkId, intended: 'uninstalled', effective: 'unavailable', reason: extensionReason,
      configFile: path.join(gitDir, 'config.worktree')};
  }
  const directory = path.join(gitDir, 'xieshu-precommit');
  const file = path.join(directory, 'pre-commit');
  const policyFile = path.join(directory, 'path-policy.json');
  if (policy && !matchesPathPolicyBinding(policy, policy.repository, policy.taskId, policy.digest)) {
    throw new Error('无法核对工单路径门禁版本');
  }
  const info = await ifPresent(() => lstat(directory));
  if (info && !info.isDirectory()) throw new Error('门禁目录已被替换');
  const location = {target, gitDir, common, directory, file, policyFile, policy, git};
  return action === 'status' ? (await observe(location)).status : change(location, action);
}
