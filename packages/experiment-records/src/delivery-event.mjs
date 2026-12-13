import { createHash } from 'node:crypto';
import { initialPushStatus, mergeReceiptStatus, mergeReceiptReason } from '@xieshu-v2/experiment-trace';
import { historyEventLayer, slicePrGateObservation } from '@xieshu-v2/experiment-trace/layers';
import { describeTemporalEvents } from './temporal-event-presentation.mjs';

const START = 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED';
const SCHEDULE = 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED';
const ACCEPT = 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED';
const SHA = /^[0-9a-f]{40}$/i;
const REPOSITORY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i;
const BRANCH = /^(?![-/]|.*(?:\.\.|\/\.|\/\/)|.*\/$)[a-z0-9][a-z0-9._/-]{0,254}$/i;
const ID = /^[a-z0-9][a-z0-9._:-]{0,199}$/i;
const REVIEW_RISK_DECISION_ID = /^[^\r\n\u0000-\u001f\u007f]{1,128}$/;
const TERMINAL_PHASES = ['merged', 'reconciliation-required', 'repair-budget-exhausted'];

function invalid() {
  throw Object.assign(new Error('签收事件的历史字段或关联无效'), { status: 422 });
}

function match(value, expression) {
  return typeof value === 'string' && expression.test(value) ? value : invalid();
}

function repository(value) {
  const name = match(value, REPOSITORY);
  if (name.includes('..') || name.endsWith('/.')) invalid();
  return name;
}

function integer(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : invalid();
}

// Only the Orca binding fingerprints are suitable for the workbench.
function fingerprint(value) {
  if (typeof value !== 'string' || !value) invalid();
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function verificationLogUrl(repository, runId, attempt) {
  return 'https://github.com/' + repository + '/actions/runs/' + runId + '/attempts/' + attempt;
}

function ciLink(value, repo, runId, attempt) {
  if (!value || typeof value !== 'string') return {};
  const prefix = 'https://github.com/' + repo + '/actions/runs/';
  if (
    !value.startsWith(prefix) ||
    !/^[1-9]\d*(?:\/attempts\/[1-9]\d*)?$/.test(value.slice(prefix.length))
  )
    return {};
  if (runId && value !== prefix + runId && value !== verificationLogUrl(repo, runId, attempt)) return {};
  return { checkUrl: value };
}

function payload(container, index = 0) {
  const item = container?.payloads?.[index];
  if (item?.metadata?.encoding !== 'anNvbi9wbGFpbg==' || typeof item.data !== 'string') invalid();
  try {
    return JSON.parse(Buffer.from(item.data, 'base64').toString('utf8'));
  } catch {
    invalid();
  }
}

function eventLookup(events) {
  const lookup = new Map();
  for (const event of events) {
    const id = Number(event?.eventId);
    if (Number.isSafeInteger(id) && id > 0 && !lookup.has(id)) lookup.set(id, event);
  }
  return lookup;
}

function reviewRiskDecisionId(value) {
  if (typeof value !== 'string' || !value.length || value !== value.trim() || !REVIEW_RISK_DECISION_ID.test(value)) {
    invalid();
  }
  return value;
}

function approvalFields(attrs) {
  const request = attrs?.acceptedRequest?.input;
  if (request?.name === 'reconcileMerge') return { update: 'reconcileMerge', candidateSha: match(payload(request.args), SHA) };
  if (request?.name === 'acceptReviewRisk') {
    const decision = payload(request.args);
    return {
      update: 'acceptReviewRisk',
      repository: repository(decision?.repository),
      candidateSha: match(decision?.sha, SHA),
      decisionId: reviewRiskDecisionId(decision?.decisionId),
      ...(typeof decision?.reason === 'string' && decision.reason.trim() && { reason: decision.reason.trim().slice(0, 1000) }),
    };
  }
  if (request?.name !== 'approve') invalid();
  const decision = payload(request.args);
  return {
    update: 'approve',
    repository: repository(decision?.repository),
    pr: integer(decision?.pr),
    candidateSha: match(decision?.sha, SHA),
    decisionId: match(decision?.decisionId, ID),
  };
}

function reviewFields(review) {
  if (review.status !== 'completed' && review.status !== 'awaiting-review') invalid();
  if (review.status === 'awaiting-review' && !['disabled', 'target-mismatch', 'missing-conclusion'].includes(review.reason)) invalid();
  return {reviewSha: match(review.sha, SHA), reviewStatus: review.status,
    ...(review.status === 'awaiting-review' && {reviewReason: review.reason})};
}

function verificationIdentity(proof, input, pr, sha) {
  if (proof?.repository !== input.repository || proof.pr !== pr || proof.headSha !== sha ||
      proof.headBranch !== input.branch || proof.baseBranch !== input.baseBranch) invalid();
  return {verificationRunId: integer(proof.runId), verificationAttempt: integer(proof.attempt),
    baseSha: match(proof.baseSha, SHA), testedSha: match(proof.testedSha, SHA)};
}

const sliceGateActivities = {
  'push-initial-candidate': 'pushInitialCandidate',
  'publish-candidate': 'publishCandidate',
  'publication-readback': 'confirmCreatedPublication',
  'candidate-verification': 'inspectCandidate',
  'verification-rerun': 'requestVerificationRerun',
  'verified-rerun': 'inspectVerificationRerun',
  'merge-candidate': 'mergeCandidate',
  'author-feedback': 'sendFeedback',
};
const sliceCoreActivities = new Set(['evaluateGate', 'watchGate', 'ensureGateIntent', 'dispatchGateOnce',
  'reconcileGateByOriginalKey', 'watchDeliveryTarget']);

function sliceCoreActivityFields(start, schedule, result, scheduledEventId) {
  const activityType = schedule.activityType?.name;
  const input = payload(start.input);
  if (start.workflowType?.name !== 'deliveryCoreV2' || input?.engineVersion !== 'v2' || !input.sliceDelivery) invalid();
  const repo = repository(input.repository);
  if (activityType === 'watchDeliveryTarget') {
    const prior = payload(schedule.input, 1);
    if (input.maxRepairs !== 1 || input.sliceDelivery.mode !== 'split' || !result || result.sha === input.target?.sha ||
        !['repository', 'branch', 'baseSha', 'policyDigest'].every(key => result[key] === input.target?.[key]) ||
        prior?.sha !== input.target?.sha || result.pr !== prior.pr) invalid();
    return {activity: 'readCandidate', activityType, repository: repo, scheduledEventId,
      pr: integer(result.pr), candidateSha: match(result.sha, SHA), reportFingerprint: fingerprint(result.reportId)};
  }
  const gate = slicePrGateObservation(start, schedule, result);
  if (!gate) invalid();
  const {target, gate: {id: gateId}, approval, verification} = gate.context;
  const {verdict, receipt} = gate.result;
  const activity = sliceGateActivities[gateId];
  const candidateSha = match(target.sha, SHA);
  const fields = {activity, activityType, gateId, verdict, repository: repo, scheduledEventId, candidateSha,
    ...(target.pr !== null && {pr: integer(target.pr)})};

  if (gateId === 'candidate-verification' || gateId === 'verified-rerun') {
    fields.verificationStage = gateId === 'candidate-verification' ? 'candidate' : 'premerge';
    fields.head = candidateSha;
    fields.status = verdict === 'pass' ? 'passed' : verdict === 'reject-to-author' || Object.hasOwn(receipt ?? {}, 'checkUrl')
      ? 'failed' : verdict === 'block-for-human' ? 'stale' : 'pending';
    if (gateId === 'verified-rerun') {
      const baseline = verificationIdentity(verification, input, fields.pr, candidateSha);
      fields.verificationRunId = baseline.verificationRunId;
      fields.expectedAttempt = baseline.verificationAttempt + 1;
      if (verdict === 'pass') {
        Object.assign(fields, verificationIdentity(receipt, input, fields.pr, candidateSha));
        if (fields.verificationRunId !== baseline.verificationRunId || fields.verificationAttempt !== fields.expectedAttempt) invalid();
      }
    } else if (verdict === 'pass') {
      Object.assign(fields, verificationIdentity(receipt, input, fields.pr, candidateSha));
    }
    Object.assign(fields, ciLink(receipt?.checkUrl, repo));
    const attempt = fields.verificationAttempt ?? fields.expectedAttempt;
    if (fields.verificationRunId && attempt) fields.checkUrl = verificationLogUrl(repo, fields.verificationRunId, attempt);
    return fields;
  }
  if (verdict !== 'pass') return fields;
  switch (gateId) {
    case 'push-initial-candidate':
      if (receipt?.skipped === true && receipt.pr === target.pr) return {...fields, status: 'skipped'};
      if (receipt?.head !== candidateSha) invalid();
      return {...fields, head: candidateSha};
    case 'publish-candidate':
    case 'publication-readback':
      if (receipt?.head !== candidateSha || (target.pr !== null && target.pr !== receipt.pr) ||
          (gateId === 'publication-readback' && receipt.remoteHead !== candidateSha)) invalid();
      return {...fields, pr: integer(receipt.pr), head: candidateSha,
        ...(gateId === 'publication-readback' ? {status: 'confirmed', remoteHead: candidateSha} :
          receipt.needsReadback ? {status: 'created'} : {})};
    case 'verification-rerun': {
      const baseline = verificationIdentity(verification, input, fields.pr, candidateSha);
      if (receipt?.runId !== baseline.verificationRunId || receipt?.expectedAttempt !== baseline.verificationAttempt + 1 ||
          receipt?.previousAttempt !== baseline.verificationAttempt) invalid();
      return {...fields, status: 'requested', verificationRunId: baseline.verificationRunId,
        expectedAttempt: receipt.expectedAttempt, decisionId: match(approval?.decisionId, ID)};
    }
    case 'merge-candidate':
      if (approval?.repository !== repo || approval.pr !== fields.pr || approval.sha !== candidateSha) invalid();
      return {...fields, mergeSha: match(receipt?.mergeSha, SHA), decisionId: match(approval.decisionId, ID)};
    case 'author-feedback':
      return {...fields, messageFingerprint: fingerprint(receipt?.messageId)};
    default:
      invalid();
  }
}

function rerunTarget(schedule) {
  const requesting = schedule.activityType.name === 'requestVerificationRerun';
  const input = payload(schedule.input);
  const pr = integer(payload(schedule.input, requesting ? 2 : 1));
  const candidateSha = match(payload(schedule.input, requesting ? 3 : 2), SHA);
  const baseline = verificationIdentity(payload(schedule.input, requesting ? 4 : 3), input, pr, candidateSha);
  const target = {pr, candidateSha, verificationRunId: baseline.verificationRunId,
    expectedAttempt: integer(baseline.verificationAttempt + 1)};
  if (requesting) {
    const decision = payload(schedule.input, 1);
    if (decision?.repository !== input.repository || decision.pr !== pr || decision.sha !== candidateSha) invalid();
    target.decisionId = match(decision.decisionId, ID);
  }
  return {target, baseline};
}

function activityFields(attrs, schedule, scheduledEventId) {
  const activity = schedule?.activityType?.name;
  const input = payload(schedule?.input);
  const repo = repository(input?.repository);
  const result = payload(attrs.result);
  const fields = { activity, scheduledEventId, repository: repo };
  switch (activity) {
    case 'readCandidate':
      if (result?.review) return {...fields, ...reviewFields(result.review),
        ...(result.sha !== undefined && {candidateSha: match(result.sha, SHA)})};
      return result === null ? fields : { ...fields, candidateSha: match(result?.sha, SHA) };
    case 'readIssueReview': {
      if (result === null) return fields;
      const review = reviewFields(result);
      if (review.reviewSha !== match(payload(schedule.input, 1), SHA)) invalid();
      return {...fields, ...review};
    }
    case 'readPrePublishReview': {
      const reviewSha = match(payload(schedule.input, 1), SHA);
      const head = match(result?.head, SHA);
      if (result.review === null) return {...fields, reviewSha, head};
      if (head !== reviewSha || result.review?.sha !== reviewSha) invalid();
      return {...fields, head, ...reviewFields(result.review)};
    }
    case 'watchPrePublishReview':
      if (typeof result !== 'boolean') invalid();
      return {...fields, reviewSha: match(payload(schedule.input, 1), SHA), recheck: result};
    case 'checkPreReviewBaseDrift': {
      const candidateSha = match(payload(schedule.input, 1), SHA);
      if (typeof result?.drifted !== 'boolean') invalid();
      return {
        ...fields,
        candidateSha,
        drifted: result.drifted,
        ...(result.remoteBaseSha == null ? {} : { remoteBaseSha: match(result.remoteBaseSha, SHA) }),
      };
    }
    case 'advanceIssueReview':
      return {...fields, reviewSha: match(payload(schedule.input, 1)?.sha, SHA)};
    case 'pushInitialCandidate':
      return { ...fields, candidateSha: match(payload(schedule.input, 1), SHA), head: match(result?.head, SHA) };
    case 'reconcileInitialPush': {
      const candidateSha = match(payload(schedule.input, 1), SHA);
      const status = initialPushStatus(result, input, candidateSha);
      if (!status || status !== result.status) invalid();
      return { ...fields, candidateSha, status, branch: match(input.branch, BRANCH),
        ...(result.remoteHead == null ? {} : { remoteHead: match(result.remoteHead, SHA) }) };
    }
    case 'publishCandidate':
      if (result?.status === 'created') {
        return {
          ...fields, candidateSha: match(payload(schedule.input, 1), SHA),
          pr: integer(result.pr), status: 'created',
        };
      }
      return {
        ...fields,
        candidateSha: match(payload(schedule.input, 1), SHA),
        pr: integer(result?.pr),
        head: match(result?.head, SHA),
      };
    case 'confirmCreatedPublication': {
      const candidateSha = match(payload(schedule.input, 1), SHA);
      const requestedPr = integer(payload(schedule.input, 2));
      if (!candidateSha || !requestedPr || !['pending', 'confirmed', 'conflict'].includes(result?.status)) invalid();
      const bindingMatches = result.repository === input.repository && result.branch === input.branch &&
        result.baseBranch === input.baseBranch && result.pr === requestedPr;
      if (result.status === 'confirmed' && (!bindingMatches || result.head !== candidateSha ||
          result.remoteHead !== candidateSha)) invalid();
      return {
        ...fields, candidateSha, pr: requestedPr, status: result.status,
        ...(result?.head == null ? {} : { head: match(result.head, SHA) }),
        ...(result?.remoteHead == null ? {} : { remoteHead: match(result.remoteHead, SHA) }),
        branch: match(input.branch, BRANCH),
      };
    }
    case 'requestVerificationRerun': {
      const {target, baseline} = rerunTarget(schedule);
      if (result?.status !== 'requested' || result.runId !== target.verificationRunId ||
          result.previousAttempt !== baseline.verificationAttempt || result.expectedAttempt !== target.expectedAttempt) invalid();
      return {...fields, ...target, status: 'requested'};
    }
    case 'inspectCandidate':
    case 'inspectVerificationRerun': {
      const pr = integer(payload(schedule.input, 1));
      const candidateSha = match(payload(schedule.input, 2), SHA);
      const head = match(result?.head, SHA);
      const status = result.status;
      if (!['pending', 'passed', 'failed', 'stale'].includes(status)) invalid();
      const rerun = activity === 'inspectVerificationRerun' ? rerunTarget(schedule) : null;
      const inspection = {...fields, pr, candidateSha, head, status, ...rerun?.target,
        ...(activity === 'inspectCandidate' && input.verifyForMerge && {verificationStage: 'candidate'})};
      if (!result.verification) {
        if (status === 'passed' && rerun) invalid();
        return {...inspection, ...ciLink(result.checkUrl, repo, rerun?.target.verificationRunId, rerun?.target.expectedAttempt)};
      }
      const proof = verificationIdentity(result.verification, input, pr, candidateSha);
      if (head !== candidateSha || (rerun && (proof.verificationRunId !== rerun.target.verificationRunId ||
          proof.verificationAttempt !== rerun.target.expectedAttempt))) invalid();
      return {...inspection, ...proof, ...ciLink(result.checkUrl, repo, proof.verificationRunId, proof.verificationAttempt),
        verificationLog: verificationLogUrl(repo, proof.verificationRunId, proof.verificationAttempt)};
    }
    case 'reconcileInitialPublication': {
      const candidateSha = match(payload(schedule.input, 1), SHA);
      const status = result?.status;
      if (!['pending', 'confirmed', 'conflict'].includes(status) ||
          result.repository !== repo || result.branch !== input.branch ||
          result.baseBranch !== input.baseBranch) invalid();
      const pr = result.pr == null ? null : integer(result.pr);
      const head = result.head == null ? null : match(result.head, SHA);
      const remoteHead = result.remoteHead == null ? null : match(result.remoteHead, SHA);
      if (status === 'confirmed' && (pr === null || head !== candidateSha ||
          (remoteHead !== null && remoteHead !== candidateSha))) invalid();
      if (status === 'pending' && remoteHead !== null && remoteHead !== candidateSha) invalid();
      return {
        ...fields, status, targetBranch: match(input.baseBranch, BRANCH),
        candidateSha, ...(pr === null ? {} : { pr }),
        ...(head === null ? {} : { head }),
        ...(remoteHead === null ? {} : { remoteHead }),
      };
    }
    case 'reconcilePublication': {
      const candidateSha = match(payload(schedule.input, 1), SHA);
      const repair = payload(schedule.input, 2);
      const pr = integer(repair?.pr);
      const {status, head, remoteHead} = result ?? {};
      if (!['pending', 'confirmed', 'conflict'].includes(status) || result.pr !== pr ||
          !SHA.test(repair.previousSha) || repair.previousSha === candidateSha ||
          (status === 'confirmed' && (head !== candidateSha || remoteHead !== candidateSha))) invalid();
      return {...fields, status, candidateSha, pr,
        ...(head == null ? {} : {head: match(head, SHA)}),
        ...(remoteHead == null ? {} : {remoteHead: match(remoteHead, SHA)})};
    }
    case 'reconcileMerge': {
      const approval = payload(schedule.input, 1);
      const status = mergeReceiptStatus(result, input, approval);
      if (!status) invalid();
      const reason = mergeReceiptReason(result);
      return {
        ...fields, status, ...(reason ? { reason } : {}), targetBranch: match(input.baseBranch, BRANCH),
        pr: integer(approval.pr), candidateSha: match(approval.sha, SHA), decisionId: match(approval.decisionId, ID),
        ...(result.head && SHA.test(result.head) ? {head: result.head} : {}),
        ...(status === 'confirmed' ? {mergeSha: result.mergeSha} : {}),
      };
    }
    case 'mergeCandidate':
      return {
        ...fields,
        pr: integer(payload(schedule.input, 1)),
        candidateSha: match(payload(schedule.input, 2), SHA),
        mergeSha: match(result?.mergeSha, SHA),
      };
    case 'sendFeedback': {
      const feedback = payload(schedule.input, 1);
      return {
        ...fields,
        pr: integer(feedback?.pr),
        candidateSha: match(feedback?.sha, SHA),
        sessionFingerprint: fingerprint(input.sessionId),
        messageFingerprint: fingerprint(result?.messageId),
      };
    }
    default:
      invalid();
  }
}

// CLI history stores activity names in their schedule and actual arguments/results
// in json/plain payloads. Only project the fields used to substantiate a delivery.
export function projectDeliveryEvent(history, eventId) {
  const events = history?.events;
  if (!Array.isArray(events)) invalid();
  const id = Number(eventId);
  const event = findEvent(events, id);
  if (!Number.isSafeInteger(id) || id < 1 || !event) {
    throw Object.assign(new Error('未找到签收事件'), { status: 404 });
  }
  return projectBusinessEvent(event, (ref) => findEvent(events, ref));
}

function projectBusinessEvent(event, lookup) {
  const id = Number(event.eventId);
  function previous(ref, type) {
    const relatedId = integer(Number(ref));
    const related = lookup(relatedId);
    if (relatedId >= id || related?.eventType !== type) invalid();
    return related;
  }

  let fields;
  switch (event.eventType) {
    case START: {
      const attrs = event.workflowExecutionStartedEventAttributes;
      const input = payload(attrs?.input);
      const workflowType = attrs.workflowType?.name;
      const core = workflowType === 'deliveryCoreV2' && input?.engineVersion === 'v2' && input.sliceDelivery;
      if (workflowType !== 'autoSinglePr' && !core) invalid();
      const issue = input.issue ?? input.sliceDelivery?.issue;
      fields = {
        workflowType,
        repository: repository(input?.repository),
        ...(issue !== undefined && { issue: integer(issue) }),
        branch: match(input.branch, BRANCH),
        targetBranch: match(input.baseBranch, BRANCH),
        initialHead: match(input.baseSha, SHA),
        workspaceFingerprint: fingerprint(input.workspaceIdentity),
        ...(input.sessionId !== undefined || input.sliceDelivery?.mode !== 'combined' ? {sessionFingerprint: fingerprint(input.sessionId)} : {}),
        ...(core && {candidateSha: match(input.target?.sha, SHA)}),
      };
      break;
    }
    case 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED': {
      const attrs = event.activityTaskCompletedEventAttributes;
      const schedule = previous(attrs?.scheduledEventId, SCHEDULE);
      const scheduled = schedule.activityTaskScheduledEventAttributes;
      fields = sliceCoreActivities.has(scheduled.activityType?.name)
        ? sliceCoreActivityFields(previous(1, START).workflowExecutionStartedEventAttributes,
          scheduled, payload(attrs.result), Number(schedule.eventId))
        : activityFields(attrs, scheduled, Number(schedule.eventId));
      break;
    }
    case 'EVENT_TYPE_ACTIVITY_TASK_FAILED':
    case 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT': {
      const attrs = attributes(event);
      const scheduled = previous(attrs.scheduledEventId, SCHEDULE);
      const schedule = scheduled.activityTaskScheduledEventAttributes;
      if (schedule.activityType?.name !== 'requestVerificationRerun') invalid();
      const uncertain = attrs.failure?.applicationFailureInfo?.type === 'VerificationRerunUncertain' ||
        event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT';
      fields = {activity: 'requestVerificationRerun', repository: repository(payload(schedule.input).repository),
        scheduledEventId: Number(scheduled.eventId), ...rerunTarget(schedule).target,
        status: uncertain ? 'uncertain' : 'failed'};
      break;
    }
    case ACCEPT:
      fields = approvalFields(event.workflowExecutionUpdateAcceptedEventAttributes);
      break;
    case 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED': {
      const attrs = event.workflowExecutionUpdateCompletedEventAttributes;
      const accepted = previous(attrs?.acceptedEventId, ACCEPT);
      const decision = approvalFields(accepted.workflowExecutionUpdateAcceptedEventAttributes);
      const result = payload(attrs.outcome?.success);
      fields = { ...decision, acceptedEventId: Number(accepted.eventId) };
      if (decision.update === 'reconcileMerge') {
        if (!['pending', 'conflict', 'confirmed'].includes(result?.status)) invalid();
        fields.status = result.status;
        if (result.status === 'confirmed') {
          if (result.head !== decision.candidateSha) invalid();
          fields.mergeSha = match(result.mergeSha, SHA);
        }
      } else if (decision.update === 'acceptReviewRisk') {
        if (result?.status !== 'accepted' || result.sha !== decision.candidateSha || result.decisionId !== decision.decisionId) invalid();
        fields.status = 'accepted';
      } else if (result?.status === 'accepted' && lookup(1)?.workflowExecutionStartedEventAttributes?.workflowType?.name === 'deliveryCoreV2') {
        if (result.pr !== decision.pr || result.sha !== decision.candidateSha) invalid();
        fields.status = 'accepted';
      } else {
        fields.mergeSha = match(result?.mergeSha, SHA);
      }
      break;
    }
    case 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED': {
      const result = payload(event.workflowExecutionCompletedEventAttributes?.result);
      const start = previous(1, START);
      const startAttrs = start.workflowExecutionStartedEventAttributes;
      const input = payload(startAttrs?.input);
      const workflowType = startAttrs?.workflowType?.name;
      const v2 = workflowType === 'deliveryCoreV2';
      if (
        !TERMINAL_PHASES.includes(result?.phase) ||
        (v2
          ? (result.attempt !== undefined && (!Number.isSafeInteger(result.attempt) || result.attempt < 0))
          : (!Number.isSafeInteger(result?.attempt) || result.attempt < 0))
      )
        invalid();
      const repo = repository(input?.repository);
      if (v2) {
        if (result.engineVersion !== 'v2') invalid();
        const target = result.target;
        const hasTarget = target !== undefined && target !== null;
        if (hasTarget) {
          if (typeof target !== 'object' || Array.isArray(target) || target.repository !== input.repository) invalid();
          if (target.sha !== undefined && (typeof target.sha !== 'string' || !SHA.test(target.sha))) invalid();
          if (target.baseSha !== undefined && (typeof target.baseSha !== 'string' || !SHA.test(target.baseSha))) invalid();
          if (target.branch !== undefined && typeof target.branch !== 'string') invalid();
          if (target.policyDigest !== undefined && typeof target.policyDigest !== 'string') invalid();
          if (target.pr !== undefined && target.pr !== null && !(Number.isSafeInteger(target.pr) && target.pr > 0)) invalid();
        } else if (result.phase === 'merged' || input?.sliceDelivery) {
          invalid();
        }
        if (result.sha !== undefined && result.sha !== null && (typeof result.sha !== 'string' || !SHA.test(result.sha))) invalid();
        if (result.pr !== undefined && result.pr !== null && !(Number.isSafeInteger(result.pr) && result.pr > 0)) invalid();
        if (result.mergeSha !== undefined && result.mergeSha !== null &&
            (result.phase !== 'merged' || typeof result.mergeSha !== 'string' || !SHA.test(result.mergeSha))) invalid();
        if (hasTarget && target.sha && result.sha && target.sha.toLowerCase() !== result.sha.toLowerCase()) invalid();
        if (hasTarget && target.pr !== undefined && result.pr !== undefined && target.pr !== result.pr) invalid();
        if (input?.sliceDelivery) {
          const pin = input.target;
          const repairable = input.sliceDelivery.mode === 'split' && input.maxRepairs === 1;
          const repair = repairable && result.attempt === 2 && result.sha !== pin?.sha &&
            typeof result.sha === 'string' && SHA.test(result.sha) &&
            typeof target.reportId === 'string' && target.reportId.length > 0;
          if (!pin || !['repository', 'branch', 'baseSha', 'policyDigest'].every(key => target[key] === pin[key]) ||
              target.sha !== result.sha || target.pr !== result.pr ||
              (result.reportId !== undefined && typeof result.reportId !== 'string') ||
              !(repair || (result.attempt === 1 && result.sha === pin.sha && target.reportId === pin.reportId))) {
            invalid();
          }
        }
      }
      const effectivePr = v2 ? (result.pr ?? result.target?.pr) : result.pr;
      const effectiveSha = v2 ? (result.sha ?? result.target?.sha) : result.sha;
      fields = {
        repository: repo,
        phase: result.phase,
        ...(Number.isSafeInteger(result.attempt) && { attempt: result.attempt }),
        ...ciLink(result.checkUrl, repo),
      };
      if (v2 && result.verdict === 'block-for-human') fields.verdict = result.verdict;
      if (effectivePr != null || result.phase === 'merged') fields.pr = integer(effectivePr);
      if (effectiveSha != null || result.phase === 'merged')
        fields.candidateSha = match(effectiveSha, SHA);
      if (result.mergeSha != null || result.phase === 'merged')
        fields.mergeSha = match(result.mergeSha, SHA);
      break;
    }
    default:
      invalid();
  }
  return { eventId: id, eventType: event.eventType, fields };
}

// Signed CLI histories are contiguous. Projection tests and imported excerpts
// can retain the original event IDs while omitting surrounding rows.
function findEvent(events, id) {
  const row = events[id - 1];
  if (Number(row?.eventId) === id) return row;
  return events.find((event) => Number(event?.eventId) === id);
}

const activityNames = {
  readCandidate: '读取原会话候选',
  readIssueReview: '核对候选独立审查',
  readPrePublishReview: '核对发布前审查与 HEAD',
  checkPreReviewBaseDrift: '审查前核对目标分支前移',
  advanceIssueReview: '派发或核收候选审查',
  watchCandidate: '观察候选变化',
  watchCandidateCheck: '观察 CI 变化',
  watchIssueReview: '观察审查变化',
  watchPrePublishReview: '观察发布前审查与 HEAD',
  pushInitialCandidate: '首次推送候选分支',
  reconcileInitialPush: '只读核对首次推送',
  publishCandidate: '发布候选 PR',
  inspectCandidate: '检查候选 CI',
  requestVerificationRerun: '请求合并前重测',
  inspectVerificationRerun: '读取合并前重测结果',
  watchVerificationRerun: '等待合并前重测结果',
  mergeCandidate: '合并候选 PR',
  reconcileMerge: '只读核对合并回执',
  reconcileInitialPublication: '只读找回首次 PR',
  reconcilePublication: '只读核对返修发布',
  sendFeedback: '发送返修反馈',
  evaluateGate: '评估交付门禁',
  watchGate: '观察门禁证据',
  dispatchGateOnce: '执行副作用门禁',
  reconcileGateByOriginalKey: '按原键核对副作用门禁',
  ensureGateIntent: '登记门禁意图',
  watchDeliveryTarget: '观察返修候选',
};
const types = {
  WORKFLOW_EXECUTION_STARTED: '启动 Workflow 并绑定会话',
  WORKFLOW_EXECUTION_COMPLETED: '记录 Workflow 终态',
  WORKFLOW_EXECUTION_FAILED: 'Workflow 执行失败',
  WORKFLOW_EXECUTION_CANCELED: 'Workflow 已取消',
  WORKFLOW_EXECUTION_TERMINATED: 'Workflow 已终止',
  WORKFLOW_EXECUTION_TIMED_OUT: 'Workflow 执行超时',
  WORKFLOW_EXECUTION_SIGNALED: 'Workflow 收到信号',
  WORKFLOW_EXECUTION_UPDATE_ACCEPTED: '接受 Workflow Update',
  WORKFLOW_EXECUTION_UPDATE_COMPLETED: '完成 Workflow Update',
  WORKFLOW_TASK_SCHEDULED: '调度 Workflow 任务',
  WORKFLOW_TASK_STARTED: 'Worker 开始执行 Workflow 任务',
  WORKFLOW_TASK_COMPLETED: 'Worker 完成 Workflow 任务',
  WORKFLOW_TASK_TIMED_OUT: 'Workflow 任务超时',
  WORKFLOW_TASK_FAILED: 'Workflow 任务失败',
  ACTIVITY_TASK_SCHEDULED: '调度 Activity',
  ACTIVITY_TASK_STARTED: 'Worker 开始执行 Activity',
  ACTIVITY_TASK_COMPLETED: 'Activity 返回结果',
  ACTIVITY_TASK_FAILED: 'Activity 执行失败',
  ACTIVITY_TASK_TIMED_OUT: 'Activity 执行超时',
  ACTIVITY_TASK_CANCEL_REQUESTED: '请求取消 Activity',
  ACTIVITY_TASK_CANCELED: 'Activity 已取消',
  TIMER_STARTED: '启动等待计时器',
  TIMER_FIRED: '等待计时器到期',
  TIMER_CANCELED: '等待计时器已取消',
};

function attributes(event) {
  const type = match(event.eventType, /^EVENT_TYPE_[A-Z][A-Z0-9_]{0,127}$/).slice(11);
  const name = type.toLowerCase().replace(/_([a-z0-9])/g, (_, next) => next.toUpperCase());
  return event[name + 'EventAttributes'] ?? {};
}

function activityName(event, attrs, lookup) {
  let schedule = event;
  if (event.eventType !== SCHEDULE) {
    const ref = Number(attrs.scheduledEventId);
    if (!event.eventType.startsWith('EVENT_TYPE_ACTIVITY_TASK_') || ref >= Number(event.eventId))
      return;
    schedule = lookup(ref);
  }
  if (schedule?.eventType !== SCHEDULE) return;
  const name = schedule.activityTaskScheduledEventAttributes?.activityType?.name;
  if (Object.hasOwn(activityNames, name)) return name;
}

// Business grouping reads the role of an activity event: a fresh schedule
// starts a new round; started/result rows follow the current activity group
// even when GitHub evidence rows interleave.
function activityRole(type) {
  const name = String(type);
  if (name.endsWith('ACTIVITY_TASK_SCHEDULED')) return 'scheduled';
  if (name.endsWith('ACTIVITY_TASK_STARTED')) return 'started';
  if (name.startsWith('EVENT_TYPE_ACTIVITY_TASK_')) return 'result';
  return null;
}

function recordedTime(event) {  const time = event.eventTime;
  if (
    typeof time === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(time) &&
    Number.isFinite(Date.parse(time))
  )
    return time;
  if (!time || typeof time !== 'object') return null;
  const secondsText = String(time.seconds ?? 0);
  const seconds = Number(secondsText);
  const nanos = time.nanos ?? 0;
  if (
    !/^-?\d+$/.test(secondsText) ||
    seconds < -62135596800 || seconds > 253402300799 ||
    !Number.isInteger(nanos) ||
    nanos < 0 ||
    nanos >= 1_000_000_000
  )
    return null;
  const base = new Date(seconds * 1000);
  const fraction = nanos === 0 ? '' : '.' + String(nanos).padStart(9, '0').replace(/0+$/, '');
  return base.toISOString().slice(0, 19) + fraction + 'Z';
}

function duration(value) {
  if (typeof value === 'string')
    return /^\d{1,12}(?:\.\d{1,9})?s$/.test(value) ? value : undefined;
  if (!value || typeof value !== 'object') return undefined;
  const secondsText = String(value.seconds ?? 0);
  const seconds = Number(secondsText);
  if (!/^\d{1,12}$/.test(secondsText) || !Number.isSafeInteger(seconds)) return undefined;
  const nanos = value.nanos ?? 0;
  if (!Number.isInteger(nanos) || nanos < 0 || nanos >= 1_000_000_000) return undefined;
  const fraction = nanos === 0 ? '' : '.' + String(nanos).padStart(9, '0').replace(/0+$/, '');
  return `${seconds}${fraction}s`;
}

function publicCheckUrlFact(event, lookup, fields) {
  if (event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED') {
    const attrs = event.activityTaskCompletedEventAttributes;
    const scheduled = lookup.get(Number(attrs?.scheduledEventId));
    const schedule = scheduled?.activityTaskScheduledEventAttributes;
    if (!['inspectCandidate', 'inspectVerificationRerun'].includes(schedule?.activityType?.name)) return;
    const result = payload(attrs.result);
    if (typeof result?.checkUrl === 'string' && result.checkUrl.length > 0)
      fields.checkUrlPresent = true;
  } else if (event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED') {
    const result = payload(event.workflowExecutionCompletedEventAttributes?.result);
    if (typeof result?.checkUrl === 'string' && result.checkUrl.length > 0)
      fields.checkUrlPresent = true;
  }
}

/** Project the safe public and technical fields for each event in a local history. */
export function projectTemporalEventEvidence(history) {
  const events = history?.events;
  if (!Array.isArray(events)) invalid();
  const lookup = eventLookup(events);
  const byId = (id) => lookup.get(Number(id));
  const evidence = {};
  for (const [id, event] of lookup) {
    if (typeof event.eventType !== 'string' || !/^EVENT_TYPE_[A-Z][A-Z0-9_]{0,127}$/.test(event.eventType)) continue;
    const fields = temporalEventFields(event, byId, false);
    try {
      publicCheckUrlFact(event, lookup, fields);
    } catch (error) {
      if (error.status !== 422) throw error;
    }
    evidence[String(id)] = {
      eventType: event.eventType,
      time: recordedTime(event),
      fields,
    };
  }
  return evidence;
}

function timelineTitle(type, activity, update, presentation) {
  const suffix = match(type, /^EVENT_TYPE_[A-Z][A-Z0-9_]{0,127}$/).slice(11);
  if (type === START && presentation.status !== '已绑定') return '启动 Workflow';
  if (type === ACCEPT && update === 'approve') return '接受候选合并批准';
  if (type === ACCEPT && update === 'acceptReviewRisk') return '接受审查风险放行决定';
  if (['mergeCandidate', 'reconcileMerge'].includes(activity) && presentation.status === '已收到回执')
    return '取得合并回执';
  const title = types[suffix] ?? 'Temporal 事件 · ' + suffix;
  return Object.hasOwn(activityNames, activity) ? title + ' · ' + activityNames[activity] : title;
}

export function temporalTimeline(history, index) {
  const describe = describeTemporalEvents(index, history == null);
  if (history == null) {
    return index.events.toSorted((a, b) => a.eventId - b.eventId).map((event) => {
      const presentation = describe(event, event);
      return {
        key: String(event.eventId),
        eventId: event.eventId,
        displayId: '#' + event.eventId,
        layer: historyEventLayer(event.eventType, event.activity),
        activityLabel: Object.hasOwn(activityNames, event.activity)
          ? activityNames[event.activity]
          : null,
        activityRole: activityRole(event.eventType),
        technical: String(event.eventType).startsWith('EVENT_TYPE_WORKFLOW_TASK_'),
        source: 'index',
        time: null,
        title: timelineTitle(event.eventType, event.activity, event.update, presentation),
        highlighted: true,
        presentation,
      };
    });
  }
  if (!Array.isArray(history?.events)) invalid();
  const lookup = new Map(history.events.map((event) => [Number(event.eventId), event]));
  const byId = (id) => lookup.get(id);
  const highlights = new Set(index.events.map((row) => Number(row.eventId)));
  return history.events.map((event) => {
    const id = integer(Number(event.eventId));
    const attrs = attributes(event);
    const activity = activityName(event, attrs, byId);
    let fields;
    if (businessEvents.has(event.eventType) || isRerunFailure(event, activity)) {
      try {
        fields = projectBusinessEvent(event, byId).fields;
      } catch (error) {
        // A newer or unrelated payload can still be rendered as an engine event.
        if (error.status !== 422 || highlights.has(id)) throw error;
      }
    }
    const observed = event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_FAILED' ? technicalFields(event, attrs, activity) : { activity };
    const presentation = describe(event, fields ?? observed, fields !== undefined);
    return {
      key: String(id),
      eventId: id,
      source: 'temporal',
      displayId: '#' + id,
      layer: historyEventLayer(event.eventType, activity),
      activityLabel: activity ? activityNames[activity] : null,
      activityRole: activity ? activityRole(event.eventType) : null,
      technical: String(event.eventType).startsWith('EVENT_TYPE_WORKFLOW_TASK_'),
      time: recordedTime(event),
      title: timelineTitle(event.eventType, fields?.activity ?? activity, attrs.acceptedRequest?.input?.name, presentation),
      highlighted: highlights.has(id),
      presentation,
    };
  });
}

const references = [
  'scheduledEventId',
  'startedEventId',
  'acceptedEventId',
  'workflowTaskCompletedEventId',
  'acceptedRequestSequencingEventId',
  'latestCancelRequestedEventId',
];
const durations = [
  'startToCloseTimeout',
  'scheduleToStartTimeout',
  'scheduleToCloseTimeout',
  'startToFireTimeout',
  'heartbeatTimeout',
  'workflowTaskTimeout',
];
const failureKinds = [
  'applicationFailureInfo',
  'timeoutFailureInfo',
  'canceledFailureInfo',
  'terminatedFailureInfo',
  'serverFailureInfo',
  'activityFailureInfo',
  'childWorkflowExecutionFailureInfo',
];
function isRerunFailure(event, activity) {
  return activity === 'requestVerificationRerun' &&
    ['EVENT_TYPE_ACTIVITY_TASK_FAILED', 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT'].includes(event.eventType);
}

const businessEvents = new Set([
  START,
  ACCEPT,
  'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED',
  'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
  'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
]);

// Read only the public arguments of the product's own activity signatures.
function scheduleFields(name, input) {
  if (!name || !input) return {};
  if (sliceCoreActivities.has(name)) return {};
  const fields = {};
  const task = payload(input);
  if (typeof task?.repository === 'string' && REPOSITORY.test(task.repository))
    fields.repository = repository(task.repository);
  if (input.payloads.length < 2) return fields;
  const first = payload(input, 1);
  if (name === 'readCandidate' || name === 'watchCandidate' || name === 'watchIssueReview') {
    if (typeof first === 'string' && SHA.test(first)) fields.previousSha = first;
  } else if (['readIssueReview', 'readPrePublishReview', 'watchPrePublishReview'].includes(name)) {
    fields.reviewSha = match(first, SHA);
  } else if (name === 'advanceIssueReview') {
    fields.reviewSha = match(first?.sha, SHA);
  } else if (['publishCandidate', 'pushInitialCandidate', 'checkPreReviewBaseDrift', 'reconcileInitialPush', 'reconcileInitialPublication'].includes(name)) {
    fields.candidateSha = match(first, SHA);
  } else if (name === 'requestVerificationRerun' || name === 'inspectVerificationRerun') {
    Object.assign(fields, rerunTarget({activityType: {name}, input}).target);
  } else if (name === 'reconcileMerge') {
    fields.pr = integer(first?.pr);
    fields.candidateSha = match(first?.sha, SHA);
    fields.decisionId = match(first?.decisionId, ID);
  } else if (name === 'sendFeedback') {
    fields.pr = integer(first?.pr);
    fields.candidateSha = match(first.sha, SHA);
  } else {
    fields.pr = integer(first);
    fields.candidateSha = match(payload(input, 2), SHA);
  }
  return fields;
}

function technicalFields(event, attrs, activity) {
  const fields = {};
  if (activity) fields.activity = activity;
  for (const key of references) {
    const ref = Number(attrs[key]);
    if (Number.isSafeInteger(ref) && ref > 0 && ref < Number(event.eventId)) fields[key] = ref;
  }
  for (const key of ['activityId', 'timerId']) {
    if (typeof attrs[key] === 'string' && /^\d{1,20}$/.test(attrs[key])) fields[key] = attrs[key];
  }
  for (const key of durations) {
    const value = duration(attrs[key]);
    if (value !== undefined) fields[key] = value;
  }
  if (Number.isSafeInteger(attrs.attempt) && attrs.attempt > 0) fields.attempt = attrs.attempt;
  const maximum = attrs.retryPolicy?.maximumAttempts;
  if (Number.isSafeInteger(maximum) && maximum >= 0) fields.maximumAttempts = maximum;
  if (typeof attrs.retryState === 'string' && /^RETRY_STATE_[A-Z_]{1,48}$/.test(attrs.retryState))
    fields.retryState = attrs.retryState;
  if (attrs.failure) {
    const kind = failureKinds.find((key) => Object.hasOwn(attrs.failure, key));
    if (kind) fields.failureKind = kind;
    if (activity === 'pushInitialCandidate' && attrs.failure.applicationFailureInfo?.type === 'InitialPushUncertain')
      fields.pushUncertain = true;
    if (activity === 'mergeCandidate' && attrs.failure.applicationFailureInfo?.type === 'MergeReceiptUncertain')
      fields.receiptUncertain = true;
  }
  const timeout = attrs.timeoutType ?? attrs.failure?.timeoutFailureInfo?.timeoutType;
  if (
    typeof timeout === 'string' &&
    /^TIMEOUT_TYPE_(START_TO_CLOSE|SCHEDULE_TO_START|SCHEDULE_TO_CLOSE|HEARTBEAT)$/.test(timeout)
  )
    fields.timeoutType = timeout;
  return fields;
}

export function temporalEventDetail(history, index, eventId) {
  if (!Array.isArray(history?.events)) invalid();
  const id = Number(eventId);
  const event = findEvent(history.events, id);
  if (!Number.isSafeInteger(id) || id < 1 || !event)
    throw Object.assign(new Error('未找到 Temporal 事件'), { status: 404 });
  return {
    eventId: id,
    eventType: event.eventType,
    time: recordedTime(event),
    evidenceFile: 'history-final.json',
    fields: temporalEventFields(event, (ref) => findEvent(history.events, ref), index.events.some((row) => Number(row.eventId) === id)),
    source: 'history',
  };
}

function temporalEventFields(event, lookup, strictBusinessFields) {
  const attrs = attributes(event);
  const activity = activityName(event, attrs, lookup);
  const fields = technicalFields(event, attrs, activity);
  if (event.eventType === SCHEDULE || businessEvents.has(event.eventType) || isRerunFailure(event, activity)) {
    try {
      const business =
        event.eventType === SCHEDULE
          ? scheduleFields(activity, attrs.input)
          : projectBusinessEvent(event, lookup).fields;
      Object.assign(fields, business);
    } catch (error) {
      // An unindexed activity or update may use a different payload format.
      // Its engine event still exists. Sign-off evidence is always checked strictly.
      if (error.status !== 422 || strictBusinessFields) throw error;
    }
  }
  return fields;
}
