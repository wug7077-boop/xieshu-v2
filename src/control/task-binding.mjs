import path from 'node:path';
import { projectDigest } from '../domain/project.mjs';

export function taskBinding(receipt, project, id, issue, pathPolicyDigest, pathMode) {
  const {worktree:tree,launch} = receipt.result ?? {};
  if (!receipt.ok || launch?.outcome?.kind !== 'structured' || launch.prompt?.outcome !== 'journaled' ||
      !tree?.identity?.key || !path.isAbsolute(tree.path) || !/^[a-f0-9]{40}$/.test(tree.head) ||
      !launch.outcome.sessionId || !tree.branch?.startsWith('refs/heads/')) {
    throw new Error('需要携带初始 HEAD、工作树和已投递结构化会话的 Orca 创建回执');
  }
  const branch = tree.branch.slice('refs/heads/'.length);
  if (tree.projectId !== 'github:' + project.repository || !branch || branch === project.baseBranch ||
      !['refs/remotes/origin/', 'refs/heads/', ''].some(prefix => tree.baseRef === prefix + project.baseBranch)) {
    throw new Error('Orca 仓库或分支与操作员提供的项目清单不符');
  }
  return {
    ...(receipt.role !== 'read-only-acceptance' && {verifyForMerge: true}),
    workflowId:id,repository:project.repository,baseBranch:project.baseBranch,profileDigest:projectDigest(project),
    ...(issue ? {issue} : {}),
    ...(pathPolicyDigest && {pathPolicyDigest}),
    ...(pathMode && {pathMode}),
    branch,baseSha:tree.head,workspaceIdentity:tree.identity.key,
    sessionId:launch.outcome.sessionId,
  };
}
