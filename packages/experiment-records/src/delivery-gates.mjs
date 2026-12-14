import { projectDeliveryEvent, verificationLogUrl } from './delivery-event.mjs';

const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const publications = new Set([
  'pushInitialCandidate', 'reconcileInitialPush', 'publishCandidate',
  'confirmCreatedPublication', 'reconcileInitialPublication', 'reconcilePublication',
]);
// 严格白名单与原项目清单的拒绝以普通失败留在历史，没有结构化详情；清单外的具体路径没有随事件保存。
const scopeRejections = new Set([
  '变更路径为空、非法或超出开工时固定的路径白名单',
  '变更路径为空、非法或超出受信任 allowlist',
]);

function payload(container, index = 0) {
  const item = container?.payloads?.[index];
  if (item?.metadata?.encoding !== 'anNvbi9wbGFpbg==' || typeof item.data !== 'string') return;
  try { return JSON.parse(Buffer.from(item.data, 'base64').toString('utf8')); }
  catch { return; }
}

function readPathFailures(history, start) {
  if (!hash.test(start?.pathPolicyDigest)) return [];
  const startAttrs = history.events[0]?.workflowExecutionStartedEventAttributes;
  const isV2 = startAttrs?.workflowType?.name === 'deliveryCoreV2' && start?.engineVersion === 'v2';
  const v2PubActivities = {'push-initial-candidate': 'pushInitialCandidate', 'publish-candidate': 'publishCandidate'};
  const events = new Map(history.events.map(event => [Number(event.eventId), event]));
  const sameTask = input => input && ['repository', 'workflowId', 'branch', 'baseBranch', 'pathPolicyDigest']
    .every(key => input[key] === start[key]);
  const feedback = new Map();
  const blocks = history.events.flatMap(event => {
    const eventId = Number(event.eventId);
    const completion = event.activityTaskCompletedEventAttributes;
    if (completion) {
      const scheduled = Number(completion.scheduledEventId);
      const schedule = events.get(scheduled)?.activityTaskScheduledEventAttributes;
      if (scheduled < eventId && schedule?.activityType?.name === 'sendFeedback' &&
          sameTask(payload(schedule.input)) && typeof payload(completion.result)?.messageId === 'string') {
        const request = payload(schedule.input, 1);
        if (sha.test(request?.sha) && request.key === start.workflowId + ':' + request.sha + ':path-policy' &&
            request.pathGate?.sha === request.sha) feedback.set(request.sha, {eventId, gate: request.pathGate});
      }
      if (isV2 && scheduled < eventId &&
          ['dispatchGateOnce', 'reconcileGateByOriginalKey'].includes(schedule?.activityType?.name)) {
        const context = payload(schedule.input, 0);
        const result = payload(completion.result);
        const target = context?.target;
        const activity = v2PubActivities[context?.gate?.id];
        if (context?.instanceId === startAttrs.originalExecutionRunId && target?.repository === start.repository &&
            target.policyDigest === start.pathPolicyDigest) {
          if (context.gate?.id === 'author-feedback' && result?.verdict === 'pass' &&
              typeof result.receipt?.messageId === 'string' && context.feedback?.receipt?.kind === 'path-gate') {
            const pathGate = context.feedback.receipt.pathGate;
            if (sha.test(pathGate?.sha) && pathGate.sha === target.sha) {
              feedback.set(pathGate.sha, {eventId, gate: pathGate});
            }
          }
          if (activity && result?.verdict === 'reject-to-author' && result.receipt?.kind === 'path-gate') {
            const details = result.receipt.pathGate;
            if (sha.test(details?.sha) && details.sha === target.sha &&
                sha.test(details.baseSha) && hash.test(details.version) &&
                Array.isArray(details.violations) && details.violations.length &&
                details.violations.every(row => typeof row?.path === 'string' && typeof row.rule === 'string')) {
              return [{eventId, activity,
                candidateSha: details.sha, baseSha: details.baseSha, version: details.version, violations: details.violations}];
            }
          }
        }
      }
    }
    const failed = event.activityTaskFailedEventAttributes;
    const info = failed?.failure?.applicationFailureInfo;
    if (info?.type !== 'SensitivePathsBlocked') return [];
    const scheduled = Number(failed.scheduledEventId);
    const schedule = events.get(scheduled)?.activityTaskScheduledEventAttributes;
    if (scheduled >= eventId || !publications.has(schedule?.activityType?.name) || !sameTask(payload(schedule.input))) return [];
    const details = payload(info.details);
    if (!sha.test(details?.sha) || details.sha !== payload(schedule.input, 1) ||
        !sha.test(details.baseSha) || !hash.test(details.version) ||
        !Array.isArray(details.violations) || !details.violations.length ||
        !details.violations.every(row => typeof row?.path === 'string' && typeof row.rule === 'string')) return [];
    return [{eventId, activity: schedule.activityType.name,
      candidateSha: details.sha, baseSha: details.baseSha, version: details.version, violations: details.violations}];
  });
  return blocks.map(block => {
    const receipt = feedback.get(block.candidateSha);
    return receipt?.eventId > block.eventId && receipt.gate.version === block.version &&
      receipt.gate.baseSha === block.baseSha && JSON.stringify(receipt.gate.violations) === JSON.stringify(block.violations)
      ? {...block, feedbackEventId: receipt.eventId} : block;
  });
}

function readScopeRejections(history, start) {
  const events = new Map(history.events.map(event => [Number(event.eventId), event]));
  return history.events.flatMap(event => {
    const eventId = Number(event.eventId);
    const failed = event.activityTaskFailedEventAttributes;
    const info = failed?.failure?.applicationFailureInfo;
    if (info?.type !== 'Error' || !scopeRejections.has(failed.failure.message)) return [];
    const scheduled = Number(failed.scheduledEventId);
    const schedule = events.get(scheduled)?.activityTaskScheduledEventAttributes;
    const input = payload(schedule?.input);
    const candidateSha = payload(schedule?.input, 1);
    if (scheduled >= eventId || !publications.has(schedule?.activityType?.name) || !start ||
        ['repository', 'workflowId', 'branch', 'baseBranch'].some(key => input?.[key] !== start[key]) ||
        !sha.test(candidateSha ?? '')) return [];
    return [{eventId, activity: schedule.activityType.name, candidateSha, reason: failed.failure.message}];
  });
}

function businessRows(history, start) {
  const events = new Map(history.events.map(event => [Number(event.eventId), event]));
  return history.events.flatMap(event => {
    if (!['EVENT_TYPE_ACTIVITY_TASK_COMPLETED', 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
      'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED', 'EVENT_TYPE_ACTIVITY_TASK_FAILED',
      'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT'].includes(event.eventType)) return [];
    try {
      const {eventId, eventType, fields} = projectDeliveryEvent(history, event.eventId);
      if (fields.repository !== start?.repository) return [];
      const scheduled = events.get(fields.scheduledEventId)?.activityTaskScheduledEventAttributes;
      if (fields.activity && !fields.gateId) {
        const input = payload(scheduled?.input);
        if (!input || ['repository', 'workflowId', 'branch', 'baseBranch', 'pathPolicyDigest']
          .some(key => input[key] !== start[key])) return [];
        if (fields.activity === 'mergeCandidate') {
          const {approval} = input;
          if (approval?.repository !== fields.repository || approval.pr !== fields.pr ||
              approval.sha !== fields.candidateSha || typeof approval.decisionId !== 'string') return [];
          fields.decisionId = approval.decisionId;
        }
      }
      return [{eventId, eventType, ...fields}];
    } catch (error) {
      if (error.status !== 422) throw error;
      return [];
    }
  });
}

function verificationSummary(row, repository) {
  if (!row) return null;
  const {eventId, status, verificationRunId, verificationAttempt, expectedAttempt, baseSha, testedSha} = row;
  const stale = row.head && row.head !== row.candidateSha;
  const complete = Number.isSafeInteger(verificationRunId) && Number.isSafeInteger(verificationAttempt) &&
    sha.test(baseSha) && sha.test(testedSha);
  const missingReceipt = status === 'passed' && !complete;
  const log = complete ? verificationLogUrl(repository, verificationRunId, verificationAttempt) : row.checkUrl;
  return {eventId, status: stale || missingReceipt ? 'stale' : status,
    ...(verificationRunId && {runId: verificationRunId}),
    ...(complete && {attempt: verificationAttempt, baseSha, testedSha}),
    ...(expectedAttempt && !verificationAttempt && {expectedAttempt}),
    checkUrl: log ?? null};
}

export function deliveryGateEvidence(history, scope) {
  const {repository, candidateSha, pr, mergeSha} = scope;
  const number = typeof pr === 'string' && pr.startsWith('https://github.com/' + repository + '/pull/')
    ? Number(pr.split('/').at(-1)) : null;
  const start = payload(history?.events[0]?.workflowExecutionStartedEventAttributes?.input);
  const rows = (history ? businessRows(history, start) : scope.events)
    .filter(row => !row.repository || row.repository === repository)
    .toSorted((a, b) => a.eventId - b.eventId);
  const candidate = row => sha.test(candidateSha) && row.candidateSha === candidateSha;
  const forPull = row => Number.isSafeInteger(number) && number > 0 && candidate(row) && row.pr === number;
  const publication = rows.findLast(row => {
    if (!candidate(row) || (row.pr !== undefined && !forPull(row))) return false;
    if (['pushInitialCandidate', 'publishCandidate'].includes(row.activity)) return row.head === candidateSha;
    return publications.has(row.activity) && row.status === 'confirmed' &&
      (row.head === candidateSha || row.remoteHead === candidateSha);
  });
  const ci = rows.findLast(row => forPull(row) && row.activity === 'inspectCandidate');
  const approvals = start?.engineVersion === 'v2' ? new Set(rows.filter(row => row.update === 'approve' &&
    row.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED' && row.status === 'accepted').map(row => row.acceptedEventId)) : null;
  const approval = rows.findLast(row => forPull(row) && row.update === 'approve' && row.decisionId &&
    row.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED' &&
    (!approvals || approvals.has(row.eventId)) &&
    (history || row.decisionId === scope.decisionId));
  const candidateCheck = ci?.verificationRunId || ci?.verificationStage === 'candidate' ? ci : null;
  const rerun = rows.findLast(row => forPull(row) && row.verificationRunId && row.expectedAttempt && approval && row.scheduledEventId > approval.eventId &&
    (!ci || row.scheduledEventId > ci.eventId) && (!row.decisionId || row.decisionId === approval.decisionId) &&
    ['requestVerificationRerun', 'inspectVerificationRerun'].includes(row.activity) &&
    (!ci?.verificationRunId || (row.verificationRunId === ci.verificationRunId &&
      row.expectedAttempt === ci.verificationAttempt + 1)));
  const merged = rows.findLast(row => forPull(row) && sha.test(mergeSha) && row.mergeSha === mergeSha &&
    (row.activity === 'mergeCandidate' || (row.activity === 'reconcileMerge' && row.status === 'confirmed') ||
      (approval && row.update === 'approve' && row.acceptedEventId === approval.eventId)) &&
    (!approval || row.eventId > approval.eventId) && (!row.decisionId || row.decisionId === approval?.decisionId));
  return {
    // null denotes a verified run which started without a pin or path mode. Omit the fields for an index alone.
    ...(start && {pathPolicyDigest: start.pathPolicyDigest ?? null, pathMode: start.pathMode ?? null}),
    ...(hash.test(start?.profileDigest ?? scope.profileDigest) && {profileDigest: start?.profileDigest ?? scope.profileDigest}),
    blocks: history ? readPathFailures(history, start) : [],
    scopeRejections: history ? readScopeRejections(history, start) : [],
    publication: publication ? {eventId: publication.eventId, activity: publication.activity} : null,
    ci: ci ? {eventId: ci.eventId, status: ci.head === candidateSha ? ci.status : 'stale',
      checkUrl: ci.checkUrl ?? scope.ci ?? null} : null,
    ...(candidateCheck || rerun ? {verification: {
      candidate: verificationSummary(candidateCheck, repository), premerge: verificationSummary(rerun, repository),
    }} : {}),
    approval: approval ? {eventId: approval.eventId, decisionId: approval.decisionId} : null,
    merge: merged ? {eventId: merged.eventId, sha: mergeSha} : null,
  };
}
