import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { investigationTarget } from '../agents/clarification-worktree.mjs';
import { currentInvestigationRun } from '../agents/clarification-worker.mjs';
import { resolveRoleAgentProfile } from './agent-profiles.mjs';
import { validateInvestigationScope } from '../domain/clarification-draft.mjs';
import { communicationError } from '../domain/communication.mjs';
import { draftPath, freezeDraft, pinnedDraft, readTopicFile, sha, textVersion, topicGit } from './clarification-files.mjs';
import { currentTopic, registeredProject, requireFields, resolveTopic, reviewedDraft, transaction } from './clarification-session.mjs';
import { threadBusinessContext } from './communication-access.mjs';
import { acceptanceDefinition } from '../business/acceptance/index.mjs';
import { operatorInteractionChannel } from './config-read.mjs';
import {
  investigationState,
  investigationThread,
  recordInvestigationApproval,
  recordInvestigationDispatch,
  recordInvestigationPreview,
} from './investigation-events.mjs';

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function decisionFor(ctx, id) {
  const row = ctx.store.investigationDecision(id);
  if (!row || row.binding.repository !== ctx.repository || row.binding.topic !== ctx.topic) {
    throw new Error('找不到本仓本主题的整版决定，请由主 Agent preview 并交操作员放行');
  }
  return row;
}

function verifyReadable(binding, markdown) {
  const {target, draft, codeBase} = binding;
  try {
    if (topicGit(target.path, ['cat-file', '-t', codeBase]).trim() !== 'commit' ||
        topicGit(target.path, ['rev-parse', 'HEAD']).trim() !== target.head ||
        pinnedDraft(target.path, draft.commit, draft.path, markdown).blob !== draft.blob) {
      throw new Error('目标树基准或草稿 blob 已变化');
    }
  } catch (cause) {
    throw new Error('目标树无法核实原代码基准和固定草稿，请恢复对象与原树，或重新回读放行。' + cause.message, {cause});
  }
}

async function resolveTarget(ctx, identity) {
  const tree = await investigationTarget(registeredProject(ctx), identity, ctx.run);
  return {...tree, head: topicGit(tree.path, ['rev-parse', 'HEAD']).trim()};
}

export async function previewInvestigation(ctx, input) {
  const {thread: requested, ...args} = {runId: null, ...input};
  requireFields(args, ['decisionId', 'targetIdentity', 'codeBase', 'runId']);
  if (!identifier.test(args.decisionId) || typeof args.decisionId !== 'string' ||
      !sha.test(args.codeBase) || (args.runId !== null && !/^run_[a-zA-Z0-9_-]+$/.test(args.runId))) {
    throw new Error('整版回读需要有效决定 ID、完整代码基准和可选的原生 Run ID');
  }
  await resolveTopic(ctx, currentTopic(ctx));
  const target = await resolveTarget(ctx, args.targetIdentity);
  // 所属对话：显式指定，或当前任务主会话已绑定的对话。主题尚未绑定对话时，调查在主 Agent 会话确认相同的固定版本和范围。
  const bound = investigationThread(ctx.store, ctx.repository, {thread: requested, session: ctx.session});
  if (!args.runId && bound) {
    if (ctx.session !== bound.sessionId) throw new Error('请在绑定任务会话中预览或指定调查的原生 Run ID');
    const previous = ctx.store.investigationDecision(args.decisionId);
    args.runId = previous?.binding.runId ?? await currentInvestigationRun(ctx.run);
  }
  return transaction(ctx, () => {
    const {record, markdown} = reviewedDraft(ctx);
    const scope = validateInvestigationScope(record.draft);
    if (!scope.allowed) throw new Error('请回 A 继续 grilling：' + scope.blockers.map(block => block.reason).join('；'));
    if (target.identity === record.tree.identity || target.path === record.tree.path) {
      throw new Error('请为调查选择独立于主 Agent 主题树的工作树');
    }
    const draft = freezeDraft(record.tree.path, ctx.topic, draftPath(ctx.topic), markdown);
    const userDecisions = record.draft.items.filter(item => item.status === 'open' && item.kind === 'fact-dependent')
      .map(item => ({id: item.id, question: item.userDecision || item.text}));
    const previous = ctx.store.investigationDecision(args.decisionId);
    const {agent, model, effort} = previous?.binding ?? resolveRoleAgentProfile(ctx.store, 'investigation', {
      repository: ctx.repository, strictEnv: true,
    });
    const binding = {repository: ctx.repository, topic: ctx.topic, topicTree: record.tree, epoch: record.epoch,
      target, codeBase: args.codeBase, draft, scope: record.draft.investigation, userDecisions,
      agent, ...(model && {model}), ...(effort && {effort}), runId: args.runId};
    verifyReadable(binding, markdown);
    const revision = textVersion(JSON.stringify(binding));
    if (previous && previous.revision !== revision) throw new Error('同一决定 ID 已绑定其他输入，请重新回读并使用新 ID');
    // 已有对话的决定沿原对话办理；尚未关联的决定在这次回读时关联到所属任务对话。
    if (bound && previous?.threadId && previous.threadId !== bound.threadId) {
      throw new Error('该调查已关联其他任务对话，请沿原对话办理');
    }
    const proposal = {...(previous ?? {decisionId: args.decisionId, binding, revision, createdAt: new Date().toISOString()}),
      ...(bound && {threadId: bound.threadId})};
    if (!previous || (!previous.threadId && bound)) ctx.store.putInvestigationDecision(proposal);
    // 新预览取代主题的旧预览：旧审批卡随之失效，不能再批准。
    if (!previous?.source) ctx.store.putClarificationTopic({...record, previewDecisionId: args.decisionId});
    const card = recordInvestigationPreview(ctx.store, proposal);
    // 指定其他会话的对话只生成卡片，派发待办由绑定会话或已授权的审批入口补齐。
    if (proposal.source && !proposal.wake && bound && bound.sessionId === ctx.session) {
      syncStandaloneApproval(ctx, approvalThread(ctx, proposal, 'main-agent'), proposal);
    }
    return {decisionId: args.decisionId, binding, revision, markdown, approvalChannel: investigationApprovalChannel(ctx.store, proposal),
      threadId: card?.threadId ?? null, previewSequence: card?.sequence ?? null,
      status: previous?.source ? 'released' : 'awaiting-release'};
  });
}

// Re-read native identity before taking the local transaction or read snapshot.
export async function checkDecisionTrees(ctx, decision, {readOnly = false} = {}) {
  await resolveTopic(ctx, currentTopic(ctx), {readOnly});
  const observed = await resolveTarget(ctx, decision.binding.target.identity);
  if (!isDeepStrictEqual(observed, decision.binding.target)) throw new Error('目标树绑定已改变，请恢复原树或重新回 A 放行');
}

export function checkCurrentBinding(ctx, decision) {
  const {record, markdown} = reviewedDraft(ctx);
  const {binding} = decision;
  if (!isDeepStrictEqual(record.tree, binding.topicTree) || record.epoch !== binding.epoch ||
      topicGit(record.tree.path, ['rev-parse', 'HEAD']).trim() !== binding.draft.commit ||
      !isDeepStrictEqual(record.draft.investigation, binding.scope) ||
      !validateInvestigationScope(record.draft).allowed) {
    throw new Error('草稿、调查范围或主题树已变化，请重新回读整版并放行');
  }
  verifyReadable(binding, markdown);
  return record;
}

function approvalState(ctx, decision) {
  // 登记库里的失效原因先判；再核对主题树上的草稿与固定对象。
  const state = investigationState(ctx.store, decision);
  if (state !== 'pending') return state;
  const {binding} = decision;
  const topic = currentTopic(ctx);
  try {
    const markdown = readTopicFile(topic.tree.path, binding.draft.path);
    verifyReadable(binding, markdown);
    return textVersion(markdown) === topic.version &&
      topicGit(topic.tree.path, ['rev-parse', 'HEAD']).trim() === binding.draft.commit ? 'pending' : 'stale';
  } catch {
    return 'stale';
  }
}

// 派发回执只读已落库的事实：有投递证据为已派发，已冻结意图而尚无证据为待核对。
const dispatchState = decision => decision.delivery ? 'delivered' : decision.intent ? 'pending-reconciliation' :
  decision.wake ? 'awaiting-session' : null;

function findingsFor(ctx, decisionId) {
  return (currentTopic(ctx)?.findings ?? []).filter(entry => entry.decisionId === decisionId);
}

export function listInvestigationApprovals(ctx) {
  return ctx.store.investigationDecisions()
    .filter(({binding}) => binding.repository === ctx.repository)
    .map(decision => {
      const {decisionId, binding, createdAt, decidedAt} = decision;
      const topic = {...ctx, topic: binding.topic};
      const status = approvalState(topic, decision);
      return {decisionId, topic: binding.topic, objective: binding.scope.objective, status, createdAt, decidedAt,
        threadId: decision.threadId ?? null, dispatch: dispatchState(decision), findingsCount: findingsFor(topic, decisionId).length};
    });
}

export async function reviewInvestigation(ctx, decisionId) {
  const proposal = decisionFor(ctx, decisionId);
  const {binding, revision} = proposal;
  if (approvalState(ctx, proposal) === 'pending') await checkDecisionTrees(ctx, proposal, {readOnly: true});
  const read = () => {
    registeredProject(ctx);
    const current = decisionFor(ctx, decisionId);
    if (current.revision !== revision) throw new Error('调查版本已变化，请重新回读');
    const status = approvalState(ctx, current);
    if (status === 'pending') checkCurrentBinding(ctx, current);
    const {draft, topicTree} = binding;
    const markdown = topicGit(topicTree.path, ['cat-file', 'blob', draft.blob]);
    pinnedDraft(topicTree.path, draft.commit, draft.path, markdown);
    const card = current.threadId && ctx.store.communicationEvents(current.threadId)
      .find(event => event.investigation?.decisionId === decisionId);
    return {decisionId, binding, revision, status, markdown, approvalChannel: investigationApprovalChannel(ctx.store, current),
      source: current.source, decidedAt: current.decidedAt, threadId: current.threadId ?? null,
      previewSequence: card?.sequence ?? null, dispatch: dispatchState(current), operationKey: current.intent?.operationKey ?? current.wake?.operationKey,
      receipt: current.receipt, delivery: current.delivery, ...(current.startError && {startError: current.startError}),
      ...(current.wake?.reason && !current.intent && {waitingReason: current.wake.reason}),
      findings: findingsFor(ctx, decisionId).map(({path, evidenceLocation, returnToA}) => ({path, evidenceLocation, returnToA}))};
  };
  return ctx.store.readSnapshot ? ctx.store.readSnapshot(read) : read();
}

// 未关联任务对话时没有审批卡，保留独立调查的主会话确认路径。
export function investigationApprovalChannel(store, decision) {
  return decision?.threadId ? operatorInteractionChannel(store) : 'main-agent';
}

export function investigationApprovalInstruction(store, decision) {
  return investigationApprovalChannel(store, decision) === 'parallel'
    ? '请操作员在工作台「任务对话」的调查审批卡上点「批准调查」，或在原主 Agent 会话明确批准整版调查'
    : '请在主 Agent 会话明确批准整版调查，由主 Agent 记录';
}

function approvalThread(ctx, decision, channel) {
  if (!decision.threadId) {
    if (channel !== 'main-agent') throw new Error(investigationApprovalInstruction(ctx.store, decision));
    return null;
  }
  const thread = ctx.store.communicationThread(decision.threadId);
  if (!thread || thread.repository !== ctx.repository) throw new Error('找不到调查所属的任务会话');
  if (channel === 'main-agent' && ctx.session !== thread.sessionId) {
    throw communicationError(403, 'wrong-session', '请在调查绑定的任务主会话批准');
  }
  requireInvestigationCapability(ctx.store, thread);
  return thread;
}

export function requireInvestigationCapability(store, thread) {
  if (threadBusinessContext(store, thread).businessType === acceptanceDefinition.businessType) {
    throw communicationError(403, 'capability-required', '只读验收不受理调查派发');
  }
}

function approvalReceipt({decisionId, revision, source, decidedAt, binding: {scope: {executionMode}}}) {
  return {decisionId, revision, source, decidedAt, ...(executionMode !== undefined && {executionMode})};
}

function saveApproval(store, thread, decision, actor) {
  recordInvestigationApproval(store, decision, actor);
  if (thread) {
    const wake = {sessionId: thread.sessionId, operationKey: 'investigation-' + randomUUID(),
      ...(thread.continuation?.workspaceIdentity && {workspaceIdentity: thread.continuation.workspaceIdentity})};
    decision = {...decision, wake};
    recordInvestigationDispatch(store, decision, {status: 'awaiting-session', operationKey: wake.operationKey});
  }
  store.putInvestigationDecision(decision);
  return decision;
}

// 未绑定时只有主会话能批准。补绑或核对旧卡时沿用原批准人、时间和版本，已有派发意图只回读。
export function syncStandaloneApproval(ctx, thread, decision) {
  if (!thread || thread.releasedAt || decision.wake || !decision.binding.runId ||
      decision.source.type !== 'operator-main-agent') return decision;
  const actor = {role: 'user', entry: 'main-agent'};
  if (!decision.intent && !decision.delivery && currentTopic(ctx)?.activeDecisionId === decision.decisionId) {
    return saveApproval(ctx.store, thread, decision, actor);
  }
  recordInvestigationApproval(ctx.store, decision, actor);
  if (decision.delivery) {
    recordInvestigationDispatch(ctx.store, decision, {status: 'delivered', operationKey: decision.intent?.operationKey,
      receipt: decision.receipt, delivery: decision.delivery});
  }
  return decision;
}

export async function approveInvestigation(ctx, input, channel, actor = {role: 'user', entry: channel}) {
  requireFields(input, ['decisionId', 'revision']);
  const {decisionId, revision} = input;
  const proposal = decisionFor(ctx, decisionId);
  approvalThread(ctx, proposal, channel);
  if (proposal.revision !== revision) throw new Error('决定 ID 与回读版本不符，请重新回读');
  // 原生回读期间另一端可能已完成审批。回读失败只阻止首次批准，不能遮蔽已提交的回执。
  if (!proposal.source) {
    try {
      await checkDecisionTrees(ctx, proposal);
    } catch (error) {
      if (!decisionFor(ctx, decisionId).source) throw error;
    }
  }
  return transaction(ctx, () => {
    const current = decisionFor(ctx, decisionId);
    const thread = approvalThread(ctx, current, channel);
    if (current.revision !== revision) throw new Error('调查版本已变化，请重新回读');
    if (current.source) {
      syncStandaloneApproval(ctx, thread, current);
      return approvalReceipt(current);
    }
    if (thread?.releasedAt) throw communicationError(409, 'thread-released', '本事项已释放主会话，调查审批已关闭。');
    if (thread && !current.binding.runId) throw new Error('旧预览未固定原 Run，请在绑定任务会话生成新决定后批准');
    if (investigationState(ctx.store, current) !== 'pending') throw new Error('调查预览已失效，请回 A 重新回读整版');
    const topic = checkCurrentBinding(ctx, current);
    const source = {type: 'operator-' + channel, ...(channel === 'source' && {principal: actor.principal})};
    const approved = {...current, source, decidedAt: new Date().toISOString()};
    ctx.store.putClarificationTopic({...topic, activeDecisionId: decisionId});
    saveApproval(ctx.store, thread, approved, actor);
    return approvalReceipt(approved);
  });
}
