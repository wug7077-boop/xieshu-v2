import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { investigationTarget } from '../agents/clarification-worktree.mjs';
import { currentInvestigationRun, observeInvestigation, startInvestigation } from '../agents/clarification-worker.mjs';
import { HOST_PERMISSIONS_MODE, investigationQuestions } from '../domain/clarification-draft.mjs';
import { communicationError } from '../domain/communication.mjs';
import {
  checkCurrentBinding, checkDecisionTrees, decisionFor, investigationApprovalInstruction,
  requireInvestigationCapability, syncStandaloneApproval,
} from './investigation-release.mjs';
import { currentTopic, transaction } from './clarification-session.mjs';
import { recordInvestigationDispatch } from './investigation-events.mjs';

function freezeIntent(decision) {
  const {decisionId, binding: {repository, topic, draft, codeBase, scope, userDecisions, target, agent, model, effort, runId}} = decision;
  const operationKey = decision.wake?.operationKey ?? 'investigation-' + randomUUID();
  const execution = scope.executionMode === HOST_PERMISSIONS_MODE
    ? '本次已批准宿主权限实跑。用当前 Worker 已有的权限按获批范围自主运行测试、创建夹具及使用获准服务。需要扩大调查范围或权限时，请回报主 Agent。'
    : '本次只读。需要写入或另开临时验证树时，请回报主 Agent。';
  const brief = [
    `B · 限范围调查。仓库 ${repository}，主题 ${topic}，决定 ${decisionId}，操作键 ${operationKey}。`,
    `目标工作树 ${target.identity}。请先用 git rev-parse '${draft.commit}:${draft.path}' 核对 blob ${draft.blob}，`,
    `再用 git show '${draft.commit}:${draft.path}' 阅读整版草稿。被调查代码的独立基准为 ${codeBase}，按此提交查证。`,
    '调查目标：' + scope.objective, '允许的范围：', ...scope.permissions.map(permission => '- ' + permission),
    '待查问题：', ...investigationQuestions(scope).map(({id, text}) => `- ${id} ${text}`),
    '按草稿中的例子、排除项及结果分叉调查。请用原任务回报草稿 commit/path/blob、适用代码基准、证据位置及输出、受影响的条目和已经回答的调查问题编号。',
    ...userDecisions.map(item => `留给用户的决定 ${item.id}：${item.question}`),
    execution + '主题资料由主 Agent 写入，产品取舍带回给用户。不办理定稿、开工或合并。',
  ].join('\n');
  return {operationKey, brief, target, agent, ...(model && {model}), ...(effort && {effort}), runId};
}

function view(decision, status, extra = {}) {
  const {decisionId, revision, binding, source, intent, receipt, delivery} = decision;
  return {decisionId, revision, binding, status, source, decidedAt: decision.decidedAt, operationKey: intent?.operationKey ?? decision.wake?.operationKey,
    brief: intent?.brief, receipt, delivery, ...(decision.startError && {startError: decision.startError}), ...extra};
}

// 状态回读同时把派发回执记进所属任务对话：待核对与已派发各记一次，重试取回原事件。
export async function investigationStatus(ctx, decisionId) {
  const observed = await reconcile(ctx, decisionId);
  return ctx.store.transaction(() => {
    const current = decisionFor(ctx, decisionId);
    const result = current.delivery ? view(current, 'delivered') : observed;
    recordInvestigationDispatch(ctx.store, current, result);
    return result;
  });
}

async function reconcile(ctx, decisionId) {
  const decision = decisionFor(ctx, decisionId);
  if (decision.wake && !decision.intent) return view(decision, 'awaiting-session', {reason: decision.wake.reason});
  if (!decision.intent) return view(decision, decision.source ? 'released' : 'awaiting-release');
  if (decision.delivery) return view(decision, 'delivered');
  let delivery;
  try {
    const {head: _atReview, ...boundTree} = decision.intent.target;
    const observed = await investigationTarget(ctx.store.get(ctx.repository).profile, boundTree.identity, ctx.run);
    if (!isDeepStrictEqual(observed, boundTree)) throw new Error('原生目标树身份已改变');
    delivery = await observeInvestigation(decision.intent, decision.receipt, ctx.run);
  } catch (error) {
    const latest = decisionFor(ctx, decisionId);
    if (latest.delivery) return view(latest, 'delivered');
    return view(latest, 'pending-reconciliation', {reason: error.message,
      recovery: `待核对。保留原操作键，只用 clarification status ${ctx.repository} ${ctx.topic} ${decisionId} 核实原 Run、Task、Dispatch 与首发消息，零重发。`});
  }
  return ctx.store.transaction(() => {
    const latest = decisionFor(ctx, decisionId);
    ctx.store.putInvestigationDecision({...latest, delivery});
    const topic = currentTopic(ctx);
    if (topic.pendingDecisionId === decisionId) ctx.store.putClarificationTopic({...topic, pendingDecisionId: null});
    return view({...latest, delivery}, 'delivered');
  });
}

// 决定一旦关联对话，就由绑定会话领取。补绑旧决定时，审批卡可能先于唤醒待办出现。
function activeDispatchThread(ctx, {threadId, wake, source}) {
  const canApproveWithoutThread = source.type === 'operator-main-agent' || source.type === 'operator-ed25519';
  if (!threadId && !wake && canApproveWithoutThread) return null;
  const thread = threadId && ctx.store.communicationThread(threadId);
  if (thread?.releasedAt) throw communicationError(409, 'thread-released', '本事项已释放主会话，调查派发已关闭');
  if (!thread || thread.repository !== ctx.repository || !ctx.session || ctx.session !== thread.sessionId ||
      (wake ? wake.sessionId !== ctx.session : !canApproveWithoutThread)) {
    throw new Error('只有原批准绑定的任务会话可以在原 Run 领取调查');
  }
  requireInvestigationCapability(ctx.store, thread);
  return thread;
}

export async function dispatchInvestigation(ctx, decisionId) {
  const decision = decisionFor(ctx, decisionId);
  if (decision.intent) return investigationStatus(ctx, decisionId);
  if (!decision.source) throw new Error('尚无可信的整版调查放行。' + investigationApprovalInstruction(ctx.store, decision));
  if (activeDispatchThread(ctx, decision)) {
    try {
      const runId = await currentInvestigationRun(ctx.run);
      if (runId !== decision.binding.runId) throw new Error('当前任务会话的原生 Run 与调查预览固定的原 Run 不符');
    } catch (error) {
      if (decision.wake) ctx.store.transaction(() => {
        const current = decisionFor(ctx, decisionId);
        if (!current.intent && current.wake?.operationKey === decision.wake.operationKey) {
          ctx.store.putInvestigationDecision({...current, wake: {...current.wake, reason: error.message}});
        }
      });
      throw error;
    }
  }
  await checkDecisionTrees(ctx, decision);
  const intent = transaction(ctx, () => {
    const latest = decisionFor(ctx, decisionId);
    if (latest.intent) return null;
    // 原生回读期间若从独立调查变成绑定调查，本次未核对绑定会话的 Run，不能冻结意图。
    if (latest.threadId !== decision.threadId || latest.binding.runId !== decision.binding.runId ||
        (decision.wake && latest.wake?.operationKey !== decision.wake.operationKey)) {
      throw new Error('调查所属的任务会话已变化，请核对原会话');
    }
    const thread = activeDispatchThread(ctx, latest);
    const topic = checkCurrentBinding(ctx, latest);
    if (topic.pendingDecisionId) throw new Error('已有调查待核对，请沿原决定 status：' + topic.pendingDecisionId);
    if (topic.activeDecisionId !== decisionId) throw new Error('当前主题的调查决定已变化，请重新回 A 核对');
    const approved = syncStandaloneApproval(ctx, thread, latest);
    const frozen = freezeIntent(approved);
    ctx.store.putInvestigationDecision({...approved, intent: frozen,
      ...(approved.wake && {wake: {...approved.wake, claimedAt: new Date().toISOString(), reason: null}})});
    ctx.store.putClarificationTopic({...topic, pendingDecisionId: decisionId});
    return frozen;
  });

  if (intent) {
    let receipt;
    let startError;
    try {
      receipt = await startInvestigation(intent, ctx.run);
    } catch (error) {
      receipt = error.receipt;
      startError = error.message;
    }
    // Finish journaling an already reserved write even when the operator has since disabled the plugin.
    ctx.store.transaction(() => {
      const latest = decisionFor(ctx, decisionId);
      ctx.store.putInvestigationDecision({...latest, receipt, ...(startError && {startError})});
    });
  }
  return investigationStatus(ctx, decisionId);
}
