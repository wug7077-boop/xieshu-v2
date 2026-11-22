import { attrsOf, idOf, resultOf, typeOf, validSha, values } from './replay-history.mjs';

const checkTitle = '核对获批候选的 CI';

function approveDecision(event) {
  if (typeOf(event) !== 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED') return null;
  const request = attrsOf(event).acceptedRequest?.input;
  return request?.name === 'approve' ? values(request.args)[0] : null;
}

// Use the check result in history and its own adapter ledger entry. A scheduled
// merge Activity alone cannot establish how many HTTP PUTs reached GitHub.
export function approvedCiCheckEvidence(schedule, result, history, observations) {
  if (!schedule || !result) return null;
  const attrs = attrsOf(schedule);
  const [binding, pr, candidateSha] = values(attrs.input);
  if (!binding?.repository || !Number.isSafeInteger(pr) || pr <= 0 || !validSha(candidateSha)) return null;
  const entries = observations?.[attrs.activityId];
  if (!Array.isArray(entries) || !['passed', 'failed', 'pending', 'stale'].includes(result.status)) return null;
  const measured = entries.find(entry => entry?.title === checkTitle &&
    entry.input?.repository === binding.repository && entry.input.pr === pr && entry.input.candidateSha === candidateSha &&
    entry.output?.head === result.head && entry.output?.status === result.status &&
    Number.isSafeInteger(entry.output.mergeWriteCount) && entry.output.mergeWriteCount >= 0);
  if (!measured?.input?.decisionId) return null;
  const approval = history.find(event => {
    if (Number(idOf(event)) >= Number(idOf(schedule))) return false;
    const decision = approveDecision(event);
    return decision?.pr === pr && decision.sha === candidateSha && decision.repository === binding.repository &&
      decision.decisionId === measured.input.decisionId;
  });
  if (!approval || history.some(event => typeOf(event) === 'WORKFLOW_EXECUTION_UPDATE_COMPLETED' &&
    String(attrsOf(event).acceptedEventId) === idOf(approval) && Number(idOf(event)) < Number(idOf(schedule)))) return null;
  return { approval, mergeWriteCount: measured.output.mergeWriteCount };
}

export function approvedCiReplayEvidence(facts, history, observations) {
  if (facts?.kind !== 'approved-ci-worker-replay' || facts.sameRun !== true || !facts.runId || !facts.workflowId ||
      !facts.workerIdentity || !facts.previousWorkerIdentity || facts.workerIdentity === facts.previousWorkerIdentity ||
      !validSha(facts.candidateSha) || facts.phase !== 'rechecking-for-merge' || facts.mergeWriteCount !== 0) return null;
  const task = history.find(event => idOf(event) === String(facts.eventId) && typeOf(event) === 'WORKFLOW_TASK_COMPLETED' &&
    attrsOf(event).identity === facts.workerIdentity);
  const started = history.find(event => typeOf(event) === 'WORKFLOW_EXECUTION_STARTED' &&
    attrsOf(event).originalExecutionRunId === facts.runId && values(attrsOf(event).input)[0]?.workflowId === facts.workflowId &&
    values(attrsOf(event).input)[0]?.repository === facts.repository);
  if (!task || !started) return null;
  const taskNumber = Number(idOf(task));
  const checks = [];
  for (const schedule of history) {
    if (typeOf(schedule) !== 'ACTIVITY_TASK_SCHEDULED' || attrsOf(schedule).activityType?.name !== 'inspectCandidate') continue;
    const [binding, pr, candidateSha] = values(attrsOf(schedule).input);
    if (pr !== facts.pr || candidateSha !== facts.candidateSha || binding?.workflowId !== facts.workflowId ||
        binding.repository !== facts.repository) continue;
    const completed = history.find(event => typeOf(event) === 'ACTIVITY_TASK_COMPLETED' &&
      String(attrsOf(event).scheduledEventId) === idOf(schedule));
    if (!completed) continue;
    const result = resultOf(attrsOf(completed));
    if (result?.status !== 'pending' || result.head !== candidateSha) continue;
    const check = approvedCiCheckEvidence(schedule, result, history, observations);
    if (check?.mergeWriteCount === 0 && approveDecision(check.approval).decisionId === facts.decisionId) {
      checks.push({completed, approval: check.approval});
    }
  }
  const before = checks.find(({completed}) => Number(idOf(completed)) < taskNumber &&
    attrsOf(completed).identity === facts.previousWorkerIdentity);
  const after = checks.find(({completed}) => Number(idOf(completed)) > taskNumber &&
    attrsOf(completed).identity === facts.workerIdentity);
  return before && after && before.approval === after.approval
    ? {task, started, approval: before.approval, before: before.completed, after: after.completed}
    : null;
}
