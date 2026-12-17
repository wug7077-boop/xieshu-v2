import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { communicationError } from '../domain/communication.mjs';
import { normalizeIssueDelegation } from '../domain/issue-delegation.mjs';
import { reviewerBrief, REVIEW_WORKSPACE_ROLE } from '../domain/issue-review.mjs';
import { WORKER_REPORT_SUBJECT } from '../domain/issue-worker-report.mjs';
import { bindPathPolicy, bindWorktreeScope, matchesPathPolicyBinding, sensitivePaths } from '../domain/path-policy.mjs';
import { matchesPath, projectDigest } from '../domain/project.mjs';
import { check, command, liveOrcaTerminalHandle, nativeWriteUnsent, sessionIdFormat } from '../agents/native-orca.mjs';
import { delegationParent, prepareDelegationTree } from '../agents/delegation-worktree.mjs';
import { readCandidate } from '../agents/orca.mjs';
import { coordinatorHandleFormat, createOrcaRun, inspectOrcaWorkerLifecycle, observeOrcaWorker, recoverOrcaRun, startOrcaWorker, terminalHandleFormat } from '../agents/worker-dispatch.mjs';
import { readWorkspaceLaunch, refusedWorkspaceLaunch, startWorkspaceWriter, workspaceBinding } from '../agents/workspace-writer.mjs';
import { candidateCount, readCandidateRound } from './issue-candidate-count.mjs';
import { communicationService } from './communication.mjs';
import { candidateAcceptance, dispatchDualCandidate, dualCandidateReadback, selectDualCandidate } from './dual-candidate.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { isDualCandidateEnabled, isIssueReviewEnabled, isProjectGitHooksEnabled, isWorktreeDisplayNameEnabled } from './config-read.mjs';
import { requireCurrentPathScopeHooks } from './project-git-hooks.mjs';
import { delegationTreeNaming, recordTreeNaming } from './worktree-naming.mjs';
import { classifyDeliveryReviewFailure, currentIssueReview, deliveryIssueReview, independentReviewer, issueReviewStatus, recordIssueReview } from './issue-review.mjs';
import { collectIssueWorkerMail } from './issue-worker-mail.mjs';

const quoteShell = value => `'${String(value).replaceAll("'", "'\\''")}'`;
function defaultReviewSubmitCommand() {
  const projectCli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
  return `${[process.execPath, projectCli].map(quoteShell).join(' ')} communication submit-review`;
}

const coordinatorUnavailable = 'Orca 后台派工需要可用协调终端（4330 发件终端不可用或未配置 XIESHU_ORCA_COORDINATOR_HANDLE）';
const coordinatorPreparations = new Map();

export function issueDelegationThread(store, threadId, actor) {
  const thread = store.communicationThread(threadId);
  if (!thread?.issue || actor?.role !== 'agent' || actor.session !== thread.sessionId) {
    throw communicationError(403, 'delegation-owner-required', '只有本单绑定的 Issue 主 Agent 可办理委托');
  }
  return thread;
}

function view(record) {
  const {brief, treeAttempted, treeAttemptId, target, coordinator, coordinatorRunId, coordinatorRunRequestId, pendingRun,
    requireTerminalCoordinator, ...rest} = record;
  if (!target) return rest;
  const {gitDir, ...worktree} = target;
  return {...rest, worktree};
}

export function issueDelegationReadback(store, threadId, actor) {
  const thread = issueDelegationThread(store, threadId, actor);
  const records = store.issueDelegations(threadId);
  const rounds = store.issueCandidateRounds(threadId);
  const events = rounds.some(round => round.dualPlan) ? store.communicationEvents(threadId) : [];
  const selected = records.findLast(record => record.scope.review?.mode === 'full' && record.owner.mainSessionId === thread.sessionId);
  return {thread, delegations: records.map(view), rounds: rounds.map(record => {
    const {dualPlan, selections, ...round} = record;
    return dualPlan ? {...round, dualCandidate: dualCandidateReadback(record, records, events)} : round;
  }),
    ...(selected && {review: issueReviewStatus(store, records, selected, undefined, thread.containerId)})};
}

function currentTask(store, threadId, actor, intake, binding) {
  const thread = issueDelegationThread(store, threadId, actor);
  const {repository, issue, workflowId, profileDigest} = intake;
  const project = store.get(repository);
  const reservation = store.operation(repository, workflowId + '-intake');
  if (threadId !== workflowId || thread.issue !== issue || thread.repository !== repository.toLowerCase() ||
      binding.workflowId !== workflowId || binding.repository !== repository || binding.issue !== issue ||
      !/^[a-f0-9]{40}$/.test(binding.baseSha) ||
      !project || !['active', 'paused'].includes(project.state) || projectDigest(project.profile) !== profileDigest ||
      reservation?.type !== 'issueTaskIntake' || reservation.state !== 'reserved' ||
      reservation.profileDigest !== profileDigest || reservation.onboardPlan !== project.onboardPlan) {
    throw communicationError(403, 'delegation-not-authorized', '当前会话、普通工单登记或原 Run 的项目授权不匹配');
  }
  const policy = reservation.managed?.pathPolicy;
  if (policy ? !matchesPathPolicyBinding(policy, repository, workflowId, binding.pathPolicyDigest) :
    binding.pathPolicyDigest !== undefined) {
    throw communicationError(403, 'delegation-policy-mismatch', '委托无法核对开工时固定的路径授权');
  }
  return {thread, profile: project.profile, policy: policy ?? bindWorktreeScope(repository, workflowId, project.profile.allowedPaths)};
}

function authorizedScope(request, binding, policy, { diffBaseSha = binding.baseSha, respectSeverity = true, retrySummary } = {}) {
  const strict = policy.mode === 'strict' || Boolean(policy.allowlist);
  const paths = request.paths ?? (strict ? policy.allowlist : null);
  const outside = strict && paths.filter(path => !policy.allowlist.some(rule => matchesPath(rule, path)));
  const sensitive = request.kind === 'candidate' && paths && [
    ...sensitivePaths(policy, paths.filter(path => !path.endsWith('/'))).map(item => item.path),
    ...paths.filter(path => path.endsWith('/') && (policy.floor?.deny.some(rule => matchesPath(rule, path)) ||
      policy.rules.some(rule => matchesPath(rule.path, path)))),
  ];
  if (outside?.length || sensitive?.length) {
    throw communicationError(403, 'delegation-outside-scope', '委托路径超出本单开工时固定的授权',
      {paths: [...new Set([...(outside || []), ...(sensitive || [])])]});
  }
  const {mode = 'full', source} = request.review ?? {};
  const normalizedRetry = typeof retrySummary === 'string' && retrySummary.trim()
    ? retrySummary.trim().slice(0, 500)
    : undefined;
  return {kind: request.kind, objective: request.objective, paths, baseSha: request.sha ?? binding.baseSha,
    ...(request.kind === 'review' && {review: {mode, diffBaseSha,
      ...(binding.sessionId && {executorSessionId: binding.sessionId}),
      ...(source && {source}),
      ...(respectSeverity === false && {respectSeverity: false}),
      ...(normalizedRetry && {retrySummary: normalizedRetry})}})};
}

function sameWork(left, right) {
  return left.kind === right.kind && left.baseSha === right.baseSha &&
    left.review?.mode === right.review?.mode &&
    left.objective.replace(/\s+/gu, ' ') === right.objective.replace(/\s+/gu, ' ');
}

const REVIEW_CARD_SECTION_LIMIT = 6000;

function quotedCardSection(title, text, limit = REVIEW_CARD_SECTION_LIMIT) {
  if (typeof text !== 'string' || !text.trim()) return [];
  let content = text;
  if (content.length > limit) {
    content = content.slice(0, limit);
    const last = content.charCodeAt(content.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) content = content.slice(0, -1);
    content += '\n…（内容已截断，完整正文以登记工单为准）';
  }
  return [title, ...content.split('\n').map(line => '> ' + line)];
}

function frozenBrief(record, issueCard) {
  const {scope, owner, acceptance} = record;
  const details = [
    `协枢委托 ${record.operationId}｜${record.repository}#${record.issue}｜原工单 ${record.threadId}｜主会话 ${owner.mainSessionId}`,
    `本单受托角色 ${scope.kind}，基准 ${scope.baseSha}。`,
    '目标：' + scope.objective,
    scope.paths ? '授权范围：' + scope.paths.join('、') + '。' : '在本单目标范围内办理。',
  ];
  if (scope.review?.source) details.push('拟交付版本来源：' + scope.review.source);
  if (scope.review) {
    details.push(
      ...quotedCardSection('登记时固定的工单范围：', issueCard?.scope),
      ...quotedCardSection('登记时固定的排除（非目标）：', issueCard?.excluded),
    );
  }
  if (scope.kind !== 'candidate' && issueCard?.acceptance) {
    details.push('登记时固定的验收条件：', ...issueCard.acceptance.split('\n').map(line => '> ' + line));
  }
  if (scope.review) {
    return [...details, ...reviewerBrief(record, {
      submitCommand: defaultReviewSubmitCommand(),
      retryNotice: scope.review.retrySummary,
    })].join('\n');
  }
  if (scope.kind === 'candidate') {
    details.push(`本轮候选 ${record.slot}。完成后在当前工作树本地提交，回报完整 SHA、测试与验收证据。`);
    if (acceptance === scope.objective) details.push('按上述目标逐项回报实际结果、证据与未完成项。');
    else details.push('本轮共同验收目标，逐项回报实际结果、证据与未完成项：', ...acceptance.split('\n').map(line => '> ' + line));
    details.push(`最终答复末行写 XIESHU_CANDIDATE ${record.threadId} <完整SHA>。交卷报告的 candidate 字段带同一标记。`);
  } else {
    if (issueCard?.acceptance) details.push('以工单卡验收条件为准。若与上方目标冲突，请在回报中明确指出偏差。');
    details.push('仅在此次独立工作树调查、测试或审查，保留原候选和主树，回报基准、发现与证据。');
  }
  details.push(
    `用原生派发提示中的 Orca send 参数向原委托的 Run 收件箱报告，保留原发送身份、--task-id、--dispatch-id，主题为「${WORKER_REPORT_SUBJECT}」。`,
    `报文正文是 JSON，例如 {"key":"first-check","delegationId":"${record.operationId}","report":{"sessionId":"<你的 Orca 会话 UUID>","state":"checkpoint","note":"<说明>","outputs":[{"kind":"artifact","reference":"<产物定位>"}]}}。`,
    '本单报告支持 checkpoint、needs_input、stuck 和 done。同一报告重投沿用原 key。原生完成仍用 worker_done 和对应 outcome。',
    '只向本单主 Agent 交回结果。不要占用其他工作树、另行派工、推送、建 PR 或合并。',
  );
  return details.join('\n');
}

async function proveCommit(ctx, scope) {
  if (scope.baseSha === ctx.binding.baseSha) return;
  const parent = await ctx.parent();
  const refs = [parent.tree.branch];
  for (const delegation of ctx.store.issueDelegations(ctx.thread.threadId)) {
    if (delegation.assignee && delegation.slot && delegation.target && isDeepStrictEqual(delegation.owner, ctx.owner)) {
      try {
        const target = await prepareDelegationTree(ctx.profile, parent, delegation, null, ctx.run);
        refs.push(target.tree.branch);
      } catch { /* An unavailable candidate tree supplies no evidence of authority. */ }
    }
  }
  for (const ref of refs) {
    try {
      await ctx.run('git', ['merge-base', '--is-ancestor', scope.baseSha, ref], parent.tree.path);
      return;
    } catch (error) {
      if (error.code !== 1 && error.code !== 128) throw error;
    }
  }
  throw communicationError(403, 'delegation-outside-ref', '指定的完整 SHA 不属于本单原工作树或已确认候选');
}

async function proveSelectedVersion(ctx, sha, source) {
  const parent = await ctx.parent();
  const {tree} = source ? await prepareDelegationTree(ctx.profile, parent, source, null, ctx.run) : parent;
  try {
    await ctx.run('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', ctx.binding.baseSha, sha], tree.path);
    await ctx.run('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', sha, tree.branch], tree.path);
  } catch (error) {
    if (error.code !== 1 && error.code !== 128) throw error;
    throw communicationError(403, 'candidate-selection-outside-ref', '拟交付 SHA 须沿共同基线并归属于所选候选或原工单分支');
  }
}

function callerCoordinator(ctx, record) {
  if (sessionIdFormat.test(ctx.orcaCallerSessionId ?? '')) return 'orca_session_id:' + ctx.orcaCallerSessionId;
  if (!ctx.resolveCoordinatorHandle) return 'orca_session_id:' + (record.coordinatorSessionId ?? ctx.thread.sessionId);
}

async function resolveCoordinator(ctx, record, cwd) {
  const {orcaCoordinatorHandle} = ctx;
  const candidates = new Set([record.coordinator, orcaCoordinatorHandle].filter(handle => terminalHandleFormat.test(handle ?? '')));
  for (const handle of candidates) {
    if (await liveOrcaTerminalHandle(handle, ctx.run, cwd)) return handle;
  }
  if (!candidates.size && !record.requireTerminalCoordinator) {
    const chat = record.coordinator ?? callerCoordinator(ctx, record);
    if (chat?.startsWith('orca_session_id:') && coordinatorHandleFormat.test(chat)) return chat;
  }
  let handle;
  try { handle = await ctx.resolveCoordinatorHandle?.(); }
  catch { /* The pre-launch check below handles an unavailable service. */ }
  const verified = !candidates.has(handle) && await liveOrcaTerminalHandle(handle, ctx.run, cwd);
  check(verified, coordinatorUnavailable);
  return verified;
}

async function fulfillDelegation(ctx, record) {
  const {store, run} = ctx;
  const review = record.scope.review;
  const current = () => store.issueDelegations(record.threadId).find(item => item.operationId === record.operationId);
  function authorize() {
    ctx.authorize();
    if (review) {
      check(isIssueReviewEnabled(store, record.repository, ctx.containerId), '本仓候选审查已停用，沿原委托待审');
      const latest = current();
      check(latest.status !== 'withdrawn', '原审查委托已撤回');
      if (review.mode === 'full' && !latest.deliveryReview) {
        check(currentIssueReview(store.issueDelegations(record.threadId), record.owner)?.operationId === record.operationId,
          '主 Agent 已改选拟交付版本');
      }
    }
  }
  function save(fields, expectedPin) {
    return store.transaction(() => {
      const latest = current();
      if (latest.assignee || latest.status === 'withdrawn') return latest;
      if (expectedPin) {
        check(latest.coordinator === expectedPin.coordinator && latest.coordinatorRunId === expectedPin.coordinatorRunId &&
          latest.coordinatorRunRequestId === expectedPin.coordinatorRunRequestId &&
          isDeepStrictEqual(latest.pendingRun, expectedPin.pendingRun), '协调 Run 前置状态已变化');
      }
      check(!fields.target || !latest.target || isDeepStrictEqual(fields.target, latest.target),
        '原委托工作树身份已变化');
      const saved = {...latest, ...fields};
      store.putIssueDelegation(saved);
      return saved;
    });
  }
  // A late refusal cannot release a different attempt, a withdrawn job or a recorded receipt.
  function mayRetry(latest) {
    return latest && latest.status !== 'withdrawn' && !latest.assignee && !latest.receipt &&
      latest.repository === record.repository && latest.issue === record.issue &&
      isDeepStrictEqual(latest.owner, record.owner) && isDeepStrictEqual(latest.scope, record.scope);
  }
  function claimTree() {
    return store.transaction(() => {
      authorize();
      const latest = current();
      if (!mayRetry(latest) || latest.treeAttempted || latest.target) return false;
      const attemptId = randomUUID();
      store.putIssueDelegation({...latest, treeAttempted: true, treeAttemptId: attemptId});
      return attemptId;
    });
  }
  function resetTreeAttempt(attemptId) {
    if (typeof attemptId !== 'string' || !attemptId) return false;
    return store.transaction(() => {
      const latest = current();
      if (!mayRetry(latest) || latest.treeAttemptId !== attemptId || !latest.treeAttempted ||
          latest.target || latest.coordinatorRunId || latest.pendingRun) return false;
      const {treeAttempted: _attempted, treeAttemptId: _id, reason: _reason, ...rest} = latest;
      store.putIssueDelegation({...rest, status: 'reserved'});
      return true;
    });
  }

  const initial = current();
  if (initial?.assignee || initial?.status === 'withdrawn') return view(initial);

  // 候选委托树按委托范围收紧策略，绑定随 writer claim 首次登记。审查树不受管。
  const binding = record.scope.kind === 'candidate' && ctx.enableHooks
    ? {role: 'delivery', baseSha: record.scope.baseSha,
      pathPolicy: bindPathPolicy(record.repository, record.threadId, ctx.policy,
        record.scope.paths ? {mode: 'strict', paths: record.scope.paths} : {mode: 'open'})} : undefined;
  if (!ctx.readbackOnly) {
    await requireCurrentPathScopeHooks(record.repository, binding?.pathPolicy, {run,
      installationRequested: () => isProjectGitHooksEnabled(store, record.repository, ctx.containerId ?? 'single-pr-default')});
  }

  let reason, coordinatorPreparationFailed;
  try {
    const parent = await ctx.parent();
    const target = await prepareDelegationTree(ctx.profile, parent, record, claimTree, run,
      {enableDisplayName: ctx.enableDisplayName, readbackOnly: ctx.readbackOnly, resetCreate: resetTreeAttempt});
    if (!target) {
      const latest = current();
      if (mayRetry(latest) && !latest.treeAttempted && !latest.target) {
        return {status: 'unsent'};
      }
      return view(latest ?? record);
    }
    const bound = workspaceBinding(target);
    save({target: bound, treeAttemptId: undefined});
    if (!ctx.readbackOnly && target.naming) await recordTreeNaming(ctx.store, delegationTreeNaming(record, parent, target, target.naming), target.naming.result);
    let launchCoordinator;
    const intent = latest => ({operationKey: record.operationId, target: bound, agent: record.agent, model: record.model, effort: record.effort,
      brief: record.brief, coordinator: latest.coordinator ?? launchCoordinator ?? callerCoordinator(ctx, latest),
      ...(latest.coordinatorRunId && {runId: latest.coordinatorRunId}), allowTerminal: true});
    let assignee;
    async function observe() {
      try {
        const latest = current();
        assignee = await observeOrcaWorker(intent(latest), latest.receipt, run);
        if (review) check(independentReviewer(store.issueDelegations(record.threadId), record, assignee.sessionId),
          'Reviewer 必须是独立于主 Agent 和执行者的会话');
        return assignee.sessionId;
      } catch (error) {
        reason ??= error.message;
        throw error;
      }
    }
    async function launch() {
      const launchIntent = intent(current());
      let receipt, nativeOperationId;
      try {
        receipt = await startOrcaWorker(launchIntent, run);
      } catch (error) {
        reason = error.message;
        if (nativeWriteUnsent(error)) {
          if (launchIntent.coordinator?.startsWith('orca_session_id:') &&
              ['session_caller_chat_not_declarable', 'no_active_sender_terminal'].includes(error.nativeCode)) {
            save({requireTerminalCoordinator: true});
          }
          throw refusedWorkspaceLaunch(error);
        }
        if (error.operationId) nativeOperationId = error.operationId;
        if (error.receipt) save({receipt: error.receipt});
      }
      if (receipt) save({receipt});
      try {
        return await observe();
      } catch (error) {
        if (nativeOperationId && !error.operationId) error.operationId = nativeOperationId;
        throw error;
      }
    }

    const owner = {workflowId: record.threadId, sliceId: review ? REVIEW_WORKSPACE_ROLE : 'issue-delegation',
      operationId: record.operationId, binding};

    async function pinCoordinator(whileReserved) {
      function updatePin(expected, fields) {
        let saved;
        whileReserved(() => {
          saved = save(fields, expected);
          check(!saved.assignee && saved.status !== 'withdrawn', '原委托已变更');
        });
        return saved;
      }

      function confirmRun(expected, {runId, requestId}) {
        return updatePin(expected, {coordinator: expected.pendingRun.coordinator, coordinatorRunId: runId,
          coordinatorRunRequestId: requestId, pendingRun: undefined});
      }

      let latest = current();
      if (latest.pendingRun) {
        const runId = await recoverOrcaRun(latest.pendingRun, bound.path, run);
        // An empty list can overlap the original native mutation.
        check(runId, '原 Orca Run 创建回执待核对');
        latest = confirmRun(latest, {runId, requestId: latest.pendingRun.requestId});
      }
      const coordinator = await resolveCoordinator(ctx, latest, bound.path);
      if (!terminalHandleFormat.test(coordinator) || (latest.coordinator === coordinator && latest.coordinatorRunId)) return coordinator;
      const objective = `xieshu:${record.threadId}:${record.operationId}`;
      const pending = updatePin(latest, {pendingRun: {coordinator, objective}});
      let receipt;
      try { receipt = await createOrcaRun(coordinator, objective, bound.path, run); }
      catch (error) {
        const requestId = error.receipt?.requestId;
        if (typeof requestId === 'string' && requestId) {
          updatePin(pending, {pendingRun: {...pending.pendingRun, requestId}});
          // The CLI error may recommend replaying the mutation. We only read its receipt.
          throw new Error('原 Orca run-create 回执待核对', {cause: error});
        }
        if (nativeWriteUnsent(error)) updatePin(pending, {pendingRun: undefined});
        throw error;
      }
      confirmRun(pending, receipt);
      return coordinator;
    }

    const beforeLaunch = async whileReserved => {
      // Concurrent retries can both see a reserved writer. Share the preparation
      // in this process and let the durable writer claim admit one launch.
      let preparation = coordinatorPreparations.get(record.operationId);
      if (!preparation) {
        preparation = pinCoordinator(whileReserved).finally(() => coordinatorPreparations.delete(record.operationId));
        coordinatorPreparations.set(record.operationId, preparation);
      }
      try { launchCoordinator = await preparation; }
      catch (error) {
        coordinatorPreparationFailed = true;
        throw error;
      }
      const head = await run('git', ['rev-parse', '--verify', 'HEAD'], bound.path);
      check(head.trim() === record.scope.baseSha, '派工前委托工作树的 HEAD 已改变');
      if (ctx.beforeReviewLaunch) await ctx.beforeReviewLaunch();
      authorize();
    };
    let dualCandidateUnavailable = false;
    const launchReady = () => {
      // A local B reservation is not a native dispatch. Recheck the authoritative
      // switch in beginLaunch's reserved branch. A prior attempt goes straight
      // to readback without consulting the current switch.
      dualCandidateUnavailable = record.slot === 'B' &&
        !isDualCandidateEnabled(store, record.repository, ctx.containerId);
      if (dualCandidateUnavailable) return false;
      const latest = current();
      return Boolean(launchCoordinator) && latest.status !== 'withdrawn' && !latest.pendingRun &&
        (!latest.requireTerminalCoordinator || terminalHandleFormat.test(launchCoordinator)) &&
        (!terminalHandleFormat.test(launchCoordinator) ||
          (latest.coordinator === launchCoordinator && Boolean(latest.coordinatorRunId)));
    };
    const canResetLaunch = () => {
      const latest = current();
      return mayRetry(latest) && isDeepStrictEqual(latest.target, bound);
    };
    const writer = ctx.readbackOnly ? await readWorkspaceLaunch(target, owner, record.brief, observe)
      : await startWorkspaceWriter(target, owner, record.brief, run, {launch, reconcile: observe, beforeLaunch, launchReady, canResetLaunch});
    if (dualCandidateUnavailable) return {status: 'extension-unavailable'};
    if (writer.status === 'unsent') {
      const latest = current();
      return mayRetry(latest) ? writer : view(latest ?? record);
    }
    if (writer.status === 'confirmed') {
      if (!assignee) await observe();
      check(writer.holder.sessionId === assignee.sessionId, '原 Orca 承办会话与工作树写入权不一致');
      return view(save({assignee, status: 'assigned', reason: undefined}));
    }
    if (writer.status === 'launch-refused' || writer.reason === 'launch-preparation-changed') coordinatorPreparationFailed = true;
    reason ??= writer.reason ?? writer.status;
  } catch (error) {
    if (error.reviewGateRefusal) return error.reviewGateRefusal;
    reason ??= error.message;
  }
  const latest = current();
  if (latest?.assignee || latest?.status === 'withdrawn') return view(latest);
  if (coordinatorPreparationFailed && (record.deliveryGateKey || ctx.deliveryGateKey)) return {status: 'read-unavailable', reason};
  if (record.deliveryGateKey && !latest.treeAttempted && !latest.target) {
    return {...view(latest), status: 'read-unavailable', reason};
  }
  return view(save({status: 'pending-reconciliation', reason}));
}

function withdrawDelegation(ctx, request) {
  const {store, thread, owner} = ctx;
  return store.transaction(() => {
    const record = store.issueDelegations(thread.threadId)
      .find(item => item.operationId === request.delegationId);
    if (!record || !isDeepStrictEqual(record.owner, owner)) {
      throw communicationError(404, 'delegation-not-found', '本单当前主 Run 没有该委托');
    }
    if (record.scope.kind !== 'review') {
      throw communicationError(422, 'delegation-action-unsupported', '只有审查委托支持撤回');
    }
    if (record.reviewReceipt) {
      throw communicationError(409, 'review-conclusion-recorded', '原委托已交回审查结论，无需撤回');
    }
    if (record.status === 'withdrawn') return view(record);
    // 撤回只结束本条审查委托；交付仍按当前必审要求等待新的审查结论。
    const withdrawn = {...record, status: 'withdrawn', withdrawnAt: new Date().toISOString()};
    store.putIssueDelegation(withdrawn);
    return view(withdrawn);
  });
}

async function delegateOne(ctx, request, scope, slot, selection) {
  const {store, thread, owner} = ctx;
  const {threadId, issue} = thread;
  const fullReview = scope.review?.mode === 'full';
  const deliveryReview = ctx.deliveryReview === true;
  function prior(records, proposed, assigneeProfile) {
    if (deliveryReview) {
      if (ctx.deliveryGateKey) return records.find(item => item.deliveryGateKey === ctx.deliveryGateKey &&
        isDeepStrictEqual(item.owner, owner));
      const pinned = deliveryIssueReview(records, owner, scope.baseSha);
      if (pinned && pinned.status !== 'withdrawn') return pinned;
      if (proposed?.scope.baseSha === scope.baseSha && proposed.status !== 'withdrawn' &&
          proposed.scope.review.diffBaseSha === scope.review.diffBaseSha &&
          (proposed.scope.review.respectSeverity ?? true) === (scope.review.respectSeverity ?? true) &&
          isDeepStrictEqual(proposed.scope.paths, scope.paths)) {
        const {agent, model, effort} = assigneeProfile();
        if (proposed.agent === agent && (proposed.model ?? null) === model && (proposed.effort ?? null) === effort) return proposed;
      }
      return null;
    }
    const active = records.filter(item => item.status !== 'withdrawn');
    const candidate = proposed && proposed.status !== 'withdrawn' ? proposed : undefined;
    if (slot) {
      return active.find(item => item.round === request.round && item.slot === slot);
    }
    return active.find(item => !item.slot && item.key === request.key) ?? (fullReview
      ? candidate && sameWork(candidate.scope, scope) && candidate
      : active.find(item => !item.slot && sameWork(item.scope, scope)));
  }
  const originalReview = fullReview && currentIssueReview(store.issueDelegations(threadId), owner);
  const reserve = provedCommit => store.transaction(() => {
    ctx.authorize();
    let acceptance;
    if (slot) {
      const round = readCandidateRound(store, threadId, request.round);
      const current = round?.decisions.at(-1);
      if (!current || current.ref.eventId !== selection?.ref.eventId ||
          (slot === 'B' && (current.count !== 2 || !round.dualPlan?.slots.includes(slot))) ||
          !isDeepStrictEqual(round.scope, scope)) {
        throw communicationError(409, 'candidate-choice-changed', '本轮数量决定已变化，请沿原记录核对');
      }
      acceptance = round.dualPlan?.acceptance ?? candidateAcceptance(scope, ctx.issueCard);
    } else if (!deliveryReview && store.issueCandidateRounds(threadId).some(round => round.key === request.key)) {
      throw communicationError(409, 'delegation-conflict', '原委托键已绑定候选轮次，请沿原轮次核对');
    }
    const records = store.issueDelegations(threadId);
    if (slot === 'B' &&
        !records.some(item => item.round === request.round && item.slot === 'B' && isDeepStrictEqual(item.owner, owner)) &&
        !isDualCandidateEnabled(store, ctx.binding.repository, ctx.containerId)) {
      return {status: 'extension-unavailable'};
    }
    const proposed = fullReview && currentIssueReview(records, owner);
    let settings;
    const assigneeProfile = () => settings ??= resolveRoleAgentProfile(store, scope.review ? 'review' : 'delivery', {
      repository: ctx.binding.repository, strictEnv: !scope.review,
    });
    const existing = prior(records, proposed, assigneeProfile);
    if (existing) {
      if (deliveryReview) {
        if (existing.deliveryReview) return existing;
        const pinned = {...existing, deliveryReview: true, reviewRequired: true};
        store.putIssueDelegation(pinned);
        return pinned;
      }
      const {review, ...plainScope} = scope;
      const legacy = review && !existing.scope.review && request.review === undefined;
      if (!isDeepStrictEqual(existing.scope, legacy ? plainScope : scope) || !isDeepStrictEqual(existing.owner, owner)) {
        throw communicationError(409, 'delegation-conflict', '本单已有同一委托，目标、基准、范围或原 Run 不匹配', {operationId: existing.operationId});
      }
      if (request.review?.required && existing === proposed && !existing.reviewRequired) {
        const required = {...existing, reviewRequired: true};
        store.putIssueDelegation(required);
        return required;
      }
      return existing;
    }
    if (fullReview && !deliveryReview && proposed?.operationId !== originalReview?.operationId) {
      throw communicationError(409, 'review-target-changed', '拟交付版本已变化，请回读当前委托再决定');
    }
    if (!provedCommit) return null;
    const {agent, model, effort} = assigneeProfile();
    const created = {threadId, repository: ctx.binding.repository, issue, owner, key: request.key, scope,
      operationId: randomUUID(), agent, ...(scope.review || model ? {model} : {}), ...(effort && {effort}), status: 'reserved',
      ...(deliveryReview && {deliveryReview: true, coordinatorSessionId: ctx.coordinatorSessionId}),
      ...(ctx.deliveryGateKey && {deliveryGateKey: ctx.deliveryGateKey}),
      ...(fullReview && {reviewRequired: proposed?.reviewRequired === true || request.review?.required === true}),
      ...(slot && {round: request.round, slot, decision: selection, acceptance})};
    created.brief = frozenBrief(created, ctx.issueCard);
    store.putIssueDelegation(created);
    return created;
  });
  let record;
  try {
    record = reserve(false);
    if (!record) {
      try { await proveCommit(ctx, scope); }
      catch (error) {
        if (!ctx.deliveryGateKey || error.status !== undefined) throw error;
        return {status: 'read-unavailable', reason: error.message};
      }
      // A profile or pre-review may have changed while Git verified the candidate.
      record = reserve(true);
    }
  }
  catch (error) {
    // This transaction only reserves a local row. A busy/locked SQLite transaction
    // cannot have reached either native substage and has been rolled back.
    const busy = ['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(error.code) || [5, 6].includes(error.errcode & 255);
    if (!ctx.deliveryGateKey || !busy ||
        store.issueDelegations(threadId).some(item => item.deliveryGateKey === ctx.deliveryGateKey)) throw error;
    return {status: 'read-unavailable', reason: 'review-reservation-unavailable'};
  }
  if (record.status === 'extension-unavailable') return record;
  if (record.scope.review?.mode === 'full' && !deliveryReview &&
      currentIssueReview(store.issueDelegations(threadId), owner)?.operationId !== record.operationId) {
    return {...view(record), status: 'review-superseded'};
  }
  if (record.scope.review && !isIssueReviewEnabled(store, record.repository, ctx.containerId)) {
    return {...view(record), status: 'review-disabled'};
  }
  return record.assignee ? view(record) : fulfillDelegation(ctx, record);
}

function delegationContext(store, {intake, binding, runId, enableHooks, orcaCallerSessionId, orcaCoordinatorHandle, resolveCoordinatorHandle}, actor, run) {
  const authorize = () => currentTask(store, intake.workflowId, actor, intake, binding);
  const {thread, profile, policy} = authorize();
  const owner = {mainSessionId: thread.sessionId, runId};
  // 显示名开关在本次委托固定：之后的启停只影响新的委托。
  let parent;
  return {store, thread, owner, profile, policy, binding, run, authorize, enableHooks, issueCard: intake.issueCard,
    containerId: thread.containerId ?? intake.containerId ?? binding.containerId,
    orcaCallerSessionId, orcaCoordinatorHandle, resolveCoordinatorHandle,
    enableDisplayName: isWorktreeDisplayNameEnabled(store), parent: () => parent ??= delegationParent(profile, binding, run)};
}

/** Called from the original issueTaskIntake activity. Input and Run identity come from its own launch receipt. */
export async function dispatchIssueDelegation(store, registration, actor, input, {run = command} = {}) {
  const ctx = {...delegationContext(store, registration, actor, run), actor, communication: communicationService(store)};
  const {thread, owner, binding, policy} = ctx;
  const request = normalizeIssueDelegation(input);
  if (request.action) return withdrawDelegation(ctx, request);
  if (request.kind === 'candidate-selection') return selectDualCandidate(ctx, request,
    (sha, source) => proveSelectedVersion(ctx, sha, source));
  const scope = authorizedScope(request, binding, policy);
  if (request.kind !== 'candidate') return delegateOne(ctx, request, scope);

  const {record, selection, choice, superseded, nextChoiceKey} = candidateCount(ctx, request, scope);
  const context = {round: record.round, channel: choice.channel, nextChoiceKey};
  if (!selection) return {...context, status: choice.request?.state === 'closed' ? 'choice-closed' : 'awaiting-choice',
    defaultCount: 1, request: choice.request};

  const selected = {...context, decision: selection};
  if (superseded) {
    const delegations = store.issueDelegations(thread.threadId).filter(item => item.round === record.round &&
      (item.slot === 'A' || selection.count === 2)).map(view);
    return {...selected, status: 'choice-superseded', delegations};
  }
  if (selection.count === 1) return {...await delegateOne(ctx, request, scope, 'A', selection), ...selected};
  return {...selected, ...await dispatchDualCandidate(ctx, record.round, selection,
    (slot, decision) => delegateOne(ctx, request, scope, slot, decision))};
}

async function verifiedReviewDiffBase(run, treePath, baseSha, candidateSha, diffBaseSha) {
  if (typeof diffBaseSha !== 'string' || !/^[a-f0-9]{40}$/i.test(diffBaseSha) ||
      diffBaseSha.toLowerCase() === baseSha.toLowerCase()) {
    return baseSha;
  }
  const normalized = diffBaseSha.toLowerCase();
  try {
    await run('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', baseSha, normalized], treePath);
    await run('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', normalized, candidateSha], treePath);
    return normalized;
  } catch {
    return baseSha;
  }
}

/** Verify new review assignments against the delivery handoff and collect mail for an existing assignment. */
export async function advanceDeliveryCandidateReview(store, registration, candidate,
  {
    run = command,
    observe = readCandidate,
    operationKey,
    beforeReviewLaunch,
    respectSeverity = true,
    retryAttempt = 0,
    retrySummary,
    inspectWorkerLifecycle = inspectOrcaWorkerLifecycle,
  } = {}) {
  const {binding, orcaCallerSessionId} = registration;
  const actor = {role: 'agent', session: store.communicationThread(binding.workflowId)?.sessionId};
  // Orca verifies the inherited caller identity independently of the Issue conversation owner.
  const coordinatorSessionId = sessionIdFormat.test(orcaCallerSessionId ?? '') ? orcaCallerSessionId
    : registration.resolveCoordinatorHandle ? undefined : actor.session;
  const ctx = {...delegationContext(store, registration, actor, run), deliveryReview: true, coordinatorSessionId, deliveryGateKey: operationKey, beforeReviewLaunch};
  if (!isIssueReviewEnabled(store, binding.repository, ctx.containerId)) return {status: 'review-disabled'};
  const records = store.issueDelegations(ctx.thread.threadId);
  let record = operationKey ? records.find(item => item.deliveryGateKey === operationKey && isDeepStrictEqual(item.owner, ctx.owner))
    : deliveryIssueReview(records, ctx.owner, candidate?.sha);
  const wasAlreadyAssigned = record?.status === 'assigned' && Boolean(record.assignee);
  if (!wasAlreadyAssigned) {
    let parentTree, observed;
    try {
      parentTree = (await ctx.parent()).tree;
      observed = await observe(binding, undefined, parentTree.path);
    } catch (error) {
      if (!operationKey || record?.treeAttempted || record?.target) throw error;
      return {status: 'read-unavailable', reason: error.message};
    }
    if (!observed || observed.sha !== candidate?.sha || observed.reportId !== candidate.reportId) {
      return {status: 'candidate-changed'};
    }
    const diffBaseSha = await verifiedReviewDiffBase(run, parentTree.path, binding.baseSha, observed.sha, candidate?.diffBaseSha);
    const keySuffix = Number.isSafeInteger(retryAttempt) && retryAttempt > 0 ? `-retry-${retryAttempt}` : '';
    const request = normalizeIssueDelegation({key: 'delivery-review-' + observed.sha + keySuffix, kind: 'review', sha: observed.sha,
      objective: '核对交付候选的验收条件、代码差异、相关调用者和测试证据，报告可定位的缺陷及影响。',
      review: {required: true, source: '交付会话已交卷'}});
    record = await delegateOne(ctx, request, authorizedScope(request, binding, ctx.policy, {
      diffBaseSha,
      respectSeverity,
      ...(retrySummary && {retrySummary}),
    }));
  }
  let reviewAnomaly;
  if (record.status === 'assigned' && !record.reviewReceipt) {
    const alerts = [];
    const mailReceipt = await collectIssueWorkerMail(store, ctx.thread, {}, (delegation, conclusion, mail) =>
      recordIssueReview(store, ctx.thread.threadId, delegation, conclusion, mail), {
      run,
      operationId: record.operationId,
      recordAlert: (_delegation, alert) => {
        alerts.push(alert);
        return {duplicate: false};
      },
    });
    const refreshed = store.issueDelegations(ctx.thread.threadId).find(item => item.operationId === record.operationId);
    if (wasAlreadyAssigned && !refreshed?.reviewReceipt && !mailReceipt.unavailable && !mailReceipt.incomplete) {
      const lifecycle = record.assignee?.dispatchId
        ? await inspectWorkerLifecycle(record.assignee.dispatchId, record.target?.path ?? record.worktree?.path, run)
        : null;
      const anomaly = classifyDeliveryReviewFailure({
        delegationId: record.operationId,
        sha: candidate?.sha ?? record.scope?.baseSha,
        rejected: mailReceipt.rejected,
        alerts,
        lifecycle,
      });
      if (anomaly && anomaly.kind !== 'read-unavailable') reviewAnomaly = anomaly;
    }
  }
  return {status: record.status, ...(operationKey && record.operationId && {operationId: record.operationId}),
    ...(record.reason && {reason: record.reason}), ...(reviewAnomaly && {reviewAnomaly})};
}

/** Read the original receipt or prove the next substage has not crossed its write boundary. */
export async function reconcileDeliveryCandidateReview(store, registration, operationKey, {run = command} = {}) {
  const threadId = registration.binding.workflowId;
  const actor = {role: 'agent', session: store.communicationThread(threadId)?.sessionId};
  const ctx = delegationContext(store, registration, actor, run);
  const record = store.issueDelegations(threadId).find(item => item.deliveryGateKey === operationKey);
  // Reservation commits before any native substage. This also covers a worker
  // losing its response while the database was still unavailable.
  if (!record) return {status: 'unsent'};
  if (!isDeepStrictEqual(record.owner, ctx.owner) || record.status === 'withdrawn') return null;
  if (record.status === 'assigned' && record.assignee) return {operationId: record.operationId};
  const recovered = await fulfillDelegation({...ctx, readbackOnly: true}, record);
  if (recovered.status === 'assigned') return {operationId: recovered.operationId};
  return recovered.status === 'unsent' ? recovered : null;
}
