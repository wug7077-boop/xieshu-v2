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
    for (const row of wakeSources(store, store.pendingWakeOutbox(thread.threadId))) {
      // A business reply after a partial claim can complete the claimed item
      // while other items from the same notice still need individual claims.
      if (row.pendingItemIds) continue;
      if ((replyTo && row.sequence === replyTo) || (row.attempt && !replyTo)) {
        store.putWakeOutbox({...row, status: 'settled', reason: 'replied'});
      }
    }
    return;
  }
  if (type === 'worker.received') return settleWakeItems(store, thread.threadId, ['worker-report:' + event.reception.reportSequence]);
  let itemIds;
  let decisionId;
  if (type === 'message.recorded' && actor.role === 'user') itemIds = ['user-message:' + sequence];
  if (type === 'input.resolved' && actor.role === 'user') itemIds = ['user-answer:' + sequence, 'reply:' + event.resolution.requestId];
  if (type === 'worker.reported') itemIds = ['worker-report:' + sequence];
  if (type === 'review.reported') itemIds = ['review:' + sequence];
  if (type === 'delivery.changed') itemIds = ['delivery:' + sequence];
  if (type === 'investigation.approved') {
    decisionId = event.investigationApproval.decisionId;
    itemIds = ['investigation:' + decisionId + ':approved'];
  }
  if (itemIds) enqueueWake(store, thread, {operationKey: decisionId ? 'investigation-' + decisionId : 'event-' + event.eventId,
    kind: type, itemIds, sequence, ...(decisionId && {decisionId})});
}
