import { randomUUID, createHash } from 'node:crypto';
import { COMMUNICATION_SCHEMA_VERSION, communicationError } from '../domain/communication.mjs';
import { partitionReviewFindings, sameReviewConclusion } from '../domain/issue-review.mjs';
import { isIssueReviewEnabled } from './config-read.mjs';
import { reportDelegations, sameReportAssignment } from './issue-worker-mail.mjs';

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
