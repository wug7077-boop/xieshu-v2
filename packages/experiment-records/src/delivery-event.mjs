import { createHash } from 'node:crypto';

const START = 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED';
const SCHEDULE = 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED';
const ACCEPT = 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED';
const SHA = /^[0-9a-f]{40}$/i;
const REPOSITORY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i;
const BRANCH = /^(?![-/]|.*(?:\.\.|\/\.|\/\/)|.*\/$)[a-z0-9][a-z0-9._/-]{0,254}$/i;
const ID = /^[a-z0-9][a-z0-9._:-]{0,199}$/i;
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

function ciLink(value, repo) {
  if (!value || typeof value !== 'string') return {};
  const prefix = 'https://github.com/' + repo + '/actions/runs/';
  if (
    !value.startsWith(prefix) ||
    !/^[1-9]\d*(?:\/attempts\/[1-9]\d*)?$/.test(value.slice(prefix.length))
  )
    return {};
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

function approvalFields(attrs) {
  const request = attrs?.acceptedRequest?.input;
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

function activityFields(attrs, schedule, scheduledEventId) {
  const activity = schedule?.activityType?.name;
  const input = payload(schedule?.input);
  const repo = repository(input?.repository);
  const result = payload(attrs.result);
  const fields = { activity, scheduledEventId, repository: repo };
  switch (activity) {
    case 'readCandidate':
      return result === null ? fields : { ...fields, candidateSha: match(result?.sha, SHA) };
    case 'publishCandidate':
      return {
        ...fields,
        candidateSha: match(payload(schedule.input, 1), SHA),
        pr: integer(result?.pr),
        head: match(result?.head, SHA),
      };
    case 'inspectCandidate':
      if (!['pending', 'passed', 'failed', 'stale'].includes(result?.status)) invalid();
      return {
        ...fields,
        pr: integer(payload(schedule.input, 1)),
        candidateSha: match(payload(schedule.input, 2), SHA),
        head: match(result.head, SHA),
        status: result.status,
        ...ciLink(result.checkUrl, repo),
      };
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
  const event = events.find((row) => Number(row?.eventId) === id);
  if (!Number.isSafeInteger(id) || id < 1 || !event) {
    throw Object.assign(new Error('未找到签收事件'), { status: 404 });
  }
  function previous(ref, type) {
    const relatedId = integer(Number(ref));
    const related = events.find((row) => Number(row?.eventId) === relatedId);
    if (relatedId >= id || related?.eventType !== type) invalid();
    return related;
  }

  let fields;
  switch (event.eventType) {
    case START: {
      const attrs = event.workflowExecutionStartedEventAttributes;
      const input = payload(attrs?.input);
      if (attrs.workflowType?.name !== 'autoSinglePr') invalid();
      fields = {
        workflowType: 'autoSinglePr',
        repository: repository(input?.repository),
        branch: match(input.branch, BRANCH),
        targetBranch: match(input.baseBranch, BRANCH),
        initialHead: match(input.baseSha, SHA),
        workspaceFingerprint: fingerprint(input.workspaceIdentity),
        sessionFingerprint: fingerprint(input.sessionId),
      };
      break;
    }
    case 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED': {
      const attrs = event.activityTaskCompletedEventAttributes;
      const schedule = previous(attrs?.scheduledEventId, SCHEDULE);
      fields = activityFields(
        attrs,
        schedule.activityTaskScheduledEventAttributes,
        Number(schedule.eventId),
      );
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
      fields = {
        ...decision,
        acceptedEventId: Number(accepted.eventId),
        mergeSha: match(result?.mergeSha, SHA),
      };
      break;
    }
    case 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED': {
      const result = payload(event.workflowExecutionCompletedEventAttributes?.result);
      if (
        !TERMINAL_PHASES.includes(result?.phase) ||
        !Number.isSafeInteger(result.attempt) ||
        result.attempt < 0
      )
        invalid();
      const start = previous(1, START);
      const input = payload(start.workflowExecutionStartedEventAttributes?.input);
      const repo = repository(input?.repository);
      fields = {
        repository: repo,
        phase: result.phase,
        attempt: result.attempt,
        ...ciLink(result.checkUrl, repo),
      };
      if (result.pr != null || result.phase === 'merged') fields.pr = integer(result.pr);
      if (result.sha != null || result.phase === 'merged') fields.candidateSha = match(result.sha, SHA);
      if (result.mergeSha != null || result.phase === 'merged')
        fields.mergeSha = match(result.mergeSha, SHA);
      break;
    }
    default:
      invalid();
  }
  return { eventId: id, eventType: event.eventType, fields };
}
