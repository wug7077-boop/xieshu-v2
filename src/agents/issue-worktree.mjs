import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { check, command, configuredAgent, orca, orcaModelArgs, sourceRepo, sessionIdFormat, journaledSession } from './native-orca.mjs';
import { inspectWorkspace, startWorkspaceWriter, writerWorkspace } from './workspace-writer.mjs';
import { applyWorktreeDisplayName } from './worktree-name.mjs';
import { communicationTargetArgs } from '../domain/communication.mjs';
import { issueCardBrief } from '../domain/issue-card.mjs';
import { worktreeMarker } from '../domain/worktree-naming.mjs';
import { isAgentAllowedForRole } from '../platform/contracts/agent-profiles.mjs';

const sha = /^[a-f0-9]{40}$/;

// 提示按实际授权分支生成：只有本会话会成为线程绑定的主 Agent 时才要求访问任务对话。
function conversationBrief({ control, thread, owner, readOnly }) {
  if (!control) return [];
  if (owner) return [
    `本工单的任务对话已绑定原主会话 ${owner}。本会话不是该会话，不会获得沟通授权。`,
    '不要尝试访问任务对话，也不要反复重试；需要用户决定时把问题写进收尾报告。',
    readOnly
      ? `把逐条验收结论（每条的实际结果与证据位置）写进收尾报告，并在报告开头写明：任务对话由原主会话 ${owner} 承接，本结论请由其或控制端转述到任务对话。`
      : `把开工进展、阻塞和办理结果写进收尾报告，并在报告开头写明：任务对话由原主会话 ${owner} 承接，本报告的进展与结果请由其或控制端转述。`,
    '若线程属于另一主会话，保留原绑定并在收尾报告里说明。',
  ];
  return [
    '在原 Orca 会话使用本工单的凭据收发任务对话事件。先执行以下命令确认线程归属。',
    `${control} show ${thread}`,
    '若返回尚未获得沟通授权，等待约 15 秒后沿同一命令再核对一次；仍不可用就停止重试，把进展、阻塞和结果写进收尾报告，由协调者或控制端转述。',
    readOnly
      ? '确认本会话是绑定的主 Agent 后，逐条对照验收条件做只读核对，把结论（每条的实际结果与证据位置）作为一条消息发到任务对话。这条消息就是结束回执，发出后无需等待批准。'
      : '确认本会话是绑定的主 Agent 后，把实际开工进展、阻塞和办理结果发到任务对话。每条业务消息使用稳定操作键，结果不明时沿同键重试。',
    `${control} message ${thread} --operation-key <本次消息的操作键> --text '<实际进展、阻塞或结果>'`,
    readOnly
      ? '需要用户决定时用 communication ask；结论发出后即结案。若线程属于另一主会话，保留原绑定并在当前会话说明。'
      : '需要用户决定时用 communication ask；回传已有事件的办理结果时用 --reply-to 关联原序号。核对返回的事件序号，作为发出记录。\n若线程属于另一主会话，保留原绑定并在当前会话说明。',
  ];
}

function issueDeliveryBrief(workflowId, baseSha) {
  return [
    '登记基准 ' + baseSha + '。如建树时基线快进，另记实际建树起点。',
    '自行安排探索、实现、复现和验证的顺序，可以先试实现再取证。',
    '修复交卷时，关联登记基准上的原反例、同一输入在候选上的结果及相关回归。原反例与记载有差异时，先核对版本、夹具和环境，记录差异及受影响的验收项。纯新增能力提供对应验收项的行为证据。',
    '从工单实际使用的入口验证改动。例如交付续办要在原任务上恢复一次，页面操作要核对操作后的结果。记录实际运行的命令或步骤、可见结果、外部替身和未验证项。',
    '逐项回报以下四列。结果和证据对应同一候选完整 SHA，发布后由评审从平台按同一 SHA 回读 PR 和 CI 证据。',
    '| AC 编号 | 候选完整 SHA | 实际结果 | 证据 |',
    '仍可满足已定稿的契约和验收条件时，沿原 Run、原工作树和本会话返修，可以更换实现。换版后在新 SHA 上重核受影响的验收项，旧 SHA 的行标为作废。',
    '即使已收到返修反馈，若可复现证据表明必须变更已定稿的目标、范围、对外契约或验收条件，停止回报候选。在本会话写明登记基准、可复现输入、复核命令与实际结果、冲突条目和待决定的行为，由主 Agent 沿原定稿入口提请维护者重审。',
    `停报时使用以下格式作为最终回复的裸文本末行：\nXIESHU_BLOCKED ${workflowId} <具体原因>`,
    '进入待批准后，若只缺证据，在原 SHA 上补齐。需改代码或冻结依据时，停止回报新候选，由操作员沿既有写入权收口、重审和续办规则办理。',
  ];
}

/** Resolve the local resource and record the observed baseline before the native host refreshes its tracking ref. */
export async function planIssueWorktree({
  repository, issue, baseBranch, workflowId, allowedPaths, issueTitle, issueCard, pathPolicyDigest, pathMode,
  displayTitle = issueTitle, enableDisplayName = true, enableGitHooks = false, communicationControlRoot, acceptance, taskConversation,
  resolveConversation = () => taskConversation, containerId, instanceId, projectId, agentProfile,
}, { run = command } = {}) {
  const repo = await sourceRepo(repository, run);
  const baseRef = 'refs/remotes/origin/' + baseBranch;
  const baseSha = (await run('git', ['rev-parse', '--verify', baseRef + '^{commit}'], repo.path)).trim();
  check(sha.test(baseSha), '缺少 Orca 源仓库的完整基准提交');
  const operationId = randomUUID();
  const issueUrl = `https://github.com/${repository}/issues/${issue}`;
  const communication = communicationControlRoot &&
    `npm --prefix '${communicationControlRoot.replaceAll("'", "'\\''")}' run --silent project -- communication`;
  const thread = `${repository} ${communicationTargetArgs({issue, containerId, instanceId, projectId})}`;
  const readOnly = acceptance === 'read-only';
  const introduction = [
    readOnly
      ? `协枢任务 ${workflowId}，工单 ${issueUrl}（${issueTitle}）。本次是只读验收：只读取与核对，不修改工作树文件、不提交、不推送、不创建 PR。`
      : `协枢任务 ${workflowId}，工单 ${issueUrl}（${issueTitle}）。`,
    ...(!readOnly ? [pathMode === 'strict' ? '只在当前工作树的允许路径内实施：' + allowedPaths.join('、') +
        '。超出范围的改动会在发布前被拒绝。提交前提示敏感路径，发布门禁会拦截敏感历史。'
      : pathPolicyDigest ? '按工单目标与验收条件实施，PR 按实际 diff 审查。提交前提示敏感路径，发布门禁会拦截敏感历史。'
      : issueCard ? '只在当前工作树的允许路径内实施：' + allowedPaths.join('、') + '。'
      : `请先阅读该工单需求，只在当前工作树的允许路径内实施：${allowedPaths.join('、')}。`] : []),
    ...issueCardBrief(issueCard, undefined, pathPolicyDigest && '以下为登记时固定的工单资料。'),
  ];
  const instructions = readOnly
    ? ['可以运行只读核对和既有测试来取证，但不要提交、推送或创建 PR。结论以任务对话消息为准。',
      `本次启动标记 ${operationId}。本次不产生候选：最终回复末行不要写 XIESHU_CANDIDATE。`]
    : [...issueDeliveryBrief(workflowId, baseSha),
      '候选交卷须具备验收所需的验证结果和本地提交，回报的完整 SHA 与工作树 HEAD 一致。推送、创建 PR 和合并由协枢办理。',
      `本次启动标记 ${operationId}。交付候选时将 XIESHU_CANDIDATE ${workflowId} <完整SHA> 作为最终回复的裸文本末行。`];
  const displayName = enableDisplayName && Number.isSafeInteger(issue) && issue > 0 && typeof displayTitle === 'string' &&
    displayTitle.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(displayTitle)
    ? `#${issue} ${displayTitle.trim()}` : undefined;
  const conversation = conversationBrief({ control: communication, thread, owner: resolveConversation()?.owner, readOnly });
  const prompt = [...introduction, ...conversation, ...instructions].join('\n');
  return { writerProtocol: 1, ...(readOnly && {role: 'read-only-acceptance'}), repository, issue, workflowId, operationId, repoId: repo.id, repoPath: repo.path,
    ...(agentProfile && {agent: agentProfile.agent, model: agentProfile.model ?? null, effort: agentProfile.effort ?? null}),
    ...(displayName && {displayName}), enableGitHooks: enableGitHooks === true,
    branch: 'xieshu/' + workflowId, baseRef, baseSha, prompt };
}

const marker = plan => worktreeMarker('intake', plan.operationId);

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

async function findIssueTree(plan, run) {
  const listing = await orca(run, ['worktree', 'list', '--repo', 'id:' + plan.repoId], plan.repoPath);
  const matches = listing.result.worktrees.filter(tree => tree.branch === 'refs/heads/' + plan.branch);
  check(matches.length === 1 && !listing.result.truncated && matches[0].identity?.key, '原操作的工作树尚不能唯一确认');
  const identity = 'identity:' + matches[0].identity.key;
  const shown = await orca(run, ['worktree', 'show', '--worktree', identity], plan.repoPath);
  const tree = await initialTree(plan, shown.result.worktree, run);
  check(tree.identity.key === matches[0].identity.key && tree.id === matches[0].id, '原工作树身份已变化');
  return {tree, observedHead: shown.result.worktree.head};
}

async function recoverFromWorkspace(plan, run, agent) {
  const {tree, observedHead} = await findIssueTree(plan, run);
  const sessionId = await journaledSession(tree, plan.repoPath, plan.prompt, run, {agent});
  return { ok: true, result: { worktree: tree,
    launch: { worktreeId: tree.id, outcome: { kind: 'structured', sessionId },
      prompt: { outcome: 'journaled' } } },
    recovery: { source: 'orca-workspace-session-readback', operationId: plan.operationId,
      observedHead, initialHeadSource: 'git-branch-creation-reflog' } };
}

// 命名结果随回执交给控制端落库；失败不阻塞开工。
async function setIssueDisplayName(plan, tree, run) {
  if (!plan.displayName) return {tree, naming: {status: 'skipped', reason: 'plugin-disabled'}};
  if (tree.displayName === plan.displayName) {
    return {tree, naming: {status: 'confirmed', reason: 'already-set', displayName: plan.displayName}};
  }
  const naming = await applyWorktreeDisplayName({identity: tree.identity.key, name: plan.displayName,
    marker: marker(plan), branch: tree.branch, cwd: plan.repoPath}, {run});
  if (naming.status !== 'confirmed') {
    console.warn(`[${plan.workflowId}] Orca 工作树显示名待补 ${naming.reason} ${JSON.stringify(naming.detail ?? '')}`);
  }
  return {tree: naming.status === 'confirmed' ? {...tree, displayName: naming.displayName} : tree, naming};
}

const PRE_CREATE_READ = Symbol('pre-create-read');

async function readBeforeCreate(stage, read) {
  try {
    return await read();
  } catch (cause) {
    if (cause?.operationId) throw cause;
    throw Object.assign(new Error(cause?.message || String(cause), { cause }), { [PRE_CREATE_READ]: stage });
  }
}

async function verifySourceRepoBeforeCreate(plan, run) {
  const { result } = await readBeforeCreate('orca-repo-list', async () => {
    const reply = await orca(run, ['repo', 'list']);
    if (!Array.isArray(reply?.result?.repos)) throw new Error('Orca 未返回有效的仓库列表');
    return reply;
  });
  const key = 'github.com/' + plan.repository.toLowerCase();
  const matches = result.repos.filter(repo => (!plan.repoId || repo.id === plan.repoId) && repo.kind === 'git' &&
    repo.gitRemoteIdentity?.remoteName === 'origin' &&
    repo.gitRemoteIdentity?.canonicalKey?.toLowerCase() === key);
  check(!result.truncated && matches.length === 1 && matches[0].id && path.isAbsolute(matches[0].path),
    '需要唯一对应此 GitHub 仓库的本地 Orca 源仓库');
  const repo = matches[0];
  check(repo.id === plan.repoId && repo.path === plan.repoPath, '登记后的 Orca 源仓库身份已改变');
  const origin = (await readBeforeCreate('git-remote-origin', () =>
    run('git', ['remote', 'get-url', 'origin'], repo.path))).trim();
  const match = /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:[^/@]+@)?github\.com\/|(?:git@)?github\.com:)([^/?#]+\/[^/?#]+?)(?:\.git)?$/i.exec(origin);
  check(match?.[1].toLowerCase() === plan.repository.toLowerCase(), 'Orca 登记与源仓库的 Git origin 不一致');
  return repo;
}

async function prepareClaimedIssueTree(plan, profile, modelArgs, recover, run, binding, noteNaming, reserveReadonlyLaunch, withReadonlyLaunch, nativeOperationId, markCreateAttempted) {
  const {agent} = profile;
  let tree, observedHead, naming;
  if (recover) {
    ({tree, observedHead} = await findIssueTree(plan, run));
  } else {
    const branches = await readBeforeCreate('git-branch-list', () =>
      run('git', ['branch', '--list', '--format=%(refname)', plan.branch], plan.repoPath));
    check(!branches.trim(), '指定工单分支已存在，保留原操作待核对');
    markCreateAttempted();
    const { result } = await orca(run, ['worktree', 'create', '--repo', 'id:' + plan.repoId, '--name', plan.workflowId,
      '--branch', plan.branch, '--base-branch', plan.baseRef, '--issue', String(plan.issue),
      '--comment', marker(plan), '--no-parent', '--setup', 'skip'], plan.repoPath);
    observedHead = result.worktree?.head;
    tree = await initialTree(plan, result.worktree, run);
    ({tree, naming} = await setIssueDisplayName(plan, tree, run));
    // 命名结果在建树后立即交给控制端落库：之后的启动待核对或进程中断都不会丢掉这次尝试。
    await noteNaming?.(tree, naming);
  }
  const project = {repository: plan.repository, baseBranch: plan.baseRef.slice('refs/remotes/origin/'.length)};
  const readOnly = plan.role === 'read-only-acceptance';
  const target = await (readOnly ? inspectWorkspace : writerWorkspace)(project, tree.identity.key, run);
  checkTree(plan, target.tree);
  if (readOnly) {
    check(reserveReadonlyLaunch && withReadonlyLaunch, '只读验收须在登记库绑定工作树与启动意图');
    reserveReadonlyLaunch({...target.resource, operationKey: plan.operationId});
    return withReadonlyLaunch(async (state, markAttempt) => {
      const {result: sessions} = await orca(run, ['agent', 'list', '--worktree', 'identity:' + tree.identity.key], plan.repoPath);
      check(!sessions.truncated && Array.isArray(sessions.agents), '未能完整核对只读验收树会话');
      if (sessions.agents.length || state.sessionId) {
        const receipt = await recoverFromWorkspace(plan, run, agent);
        check(!state.sessionId || receipt.result.launch.outcome.sessionId === state.sessionId, '原只读会话已变化');
        return {...receipt, role: plan.role};
      }
      check(!state.nativeOperationId || !nativeOperationId || state.nativeOperationId === nativeOperationId,
        '原只读会话的 Orca 操作键已变化');
      const retry = state.nativeOperationId ?? nativeOperationId;
      check(!state.awaitingReceipt || retry, '只读会话已发起，等待原会话回执');
      const args = ['agent', 'launch', '--worktree', 'identity:' + tree.identity.key,
        '--agent', agent, ...modelArgs, '--surface', 'chat', '--prompt', plan.prompt, ...(retry ? ['--retry-launch', retry] : [])];
      markAttempt(plan.operationId);
      const {result: launch} = await orca(run, args, plan.repoPath);
      if (launch.worktreeId !== tree.id || launch.outcome?.kind !== 'structured' ||
          !sessionIdFormat.test(launch.outcome.sessionId) || launch.prompt?.outcome !== 'journaled' ||
          (retry && launch.operationId && launch.operationId !== retry)) {
        throw Object.assign(new Error('只读会话回执待核对'), {operationId: retry ?? launch.operationId});
      }
      return {ok: true, role: plan.role, result: {worktree: tree, launch, naming}};
    });
  }
  // 任务绑定由控制端按原建树基准给出，随 claim 首次登记写入；是否绑定由控制端决定，这里不读取开关。
  const owner = {workflowId: plan.workflowId, sliceId: 'delivery', operationId: plan.operationId, binding: binding?.(tree.head)};
  const writer = await startWorkspaceWriter(target, owner, plan.prompt, run, profile);
  if (writer.status !== 'confirmed') {
    throw Object.assign(new Error('工作树写入权待核对：' + (writer.reason ?? writer.status)), {writer});
  }
  const launch = {worktreeId: tree.id, outcome: {kind: 'structured', sessionId: writer.holder.sessionId},
    prompt: {outcome: 'journaled'}};
  return {ok: true, result: {worktree: tree, launch, naming}, writer,
    ...((recover || tree.head !== observedHead || tree.head !== plan.baseSha) && {recovery: {
      source: writer.confirmationSource, operationId: plan.operationId, observedHead, plannedHead: plan.baseSha,
      initialHeadSource: 'git-branch-creation-reflog'}})};
}

/** A completed reply does not detach a chat. Verify the known session's location as well as the workspace. */
export async function readonlySessionDetached({resourceKey, data: {sessionId, awaitingReceipt}}, run = command) {
  if (sessionId ? !sessionIdFormat.test(sessionId) : awaitingReceipt !== true) return false;
  const read = (program, args, cwd) => run(program, args, cwd, {timeout: 5000});
  try {
    const {result: listing} = await orca(read, ['agent', 'list', '--worktree', 'identity:' + resourceKey]);
    if (listing.truncated || !Array.isArray(listing.agents) || listing.agents.length) return false;
    if (!sessionId) return true;
    const {result: location} = await orca(read, ['agent', 'show', 'orca_session_id:' + sessionId]);
    return location.orcaSessionId === sessionId && Array.isArray(location.places) && location.places.length === 0;
  } catch { return false; }
}

/** The caller durably records a single launch intent. Recovery never issues a fresh create. */
export async function prepareIssueWorktree(plan, { recover = false, nativeOperationId, run = command, binding, noteNaming, reserveReadonlyLaunch, withReadonlyLaunch } = {}) {
  let observedOperationId = nativeOperationId;
  let createAttempted = recover;
  const markCreateAttempted = () => { createAttempted = true; };
  try {
    const agent = plan.agent ?? configuredAgent();
    if (plan.role === 'read-only-acceptance') {
      check(isAgentAllowedForRole('acceptance', agent), '只读验收需要 PreToolUse 护栏（claude、codex 或 antigravity），当前 Agent 为 ' + agent);
    }
    const profile = {agent, model: plan.model, effort: plan.effort};
    const modelArgs = orcaModelArgs(profile);
    if (recover) {
      const repo = await sourceRepo(plan.repository, run, plan.repoId);
      check(repo.id === plan.repoId && repo.path === plan.repoPath, '登记后的 Orca 源仓库身份已改变');
    } else {
      await verifySourceRepoBeforeCreate(plan, run);
    }
    if (plan.writerProtocol === 1) return await prepareClaimedIssueTree(plan, profile, modelArgs, recover, run, binding, noteNaming, reserveReadonlyLaunch, withReadonlyLaunch, nativeOperationId, markCreateAttempted);
    // Persisted plans from before writer claims used one native create-and-launch operation.
    check(plan.writerProtocol === undefined, '未知的工作树启动版本');
    if (recover && !nativeOperationId) return await recoverFromWorkspace(plan, run, agent);
    if (!recover) {
      const branches = await readBeforeCreate('git-branch-list', () =>
        run('git', ['branch', '--list', '--format=%(refname)', plan.branch], plan.repoPath));
      check(!branches.trim(), '指定工单分支已存在，不能启动新的执行者');
    }
    const args = ['worktree', 'create', '--repo', 'id:' + plan.repoId, '--name', plan.workflowId,
      '--branch', plan.branch, '--base-branch', plan.baseRef, '--issue', String(plan.issue), '--comment', marker(plan),
      '--no-parent', '--setup', 'skip', '--surface', 'chat', '--agent', agent, ...modelArgs, '--prompt', plan.prompt];
    if (recover) args.push('--retry-launch', nativeOperationId);
    let receipt;
    markCreateAttempted();
    try {
      receipt = await orca(run, args, plan.repoPath);
    } catch (error) {
      if (recover) return await recoverFromWorkspace(plan, run, agent);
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
    const preCreateReadStage = !recover && !createAttempted && !observedOperationId && !cause.operationId && !cause.writer
      ? cause[PRE_CREATE_READ]
      : undefined;
    const error = new Error(`工单启动待核对：${cause.message}`, { cause });
    error.code = 'ISSUE_WORKTREE_PENDING';
    if (preCreateReadStage) {
      error.preCreateReadUnavailable = true;
      error.preCreateReadStage = preCreateReadStage;
    }
    if (cause.writer) error.writer = cause.writer;
    if (observedOperationId || cause.operationId) error.operationId = observedOperationId || cause.operationId;
    throw error;
  }
}
