import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { communicationError } from '../domain/communication.mjs';
import { normalizeIssueDelegation } from '../domain/issue-delegation.mjs';
import { WORKER_REPORT_SUBJECT } from '../domain/issue-worker-report.mjs';
import { bindPathPolicy, bindWorktreeScope, matchesPathPolicyBinding, sensitivePaths } from '../domain/path-policy.mjs';
import { projectDigest } from '../domain/project.mjs';
import { check, command, configuredAgent } from '../agents/native-orca.mjs';
import { delegationParent, prepareDelegationTree } from '../agents/delegation-worktree.mjs';
import { observeOrcaWorker, startOrcaWorker } from '../agents/worker-dispatch.mjs';
import { startWorkspaceWriter, workspaceBinding } from '../agents/workspace-writer.mjs';
import { candidateCount, readCandidateRound } from './issue-candidate-count.mjs';
import { communicationService } from './communication.mjs';
import { dispatchWorktreeHooks } from './project-precommit.mjs';
import { worktreeGit } from './gate-health.mjs';

export function issueDelegationThread(store, threadId, actor) {
  const thread = store.communicationThread(threadId);
  if (!thread?.issue || actor?.role !== 'agent' || actor.session !== thread.sessionId) {
    throw communicationError(403, 'delegation-owner-required', '只有本单绑定的 Issue 主 Agent 可办理委托');
  }
  return thread;
}

function view(record) {
  const {brief, treeAttempted, target, ...rest} = record;
  if (!target) return rest;
  const {gitDir, ...worktree} = target;
  return {...rest, worktree};
}

export function issueDelegationReadback(store, threadId, actor) {
  const thread = issueDelegationThread(store, threadId, actor);
  return {thread, delegations: store.issueDelegations(threadId).map(view), rounds: store.issueCandidateRounds(threadId)};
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

function authorizedScope(request, binding, policy) {
  const strict = policy.mode === 'strict' || Boolean(policy.allowlist);
  const paths = request.paths ?? (strict ? policy.allowlist : null);
  const outside = strict && paths.filter(path => !policy.allowlist.includes(path));
  const sensitive = request.kind === 'candidate' && paths && sensitivePaths(policy, paths);
  if (outside?.length || sensitive?.length) {
    throw communicationError(403, 'delegation-outside-scope', '委托路径超出本单开工时固定的授权',
      {paths: [...new Set([...(outside || []), ...(sensitive || []).map(item => item.path)])]});
  }
  return {kind: request.kind, objective: request.objective, paths, baseSha: request.sha ?? binding.baseSha};
}

function sameWork(left, right) {
  return left.kind === right.kind && left.baseSha === right.baseSha &&
    left.objective.replace(/\s+/gu, ' ') === right.objective.replace(/\s+/gu, ' ');
}

function frozenBrief(record) {
  const {scope, owner} = record;
  const details = [
    `协枢委托 ${record.operationId}｜${record.repository}#${record.issue}｜原工单 ${record.threadId}｜主会话 ${owner.mainSessionId}`,
    `本单受托角色 ${scope.kind}，基准 ${scope.baseSha}。`,
    '目标：' + scope.objective,
    scope.paths ? '授权范围：' + scope.paths.join('、') + '。' : '在本单目标范围内办理。',
  ];
  if (scope.kind === 'candidate') {
    details.push(`本轮候选 ${record.slot}。完成后在当前工作树本地提交，回报完整 SHA、测试与验收证据。`);
    details.push(`最终答复末行写 XIESHU_CANDIDATE ${record.threadId} <完整SHA>。交卷报告的 candidate 字段带同一标记。`);
  } else {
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

async function fulfillDelegation(ctx, record) {
  const {store, authorize, run} = ctx;
  const current = () => store.issueDelegations(record.threadId).find(item => item.operationId === record.operationId);
  function save(fields) {
    return store.transaction(() => {
      const latest = current();
      if (latest.assignee) return latest;
      check(!fields.target || !latest.target || isDeepStrictEqual(fields.target, latest.target),
        '原委托工作树身份已变化');
      const saved = {...latest, ...fields};
      store.putIssueDelegation(saved);
      return saved;
    });
  }
  function claimTree() {
    return store.transaction(() => {
      authorize();
      const latest = current();
      if (latest.treeAttempted) return false;
      store.putIssueDelegation({...latest, treeAttempted: true});
      return true;
    });
  }

  let reason;
  try {
    const target = await prepareDelegationTree(ctx.profile, await ctx.parent(), record, claimTree, run);
    const bound = workspaceBinding(target);
    save({target: bound});
    const intent = {operationKey: record.operationId, target: bound, agent: record.agent, brief: record.brief,
      coordinator: 'orca_session_id:' + ctx.thread.sessionId, allowTerminal: true};
    if (record.scope.kind === 'candidate' && !current().receipt) {
      const policy = bindPathPolicy(record.repository, record.threadId, ctx.policy,
        record.scope.paths ? {mode: 'strict', paths: record.scope.paths} : {mode: 'open'});
      await dispatchWorktreeHooks({target, role: 'delivery', workflowId: record.threadId, baseSha: record.scope.baseSha, binding: policy},
        {enabled: () => ctx.enableHooks, git: worktreeGit(run)});
    }

    let assignee;
    async function observe() {
      try {
        assignee = await observeOrcaWorker(intent, current().receipt, run);
        return assignee.sessionId;
      } catch (error) {
        reason ??= error.message;
        throw error;
      }
    }
    async function launch() {
      try {
        authorize();
        const head = await run('git', ['rev-parse', '--verify', 'HEAD'], bound.path);
        check(head.trim() === record.scope.baseSha, '派工前委托工作树的 HEAD 已改变');
        const receipt = await startOrcaWorker(intent, run);
        save({receipt});
      } catch (error) {
        reason = error.message;
        if (error.receipt) save({receipt: error.receipt});
      }
      return observe();
    }

    const writer = await startWorkspaceWriter(target,
      {workflowId: record.threadId, sliceId: 'issue-delegation', operationId: record.operationId}, intent.brief, run, {launch, reconcile: observe});
    if (writer.status === 'confirmed') {
      if (!assignee) await observe();
      check(writer.holder.sessionId === assignee.sessionId, '原 Orca 承办会话与工作树写入权不一致');
      return view(save({assignee, status: 'assigned', reason: undefined}));
    }
    reason ??= writer.reason ?? writer.status;
  } catch (error) {
    reason ??= error.message;
  }
  return view(save({status: 'pending-reconciliation', reason}));
}

async function delegateOne(ctx, request, scope, slot, selection) {
  const {store, thread, owner} = ctx;
  const {threadId, issue} = thread;
  function prior() {
    const records = store.issueDelegations(threadId);
    if (slot) {
      return records.find(item => item.round === request.round && item.slot === slot);
    }
    return records.find(item => !item.slot && item.key === request.key) ??
      records.find(item => !item.slot && sameWork(item.scope, scope));
  }
  if (!prior()) await proveCommit(ctx, scope);
  const record = store.transaction(() => {
    ctx.authorize();
    if (slot) {
      const round = readCandidateRound(store, threadId, request.round);
      const current = round?.decisions.at(-1);
      if (!current || current.ref.eventId !== selection?.ref.eventId || (slot === 'B' && current.count !== 2) ||
          !isDeepStrictEqual(round.scope, scope)) {
        throw communicationError(409, 'candidate-choice-changed', '本轮数量决定已变化，请沿原记录核对');
      }
    } else if (store.issueCandidateRounds(threadId).some(round => round.key === request.key)) {
      throw communicationError(409, 'delegation-conflict', '原委托键已绑定候选轮次，请沿原轮次核对');
    }
    const existing = prior();
    if (existing) {
      if (!isDeepStrictEqual(existing.scope, scope) || !isDeepStrictEqual(existing.owner, owner)) {
        throw communicationError(409, 'delegation-conflict', '本单已有同一委托，目标、基准、范围或原 Run 不匹配', {operationId: existing.operationId});
      }
      return existing;
    }
    const created = {threadId, repository: ctx.binding.repository, issue, owner, key: request.key, scope,
      operationId: randomUUID(), agent: configuredAgent(), status: 'reserved',
      ...(slot && {round: request.round, slot, decision: selection})};
    created.brief = frozenBrief(created);
    store.putIssueDelegation(created);
    return created;
  });
  return record.assignee ? view(record) : fulfillDelegation(ctx, record);
}

/** Called from the original issueTaskIntake activity. Input and Run identity come from its own launch receipt. */
export async function dispatchIssueDelegation(store, {intake, binding, runId, enableHooks}, actor, input, {
  run = command, dualCandidate,
} = {}) {
  const authorize = () => currentTask(store, intake.workflowId, actor, intake, binding);
  const {thread, profile, policy} = authorize();
  const request = normalizeIssueDelegation(input);
  const scope = authorizedScope(request, binding, policy);
  const owner = {mainSessionId: thread.sessionId, runId};
  const ctx = {store, thread, owner, profile, policy, binding, run, authorize, enableHooks,
    parent: () => delegationParent(profile, binding, run), actor, communication: communicationService(store)};
  if (request.kind !== 'candidate') return delegateOne(ctx, request, scope);

  const {record, selection, choice, superseded, nextChoiceKey} = candidateCount(ctx, request, scope);
  const context = {round: record.round, channel: choice.channel, nextChoiceKey};
  if (!selection) return {...context, status: choice.request?.state === 'closed' ? 'choice-closed' : 'awaiting-choice',
    defaultCount: 1, request: choice.request};

  const selected = {...context, decision: selection};
  if (superseded) {
    const original = store.issueDelegations(thread.threadId).filter(item => item.round === record.round &&
      (item.slot === 'A' || selection.count === 2));
    const delegations = await Promise.all(original.map(item => item.assignee ? view(item) : fulfillDelegation(ctx, item)));
    return {...selected, status: 'choice-superseded', delegations};
  }
  if (selection.count === 1) return {...selected, ...await delegateOne(ctx, request, scope, 'A', selection)};
  if (!dualCandidate) return {...selected, status: 'extension-unavailable', reason: '本轮已选择双候选，待双候选扩展可用'};
  const extensionContext = structuredClone({
    decision: selection,
    task: {repository: binding.repository, issue: thread.issue, threadId: thread.threadId, owner, round: record.round,
      key: request.key, scope, issueCard: intake.issueCard},
  });
  const result = await dualCandidate(extensionContext, slot => {
    if (slot !== 'A' && slot !== 'B') throw communicationError(422, 'invalid-candidate-slot', '双候选委托只接受 A 或 B');
    return delegateOne(ctx, request, scope, slot, selection);
  });
  return {...selected, status: 'handed-to-extension', extension: result};
}
