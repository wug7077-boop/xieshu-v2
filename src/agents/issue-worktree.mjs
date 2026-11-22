import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha = /^[a-f0-9]{40}$/;
const sessionIdFormat = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const cli = () => process.env.ORCA_CLI_COMMAND || (process.platform === 'linux' ? 'orca-ide' : 'orca');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function command(program, args, cwd) {
  return (await exec(program, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 90_000 })).stdout;
}

function nativeFailure(envelope) {
  const detail = envelope?.error;
  const error = new Error(detail?.message || 'Orca 未返回有效回执');
  const operationId = detail?.data?.operationId;
  if (typeof operationId === 'string' && operationId) error.operationId = operationId;
  return error;
}

async function orca(run, args, cwd) {
  let text;
  try {
    text = await run(cli(), [...args, '--json', '--environment', 'local'], cwd);
  } catch (error) {
    // The CLI returns recovery details even when the command exits nonzero.
    for (const output of [error.stdout, error.stderr]) {
      let reply;
      try { reply = JSON.parse(output); } catch { continue; }
      if (reply.ok === false) throw nativeFailure(reply);
    }
    throw error;
  }
  const result = JSON.parse(text);
  if (result.ok !== true || !result.result) throw nativeFailure(result);
  return result;
}

async function sourceRepo(repository, run, expectedId) {
  const { result } = await orca(run, ['repo', 'list']);
  const key = 'github.com/' + repository.toLowerCase();
  const matches = result.repos.filter(repo => (!expectedId || repo.id === expectedId) && repo.kind === 'git' &&
    repo.gitRemoteIdentity?.remoteName === 'origin' &&
    repo.gitRemoteIdentity?.canonicalKey?.toLowerCase() === key);
  check(matches.length === 1 && matches[0].id && path.isAbsolute(matches[0].path),
    '需要唯一对应此 GitHub 仓库的本地 Orca 源仓库');
  const repo = matches[0];
  const origin = (await run('git', ['remote', 'get-url', 'origin'], repo.path)).trim();
  const match = /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:[^/@]+@)?github\.com\/|(?:git@)?github\.com:)([^/?#]+\/[^/?#]+?)(?:\.git)?$/i.exec(origin);
  check(match?.[1].toLowerCase() === repository.toLowerCase(), 'Orca 登记与源仓库的 Git origin 不一致');
  return repo;
}

/** Resolve the local resource and record the observed baseline before the native host refreshes its tracking ref. */
export async function planIssueWorktree({ repository, issue, baseBranch, workflowId, allowedPaths, issueTitle }, { run = command } = {}) {
  const repo = await sourceRepo(repository, run);
  const baseRef = 'refs/remotes/origin/' + baseBranch;
  const baseSha = (await run('git', ['rev-parse', '--verify', baseRef + '^{commit}'], repo.path)).trim();
  check(sha.test(baseSha), '缺少 Orca 源仓库的完整基准提交');
  const operationId = randomUUID();
  const issueUrl = `https://github.com/${repository}/issues/${issue}`;
  const prompt = [
    `协枢任务 ${workflowId}，工单 ${issueUrl}（${issueTitle}）。`,
    `请先阅读该工单需求，只在当前工作树的允许路径内实施：${allowedPaths.join('、')}。`,
    '完成后运行测试、提交到本地分支。推送、创建 PR 和合并由协枢办理。若有返修，请在本会话继续。',
    `本次启动标记 ${operationId}。最终回复末行写 XIESHU_CANDIDATE ${workflowId} <完整SHA>。`,
  ].join('\n');
  return { repository, issue, workflowId, operationId, repoId: repo.id, repoPath: repo.path,
    branch: 'xieshu/' + workflowId, baseRef, baseSha, prompt };
}

const marker = plan => 'xieshu-issue-intake ' + plan.operationId;

function checkTree(plan, tree) {
  check(tree?.repoId === plan.repoId && tree.projectId === 'github:' + plan.repository &&
    tree.linkedIssue === plan.issue && tree.branch === 'refs/heads/' + plan.branch &&
    tree.baseRef === plan.baseRef && tree.comment === marker(plan) &&
    tree.identity?.key && tree.id && path.isAbsolute(tree.path), 'Orca 工单、工作树或原操作绑定不一致');
}

// The CLI may re-read the tree after the agent committed. Only the creation entry proves the original HEAD.
async function initialTree(plan, tree, run) {
  checkTree(plan, tree);
  const log = await run('git', ['reflog', 'show', '--format=%H %gs', tree.branch], tree.path);
  const creation = log.trimEnd().split('\n').at(-1);
  const initialHead = creation.slice(0, 40);
  check(sha.test(initialHead) && creation === `${initialHead} branch: Created from ${plan.baseRef}`,
    '无法确认原工作树的创建基准，保留待核对');
  if (initialHead !== plan.baseSha) {
    try {
      // Orca may fast-forward the tracking ref immediately before adding the tree.
      await run('git', ['merge-base', '--is-ancestor', plan.baseSha, initialHead], tree.path);
    } catch (cause) {
      throw new Error('实际建树基准未证实是登记基准的快进，保留待核对', { cause });
    }
  }
  return { ...tree, head: initialHead };
}

async function recoverFromWorkspace(plan, run) {
  const listing = await orca(run, ['worktree', 'list', '--repo', 'id:' + plan.repoId], plan.repoPath);
  const matches = listing.result.worktrees.filter(tree => tree.branch === 'refs/heads/' + plan.branch);
  check(matches.length === 1 && !listing.result.truncated && matches[0].identity?.key, '原操作的工作树尚不能唯一确认');
  const identity = 'identity:' + matches[0].identity.key;
  const shown = await orca(run, ['worktree', 'show', '--worktree', identity], plan.repoPath);
  const tree = await initialTree(plan, shown.result.worktree, run);
  check(tree.identity.key === matches[0].identity.key && tree.id === matches[0].id, '原工作树身份已变化');
  const { result: { agents } } = await orca(run, ['agent', 'list', '--worktree', identity], plan.repoPath);
  const [agent] = agents;
  check(agents.length === 1 && agent.kind === 'chat' && agent.agent === 'claude' &&
    sessionIdFormat.test(agent.orcaSessionId) && agent.worktreeId === tree.id,
    '原工作树的 Claude 会话尚不能唯一确认');
  const session = 'orca_session_id:' + agent.orcaSessionId;
  const [location, journal] = await Promise.all([
    orca(run, ['agent', 'show', session], plan.repoPath),
    orca(run, ['agent', 'read', session, '--limit', '100'], plan.repoPath),
  ]);
  const places = location.result.places;
  const history = journal.result;
  const first = history.entries?.find(entry => entry.kind === 'message' && entry.role === 'user');
  check(location.result.orcaSessionId === agent.orcaSessionId && places?.length === 1 &&
    places[0].worktreeId === tree.id && history.orcaSessionId === agent.orcaSessionId &&
    history.kind === 'chat' && history.agent === 'claude' && first?.text === plan.prompt,
    '未能从原会话回读本次工单的派发简报');
  return { ok: true, result: { worktree: tree,
    launch: { worktreeId: tree.id, outcome: { kind: 'structured', sessionId: agent.orcaSessionId },
      prompt: { outcome: 'journaled' } } },
    recovery: { source: 'orca-workspace-session-readback', operationId: plan.operationId,
      observedHead: shown.result.worktree.head, initialHeadSource: 'git-branch-creation-reflog' } };
}

/** The caller durably records a single launch intent. Recovery never issues a fresh create. */
export async function prepareIssueWorktree(plan, { recover = false, nativeOperationId, run = command } = {}) {
  let observedOperationId = nativeOperationId;
  try {
    const repo = await sourceRepo(plan.repository, run, plan.repoId);
    check(repo.id === plan.repoId && repo.path === plan.repoPath, '登记后的 Orca 源仓库身份已改变');
    if (recover && !nativeOperationId) return await recoverFromWorkspace(plan, run);
    if (!recover) {
      const branches = await run('git', ['branch', '--list', '--format=%(refname)', plan.branch], plan.repoPath);
      check(!branches.trim(), '指定工单分支已存在，不能启动新的执行者');
    }
    const args = ['worktree', 'create', '--repo', 'id:' + plan.repoId, '--name', plan.workflowId,
      '--branch', plan.branch, '--base-branch', plan.baseRef, '--issue', String(plan.issue), '--comment', marker(plan),
      '--no-parent', '--setup', 'skip', '--surface', 'chat', '--agent', 'claude', '--prompt', plan.prompt];
    if (recover) args.push('--retry-launch', nativeOperationId);
    let receipt;
    try {
      receipt = await orca(run, args, plan.repoPath);
    } catch (error) {
      if (recover) return await recoverFromWorkspace(plan, run);
      throw error;
    }
    const { worktree, launch } = receipt.result;
    if (launch?.operationId) {
      check(!nativeOperationId || nativeOperationId === launch.operationId, 'Orca 返回了另一项启动操作');
      observedOperationId = launch.operationId;
    }
    const tree = await initialTree(plan, worktree, run);
    check(launch?.worktreeId === tree.id && launch.outcome?.kind === 'structured' &&
      sessionIdFormat.test(launch.outcome.sessionId) && launch.prompt?.outcome === 'journaled',
      'Claude 会话绑定或原简报投递尚未确认');
    return { ...receipt, result: { ...receipt.result, worktree: tree },
      ...(tree.head !== worktree.head || tree.head !== plan.baseSha
        ? { recovery: { source: 'git-branch-creation-reflog', observedHead: worktree.head, plannedHead: plan.baseSha } } : {}) };
  } catch (cause) {
    const error = new Error(`工单启动待核对：${cause.message}`, { cause });
    error.code = 'ISSUE_WORKTREE_PENDING';
    if (observedOperationId || cause.operationId) error.operationId = observedOperationId || cause.operationId;
    throw error;
  }
}
