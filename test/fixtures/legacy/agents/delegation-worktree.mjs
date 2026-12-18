import { isDeepStrictEqual } from 'node:util';
import { check, command, nativeWriteUnsent, orca } from '../../../../src/agents/native-orca.mjs';
import { applyWorktreeDisplayName, observeWorktreeDisplayName } from '../../../../src/agents/worktree-name.mjs';
import { workspaceBinding, writerWorkspace } from '../../../../src/agents/workspace-writer.mjs';
import { worktreeMarker, workerDisplayName, workerRole } from '../../../../src/domain/worktree-naming.mjs';

export async function delegationParent(project, input, run = command) {
  const parent = await writerWorkspace(project, input.workspaceIdentity, run);
  check(!parent.tree.isMainWorktree && parent.tree.linkedIssue === input.issue &&
    parent.tree.branch === 'refs/heads/' + input.branch, '工单原工作树、分支或 Issue 绑定已变化');
  return parent;
}

export async function prepareDelegationTree(project, parent, record, claimCreate, run = command, {
  enableDisplayName = true, readbackOnly = false, resetCreate,
} = {}) {
  const {repo} = parent;
  const name = record.threadId + '-' + record.operationId;
  const branch = 'xieshu/worker/' + name;
  const branchRef = 'refs/heads/' + branch;
  const marker = worktreeMarker('delegation', name);
  const valid = tree => tree?.repoId === repo.id && tree?.branch === branchRef && tree.comment === marker &&
    tree.linkedIssue === record.issue && tree.parentWorktreeId === parent.tree.id && !tree.isMainWorktree &&
    tree.identity?.key && tree.id === `${repo.id}::${tree.path}`;
  let identity = record.target?.identity, created = false;
  if (!identity) {
    const {result} = await orca(run, ['worktree', 'list', '--repo', 'id:' + repo.id, '--limit', '10000'], repo.path);
    check(Array.isArray(result.worktrees) && !result.truncated, '原委托工作树清单不完整，待核对');
    const matches = result.worktrees.filter(tree => tree.comment === marker || tree.branch === branchRef);
    check(matches.length <= 1 && matches.every(valid), '原委托标记已关联不同工作树，待核对');
    if (matches.length) {
      identity = matches[0].identity.key;
    } else {
      check(!record.treeAttempted, '原工作树创建回执待核对');
      if (readbackOnly) return null;
      const branches = await run('git', ['branch', '--list', '--format=%(refname)', branch], repo.path);
      check(!branches.trim(), '委托分支已存在，无法确认工作树归属');
      const attempt = claimCreate();
      check(attempt, '原工作树创建回执待核对');
      let reply;
      try {
        reply = await orca(run, ['worktree', 'create', '--repo', 'id:' + repo.id,
          '--name', name, '--branch', branch, '--base-branch', record.scope.baseSha, '--issue', String(record.issue),
          '--comment', marker, '--parent-worktree', 'identity:' + parent.tree.identity.key, '--setup', 'skip'], repo.path);
      } catch (error) {
        if (nativeWriteUnsent(error)) resetCreate?.(attempt);
        throw error;
      }
      const worktree = reply.result?.worktree;
      check(valid(worktree), 'Orca 创建回执与原委托工作树不符');
      identity = worktree.identity.key;
      created = true;
    }
  }
  const target = await writerWorkspace(project, identity, run);
  check(valid(target.tree), '工作树、分支、父工单或原操作标记不符');
  const binding = workspaceBinding(target);
  check(!record.target || isDeepStrictEqual(record.target, binding), '原委托工作树身份已变化');
  const reflog = await run('git', ['reflog', 'show', '--format=%H%x20%gs', branchRef], target.tree.path);
  const creation = reflog.trimEnd().split('\n').at(-1);
  check(creation?.startsWith(record.scope.baseSha + ' branch: Created from '), '工作树创建基准与原委托不符');
  // 既有树续办沿原校验：只按现值记录，不改名；本次建树才写入显示名。
  const plannedName = workerDisplayName(record.issue, workerRole(record.scope.kind, record.slot));
  const result = !created ? observeWorktreeDisplayName({current: target.tree.displayName, initialName: name, enableDisplayName})
    : enableDisplayName
      ? await applyWorktreeDisplayName({identity, name: plannedName, marker, branch: branchRef, cwd: repo.path}, {run})
      : {status: 'skipped', reason: 'plugin-disabled'};
  return {...target, naming: {plannedName, result}};
}
