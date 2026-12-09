import { createHash, randomUUID } from 'node:crypto';
import { COMMUNICATION_SCHEMA_VERSION, SESSION_ID_PATTERN } from '../domain/communication.mjs';
import { enqueueWake, settleWakeItems } from './wake-outbox.mjs';

export const DELIVERY_TRANSITION_CONSUMER = 'communication-v2';

const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function projectMilestone(store, thread, event, delivery) {
  const {phase, pr, sha, mergeSha} = delivery;
  const {threadId, sessionId, continuation} = thread;
  const key = createHash('sha256').update(JSON.stringify([event.runId, phase, pr, sha, mergeSha])).digest('hex');
  const operationKey = 'delivery-milestone-' + key;
  if (store.communicationOperation(threadId, operationKey)) return;

  const reportId = event.payload.state.target.reportId;
  const executorSessionId = typeof reportId === 'string' ? /^([^#]+)#.+$/.exec(reportId)?.[1] : undefined;
  const notify = SESSION_ID_PATTERN.test(executorSessionId ?? '') &&
    continuation?.intakeRunId === event.runId && continuation.sessionId === sessionId &&
    continuation.workspaceIdentity && executorSessionId.toLowerCase() !== sessionId.toLowerCase();
  store.appendCommunicationEvent({
    schemaVersion: COMMUNICATION_SCHEMA_VERSION, eventId: randomUUID(), threadId,
    sequence: store.communicationLastSequence(threadId) + 1, type: 'delivery.changed', at: event.recordedAt,
    actor: {role: 'control'}, operationKey, content: {intakeRunId: event.runId, delivery}, delivery,
    ...(!notify && {timelineOnly: true}),
  });
}

function projectTransition(store, thread, event) {
  const {state, continuation} = event.payload;
  const {phase, target, verdict, mergeSha} = state;
  const prior = store.threadDriveSnapshot(thread.threadId);
  const previous = prior?.intakeRunId === event.runId ? prior : null;
  const ready = thread.continuation && continuation.mode === 'active'
    ? continuation.items.filter(item => item.ready && !item.claim) : [];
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
  const pr = target?.pr;
  const sha = target?.sha;
  const completeCandidate = validSha(sha) && Number.isSafeInteger(pr) && pr > 0;
  const mergedDelivery = phase === 'merged' && completeCandidate && validSha(mergeSha) ? {pr, sha, mergeSha} : null;
  if (mergedDelivery) {
    if (!thread.mergedDelivery) store.putCommunicationThread({...thread, mergedDelivery});
  }
  if (thread.issue && event.workflowId === thread.threadId + '-intake' && completeCandidate) {
    if (phase === 'awaiting-approval') projectMilestone(store, thread, event, {state: 'active', phase, pr, sha});
    if (mergedDelivery) projectMilestone(store, thread, event, {state: 'ended', phase, ...mergedDelivery});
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
            (thread && (thread.repository !== event.repository.toLowerCase() ||
              (thread.continuation && thread.continuation.intakeRunId !== event.runId) ||
              (!thread.continuation && (reservation.type !== 'issueTaskIntake' || event.workflowId !== thread.threadId + '-intake')) ||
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
