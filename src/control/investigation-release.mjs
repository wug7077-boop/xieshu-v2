import { isDeepStrictEqual } from 'node:util';
import { investigationTarget } from '../agents/clarification-worktree.mjs';
import { configuredAgent } from '../agents/native-orca.mjs';
import { validateInvestigationScope } from '../domain/clarification-draft.mjs';
import { draftPath, freezeDraft, pinnedDraft, readTopicFile, sha, textVersion, topicGit } from './clarification-files.mjs';
import { currentTopic, registeredProject, requireFields, resolveTopic, reviewedDraft, transaction } from './clarification-session.mjs';
import { operatorInteractionChannel } from './flow-plugins.mjs';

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
  const args = {runId: null, ...input};
  requireFields(args, ['decisionId', 'targetIdentity', 'codeBase', 'runId']);
  if (!identifier.test(args.decisionId) || typeof args.decisionId !== 'string' ||
      !sha.test(args.codeBase) || (args.runId !== null && !/^run_[a-zA-Z0-9_-]+$/.test(args.runId))) {
    throw new Error('整版回读需要有效决定 ID、完整代码基准和可选的原生 Run ID');
  }
  await resolveTopic(ctx, currentTopic(ctx));
  const target = await resolveTarget(ctx, args.targetIdentity);
  return transaction(ctx, () => {
    const {record, markdown} = reviewedDraft(ctx);
    const scope = validateInvestigationScope(record.draft);
    if (!scope.allowed) throw new Error('请回 A 继续 grilling：' + scope.blockers.map(block => block.reason).join('；'));
    if (target.identity === record.tree.identity || target.path === record.tree.path) {
      throw new Error('请为调查选择独立于主 Agent 主题树的工作树');
    }
    const draft = freezeDraft(record.tree.path, draftPath(ctx.topic), markdown);
    const userDecisions = record.draft.items.filter(item => item.status === 'open' && item.kind === 'fact-dependent')
      .map(item => ({id: item.id, question: item.userDecision || item.text}));
    const binding = {repository: ctx.repository, topic: ctx.topic, topicTree: record.tree, epoch: record.epoch,
      target, codeBase: args.codeBase, draft, scope: record.draft.investigation, userDecisions,
      agent: configuredAgent(), runId: args.runId};
    verifyReadable(binding, markdown);
    const revision = textVersion(JSON.stringify(binding));
    const previous = ctx.store.investigationDecision(args.decisionId);
    if (previous && previous.revision !== revision) throw new Error('同一决定 ID 已绑定其他输入，请重新回读并使用新 ID');
    const proposal = previous ?? {decisionId: args.decisionId, binding, revision, createdAt: new Date().toISOString()};
    if (!previous) ctx.store.putInvestigationDecision(proposal);
    return {decisionId: args.decisionId, binding, revision, markdown, approvalChannel: operatorInteractionChannel(ctx.store),
      status: previous?.source ? 'released' : 'awaiting-release'};
  });
}

// Re-read native identity before taking the local transaction. Inside it use only the checked target and frozen objects.
export async function checkDecisionTrees(ctx, decision) {
  await resolveTopic(ctx, currentTopic(ctx));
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

function approvalState(ctx, {binding, source}) {
  if (source) return 'approved';
  const topic = currentTopic(ctx);
  if (!topic?.tree || topic.closure || topic.needsClarification || topic.epoch !== binding.epoch) return 'stale';
  try {
    const markdown = readTopicFile(topic.tree.path, binding.draft.path);
    verifyReadable(binding, markdown);
    return textVersion(markdown) === topic.version &&
      topicGit(topic.tree.path, ['rev-parse', 'HEAD']).trim() === binding.draft.commit ? 'pending' : 'stale';
  } catch {
    return 'stale';
  }
}

export function listInvestigationApprovals(ctx) {
  return ctx.store.investigationDecisions()
    .filter(({binding}) => binding.repository === ctx.repository)
    .map(decision => {
      const {decisionId, binding, createdAt, decidedAt} = decision;
      const status = approvalState({...ctx, topic: binding.topic}, decision);
      return {decisionId, topic: binding.topic, objective: binding.scope.objective, status, createdAt, decidedAt};
    });
}

export async function reviewInvestigation(ctx, decisionId) {
  const proposal = decisionFor(ctx, decisionId);
  const {binding, revision} = proposal;
  if (approvalState(ctx, proposal) === 'pending') await checkDecisionTrees(ctx, proposal);
  return transaction(ctx, () => {
    const current = decisionFor(ctx, decisionId);
    if (current.revision !== revision) throw new Error('调查版本已变化，请重新回读');
    const status = approvalState(ctx, current);
    if (status === 'pending') checkCurrentBinding(ctx, current);
    const {draft, topicTree} = binding;
    const markdown = topicGit(topicTree.path, ['cat-file', 'blob', draft.blob]);
    pinnedDraft(topicTree.path, draft.commit, draft.path, markdown);
    return {decisionId, binding, revision, status, markdown, approvalChannel: operatorInteractionChannel(ctx.store),
      source: current.source, decidedAt: current.decidedAt};
  });
}

export function investigationApprovalInstruction(store) {
  return operatorInteractionChannel(store) === 'workbench'
    ? '请操作员在工作台「调查审批」回读并批准调查'
    : '请在主 Agent 会话明确批准整版调查，由主 Agent 记录';
}

function checkApprovalChannel(store, channel) {
  if (operatorInteractionChannel(store) !== channel) throw new Error(investigationApprovalInstruction(store));
}

export async function approveInvestigation(ctx, input, channel) {
  requireFields(input, ['decisionId', 'revision']);
  const {decisionId, revision} = input;
  checkApprovalChannel(ctx.store, channel);
  const proposal = decisionFor(ctx, decisionId);
  if (proposal.revision !== revision) throw new Error('决定 ID 与回读版本不符，请重新回读');
  if (!proposal.source) await checkDecisionTrees(ctx, proposal);
  return transaction(ctx, () => {
    checkApprovalChannel(ctx.store, channel);
    const current = decisionFor(ctx, decisionId);
    if (current.revision !== revision) throw new Error('调查版本已变化，请重新回读');
    let {source, decidedAt} = current;
    if (!source) {
      const topic = checkCurrentBinding(ctx, current);
      source = {type: 'operator-' + channel};
      decidedAt = new Date().toISOString();
      ctx.store.putInvestigationDecision({...current, source, decidedAt});
      ctx.store.putClarificationTopic({...topic, activeDecisionId: decisionId});
    }
    return {decisionId, revision, source, decidedAt};
  });
}
