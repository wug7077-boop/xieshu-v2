import { realpath } from 'node:fs/promises';
import { command, orca, sourceRepo } from '../agents/native-orca.mjs';
import { writerWorkspace } from '../agents/workspace-writer.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { isFlowPluginEnabled } from './flow-plugins.mjs';
import { worktreeGit } from './gate-health.mjs';
import { precommitGate } from './precommit-gate.mjs';

const operations = new Set(['status', 'enable', 'disable', 'uninstall']);
const worktreeConfig = 'extensions.worktreeConfig';

export async function projectPrecommit(registration, action, identity, run = command, readOperation = () => null, rule) {
  if (!registration || !['active', 'paused'].includes(registration.state)) {
    throw new Error('需要已验收的接入项目');
  }
  const {profile} = registration;
  if (action === 'list' && identity === undefined) {
    const repo = await sourceRepo(profile.repository, run);
    const {result} = await orca(run, ['worktree', 'list', '--repo', 'id:' + repo.id], repo.path);
    if (!Array.isArray(result.worktrees) || result.truncated) throw new Error('未能完整读取项目工作树');
    return result.worktrees.filter(tree => tree.repoId === repo.id &&
      tree.projectId === 'github:' + profile.repository && tree.identity?.key?.startsWith('wt2:') &&
      tree.branch?.startsWith('refs/heads/') && tree.branch !== 'refs/heads/' + profile.baseBranch)
      .map(tree => ({identity: tree.identity.key, name: tree.displayName, branch: tree.branch.slice('refs/heads/'.length)}));
  }
  if (!operations.has(action) || !identity) throw new Error('需要提交前检查操作和工作树 identity');
  if (action === 'enable' && registration.state !== 'active') {
    throw new Error('项目已暂停，无法启用提交前检查');
  }
  const {options, git} = await projectPrecommitTarget(registration, identity, run, readOperation);
  return precommitGate(action, {...options, ...(rule && { rules: [rule] })}, git);
}

export async function projectPrecommitTarget(registration, identity, run, readOperation) {
  const {tree, resource} = await writerWorkspace(registration.profile, identity, run);
  return {tree, git: worktreeGit(run), options: {
    target: await realpath(tree.path), expectedGitDir: resource.gitDir,
    policy: worktreePathPolicy(registration, tree, readOperation),
  }};
}

/** 查询或显式开启源仓的 extensions.worktreeConfig。派工只在该扩展已开启时挂载工作树钩子，从不代为开启。 */
export async function projectWorktreeConfig(registration, enable, run = command) {
  if (!registration || !['active', 'paused'].includes(registration.state)) {
    throw new Error('需要已验收的接入项目');
  }
  if (enable && registration.state !== 'active') throw new Error('项目已暂停，无法开启源仓的工作树配置');
  const repo = await sourceRepo(registration.profile.repository, run);
  const git = worktreeGit(run);
  const read = () => git(repo.path, ['config', '--local', '--bool', '--get', worktreeConfig], { missing: true });
  const before = await read();
  if (enable && before !== 'true') await git(repo.path, ['config', '--local', worktreeConfig, 'true']);
  return { repository: registration.profile.repository, sourceRepo: repo.path,
    worktreeConfig: (await read()) === 'true', ...(enable && { changed: before !== 'true' }) };
}

/** 受管派工的装配入口：开关关闭、前提不满足或身份冲突时保留原状并继续派工，跳过原因以结构化告警写入日志。 */
export async function dispatchWorktreeHooks({ target, role, workflowId, sliceId, baseSha, binding }, {
  enabled = () => isFlowPluginEnabled('worktree-git-hooks', { repository: target.resource.repository }),
  git = worktreeGit(command), warn = console.warn,
} = {}) {
  const scope = { role, workflowId, ...(sliceId !== undefined && { sliceId }), repository: target.resource.repository };
  const skipped = (reason, detail) => {
    const result = { ...scope, status: 'skipped', reason, ...(detail && { detail }) };
    warn(JSON.stringify({ worktreeHooks: result }));
    return result;
  };
  try {
    if (!await enabled()) return { ...scope, status: 'skipped', reason: 'plugin-disabled' };
    const hook = await precommitGate('enable', {
      target: await realpath(target.tree.path), expectedGitDir: target.resource.gitDir,
      identity: { role, workflowId, sliceId }, baseSha, policy: binding,
      rules: ['staged-diff', 'block-direct-push'], preserve: true,
    }, git);
    return { ...scope, status: 'mounted', hook };
  } catch (error) {
    return skipped(error.reason ?? 'mount-failed', error.message);
  }
}

/** 普通工单工作树在登记时固定的路径门禁快照；其他工作树返回 undefined。 */
export function worktreePathPolicy(registration, tree, readOperation = () => null) {
  const {repository} = registration.profile;
  if (!Number.isSafeInteger(tree.linkedIssue) || tree.linkedIssue <= 0) return undefined;
  const id = issueTaskId(repository, tree.linkedIssue);
  if (tree.branch !== 'refs/heads/xieshu/' + id) return undefined;
  const operation = readOperation(id + '-intake');
  if (operation?.type !== 'issueTaskIntake' || operation.onboardPlan !== registration.onboardPlan) return undefined;
  const policy = operation.managed?.pathPolicy;
  if (policy && (policy.repository !== repository || policy.taskId !== id)) {
    throw new Error('工作树与原工单路径门禁绑定不符');
  }
  return policy;
}
