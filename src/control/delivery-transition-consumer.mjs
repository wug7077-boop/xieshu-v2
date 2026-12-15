import { createHash, randomUUID } from 'node:crypto';
import { COMMUNICATION_SCHEMA_VERSION, SESSION_ID_PATTERN } from '../domain/communication.mjs';
import { deliveryIssueReview } from './issue-review.mjs';
import { enqueueWake, settleWakeItems } from './wake-outbox.mjs';

export const DELIVERY_TRANSITION_CONSUMER = 'communication-v2';

const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

// 高频瞬态阶段（registered、launching、discovering-candidate、publishing、
// confirming-created-pr、rechecking-for-merge 等）不写 delivery.changed；
// 命中的里程碑按同一幂等键只落 1 条时间线记录。
function milestoneFor(state) {
  const {phase, target, mergeSha, reviewCircuitBreaker} = state;
  const pr = target?.pr;
  const sha = target?.sha;
  const published = Number.isSafeInteger(pr) && pr > 0;
  const candidate = validSha(sha);
  if (['evaluating-gates', 'awaiting-repair-candidate', 'awaiting-base-sync'].includes(phase)) {
    return candidate ? {key: [phase, sha], timelineOnly: true,
      delivery: {state: 'active', phase, sha}} : null;
  }
  if (phase === 'checking-ci') {
    return candidate && published ? {key: [phase, pr, sha], timelineOnly: true,
      delivery: {state: 'active', phase, pr, sha}} : null;
  }
  if (phase === 'awaiting-approval') {
    return candidate && published ? {key: [phase, pr, sha],
      delivery: {state: 'active', phase, pr, sha}} : null;
  }
  if (phase === 'awaiting-review-risk-decision') {
    const breaker = typeof reviewCircuitBreaker === 'object' && reviewCircuitBreaker ? {
      roundCount: reviewCircuitBreaker.roundCount, maxRounds: reviewCircuitBreaker.maxRounds,
      sha: reviewCircuitBreaker.sha, totalFindings: reviewCircuitBreaker.totalFindings,
      acceptedDecision: reviewCircuitBreaker.acceptedDecision ?? null,
    } : null;
    return candidate ? {key: [phase, sha],
      delivery: {state: 'active', phase, sha, ...(published && {pr}), ...(breaker && {reviewCircuitBreaker: breaker})}} : null;
  }
  if (phase === 'merged') {
    return candidate && published && validSha(mergeSha) ? {key: [phase, pr, sha, mergeSha],
      delivery: {state: 'ended', phase, pr, sha, mergeSha}} : null;
  }
  if (['cancelled', 'closed', 'failed'].includes(phase)) {
    return {key: [phase, sha ?? ''], delivery: {state: 'ended', phase,
      ...(published && {pr}), ...(candidate && {sha})}};
  }
  return null;
}

// The read-only gate can verify the original mailbox before 4330 finishes its backoff.
// Carry that fact only until the matching report arrives or the candidate changes.
function pendingReviewPass(store, thread, event, previous) {
  const {target, stage, gateId, verdict} = event.payload.state;
  if (!validSha(target?.sha) || !validSha(target.baseSha) || target.repository !== event.repository) return;
  const evaluated = event.kind === 'gate.evaluated' && stage === 'pre-publish' && gateId === 'candidate-review';
  if (evaluated) {
    if (verdict !== 'pass') return;
  } else if (previous?.sha !== target.sha || previous.baseSha !== target.baseSha || previous.reportId !== target.reportId) return;
  const owner = {runId: event.runId, mainSessionId: thread.sessionId};
  const review = deliveryIssueReview(store.issueDelegations(thread.threadId), owner, target.sha);
  if (review?.status !== 'assigned' || !review.assignee || review.reviewReceipt ||
      review.scope.review.diffBaseSha !== target.baseSha) return;
  if (!evaluated) return previous.delegationId === review.operationId ? previous : undefined;
  return {delegationId: review.operationId, sha: target.sha, baseSha: target.baseSha, reportId: target.reportId,
    passedAt: event.recordedAt};
}

function projectMilestone(store, thread, event, state, reviewPass) {
  const milestone = milestoneFor(state);
  if (!milestone) return;
  const {threadId, sessionId, continuation} = thread;
  const key = createHash('sha256').update(JSON.stringify([event.runId, ...milestone.key])).digest('hex');
  const operationKey = 'delivery-milestone-' + key;
  if (store.communicationOperation(threadId, operationKey)) return;
  if (reviewPass && ['checking-ci', 'awaiting-approval'].includes(state.phase)) {
    milestone.delivery.reviewGatePassedAt = reviewPass.passedAt;
  }

  const reportId = state.target?.reportId;
  const executorSessionId = typeof reportId === 'string' ? /^([^#]+)#.+$/.exec(reportId)?.[1] : undefined;
  const notify = !milestone.timelineOnly && SESSION_ID_PATTERN.test(executorSessionId ?? '') &&
    continuation?.intakeRunId === event.runId && continuation.sessionId === sessionId &&
    continuation.workspaceIdentity && executorSessionId.toLowerCase() !== sessionId.toLowerCase();
  store.appendCommunicationEvent({
    schemaVersion: COMMUNICATION_SCHEMA_VERSION, eventId: randomUUID(), threadId,
    sequence: store.communicationLastSequence(threadId) + 1, type: 'delivery.changed', at: event.recordedAt,
    actor: {role: 'control'}, operationKey, content: {intakeRunId: event.runId, delivery: milestone.delivery},
    delivery: milestone.delivery, ...(!notify && {timelineOnly: true}),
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
  let reviewPass;
  if (thread.issue && event.workflowId === thread.threadId + '-intake') {
    reviewPass = pendingReviewPass(store, thread, event, previous?.reviewPass);
    projectMilestone(store, thread, event, state, reviewPass);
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
    observedAt: Date.parse(event.recordedAt), terminal, ready, ...(reviewPass && {reviewPass}),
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
