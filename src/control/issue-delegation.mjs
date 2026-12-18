import { communicationError } from '../domain/communication.mjs';
import { dualCandidateReadback } from './dual-candidate.mjs';
import { issueReviewStatus } from './issue-review.mjs';

function issueDelegationThread(store, threadId, actor) {
  const thread = store.communicationThread(threadId);
  if (!thread?.issue || actor?.role !== 'agent' || actor.session !== thread.sessionId) {
    throw communicationError(403, 'delegation-owner-required', '只有本单绑定的 Issue 主 Agent 可办理委托');
  }
  return thread;
}

function view(record) {
  const {brief, treeAttempted, treeAttemptId, target, coordinator, coordinatorRunId, coordinatorRunRequestId, pendingRun,
    requireTerminalCoordinator, ...rest} = record;
  if (!target) return rest;
  const {gitDir, ...worktree} = target;
  return {...rest, worktree};
}

export function issueDelegationReadback(store, threadId, actor) {
  const thread = issueDelegationThread(store, threadId, actor);
  const records = store.issueDelegations(threadId);
  const rounds = store.issueCandidateRounds(threadId);
  const events = rounds.some(round => round.dualPlan) ? store.communicationEvents(threadId) : [];
  const selected = records.findLast(record => record.scope.review?.mode === 'full' && record.owner.mainSessionId === thread.sessionId);
  return {thread, delegations: records.map(view), rounds: rounds.map(record => {
    const {dualPlan, selections, ...round} = record;
    return dualPlan ? {...round, dualCandidate: dualCandidateReadback(record, records, events)} : round;
  }),
    ...(selected && {review: issueReviewStatus(store, records, selected, undefined, thread.containerId)})};
}
