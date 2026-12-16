import { createHash } from 'node:crypto';
import { communicationError } from '../domain/communication.mjs';

export const overdueOperationKey = wakeKey => 'claim-overdue-' + createHash('sha256').update(wakeKey).digest('hex');

export const wakeBatchKey = row => row.batchKey ?? row.operationKey;
export const wakeAlertKey = row => row.alertKey ?? wakeBatchKey(row);

// A delivery can span several deadlines. Even after a late poll, each cohort
// gets its own action key, and rows due together stay in one alert.
export function* overdueWakeGroups(store, threadId, rows, time, defaultTimeoutMs) {
  const deadline = row => Date.parse(row.deliveredAt) + (row.claimTimeoutMs ?? defaultTimeoutMs);
  const overdue = rows.filter(row => row.status === 'delivered' && deadline(row) <= time);
  for (const batch of Map.groupBy(overdue, wakeBatchKey).values()) {
    for (const group of Map.groupBy(batch, deadline).values()) {
      const { operationKey, deliveredAt } = group[0];
      // Old gateways used the first submitted key even when a different row
      // expired first. Use the old event's distinct key for the later group.
      const legacy = store.communicationOperation(threadId, overdueOperationKey(operationKey));
      const key = legacy?.type === 'claim-overdue' ? legacy.operationKey : operationKey;
      yield { group, alert: { operationKey: key, deliveredAt } };
    }
  }
}

// Call within the producer's transaction so an event cannot commit without its wake.
export function enqueueWake(store, thread, request) {
  const prior = store.wakeOutbox(thread.threadId, request.operationKey);
  if (prior) return prior;
  const row = {...request, threadId: thread.threadId, repository: thread.repository, issue: thread.issue,
    task: thread.task, sessionId: thread.sessionId, status: 'deferred', reason: 'queued',
    workspaceIdentity: request.workspaceIdentity ?? thread.continuation?.workspaceIdentity,
    itemIds: request.itemIds ?? [], createdSequence: store.communicationLastSequence(thread.threadId),
    readSequence: thread.readSequence ?? 0};
  store.putWakeOutbox(row);
  return row;
}

// A retry can still reference superseded rows. Claims always apply to the
// original source so later retries reconstruct the same outstanding work.
export function wakeSources(store, rows) {
  const sources = new Map();
  for (const row of rows) {
    if (row.sources) {
      for (const key of row.sources) {
        const source = store.wakeOutbox(row.threadId, key);
        if (source && source.status !== 'settled') sources.set(key, source);
      }
    } else sources.set(row.operationKey, row);
  }
  return [...sources.values()];
}

// Retrying one uncertain mail can cover multiple claim deadlines. Enqueue one
// row per deadline in the same transaction. The gateway sends them together.
export function enqueueWakeRetries(store, thread, request, sources, defaultTimeoutMs) {
  const groups = Map.groupBy(sources, source => source.claimTimeoutMs ?? defaultTimeoutMs);
  const items = rows => [...new Set(rows.flatMap(source => source.pendingItemIds ?? source.itemIds))];
  const replacements = new Map();
  let retry;
  for (const [claimTimeoutMs, group] of groups) {
    const operationKey = retry
      ? 're-nudge-' + createHash('sha256').update(JSON.stringify([request.operationKey, claimTimeoutMs])).digest('hex')
      : request.operationKey;
    if (retry && store.wakeOutbox(thread.threadId, operationKey)) {
      throw communicationError(409, 'wake-conflict', '补发子项操作键已被占用');
    }
    const row = enqueueWake(store, thread, {
      ...request, operationKey, kind: 're-nudge', claimTimeoutMs, sources: group.map(source => source.operationKey),
      itemIds: items(group), ...(!retry && groups.size > 1 && { retryItemIds: items(sources) }),
    });
    retry ??= row;
    for (const source of group) replacements.set(source.operationKey, operationKey);
  }
  return { retry, replacements };
}

export function settleWakeItems(store, threadId, itemIds) {
  const ids = new Set(itemIds);
  for (const row of wakeSources(store, store.pendingWakeOutbox(threadId))) {
    const pending = row.pendingItemIds ?? row.itemIds;
    if (!pending.some(id => ids.has(id))) continue;
    // Event IDs can be aliases of a single fact. Continuation items are
    // individually claimable, and the submitted itemIds are the retry identity.
    const remaining = row.kind === 'continuation' ? pending.filter(id => !ids.has(id)) : [];
    store.putWakeOutbox(remaining.length ? {...row, pendingItemIds: remaining} : {...row, status: 'settled', reason: 'claimed'});
  }
}

export function wakeForEvent(store, thread, event) {
  if (!thread) return;
  const {sequence, type, actor} = event;
  if (actor.role === 'agent' && actor.session === thread.sessionId && ['message.recorded','draft.submitted'].includes(type)) {
    const replyTo = (event.message ?? event.draft)?.replyTo;
    const sources = wakeSources(store, store.pendingWakeOutbox(thread.threadId));
    let target;
    if (replyTo) {
      target = sources.find(row => row.sequence === replyTo);
    } else {
      // Without an explicit reference, only a single delivered prompt can be inferred.
      // A result carrying a continuation claim key already has its own recipient.
      const attempted = sources.filter(row => row.attempt);
      if (attempted.length !== 1) return;
      const snapshot = store.threadDriveSnapshot(thread.threadId);
      if (snapshot?.intakeRunId === thread.continuation?.intakeRunId &&
          snapshot?.tracking?.items.some(item => item.claim?.operationKey === event.operationKey)) return;
      target = attempted[0];
    }
    if (target?.kind === 'message.recorded' || target?.kind === 'input.resolved' ||
        (replyTo && ['review.reported', 'delivery.changed'].includes(target?.kind))) {
      store.putWakeOutbox({...target, status: 'settled', reason: 'replied'});
    }
    return;
  }
  if (type === 'worker.received') return settleWakeItems(store, thread.threadId, ['worker-report:' + event.reception.reportSequence]);
  let itemIds;
  let decisionId;
  let mail;
  if (type === 'message.recorded' && actor.role === 'user') itemIds = ['user-message:' + sequence];
  if (type === 'input.resolved' && actor.role === 'user') itemIds = ['user-answer:' + sequence, 'reply:' + event.resolution.requestId];
  if (type === 'worker.reported') itemIds = ['worker-report:' + sequence];
  if (type === 'review.reported') itemIds = ['review:' + sequence];
  if (type === 'delivery.changed' && !event.timelineOnly) {
    itemIds = ['delivery:' + sequence];
    const terminalLabels = {merged: '已合入主线', cancelled: '交付已取消', closed: '交付已结项', failed: '交付执行失败'};
    const terminalLabel = terminalLabels[event.delivery?.phase];
    if (terminalLabel) {
      mail = {body: `${terminalLabel}。用上方命令的 show 回读原事项，再用 ack --sequence ${sequence} 确认已读。`};
    }
  }
  if (type === 'investigation.approved') {
    decisionId = event.investigationApproval.decisionId;
    itemIds = ['investigation:' + decisionId + ':approved'];
  }
  if (itemIds) enqueueWake(store, thread, {operationKey: decisionId ? 'investigation-' + decisionId : 'event-' + event.eventId,
    kind: type, itemIds, sequence, ...(decisionId && {decisionId}), ...(mail && {mail})});
}
