import { realpath } from 'node:fs/promises';
import { check, command, orca, sourceRepo } from './native-orca.mjs';
import { applyWorktreeDisplayName, observeWorktreeDisplayName } from './worktree-name.mjs';
import { inspectWorkspace, workspaceBinding } from './workspace-writer.mjs';
import { clarificationDisplayName, worktreeMarker } from '../domain/worktree-naming.mjs';

/** Only the first save that reserved this marker may create. Recovery looks for that same tree. */
export async function clarificationTree(project, record, claimCreate, run = command, {enableDisplayName = true, title = null} = {}) {
  const branch = 'xieshu/clarification/' + record.topic;
  const marker = worktreeMarker('clarification', record.operationKey);
  let identity = record.tree?.identity, fresh = false;
  if (!identity) {
    const repo = await sourceRepo(project.repository, run);
    const {result} = await orca(run, ['worktree', 'list', '--repo', 'id:' + repo.id, '--limit', '10000'], repo.path);
    const matches = result.worktrees.filter(tree => tree.comment === marker || tree.branch === 'refs/heads/' + branch);
    check(!result.truncated && matches.length <= 1, '主题树不能唯一确认，请沿原建树操作核对');
    if (matches.length) {
      check(matches[0].comment === marker && matches[0].branch === 'refs/heads/' + branch,
        '已有分支或工作树属于另一操作，请核对原主题');
      identity = matches[0].identity?.key;
    } else {
      check(claimCreate, '原建树回执待核对，请沿原操作键找回工作树');
      check(!(await run('git', ['branch', '--list', branch], repo.path)).trim(), '主题分支已存在，请找回原树');
      check(claimCreate(), '原建树回执待核对，请沿原操作键找回工作树');
      const created = await orca(run, ['worktree', 'create', '--repo', 'id:' + repo.id,
        '--name', 'clarification-' + record.topic, '--branch', branch, '--base-branch', 'refs/remotes/origin/' + project.baseBranch,
        '--comment', marker, '--no-parent', '--setup', 'skip'], repo.path);
      identity = created.result.worktree?.identity?.key;
      fresh = true;
    }
  }
  const workspace = await inspectWorkspace(project, identity, run);
  const {repo, tree} = workspace;
  check(tree.branch === 'refs/heads/' + branch && tree.comment === marker && !tree.isMainWorktree &&
    await realpath(tree.path) !== await realpath(repo.path), '主题树身份或分支已变化，请恢复原主题树');
  const binding = workspaceBinding(workspace);
  // 既有树续办沿原校验：只按现值记录，不改名；本次建树才写入显示名。
  const plannedName = clarificationDisplayName(title ?? record.draft?.title, record.topic);
  const result = !fresh ? observeWorktreeDisplayName({current: tree.displayName, initialName: 'clarification-' + record.topic, enableDisplayName})
    : enableDisplayName
      ? await applyWorktreeDisplayName({identity, name: plannedName, marker, branch: 'refs/heads/' + branch, cwd: repo.path}, {run})
      : {status: 'skipped', reason: 'plugin-disabled'};
  return {binding, naming: {plannedName, result}};
}

export async function investigationTarget(project, identity, run = command) {
  const workspace = await inspectWorkspace(project, identity, run);
  const {repo, tree} = workspace;
  check(!tree.isMainWorktree && await realpath(tree.path) !== await realpath(repo.path) &&
    !tree.comment?.startsWith('xieshu-clarification '),
  '请选择独立的调查工作树，保留源仓主树和主题协调树');
  return workspaceBinding(workspace);
}
