import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { investigationTarget } from '../agents/clarification-worktree.mjs';
import { configuredAgent } from '../agents/native-orca.mjs';
import { validateInvestigationScope } from '../domain/clarification-draft.mjs';
import { draftPath, freezeDraft, pinnedDraft, sha, textVersion, topicGit } from './clarification-files.mjs';
import { currentTopic, registeredProject, requireFields, resolveTopic, reviewedDraft, transaction } from './clarification-session.mjs';

const purpose = 'xieshu.requirement-clarification.A-to-B.v1';
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function decisionFor(ctx, id) {
  const row = ctx.store.investigationDecision(id);
  if (!row || row.binding.repository !== ctx.repository || row.binding.topic !== ctx.topic) {
    throw new Error('找不到本仓本主题的整版决定，请由主 Agent preview 并交操作员放行');
  }
  return row;
}

function signingText(decision) {
  return JSON.stringify({purpose, decisionId: decision.decisionId, revision: decision.revision,
    confirmation: '已回读整版，同意仅按绑定范围调查'});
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
    const proposal = previous ?? {decisionId: args.decisionId, binding, revision};
    if (!previous) ctx.store.putInvestigationDecision(proposal);
    return {decisionId: args.decisionId, binding, revision, markdown, signingText: signingText(proposal),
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

// Only the pinned key provisioned on the trusted control host can attest a whole-version release.
// The project registry, this key directory, and the signing key are outside the candidate's write authority.
function trustedSignature(ctx, decision, signature) {
  let key;
  try {
    const filename = path.join(path.dirname(ctx.filename), 'clarification-authorities', ctx.repository + '.pub');
    key = createPublicKey(readFileSync(filename));
  } catch (cause) {
    throw new Error('请操作员在控制端配置本仓调查放行公钥后再核对签名', {cause});
  }
  if (key.asymmetricKeyType !== 'ed25519' || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !verify(null, Buffer.from(signingText(decision)), key, Buffer.from(signature, 'base64'))) {
    throw new Error('缺少本仓受托操作员对本次整版调查的有效签名，请核对 preview 后重新放行');
  }
  const fingerprint = createHash('sha256').update(key.export({type: 'spki', format: 'der'})).digest('hex');
  return {type: 'operator-ed25519', purpose, fingerprint};
}

export async function releaseInvestigation(ctx, input) {
  requireFields(input, ['decisionId', 'revision', 'signature']);
  const proposal = decisionFor(ctx, input.decisionId);
  if (proposal.revision !== input.revision) throw new Error('决定 ID 与回读版本不符，请重新回读');
  const source = trustedSignature(ctx, proposal, input.signature);
  if (!proposal.source) await checkDecisionTrees(ctx, proposal);
  return transaction(ctx, () => {
    const current = decisionFor(ctx, input.decisionId);
    if (current.source) {
      if (current.signature !== input.signature || !isDeepStrictEqual(source, current.source)) {
        throw new Error('同一决定 ID 已有不同的放行记录');
      }
      return current;
    }
    const topic = checkCurrentBinding(ctx, current);
    const released = {...current, source, signature: input.signature, decidedAt: new Date().toISOString()};
    ctx.store.putInvestigationDecision(released);
    ctx.store.putClarificationTopic({...topic, activeDecisionId: current.decisionId});
    return released;
  });
}
