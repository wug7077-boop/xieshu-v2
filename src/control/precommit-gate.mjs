import { randomBytes } from 'node:crypto';
import { access, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesPathPolicyBinding } from '../domain/path-policy.mjs';

const checkId = 'staged-diff';
const pushId = 'block-direct-push';
// 两条规则各自启停：staged-diff 管 pre-commit，block-direct-push 管 pre-push。
const ruleKeys = {[checkId]: 'xieshu.stagedDiff', [pushId]: 'xieshu.blockPush'};
const identityKeys = {role: 'xieshu.role', workflowId: 'xieshu.workflowId', sliceId: 'xieshu.sliceId'};
const baseShaKey = 'xieshu.baseSha';
const states = ['enabled', 'disabled'];
const roles = ['delivery', 'slice', 'governance'];
const files = {[checkId]: 'pre-commit', [pushId]: 'pre-push', policy: 'path-policy.json', token: 'push-token'};
const managed = Object.values(files);
const shellArg = value => "'" + value.replaceAll("'", "'\\''") + "'";
const checker = fileURLToPath(new URL('./check-staged-paths.mjs', import.meta.url));
const diff = 'git diff --cached --check --no-ext-diff --no-textconv --';
// 规则键未设置时 hook 不拦，同一目录里的两条规则得以各自启停；读取失败或状态非法时拒绝放行。
const guard = (id, key) => `state=$(git config --worktree --get ${key})
case "$?" in
  0) ;;
  1) exit 0 ;;
  *) exit 1 ;;
esac
case "$state" in
  enabled) ;;
  disabled) exit 0 ;;
  *) echo 'xieshu ${id}: invalid rule state' >&2; exit 1 ;;
esac
`;
const hook = `#!/bin/sh
${guard(checkId, ruleKeys[checkId])}${diff}
exit "$?"
`;
const pathHook = `#!/bin/sh
${guard(checkId, ruleKeys[checkId])}status=0
${[process.execPath, checker].map(shellArg).join(' ')} "\${0%/*}/${files.policy}" || status=1
${diff} || status=1
exit "$status"
`;
const pushHook = `#!/bin/sh
${guard(pushId, ruleKeys[pushId])}if [ -n "\${XIESHU_PUSH_TOKEN:-}" ] && IFS= read -r token < "\${0%/*}/${files.token}" && [ "$token" = "$XIESHU_PUSH_TOKEN" ]; then
  exit 0
fi
echo '{"status":"blocked","rule":"${pushId}"}' >&2
echo '协枢受管工作树不接受直接 git push：候选由平台受控发布。请只提交到本地分支，按简报回报 XIESHU_CANDIDATE；不要用 --no-verify 绕过。' >&2
exit 1
`;
// 引入两条规则之前的脚本只用于识别所有权，再次启用时换成当前脚本。
const legacyHook = `#!/bin/sh
state=$(git config --worktree --get ${ruleKeys[checkId]}) || exit 1
case "$state" in
  enabled) exec ${diff} ;;
  disabled) exit 0 ;;
esac
echo 'xieshu staged-diff: invalid rule state' >&2
exit 1
`;
const legacyPathHook = legacyHook.replace('enabled) exec', 'enabled) ' +
  [process.execPath, checker].map(shellArg).join(' ') + ' "${0%/*}/' + files.policy + '" || exit 1\n    exec');

// 模板里嵌入的 node 与检查器路径随控制端安装位置变化，识别所有权时不参与比对。
const checkerCommand = /'[^'\n]+' '[^'\n]+' "\$\{0%\/\*\}\/path-policy\.json"/;
const normalize = content => content.replace(checkerCommand, '<checker>');
const kinds = new Map([[hook, 'diff'], [pathHook, 'path'], [pushHook, 'push'], [legacyHook, 'diff'], [legacyPathHook, 'path']]
  .map(([script, kind]) => [normalize(script), kind]));
const scriptKind = content => typeof content === 'string' ? kinds.get(normalize(content)) : undefined;
const currentScripts = new Set([hook, pathHook, pushHook]);

const actions = new Set(['status', 'enable', 'disable', 'uninstall']);
const refusal = (reason, message) => Object.assign(new Error(message), { reason });
const extensionReason = '目标仓库须先启用 extensions.worktreeConfig';
const conflictReason = '检测到已有 hook 或 core.hooksPath，无法接管';
const stateOf = setting => setting === undefined ? 'uninstalled' : states.includes(setting) ? setting : 'invalid';

async function ifPresent(read) {
  try { return await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function executable(file) {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch (error) {
    if (error.code !== 'EACCES') throw error;
  }
}

async function readScript(file) {
  const info = await ifPresent(() => lstat(file));
  const content = info?.isFile() && await readFile(file, 'utf8');
  const kind = scriptKind(content);
  // current 区分当前模板与旧版模板：旧版仍属于协枢，但再次启用时要换成当前脚本。
  return { info, kind, current: currentScripts.has(content), executable: kind !== undefined && await executable(file) };
}

function usableSnapshot(value) {
  try {
    return Boolean(value) && matchesPathPolicyBinding(value, value.repository, value.taskId, value.digest);
  } catch {
    return false;
  }
}

async function observe(fixture) {
  const { target, gitDir, common, directory, file, pushFile, policyFile, tokenFile, policy, identity, git, projected } = fixture;
  const configFile = path.join(gitDir, 'config.worktree');
  const worktreeConfig = projected ? ['--file', configFile, '--includes'] : ['--worktree'];
  const entries = await git(target, ['config', '--null', ...worktreeConfig, '--get-all', 'core.hooksPath'], { missing: true });
  const local = entries?.split('\0').slice(0, -1) ?? [];
  const paths = await git(target, ['config', '--null', '--get-all', 'core.hooksPath'], { missing: true });
  const configuredPaths = paths?.split('\0').slice(0, -1) ?? [];
  if (projected) configuredPaths.push(...local);
  const configured = await git(target, ['config', '--show-scope', '--show-origin', '--get', 'core.hooksPath'], { missing: true });
  const settings = {};
  for (const key of [...Object.values(ruleKeys), ...Object.values(identityKeys), baseShaKey]) {
    settings[key] = await git(target, ['config', ...worktreeConfig, '--get', key], { missing: true });
  }
  const hooksPath = (projected && local.at(-1)) ||
    await git(target, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  const commit = await readScript(file);
  const push = await readScript(pushFile);
  const policyInfo = await ifPresent(() => lstat(policyFile));
  const policyText = policyInfo?.isFile() && await readFile(policyFile, 'utf8');
  const tokenInfo = await ifPresent(() => lstat(tokenFile));
  const token = tokenInfo?.isFile() && (await readFile(tokenFile, 'utf8')).trim();
  let stored;
  try { stored = policyText && JSON.parse(policyText); } catch { stored = false; }
  const usable = usableSnapshot(stored);
  // 未给出登记快照时（切片、文档治理树）以工作树里的存量快照为准，不另删不另建。
  const bound = policy ?? (usable && stored);
  const policyMatches = policy ? policyText === JSON.stringify(policy) : true;
  const selected = hooksPath === directory;
  const intended = stateOf(settings[ruleKeys[checkId]]);
  const pushIntended = stateOf(settings[ruleKeys[pushId]]);
  const installed = selected && commit.executable;
  // 两条规则共用 hooksPath：规则未设置就是未安装，不因另一条规则启用了该路径而报不一致。
  const effective = intended === 'uninstalled' ? 'uninstalled'
    : installed && (intended === 'disabled' || policyMatches && commit.kind === (bound ? 'path' : 'diff')) &&
        states.includes(intended) ? intended : 'unavailable';
  // 启用中的推送阻断靠令牌放行受控发布：令牌缺失时受控推送同样被拦，不报告为生效。
  const pushEffective = pushIntended === 'uninstalled' ? 'uninstalled'
    : states.includes(pushIntended) && selected && push.executable && (pushIntended === 'disabled' || token)
      ? pushIntended : 'unavailable';

  const defaults = await ifPresent(() => readdir(path.join(common, 'hooks'))) ?? [];
  const existingHooks = defaults.filter(name => !name.endsWith('.sample')).sort();
  const otherHooks = (await ifPresent(() => readdir(directory)))?.some(name => !managed.includes(name));
  const foreignPath = configuredPaths.length > 0 &&
    (configuredPaths.length !== 1 || local[0] !== directory || !selected);
  const conflict = Boolean(existingHooks.length || otherHooks || foreignPath ||
    (commit.info && commit.kind === undefined) || (push.info && push.kind === undefined) ||
    (policyInfo && (!policyInfo.isFile() || commit.kind === undefined || (!policy && !usable))) ||
    (tokenInfo && !tokenInfo.isFile()));
  const owner = { role: settings[identityKeys.role], workflowId: settings[identityKeys.workflowId],
    sliceId: settings[identityKeys.sliceId] };
  // 已写入的任务身份或存量快照指向其他任务时，这棵树不属于本次派工。
  const task = identity?.role === 'slice' ? identity.workflowId + '/' + identity.sliceId : identity?.workflowId;
  const foreign = Boolean(identity) && ((usable && stored.taskId !== task) ||
    Object.keys(owner).some(field => owner[field] !== undefined && owner[field] !== identity[field]));
  const reason = conflict ? conflictReason
    : foreign ? `工作树已绑定其他任务（${settings[identityKeys.workflowId] ?? stored?.taskId}），未改动现有钩子`
    : effective === 'unavailable' ? '门禁路径、规则或脚本与安装状态不一致'
    : pushEffective === 'unavailable' ? pushIntended === 'enabled' && selected && push.executable && !token
      ? 'pre-push 放行令牌（push-token）缺失或为空，受控推送也会被阻断'
      : 'pre-push 脚本、hook 路径或规则状态与安装状态不一致' : null;
  return {
    status: {
      worktree: target, check: checkId, intended, effective,
      configFile,
      managedHookFile: file, managedPolicyFile: policyFile,
      hooksPath, hooksPathSetting: configured ?? null, existingHooks,
      canEnable: !conflict && !foreign,
      installation: {
        conflict: conflict || foreign,
        managed: local.includes(directory) || Object.values(settings).some(value => value !== undefined) ||
          commit.kind !== undefined || push.kind !== undefined,
        current: commit.current && push.current,
      },
      ...(bound && {pathPolicy: {version: bound.version, taskId: bound.taskId}}),
      identity: owner.workflowId === undefined ? null : owner,
      rules: { [checkId]: { intended, effective }, [pushId]: { intended: pushIntended, effective: pushEffective } },
      reason,
    },
    local, settings, bound, policyInfo, policyMatches, commit, push, tokenInfo, token: Boolean(token), conflict, foreign,
  };
}

const identitySettings = identity => [[identityKeys.role, identity.role], [identityKeys.workflowId, identity.workflowId],
  ...(identity.role === 'slice' ? [[identityKeys.sliceId, identity.sliceId]] : [])];

async function change(fixture, action, requested, preserve) {
  const { directory, file, pushFile, policyFile, tokenFile, gitDir, target, policy, identity, baseSha, git } = fixture;
  const lock = path.join(gitDir, 'xieshu-precommit.lock');
  try { await mkdir(lock); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('工作树正在执行另一项门禁操作');
    throw error;
  }
  const replace = async (name, destination, content, mode) => {
    const staged = path.join(lock, name);
    await writeFile(staged, content, { mode, flag: 'wx' });
    await rename(staged, destination);
  };
  const set = (key, value) => git(target, ['config', '--worktree', '--replace-all', key, value]);
  try {
    const current = await observe(fixture);
    if (action === 'enable') {
      if (current.conflict) throw refusal('hook-conflict', conflictReason);
      if (current.foreign) throw refusal('bound-to-other-task', current.status.reason);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (policy && !current.policyMatches) await replace(files.policy, policyFile, JSON.stringify(policy), 0o600);
      // 令牌只补缺失：已经发布的候选沿用平台读取的同一个令牌。
      if (!current.token) await replace(files.token, tokenFile, randomBytes(32).toString('hex') + '\n', 0o600);
      if (current.commit.kind !== (current.bound ? 'path' : 'diff') || !current.commit.current || !current.commit.executable) {
        await replace(files[checkId], file, current.bound ? pathHook : hook, 0o700);
      }
      if (!current.push.current || !current.push.executable) await replace(files[pushId], pushFile, pushHook, 0o700);
      if (identity) {
        for (const [key, value] of identitySettings(identity)) await set(key, value);
        if (baseSha !== undefined && current.settings[baseShaKey] === undefined) await set(baseShaKey, baseSha);
      }
      for (const id of requested) {
        // 派工重入时保留操作员手动切换的状态，只补上尚未设置的规则。
        if (!(preserve && states.includes(current.settings[ruleKeys[id]]))) await set(ruleKeys[id], 'enabled');
      }
      if (!current.local.includes(directory)) {
        await git(target, ['config', '--worktree', 'core.hooksPath', directory]);
      }
    } else if (action === 'disable') {
      for (const id of requested) {
        if (current.settings[ruleKeys[id]] !== undefined) await set(ruleKeys[id], 'disabled');
      }
    } else {
      if (current.local.includes(directory)) {
        await git(target, ['config', '--worktree', '--fixed-value', '--unset-all', 'core.hooksPath', directory]);
      }
      for (const key of Object.keys(current.settings)) {
        if (current.settings[key] !== undefined) await git(target, ['config', '--worktree', '--unset-all', key]);
      }
      if (current.commit.kind !== undefined) {
        await unlink(file);
        if (current.policyInfo?.isFile()) await unlink(policyFile);
      }
      if (current.push.kind !== undefined) await unlink(pushFile);
      if ((current.commit.kind !== undefined || current.push.kind !== undefined) && current.tokenInfo?.isFile()) {
        await unlink(tokenFile);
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

/** 受管派工的身份；只给出登记快照的普通工单由快照的任务 ID 推出。 */
function resolveIdentity(identity, policy) {
  const value = identity ?? (policy && { role: 'delivery', workflowId: policy.taskId });
  if (!value) return undefined;
  const { role, workflowId, sliceId } = value;
  if (!roles.includes(role) || typeof workflowId !== 'string' || !workflowId ||
      (role === 'slice') !== (typeof sliceId === 'string' && Boolean(sliceId)) ||
      (policy && policy.taskId !== (role === 'slice' ? workflowId + '/' + sliceId : workflowId))) {
    throw new Error('工作树身份须为 delivery、slice 或 governance，并与绑定快照的任务 ID 一致');
  }
  return { role, workflowId, ...(role === 'slice' && { sliceId }) };
}

/**
 * rules 只用于 enable 与 disable：省略时沿用旧行为，只切换 staged-diff；给出数组时按数组逐条切换。
 * preserve 供派工重入使用：已设置的规则保留操作员切换后的状态。
 */
export async function precommitGate(action, { target, expectedGitDir, expectedCommon, policy, identity, rules: requested,
  preserve, baseSha, assumeWorktreeConfig }, git) {
  if (!actions.has(action)) throw new Error('未知提交前检查操作');
  const toggles = action === 'enable' || action === 'disable';
  const selected = requested ?? (toggles ? [checkId] : []);
  if (!Array.isArray(selected) || (!toggles && selected.length) || new Set(selected).size !== selected.length ||
      selected.some(id => !Object.hasOwn(ruleKeys, id))) {
    throw new Error('规则参数仅用于 enable 或 disable，可选 staged-diff 与 block-direct-push');
  }
  const [gitDir, common, top] = (await git(target, [
    'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel',
  ])).split('\n');
  if (top !== target || path.dirname(gitDir) !== path.join(common, 'worktrees') ||
      await realpath(gitDir) !== gitDir || (expectedCommon && common !== expectedCommon) ||
      (expectedGitDir && gitDir !== expectedGitDir)) {
    throw new Error('目标与已绑定的 Git linked worktree 不符');
  }
  const extension = await git(target, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], {missing:true});
  const projected = extension !== 'true' && action === 'status' && assumeWorktreeConfig;
  if (extension !== 'true' && !projected) {
    if (action !== 'status') throw refusal('worktree-config-disabled', extensionReason);
    const off = { intended: 'uninstalled', effective: 'unavailable' };
    return { worktree: target, check: checkId, ...off, reason: extensionReason,
      configFile: path.join(gitDir, 'config.worktree'), identity: null, rules: { [checkId]: off, [pushId]: off } };
  }
  const directory = path.join(gitDir, 'xieshu-precommit');
  const file = path.join(directory, files[checkId]);
  if (policy && !matchesPathPolicyBinding(policy, policy.repository, policy.taskId, policy.digest)) {
    throw new Error('无法核对工单路径门禁版本');
  }
  const owner = resolveIdentity(identity, policy);
  if (baseSha !== undefined && (!owner || typeof baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(baseSha))) {
    throw new Error('建树基准须为受管任务的完整 SHA');
  }
  const info = await ifPresent(() => lstat(directory));
  if (info && !info.isDirectory()) throw refusal('hook-conflict', '门禁目录已被替换');
  const location = { target, gitDir, common, directory, file, policy, identity: owner, baseSha, git, projected,
    pushFile: path.join(directory, files[pushId]),
    policyFile: path.join(directory, files.policy),
    tokenFile: path.join(directory, files.token) };
  return action === 'status' ? (await observe(location)).status : change(location, action, selected, preserve);
}
