import { createHash } from 'node:crypto';
import { enqueueWake, settleWakeItems } from './wake-outbox.mjs';

export const DELIVERY_TRANSITION_CONSUMER = 'communication-v2';

const validSha = value => /^[a-f0-9]{40}$/.test(value ?? '');

function projectTransition(store, thread, event) {
  const {state, continuation} = event.payload;
  const {phase, target, verdict, mergeSha} = state;
  const prior = store.threadDriveSnapshot(thread.threadId);
  const previous = prior?.intakeRunId === event.runId ? prior : null;
  const ready = continuation.items.filter(item => item.ready && !item.claim && continuation.mode === 'active');
  const readyIds = new Set(ready.map(item => item.id));
  const earlier = (previous?.ready ?? []).map(item => item.id);
  const removed = earlier.filter(id => !readyIds.has(id));
  if (removed.length) settleWakeItems(store, thread.threadId, removed);
  const added = ready.filter(item => !earlier.includes(item.id));
  if (added.length) {
    const itemIds = added.map(item => item.id);
    const key = createHash('sha256').update(JSON.stringify([event.stream, event.epoch, event.sequence])).digest('hex');
    enqueueWake(store, thread, {operationKey: 'delivery-transition-' + key,
      kind: 'continuation', runId: event.runId, itemIds, pendingItemIds: itemIds});
  }
  const terminal = ['merged', 'closed', 'cancelled', 'failed'].includes(phase) ? phase : undefined;
  if (terminal) {
    for (const row of store.pendingWakeOutbox(thread.threadId)) {
      if (row.kind === 'continuation' && row.runId === event.runId) {
        store.putWakeOutbox({...row, status: 'settled', reason: 'delivery-ended'});
      }
    }
  }
  if (phase === 'merged' && validSha(target?.sha) && validSha(mergeSha) && Number.isSafeInteger(target.pr) && target.pr > 0) {
    const mergedDelivery = {pr: target.pr, sha: target.sha, mergeSha};
    if (!thread.mergedDelivery) store.putCommunicationThread({...thread, mergedDelivery});
  }
  const reviewCircuitBreaker = state.reviewCircuitBreaker && typeof state.reviewCircuitBreaker === 'object'
    ? {
        roundCount: state.reviewCircuitBreaker.roundCount,
        maxRounds: state.reviewCircuitBreaker.maxRounds,
        sha: state.reviewCircuitBreaker.sha,
        totalFindings: state.reviewCircuitBreaker.totalFindings,
        acceptedDecision: state.reviewCircuitBreaker.acceptedDecision ?? null,
      }
    : undefined;
  // The existing snapshot trigger writes the corresponding change_stream row in this transaction.
  store.putThreadDriveSnapshot(thread.threadId, {engineVersion: 'v2', intakeRunId: event.runId, revision: event.sequence,
    observedAt: Date.parse(event.recordedAt), terminal, ready,
    delivery: {state: terminal ? 'ended' : 'active', phase, verdict, runId: event.runId, pr: target?.pr, sha: target?.sha,
      ...(reviewCircuitBreaker && {reviewCircuitBreaker})},
    tracking: {mode: continuation.mode, items: continuation.items.filter(item => item.claim || item.result)
      .map(({id, claim, result, disposition}) => ({id, claim, disposition, ...((result || disposition) && {result: true})}))},
  });
}

/** One short transaction per row, including its drive, SSE and wake projections. */
export function consumeDeliveryTransitions(store, {limitPerStream = 128} = {}) {
  const consumerId = DELIVERY_TRANSITION_CONSUMER;
  let applied = 0;
  for (const {stream, epoch} of store.transitionStreams(consumerId)) {
    for (let count = 0; count < limitPerStream; count++) {
      const advanced = store.transaction(() => {
        const lastSequence = store.transitionCursor(consumerId, stream, epoch)?.lastSequence ?? 0;
        const [event] = store.transitionEvents(stream, epoch, lastSequence, 1);
        if (!event) return false;
        const cursor = {consumerId, stream, epoch, lastSequence};
        if (event.sequence !== lastSequence + 1) {
          store.putTransitionCursor({...cursor, blockedReason: 'gap-detected'});
          return false;
        }
        const reservation = store.operation(event.repository, event.workflowId);
        const thread = store.communicationThread(event.threadId);
        const project = store.get(event.repository);
        if (reservation?.engineVersion !== 'v2' || reservation.workflowId !== event.workflowId ||
            reservation.onboardPlan !== project?.onboardPlan || reservation.runId !== event.runId ||
            event.runId !== epoch || stream !== event.threadId || event.engineVersion !== 'v2' ||
            (thread && (thread.repository !== event.repository.toLowerCase() || thread.continuation?.intakeRunId !== event.runId ||
              (event.payload.continuation.sessionId && thread.sessionId !== event.payload.continuation.sessionId)))) {
          store.putTransitionCursor({...cursor, blockedReason: 'original-v2-run-unconfirmed'});
          return false;
        }
        if (!thread) {
          store.putTransitionCursor({...cursor, blockedReason: 'waiting-for-thread'});
          return false;
        }
        projectTransition(store, thread, event);
        store.putTransitionCursor({...cursor, lastSequence: event.sequence});
        return true;
      });
      if (!advanced) break;
      applied++;
    }
  }
  return applied;
}
