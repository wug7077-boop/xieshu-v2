import { isIssueReviewEnabled } from './flow-plugins.mjs';
import { openProjectStore } from './project-store.mjs';

export function currentIssueReview(delegations, owner) {
  return delegations.findLast(record => record.scope.review?.mode === 'full' &&
    record.owner.runId === owner.runId && record.owner.mainSessionId === owner.mainSessionId);
}

export function independentReviewer(delegations, review, sessionId) {
  const identity = sessionId?.toLowerCase();
  return identity && identity !== review.owner.mainSessionId.toLowerCase() &&
    identity !== review.scope.review.executorSessionId?.toLowerCase() &&
    !delegations.some(record => record.scope.kind !== 'review' && record.assignee?.sessionId.toLowerCase() === identity);
}

export function issueReviewStatus(store, delegations, review, candidateSha = review.scope.baseSha) {
  const {operationId, repository, scope, reviewRequired = false, reviewReceipt, assignee} = review;
  const enabled = isIssueReviewEnabled(store, repository);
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

export function readRequiredIssueReview(input, sha, {filename, runId}) {
  const store = openProjectStore(filename, {readOnly: true});
  try {
    const thread = store.communicationThread(input.workflowId);
    if (!thread || thread.issue !== input.issue || thread.repository !== input.repository.toLowerCase()) return null;
    const records = store.issueDelegations(input.workflowId);
    const review = currentIssueReview(records, {runId, mainSessionId: thread.sessionId});
    return review?.reviewRequired ? issueReviewStatus(store, records, review, sha) : null;
  } finally {
    store.close();
  }
}

/** Preserve the existing Activity result for ordinary discovery without a required review. */
export async function readIssueCandidate(input, previousSha, {readCandidate, filename, runId}) {
  const candidate = await readCandidate(input, previousSha);
  const review = readRequiredIssueReview(input, candidate?.sha, {filename, runId});
  if (!review) return candidate;
  return review.status === 'completed' && candidate ? {...candidate, review} : {review};
}
