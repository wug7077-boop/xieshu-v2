import { randomUUID } from 'node:crypto';
import { HOST_PERMISSIONS_MODE, HOST_PERMISSIONS_NOTICE } from '../domain/clarification-draft.mjs';
import { COMMUNICATION_SCHEMA_VERSION, validThreadId } from '../domain/communication.mjs';

// 调查决定在任务对话里的事件：preview 生成一张审批卡，批准、派发和结果沿同一决定追加回执。
// 回执按「种类 + 决定（+ 状态）」定键，重试取回原事件，同一决定不重复记账。
const linked = (store, decision) => decision.threadId ? store.communicationThread(decision.threadId) : null;

// 预览所属的任务对话：显式指定时须已绑定且属于本仓库，否则取当前任务主会话已绑定的对话。
export function investigationThread(store, repository, {thread, session} = {}) {
  if (thread !== undefined && thread !== null) {
    const bound = validThreadId(thread) && store.communicationThread(thread);
    if (!bound || bound.repository !== repository) throw new Error('指定的任务对话不存在或不属于本仓库');
    return bound;
  }
  const bound = session ? store.communicationThreadBySession(session) : null;
  if (bound && bound.repository !== repository) {
    throw new Error('当前任务主会话已绑定其他仓库的任务对话，请换用所属任务的会话办理');
  }
  return bound ?? null;
}

// 登记库能看出的失效：主题结项、改版或已有更新的预览。工作树与固定对象在批准事务里核对。
export function investigationState(store, decision) {
  if (decision.source) return 'approved';
  const {repository, topic, epoch} = decision.binding;
  const current = store.clarificationTopic(repository, topic);
  if (!current?.tree || current.closure || current.needsClarification || current.epoch !== epoch ||
      (current.previewDecisionId !== undefined && current.previewDecisionId !== decision.decisionId)) return 'stale';
  return 'pending';
}

// 对话引用的调查决定是否仍有效，与审批卡同源：待批准的按登记库里的失效原因判定，已批准的须未被更新的批准取代。
export function investigationReferable(store, record) {
  if (!record.source) return investigationState(store, record) === 'pending';
  const topic = store.clarificationTopic(record.binding.repository, record.binding.topic);
  return Boolean(topic) && (!topic.activeDecisionId || topic.activeDecisionId === record.decisionId);
}

function append(store, threadId, type, operationKey, actor, payload) {
  const event = {schemaVersion: COMMUNICATION_SCHEMA_VERSION, eventId: randomUUID(), threadId,
    sequence: store.communicationLastSequence(threadId) + 1, type, at: new Date().toISOString(), actor, operationKey, ...payload};
  store.appendCommunicationEvent(event);
  return event;
}

const previewOf = (events, decisionId) => events.find(event => event.investigation?.decisionId === decisionId)?.sequence ?? null;

export function recordInvestigationPreview(store, decision) {
  const thread = linked(store, decision);
  if (!thread) return null;
  const operationKey = 'investigation-preview-' + decision.decisionId;
  const existing = store.communicationOperation(thread.threadId, operationKey);
  if (existing) return existing;
  const {decisionId, revision, binding} = decision;
  const {identity, path, head} = binding.target;
  const {executionMode, objective, permissions, questions} = binding.scope;
  append(store, thread.threadId, 'investigation.previewed', operationKey, {role: 'agent', session: thread.sessionId}, {investigation: {
    decisionId, revision, topic: binding.topic, objective, permissions, questions,
    ...(executionMode !== undefined && {executionMode}),
    ...(executionMode === HOST_PERMISSIONS_MODE && {executionNotice: HOST_PERMISSIONS_NOTICE}),
    target: {identity, path, head}, codeBase: binding.codeBase, draft: binding.draft,
  }});
  return store.communicationOperation(thread.threadId, operationKey);
}

export function recordInvestigationApproval(store, decision, actor) {
  const thread = linked(store, decision);
  if (!thread) return;
  const {decisionId, revision, source, decidedAt, binding} = decision;
  const {executionMode} = binding.scope;
  const events = store.communicationEvents(thread.threadId);
  if (events.some(event => event.investigationApproval?.decisionId === decisionId)) return;
  append(store, thread.threadId, 'investigation.approved', 'investigation-approved-' + decisionId, actor, {investigationApproval: {
    decisionId, revision, topic: binding.topic, previewSequence: previewOf(events, decisionId), source, decidedAt,
    ...(executionMode !== undefined && {executionMode}),
  }});
}

// released 与 awaiting-release 没有派发动作；待核对与已派发各记一次，后续重试沿原事件回看。
export function recordInvestigationDispatch(store, decision, result) {
  const thread = linked(store, decision);
  if (!thread || !['awaiting-session', 'pending-reconciliation', 'delivered'].includes(result.status)) return;
  const operationKey = `investigation-dispatched-${decision.decisionId}-${result.status}`;
  if (store.communicationOperation(thread.threadId, operationKey)) return;
  const {decisionId, revision, binding} = decision;
  const {status, receipt, delivery, reason, recovery} = result;
  append(store, thread.threadId, 'investigation.dispatched', operationKey, {role: 'control'}, {investigationDispatch: {
    decisionId, revision, topic: binding.topic, previewSequence: previewOf(store.communicationEvents(thread.threadId), decisionId),
    status, operationKey: result.operationKey, receipt, delivery, ...(reason && {reason}), ...(recovery && {recovery}),
  }});
}

export function recordInvestigationFinding(store, decision, input, result) {
  const thread = linked(store, decision);
  if (!thread) return;
  const {decisionId, revision, binding} = decision;
  append(store, thread.threadId, 'investigation.recorded', `investigation-recorded-${decisionId}-${input.findingId ?? 'initial'}`,
    {role: 'agent', session: thread.sessionId}, {investigationRecord: {decisionId, revision, topic: binding.topic,
      previewSequence: previewOf(store.communicationEvents(thread.threadId), decisionId), path: result.path,
      conclusion: input.conclusion, affectedItems: input.affectedItems, boundaryImpact: input.boundaryImpact,
      evidenceLocation: input.evidence.location, returnToA: result.returnToA}});
}

// 线程里的调查卡：审批卡序号、当前状态和各回执的事件序号。
export function investigationCards(store, events) {
  return events.filter(event => event.investigation).map(card => {
    const {decisionId} = card.investigation;
    const receipts = type => events.filter(event => event[type]?.decisionId === decisionId).map(event => event.sequence);
    const decision = store.investigationDecision(decisionId);
    return {decisionId, revision: card.investigation.revision, sequence: card.sequence,
      status: decision ? investigationState(store, decision) : 'stale', approval: receipts('investigationApproval'),
      dispatches: receipts('investigationDispatch'), findings: receipts('investigationRecord'),
      ...(decision?.wake?.reason && !decision.intent && {waitingReason: decision.wake.reason})};
  });
}
