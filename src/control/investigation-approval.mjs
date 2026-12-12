import { communicationError } from '../domain/communication.mjs';
import { investigationCards } from './investigation-events.mjs';
import { investigationStatus } from './investigation-dispatch.mjs';
import { approveInvestigation } from './investigation-release.mjs';

// 从任务对话的审批卡批准。先核对对话与决定的绑定，再沿调查控制端的同一套校验落库，
// 批准后沿原决定接续派发：意图只冻结一次，双击或回执不明后的重试都回到同一决定和对话。
export async function approveInvestigationInThread({store, run}, thread, {decisionId, revision}, actor) {
  if (typeof decisionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(decisionId) ||
      typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw communicationError(400, 'invalid-investigation', '调查批准需要有效的决定 ID 和 64 位预览版本');
  }
  const card = investigationCards(store, store.communicationEvents(thread.threadId)).find(item => item.decisionId === decisionId);
  const decision = store.investigationDecision(decisionId);
  if (!card || !decision || decision.threadId !== thread.threadId || decision.binding.repository !== thread.repository) {
    throw communicationError(409, 'investigation-thread-mismatch', '该调查不属于这条任务对话，请在所属对话的审批卡上批准');
  }
  if (card.status === 'stale') throw communicationError(409, 'investigation-stale', '调查预览已失效，请回 A 重新回读整版');
  if (card.revision !== revision) {
    throw communicationError(409, 'investigation-preview-changed', '决定 ID 与审批卡的预览版本不符，请刷新后沿当前审批卡批准');
  }
  const ctx = {store, repository: thread.repository, topic: decision.binding.topic, run, session: actor.session};
  let approval;
  try {
    approval = await approveInvestigation(ctx, {decisionId, revision}, actor.role === 'source' ? 'source' : actor.entry, actor);
  } catch (error) {
    if (error.code === 'thread-released' || error.status === 403) throw error;
    throw communicationError(409, 'investigation-rejected', error.message);
  }
  let dispatch;
  try {
    dispatch = await investigationStatus(ctx, decisionId);
  } catch (error) {
    dispatch = {status: 'failed', reason: error.message};
  }
  const {status, operationKey, receipt, delivery, reason, recovery, startError} = dispatch;
  const current = investigationCards(store, store.communicationEvents(thread.threadId)).find(item => item.decisionId === decisionId);
  return {threadId: thread.threadId, decisionId, revision, ...approval, previewSequence: current.sequence,
    approvalSequence: current.approval[0] ?? null,
    dispatch: {status, operationKey, receipt, delivery, ...(reason && {reason}), ...(recovery && {recovery}), ...(startError && {startError})}};
}
