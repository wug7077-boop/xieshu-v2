import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { api } from '../github/api.mjs';
import { inspectClosure } from './clarification-evidence.mjs';
import { draftPath, readTopicFile, textVersion, topicGit } from './clarification-files.mjs';
import { collectInventory, normalizeAgreement } from './clarification-inventory.mjs';
import { observeDeliveryGroup, recheckArchiveRef } from './clarification-remote.mjs';
import { closureHistory, currentTopic, requireFields, resolveTopic, transaction } from './clarification-session.mjs';

const ARCHIVE_UNAVAILABLE = '远端归档引用已变化或不可读，请重新 verify 核对';

// The agreement binds the observed draft, the registered findings (including same-epoch additions)
// and the actual files. A commit to an unrelated directory does not change their contents.
function snapshot(ctx, topic) {
  const inventory = collectInventory(topic);
  const diskVersion = textVersion(readTopicFile(topic.tree.path, draftPath(ctx.topic)));
  const repositoryId = ctx.store.get(ctx.repository).repositoryId ?? null;
  const manifest = textVersion(JSON.stringify([repositoryId, topic.operationKey, topic.epoch, topic.version,
    diskVersion, topic.findings, inventory]));
  return {inventory, manifest, diskVersion, repositoryId};
}

async function withTopic(ctx, action) {
  await resolveTopic(ctx, currentTopic(ctx));
  return transaction(ctx, () => action(currentTopic(ctx)));
}

export function inventory(ctx) {
  return withTopic(ctx, topic => {
    const {inventory, manifest} = snapshot(ctx, topic);
    return {inventory, manifest, agreementId: topic.agreementId ?? null};
  });
}

export function agree(ctx, input) {
  requireFields(input, ['manifest', 'agreementId', 'groups']);
  return withTopic(ctx, topic => {
    const current = snapshot(ctx, topic);
    if (input.manifest !== current.manifest || current.diskVersion !== topic.version) {
      throw new Error('资料或草稿已变化，请保存当前草稿并重新 inventory');
    }
    const groups = normalizeAgreement(topic, current.inventory, {groups: input.groups});
    const previous = topic.agreementId && ctx.store.agreement(topic.agreementId);
    if (previous?.manifest === current.manifest && isDeepStrictEqual(previous.groups, groups)) return previous;
    if (input.agreementId !== (topic.agreementId ?? null)) throw new Error('约定已变化，请重新 inventory');
    const agreement = {id: randomUUID(), repository: ctx.repository, topic: ctx.topic, repositoryId: current.repositoryId,
      epoch: topic.epoch, version: topic.version, manifest: current.manifest, inventory: current.inventory,
      groups, registeredAt: new Date().toISOString()};
    ctx.store.putAgreement(agreement);
    ctx.store.putClarificationTopic({...topic, agreementId: agreement.id, closure: null,
      closureHistory: closureHistory(topic), lastClose: null});
    return agreement;
  });
}

function waived(group) {
  return {status: 'waived', reason: group.destination.reason, items: group.files.map(file => ({
    ...file, status: 'waived', reason: group.destination.reason}))};
}

export async function verify(ctx) {
  const {agreement, id, startedAt} = transaction(ctx, () => {
    const topic = currentTopic(ctx);
    const agreement = topic?.agreementId && ctx.store.agreement(topic.agreementId);
    if (!agreement) throw new Error('请先按当前资料清单登记约定');
    const startedAt = new Date().toISOString();
    return {agreement, startedAt, id: ctx.store.beginDeliveryCheck(agreement.id, startedAt)};
  });
  // The row reserved before remote I/O fixes observation order, including lost responses.
  // Separate owners can share a destination. Resolve each ref only once per observation.
  const reads = new Map();
  const request = (repo, endpoint) => {
    if (!reads.has(endpoint)) reads.set(endpoint, (ctx.request ?? api)(repo, endpoint));
    return reads.get(endpoint);
  };
  const groups = [];
  for (const group of agreement.groups) {
    groups.push(group.destination.kind === 'waived' ? waived(group) :
      await observeDeliveryGroup(agreement.repository, group, {repositoryId: agreement.repositoryId, request}));
  }
  const observation = {startedAt, observedAt: new Date().toISOString(), groups};
  transaction(ctx, () => {
    ctx.store.finishDeliveryCheck(id, observation);
  });
  // Reclaimed or unavailable trees still have a verifiable remote agreement and history.
  const receipt = {id, agreementId: agreement.id, ...observation};
  try {
    return await withTopic(ctx, topic => ({...receipt, current: topic.agreementId === agreement.id &&
      ctx.store.deliveryChecks(agreement.id).at(-1).id === id && agreement.manifest === snapshot(ctx, topic).manifest}));
  } catch (error) {
    return {...receipt, current: false, localReason: error.message};
  }
}

export function publicationHistory(ctx) {
  return transaction(ctx, () => {
    const topic = currentTopic(ctx);
    if (!topic) throw new Error('尚无主题草稿');
    return {agreementId: topic.agreementId ?? null, closures: closureHistory(topic),
      agreements: ctx.store.agreements(ctx.repository, ctx.topic).map(agreement => ({
        ...agreement, observations: ctx.store.deliveryChecks(agreement.id)}))};
  });
}

function deliveryResult(ctx, topic) {
  const agreement = ctx.store.agreement(topic.agreementId);
  const {inventory, manifest} = snapshot(ctx, topic);
  const matches = agreement.manifest === manifest;
  const checks = ctx.store.deliveryChecks(agreement.id);
  const latest = checks.at(-1);
  const groups = agreement.groups.map((group, index) => {
    const lastValid = checks.findLast(check => check.groups?.[index]?.status === 'delivered');
    const pending = {status: 'unverified', reason: matches ? '等待发布核对' : '草稿或资料清单已变化，请重新登记',
      items: group.files.map(file => ({...file, status: 'unverified'}))};
    const result = matches && group.destination.kind === 'waived' ? waived(group) : (matches && latest?.groups?.[index]) || pending;
    return {...group, ...result, lastValid: lastValid ? {id: lastValid.id, observedAt: lastValid.observedAt,
      evidence: lastValid.groups[index]} : null};
  });
  return {agreementId: agreement.id, matches, inventory, groups,
    lastCheck: latest ? {id: latest.id, startedAt: latest.startedAt, observedAt: latest.observedAt ?? null} : null};
}

function deliveryReady(delivery) {
  return delivery.matches && delivery.groups.every(group => ['delivered', 'waived'].includes(group.status));
}

async function observeClosureArchive(ctx, treePath) {
  const delivery = transaction(ctx, () => {
    const topic = currentTopic(ctx);
    if (topic.agreementId && !topic.pendingDecisionId) return deliveryResult(ctx, topic);
    return null;
  });
  if (!delivery || !deliveryReady(delivery)) return {};
  const refs = new Map();
  for (const {status, repository, repositoryId, ref, tip} of delivery.groups) {
    if (status === 'delivered' && repository === ctx.repository && Number.isSafeInteger(repositoryId) && ref && tip) {
      refs.set(ref, {repositoryId, ref, tip});
    }
  }
  if (!refs.size) return {archiveUnavailableReason: '当前交付凭据没有可用于归档的同仓引用'};
  const head = topicGit(treePath, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const observations = await Promise.all([...refs.values()].map(ref => recheckArchiveRef(ctx.repository, ref, head, ctx.request)));
  return {archiveCheckId: delivery.lastCheck.id, verifiedArchives: observations.filter(Boolean),
    archiveUnavailableReason: ARCHIVE_UNAVAILABLE};
}

function previousArchive(topic) {
  const retention = topic.lastClose?.retention;
  if (retention?.archiveCheckId == null) return {archiveRef: retention?.archiveRef};
  return {archiveCheckId: retention.archiveCheckId,
    verifiedArchives: retention.archiveSha ? [{ref: retention.archiveRef, tip: retention.archiveSha,
      provenHead: retention.archived ? retention.head : null}] : [],
    archiveUnavailableReason: ARCHIVE_UNAVAILABLE};
}

export function closureResult(ctx, topic, archive = previousArchive(topic)) {
  const delivery = deliveryResult(ctx, topic);
  const reasons = [];
  if (!deliveryReady(delivery)) reasons.push('当前资料约定尚未核实');
  if (topic.pendingDecisionId) reasons.push('调查派工待核对：' + topic.pendingDecisionId);
  if (archive.archiveCheckId != null && (!delivery.matches || archive.archiveCheckId !== delivery.lastCheck?.id)) {
    archive = {archiveUnavailableReason: '交付凭据已变化，请按当前凭据重新 close'};
  }
  const local = inspectClosure(topic.tree.path, ctx.topic, {owner: delivery.groups[0].owner,
    destination: delivery.agreementId, archiveRef: archive.archiveRef}, archive);
  const waivedFiles = delivery.groups.filter(group => group.status === 'waived').flatMap(group => group.files);
  return {delivery, waivedFiles, conclusion: reasons.length ? 'resumable' : waivedFiles.length ? 'closed-with-waiver' : 'closed',
    reasons, retention: {...local, mustRetainTree: local.mustRetainTree || reasons.length > 0, reasons: [...local.reasons, ...reasons]}};
}

// The legacy closure remains the historical decision. Its Git observations are only
// evidence for the original inspection, so use its inputs to inspect the tree again.
export function legacyPublication(ctx, topic) {
  const publication = {status: 'unverified', reason: '尚无结构化交付约定'};
  if (!topic.closure) return publication;
  return {...publication, conclusion: 'closed',
    retention: inspectClosure(topic.tree.path, ctx.topic, topic.closure)};
}

export async function closeClarification(ctx, input) {
  const bound = await resolveTopic(ctx, currentTopic(ctx));
  const inferArchive = input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0;
  const archive = inferArchive ? await observeClosureArchive(ctx, bound.tree.path) : {archiveRef: input?.archiveRef};
  return transaction(ctx, () => {
    const topic = currentTopic(ctx);
    if (topic?.operationKey !== bound.operationKey || !isDeepStrictEqual(topic.tree, bound.tree)) {
      throw new Error('主题树身份已变化，请找回原树后重新 open');
    }
    if (!topic.agreementId) {
      if (topic.closure) {
        const {retention, conclusion, status, reason} = legacyPublication(ctx, topic);
        const result = {...retention, conclusion, delivery: {status, reason}};
        ctx.store.putClarificationTopic({...topic, lastClose: result});
        return result;
      }
      const local = inspectClosure(topic.tree.path, ctx.topic, input);
      const reason = '旧文本去向待补交付凭据';
      const diagnostic = {...local, conclusion: 'resumable', mustRetainTree: true, reasons: [...local.reasons, reason,
        ...(topic.pendingDecisionId ? ['调查派工待核对：' + topic.pendingDecisionId] : [])]};
      ctx.store.putClarificationTopic({...topic, lastClose: diagnostic});
      return diagnostic;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'archiveRef')) {
      throw new Error('结构化约定的 close 仅接受可选 archiveRef');
    }
    const result = closureResult(ctx, topic, archive);
    const {conclusion} = result;
    if (conclusion === 'resumable') {
      ctx.store.putClarificationTopic({...topic, closureHistory: closureHistory(topic), closure: null, lastClose: result});
    } else if (!isDeepStrictEqual(topic.closure, result)) {
      ctx.store.putClarificationTopic({...topic, closureHistory: closureHistory(topic), closure: result,
        lastClose: result, activeDecisionId: null});
    }
    return result;
  });
}
