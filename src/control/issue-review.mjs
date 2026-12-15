import { randomUUID, createHash } from 'node:crypto';
import { isOrcaWorkerTerminated } from '../agents/worker-dispatch.mjs';
import { COMMUNICATION_SCHEMA_VERSION, communicationError } from '../domain/communication.mjs';
import { partitionReviewFindings, sameReviewConclusion } from '../domain/issue-review.mjs';
import { isIssueReviewEnabled } from './config-read.mjs';
import { collectIssueWorkerMail, reportDelegations, sameReportAssignment } from './issue-worker-mail.mjs';
import { openProjectStore } from './project-store.mjs';

function ownsReview(record, owner) {
  return record.scope.review?.mode === 'full' &&
    record.owner.runId === owner.runId && record.owner.mainSessionId === owner.mainSessionId;
}

export function currentIssueReview(delegations, owner) {
  return delegations.findLast(record => ownsReview(record, owner));
}

export function deliveryIssueReview(delegations, owner, sha) {
  return delegations.findLast(record => record.deliveryReview && record.scope.baseSha === sha && ownsReview(record, owner));
}

export function independentReviewer(delegations, review, sessionId) {
  const identity = sessionId?.toLowerCase();
  return identity && identity !== review.owner.mainSessionId.toLowerCase() &&
    identity !== review.scope.review.executorSessionId?.toLowerCase() &&
    !delegations.some(record => record.scope.kind !== 'review' && record.assignee?.sessionId.toLowerCase() === identity);
}

export function issueReviewStatus(store, delegations, review, candidateSha = review.scope.baseSha, containerId) {
  const {operationId, repository, scope, reviewRequired = false, reviewReceipt, assignee} = review;
  const enabled = isIssueReviewEnabled(store, repository, containerId);
  const {conclusion, source} = reviewReceipt ?? {};
  const valid = assignee && source && conclusion?.sha === scope.baseSha && conclusion.delegationId === operationId &&
    conclusion.sessionId === assignee.sessionId && source.runId === assignee.runId &&
    source.taskId === assignee.taskId && source.dispatchId === assignee.dispatchId &&
    independentReviewer(delegations, review, assignee.sessionId);
  const reason = !enabled ? 'disabled' : candidateSha !== scope.baseSha ? 'target-mismatch' :
    !valid ? 'missing-conclusion' : null;
  return {operationId, sha: candidateSha, selectedSha: scope.baseSha, required: reviewRequired, enabled,
    status: reason ? 'awaiting-review' : 'completed', reason};
}

export function readRequiredIssueReview(input, sha, {filename, runId, automatic = false}) {
  const store = openProjectStore(filename, {readOnly: true});
  try {
    const thread = store.communicationThread(input.workflowId);
    const owner = thread && thread.issue === input.issue && thread.repository === input.repository.toLowerCase()
      ? {runId, mainSessionId: thread.sessionId} : null;
    const records = owner ? store.issueDelegations(input.workflowId) : [];
    const delivery = owner && sha ? deliveryIssueReview(records, owner, sha) : null;
    const containerId = thread?.containerId ?? input.containerId;
    if (automatic && sha) {
      if (delivery && delivery.status !== 'withdrawn') {
        return {...issueReviewStatus(store, records, delivery, sha, containerId), automatic: true, assigned: Boolean(delivery.assignee)};
      }
      const enabled = isIssueReviewEnabled(store, input.repository, containerId);
      return {automatic: true, required: true, enabled, status: 'awaiting-review',
        reason: enabled ? 'missing-conclusion' : 'disabled', sha, selectedSha: sha, operationId: null, assigned: false};
    }
    const review = delivery ?? (owner && currentIssueReview(records.filter(record => !record.deliveryReview), owner));
    return review?.reviewRequired ? issueReviewStatus(store, records, review, sha, containerId) : null;
  } finally {
    store.close();
  }
}

/** Preserve the existing Activity result for ordinary discovery without a required review. */
export async function readIssueCandidate(input, previousSha, {readCandidate, filename, runId, automatic}) {
  const candidate = await readCandidate(input, previousSha);
  const review = readRequiredIssueReview(input, candidate?.sha, {filename, runId, automatic});
  if (!review) return candidate;
  return candidate ? {...candidate, review} : {review};
}

export function recordIssueReview(store, threadId, delegation, conclusion, mail, now = () => new Date().toISOString()) {
  return store.transaction(() => {
    const thread = store.communicationThread(threadId);
    const assignments = thread ? reportDelegations(store, thread) : [];
    const current = assignments.find(record => sameReportAssignment(record, delegation));
    if (!current || !independentReviewer(assignments, current, conclusion.sessionId)) {
      throw communicationError(403, 'review-owner-mismatch', 'Reviewer 与原审查委托或独立会话身份不符');
    }
    if (current.reviewReceipt) {
      if (!sameReviewConclusion(current.reviewReceipt.conclusion, conclusion)) {
        throw communicationError(409, 'review-conclusion-conflict', '原委托已有结论，请沿该回执核对');
      }
      return {duplicate: true};
    }
    const {runId, taskId, dispatchId} = current.assignee;
    const receivedAt = now();
    const {blocking, advisory} = partitionReviewFindings(conclusion.findings);
    const review = {
      delegationId: current.operationId,
      sha: conclusion.sha,
      findings: conclusion.findings.length,
      blockingFindings: blocking.length,
      advisoryFindings: advisory.length,
    };
    store.appendCommunicationEvent({schemaVersion: COMMUNICATION_SCHEMA_VERSION, eventId: randomUUID(),
      threadId, sequence: store.communicationLastSequence(threadId) + 1, type: 'review.reported', at: receivedAt,
      actor: {role: 'worker', session: conclusion.sessionId},
      operationKey: 'review-' + createHash('sha256').update(current.operationId).digest('hex'), review});
    store.putIssueDelegation({...current, reviewReceipt: {conclusion,
      source: {messageId: mail.id, runId, taskId, dispatchId, at: mail.created_at}, receivedAt}});
    return {duplicate: false};
  });
}

export async function hasDeliveryReviewMail(filename, threadId, operationId) {
  const store = openProjectStore(filename, {readOnly: true});
  try {
    const thread = store.communicationThread(threadId);
    if (!thread) return false;
    const records = store.issueDelegations(threadId);
    const result = await collectIssueWorkerMail(store, thread, {}, (record, conclusion) =>
      ({duplicate: !independentReviewer(records, record, conclusion.sessionId)}), {operationId});
    return result.received > 0;
  } finally {
    store.close();
  }
}

const NON_MALFORMED_REJECTION_CODES = new Set([
  'report-sender-unavailable',
  'report-owner-mismatch',
  'worker-alert-unavailable',
]);

function formatActualValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 80 ? value.slice(0, 80) + '…' : value);
  return String(value);
}

function summarizeWorkerState(lifecycle) {
  const parts = [];
  if (lifecycle?.liveness) parts.push(`liveness=${lifecycle.liveness}`);
  if (lifecycle?.terminalState) parts.push(`terminalState=${lifecycle.terminalState}`);
  if (lifecycle?.state) parts.push(`state=${lifecycle.state}`);
  if (lifecycle?.stage) parts.push(`stage=${lifecycle.stage}`);
  return parts.join(', ');
}

function boundedReason(text, max = 400) {
  if (typeof text !== 'string') return '';
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/** Classify rejected review mail, native failure alerts and worker lifecycle into a deterministic anomaly or null. */
export function classifyDeliveryReviewFailure({delegationId, sha, rejected = [], alerts = [], lifecycle = null}) {
  const rejectedList = Array.isArray(rejected) ? rejected : [];
  const alertList = Array.isArray(alerts) ? alerts : [];
  const workerState = lifecycle?.status === 'available'
    ? {
        state: lifecycle.state ?? null,
        stage: lifecycle.stage ?? null,
        liveness: lifecycle.liveness ?? null,
        terminalState: lifecycle.terminalState ?? null,
      }
    : null;

  const malformedDone = rejectedList
    .filter(item => item?.type === 'worker_done' && !NON_MALFORMED_REJECTION_CODES.has(item.code))
    .at(-1) ?? null;
  if (malformedDone) {
    const parts = [malformedDone.code || 'invalid-review-conclusion'];
    if (malformedDone.field !== undefined) {
      parts.push(malformedDone.actual !== undefined
        ? `${malformedDone.field}=${formatActualValue(malformedDone.actual)}`
        : String(malformedDone.field));
    }
    if (malformedDone.limit !== undefined) parts.push(`limit=${malformedDone.limit}`);
    if (malformedDone.messageId) parts.push(`msg=${malformedDone.messageId}`);
    const reason = boundedReason(
      `review-malformed-submission: ${parts.join(' ')} - ${malformedDone.error || '审查结论校验失败'}`,
    );
    return {
      kind: 'review-malformed-submission',
      recoverable: true,
      reason,
      receipt: {
        kind: 'review-malformed-submission',
        recoverable: true,
        delegationId,
        sha,
        messageId: malformedDone.messageId ?? null,
        type: malformedDone.type,
        code: malformedDone.code,
        error: malformedDone.error,
        ...(malformedDone.field !== undefined && {field: malformedDone.field}),
        ...(malformedDone.limit !== undefined && {limit: malformedDone.limit}),
        ...(malformedDone.actual !== undefined && {actual: malformedDone.actual}),
        ...(workerState && {workerState}),
      },
    };
  }

  if (rejectedList.some(item => item?.code === 'report-sender-unavailable')) {
    return {kind: 'read-unavailable', reason: 'review-sender-unavailable'};
  }

  const terminated = isOrcaWorkerTerminated(lifecycle);
  const fatalAlert = alertList.filter(item => ['providerResponseFailed', 'turnFailed'].includes(item?.reason)).at(-1) ?? null;
  const latestAlert = fatalAlert ?? alertList.at(-1) ?? null;
  const lastRejected = rejectedList.filter(item => !NON_MALFORMED_REJECTION_CODES.has(item?.code)).at(-1) ?? null;

  if (terminated) {
    const stateDesc = summarizeWorkerState(workerState);
    const alertDesc = latestAlert ? `; alert=${latestAlert.reason}` : '';
    const rejectDesc = lastRejected ? `; lastRejected=${lastRejected.code}${lastRejected.field !== undefined ? `(${lastRejected.field})` : ''}` : '';
    const reason = boundedReason(`review-worker-exited: ${stateDesc}${alertDesc}${rejectDesc}`);
    return {
      kind: 'review-worker-exited',
      recoverable: true,
      reason,
      receipt: {
        kind: 'review-worker-exited',
        recoverable: true,
        delegationId,
        sha,
        workerState,
        ...(latestAlert && {alert: {
          messageId: latestAlert.source?.messageId ?? null,
          reason: latestAlert.reason,
        }}),
        ...(lastRejected && {lastRejected}),
      },
    };
  }

  // Conservative: when worker-show is unavailable or confirms the worker is still live,
  // a native escalation alone must never trigger a second review dispatch.
  return null;
}
