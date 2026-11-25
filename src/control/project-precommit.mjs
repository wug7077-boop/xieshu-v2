import { realpath } from 'node:fs/promises';
import { command, orca, sourceRepo } from '../agents/native-orca.mjs';
import { writerWorkspace } from '../agents/workspace-writer.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { precommitGate } from './precommit-gate.mjs';

const operations = new Set(['status', 'enable', 'disable', 'uninstall']);

export async function projectPrecommit(registration, action, identity, run = command, readOperation = () => null) {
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
  const {tree, resource} = await writerWorkspace(profile, identity, run);
  const git = async (cwd, args, {missing = false} = {}) => {
    try { return (await run('git', args, cwd)).replace(/\n$/, ''); }
    catch (error) {
      if (missing && error.code === 1 && !error.stderr) return undefined;
      throw error;
    }
  };
  return precommitGate(action, {
    target: await realpath(tree.path), expectedGitDir: resource.gitDir,
    policy: worktreePathPolicy(registration, tree, readOperation),
  }, git);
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
