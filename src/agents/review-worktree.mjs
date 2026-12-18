import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { check, command, nativeWriteUnsent, orca, privateAgentCall, sourceRepo } from './native-orca.mjs';
import { readWorktreeWriter } from './writer-claims.mjs';
import { inspectWorkspace, workspaceBinding } from './workspace-writer.mjs';

async function cleanCandidate(cwd, sha, run, removing = false) {
  const [head, status] = await Promise.all([
    run('git', ['rev-parse', 'HEAD'], cwd),
    run('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all',
      '--ignore-submodules=none', ...(removing ? ['--ignored=matching'] : [])], cwd),
  ]);
  check(head.trim() === sha && !status.trim(), '候选 SHA 或工作区状态已变化');
}

async function parentWorkspace({repository, writer, parent, parentPath = parent?.path, parentKey = parent?.identity, sha, issue}, run) {
  check(typeof parentPath === 'string' && path.isAbsolute(parentPath) && /^[0-9a-f]{40}$/.test(sha) &&
    Number.isSafeInteger(issue) && issue > 0,
    '独立审查缺少实施工作树、工单号或完整候选 SHA');
  const identity = parentKey ?? (await orca(run, ['worktree', 'show', '--worktree', 'path:' + parentPath], parentPath))
    .result.worktree?.identity?.key;
  const owner = await inspectWorkspace({repository}, identity, run);
  const {tree, repo} = owner;
  check(tree.id === repo.id + '::' + parentPath && tree.path === parentPath && tree.isMainWorktree === false &&
    tree.linkedIssue === issue && tree.head === sha && (!parent || isDeepStrictEqual(workspaceBinding(owner), parent)),
    '实施工作树身份、工单或候选已变化');
  const {operation, resource, binding} = await readWorktreeWriter(parentPath, owner.resource, {includeBinding:true});
  check(operation?.launchState === 'confirmed' && operation.repository === resource.repository &&
    operation.gitDirKey === resource.gitDirKey && operation.workspaceIdentity === identity &&
    operation.sessionId === writer?.sessionId && operation.workflowId === writer?.workflowId &&
    operation.sliceId === 'delivery' && binding?.role === 'delivery' && binding.baseSha !== sha,
    '实施写者与本次交付不符或尚未提交候选');
  await cleanCandidate(parentPath, sha, run);
  return owner;
}

function reviewNames({repository, parent, sha, opKey, issue}) {
  check(typeof opKey === 'string' && opKey.trim(), '独立审查缺少操作键');
  const key = createHash('sha256').update(JSON.stringify([repository, parent.identity, parent.id, sha, opKey])).digest('hex');
  const name = 'review-' + issue + '-' + key.slice(0, 24);
  return {name, branch: 'xieshu/' + name, marker: 'xieshu-review ' + key};
}

/** Read-only planning. The caller persists the plan and operation key before create. */
export async function planReviewTree(input, run = command) {
  const {repository, sha, opKey, issue} = input;
  const owner = await parentWorkspace(input, run);
  const plan = {repository, repoId: owner.repo.id, repoPath: owner.repo.path, parent: workspaceBinding(owner),
    sha, issue, opKey, writer:input.writer};
  return {...plan, ...reviewNames(plan)};
}

function checkPlan(plan) {
  const {name, branch, marker} = reviewNames(plan);
  check(plan.name === name && plan.branch === branch && plan.marker === marker, '审查工作树操作键不符');
}

async function findTree(plan, run, binding) {
  checkPlan(plan);
  const repo = await sourceRepo(plan.repository, run, plan.repoId);
  check(repo.path === plan.repoPath, '审查源仓库路径已变化');
  const {result} = await orca(run, ['worktree', 'list', '--repo', 'id:' + repo.id, '--limit', '10000'], repo.path);
  check(Array.isArray(result.worktrees) && result.truncated === false, '审查工作树清单不完整');
  const matches = result.worktrees.filter(tree => tree.branch === 'refs/heads/' + plan.branch ||
    tree.comment === plan.marker || binding && (tree.identity?.key === binding.identity || tree.path === binding.path));
  check(matches.length <= 1, '审查工作树不能唯一确认');
  return matches[0];
}

function checkOwner(plan, tree) {
  check(tree?.repoId === plan.repoId && tree.projectId === 'github:' + plan.repository &&
    tree.id === plan.repoId + '::' + tree.path && tree.id !== plan.parent.id && tree.isMainWorktree === false &&
    tree.identity?.key && tree.identity.key !== plan.parent.identity && tree.linkedIssue === plan.issue &&
    tree.parentWorktreeId === plan.parent.id && tree.comment === plan.marker &&
    tree.branch === 'refs/heads/' + plan.branch && tree.head === plan.sha,
    '审查工作树、原操作、所属工单或候选不符');
}

async function inspectTree(plan, identity, run, removing = false) {
  const workspace = await inspectWorkspace(plan, identity, run);
  const {tree, repo} = workspace;
  checkOwner(plan, tree);
  const binding = workspaceBinding(workspace);
  const [gitDir, top, source] = await Promise.all([binding.gitDir, tree.path, repo.path].map(file => realpath(file)));
  check(repo.path === plan.repoPath && gitDir === binding.gitDir && top === tree.path &&
    path.basename(path.dirname(gitDir)) === 'worktrees' && gitDir !== plan.parent.gitDir &&
    top !== source && top !== plan.parent.path, '需要独立的审查工作树');
  await cleanCandidate(top, plan.sha, run, removing);
  const log = await run('git', ['reflog', 'show', '--format=%H %gs', tree.branch], top);
  check(log.trimEnd().split('\n').at(-1).startsWith(plan.sha + ' branch: Created from '),
    '审查树的创建基准不符');
  if (removing) check(Array.isArray(tree.childWorktreeIds) && !tree.childWorktreeIds.length,
    '无法确认审查工作树没有子树');
  return binding;
}

export async function prepareReviewTree(plan, {recover = false, run = command} = {}) {
  let tree;
  if (recover) {
    tree = await findTree(plan, run);
    check(tree, '原审查建树回执待核对');
  } else {
    try {
      await parentWorkspace(plan, run);
      check(!await findTree(plan, run) &&
        !(await run('git', ['branch', '--list', plan.branch], plan.repoPath)).trim(), '审查分支或操作标记已被占用');
    } catch (error) {
      throw Object.assign(error, {createUnsent: true});
    }
    try {
      const {result} = await orca(run, ['worktree', 'create', '--repo', 'id:' + plan.repoId,
        '--name', plan.name, '--branch', plan.branch, '--base-branch', plan.sha, '--issue', String(plan.issue),
        '--parent-worktree', 'identity:' + plan.parent.identity, '--comment', plan.marker, '--setup', 'skip'], plan.repoPath);
      tree = result.worktree;
    } catch (error) {
      if (nativeWriteUnsent(error)) error.createUnsent = true;
      throw error;
    }
  }
  checkOwner(plan, tree);
  const binding = await inspectTree(plan, tree.identity.key, run);
  check(binding.id === tree.id, '原审查工作树身份已变化');
  return binding;
}

async function reviewAgents(plan, binding, run) {
  const {result} = await privateAgentCall(run, ['list', '--worktree', 'identity:' + binding.identity], plan.repoPath);
  check(Array.isArray(result.agents) && result.truncated === false, '审查工作树会话清单不完整');
  return result.agents;
}

/** Check occupancy last, immediately before launch or acceptance. */
export async function verifyReviewTree(plan, binding, run = command, sessionId) {
  checkPlan(plan);
  await parentWorkspace(plan, run);
  const observed = await inspectTree(plan, binding.identity, run);
  check(isDeepStrictEqual(observed, binding), '原审查工作树绑定已变化');
  const agents = await reviewAgents(plan, binding, run);
  if (!sessionId) {
    check(agents.length === 0, '新审查工作树已有会话，拒绝派审');
  } else {
    const [reviewer] = agents;
    check(agents.length === 1 && reviewer.kind === 'chat' && reviewer.worktreeId === binding.id &&
      reviewer.orcaSessionId === sessionId, '不能确认唯一的审查会话');
    const {result} = await privateAgentCall(run, ['show', 'orca_session_id:' + sessionId], plan.repoPath);
    check(result.orcaSessionId === sessionId && result.places?.length === 1 &&
      result.places[0].worktreeId === binding.id, '审查会话挂载位置已变化');
  }
  return observed;
}

export async function inspectReviewDetach(plan, binding, sessionId, run = command) {
  // Finished chats often remain attached. Probe occupancy cheaply on each
  // sweep and defer the full Git and ownership checks until removal.
  checkPlan(plan);
  const selector = 'identity:' + binding.identity;
  if ((await reviewAgents(plan, binding, run)).length) return false;
  const {result: terminals} = await orca(run, ['terminal', 'list', '--worktree', selector], plan.repoPath);
  if (!Array.isArray(terminals.terminals) || terminals.truncated !== false || terminals.terminals.length) return false;
  if (!sessionId) return true;
  try {
    const {result} = await privateAgentCall(run, ['show', 'orca_session_id:' + sessionId], plan.repoPath);
    return result.orcaSessionId === sessionId && Array.isArray(result.places) && result.places.length === 0;
  } catch (error) {
    if (error.nativeCode === 'not_found') return true;
    throw error;
  }
}

async function absent(file) {
  try { await lstat(file); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

/** An accepted removal is not proof of completion. Never repeat an uncertain removal. */
export async function removeReviewTree(plan, binding, {recover = false, run = command, sessionId} = {}) {
  if (!recover) {
    let checked = false;
    try {
      const listed = await findTree(plan, run, binding);
      checkOwner(plan, listed);
      check(listed.identity.key === binding.identity && listed.id === binding.id, '待回收工作树身份已变化');
      const observed = await inspectTree(plan, binding.identity, run, true);
      check(isDeepStrictEqual(observed, binding), '待回收工作树与原审查绑定不符');
      check(await inspectReviewDetach(plan, binding, sessionId, run), '审查工作树仍有会话、终端或挂载状态不明');
      checked = true;
      await orca(run, ['worktree', 'rm', '--worktree', 'identity:' + binding.identity, '--delete-branch'], plan.repoPath);
    } catch (error) {
      if (!checked || nativeWriteUnsent(error)) error.removeUnsent = true;
      throw error;
    }
  }
  check(!await findTree(plan, run, binding) && await absent(binding.path) && await absent(binding.gitDir),
    '原审查工作树移除结果待核对');
  return true;
}
