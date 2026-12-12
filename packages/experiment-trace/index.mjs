export { sliceCollectionEvidence } from './slice-collection.mjs';
import { SLICE_COLLECTION, sliceCollectionTrace } from './slice-collection.mjs';
export { slicePrExternalEvidence, slicePrScenarios, slicePrSourceEvent } from './slice-pr-delivery.mjs';
import { slicePrScenarios, slicePrTrace } from './slice-pr-delivery.mjs';
export { writerEvidence } from './writer-contention.mjs';
import { WRITER_CONTENTION, writerTrace } from './writer-contention.mjs';
import { ISSUE_INTAKE, issueIntakeRows } from './issue-intake.mjs';
import { DELIVERY_CORE, deliveryCoreRows } from './delivery-core.mjs';
import { approvedCiReplayEvidence } from './approved-ci-replay.mjs';
import { feedbackReceiptStatus } from './feedback-receipt.mjs';
import { mergeReceiptStatus, runningAfterMergeFailure } from './merge-receipt.mjs';
import { publicationStatus } from './publication.mjs';
import { initialPublicationReplayEvidence, initialPushReplayEvidence, initialPushStatus, knownPrReadbackEvidence } from './initial-publication-replay.mjs';
export { initialPushStatus } from './initial-publication-replay.mjs';
export { mergeReceiptStatus, mergeReceiptReason } from './merge-receipt.mjs';

const SCENARIOS = new Set([
  'publish-green',
  'publish-repair',
  'publish-duplicate',
  'publish-ambiguous',
  'publish-repair-readback',
  'merge-receipt-lost',
  'create-pr-receipt-lost',
  'initial-push-receipt-lost',
  'known-pr-readback-unavailable',
  'approved-ci-pending',
]);
const BUILD_ID = /^@temporalio\/worker@\d+\.\d+\.\d+\+[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/i;
const EVENT_ID = /^\d{1,12}$/;
const PHASES = new Set([
  'awaiting-h1', 'awaiting-h2', 'publishing-h1', 'publishing-h2', 'checking-h1', 'checking-h2',
  'discovering-candidate', 'publishing', 'checking-ci', 'awaiting-approval', 'awaiting-review-risk-decision', 'sending-feedback',
  'awaiting-repair-candidate', 'rechecking-for-merge', 'merging', 'merged', 'reconciling',
  'pushing-initial-candidate', 'awaiting-remote-read', 'awaiting-base-sync', 'awaiting-initial-push-reconciliation', 'creating-initial-pr', 'confirming-created-pr',
  'reconciliation-required', 'awaiting-feedback-reconciliation', 'awaiting-publication-reconciliation', 'awaiting-initial-publication-reconciliation', 'awaiting-merge-reconciliation', 'repair-budget-exhausted',
]);
const ACTIVITY_STAGES = Object.freeze({
  readCandidate: 'candidate-read',
  pushInitialCandidate: 'initial-push',
  reconcileInitialPush: 'initial-push-reconciliation',
  publishCandidate: 'candidate-publish',
  inspectCandidate: 'ci-check',
  sendFeedback: 'feedback-delivery',
  reconcileFeedback: 'feedback-reconciliation',
  reconcilePublication: 'publication-reconciliation',
  reconcileInitialPublication: 'initial-publication-reconciliation',
  confirmCreatedPublication: 'created-publication-confirmation',
  mergeCandidate: 'merge',
  reconcileMerge: 'merge-reconciliation',
});
const RESULT_MAP = new Map([
  ['passed', 'passed'], ['pass', 'passed'], ['success', 'passed'], ['succeeded', 'passed'],
  ['failed', 'failed'], ['fail', 'failed'], ['failure', 'failed'], ['error', 'failed'],
  ['pending', 'pending'], ['queued', 'pending'], ['in-progress', 'pending'], ['in_progress', 'pending'],
  ['merged', 'merged'], ['approved', 'approved'], ['reconciliation-required', 'reconciliation-required'],
  ['repair-budget-exhausted', 'repair-budget-exhausted'], ['unknown', 'unknown'],
]);

const safeId = value => {
  const id = String(value ?? '');
  return EVENT_ID.test(id) ? id : null;
};
const attrsOf = event => Object.entries(event ?? {}).find(([key, value]) =>
  key.endsWith('EventAttributes') && value && typeof value === 'object' && !Array.isArray(value))?.[1] ?? {};
const typeOf = event => String(event?.eventType ?? event?.event_type ?? '');

function historyEvents(history) {
  if (Array.isArray(history?.events)) return history.events;
  if (Array.isArray(history?.history?.events)) return history.history.events;
  if (Array.isArray(history?.result?.events)) return history.result.events;
  if (Array.isArray(history?.result?.history?.events)) return history.result.history.events;
  return null;
}

function decode(value, depth = 0) {
  if (depth > 24 || value == null) return value;
  if (Array.isArray(value)) return value.map(item => decode(item, depth + 1));
  if (typeof value !== 'object') return value;
  if (typeof value.data === 'string' && value.metadata && typeof value.metadata === 'object') {
    try {
      const raw = Buffer.from(value.data, 'base64').toString('utf8');
      try { return decode(JSON.parse(raw), depth + 1); } catch { return raw; }
    } catch { return null; }
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, decode(child, depth + 1)]));
}

function valuesFrom(value) {
  const result = { sha: null, mergeSha: null, pr: null, checkUrl: null, status: null, hasValue: false };
  const visit = (node, depth = 0) => {
    if (depth > 24 || node == null) return;
    if (Array.isArray(node)) {
      if (node.length) result.hasValue = true;
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    if (Object.keys(node).length) result.hasValue = true;
    for (const [key, child] of Object.entries(node)) {
      if (typeof child === 'string') {
        if (!result.sha && ['sha', 'head'].includes(key) && SHA.test(child)) result.sha = child.toLowerCase();
        if (!result.mergeSha && key === 'mergeSha' && SHA.test(child)) result.mergeSha = child.toLowerCase();
        if (!result.checkUrl && key === 'checkUrl') result.checkUrl = trustedCheckUrl(child);
        if (!result.status && ['status', 'conclusion', 'verificationResult'].includes(key)) {
          const normalized = RESULT_MAP.get(child.toLowerCase());
          if (normalized) result.status = normalized;
        }
      } else if (typeof child === 'number' && ['pr', 'pullRequestNumber'].includes(key) &&
                 Number.isSafeInteger(child) && child > 0 && child < 100_000_000 && result.pr == null) {
        result.pr = child;
      }
      visit(child, depth + 1);
    }
  };
  visit(decode(value));
  return result;
}

function trustedCheckUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) return null;
    if (!/^\/[^/]+\/[^/]+\/actions\/runs\/\d+(?:\/attempt\/\d+)?\/?$/.test(url.pathname)) return null;
    return `https://github.com${url.pathname.replace(/\/$/, '')}`;
  } catch { return null; }
}

function scenarioId(scenario) {
  const candidate = typeof scenario === 'string' ? scenario : scenario?.id;
  return SCENARIOS.has(candidate) ? candidate : 'unknown';
}

function phaseOf(state) {
  const phase = typeof state === 'string' ? state : state?.phase;
  if (PHASES.has(phase)) return phase;
  if (typeof phase === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(phase) && phase !== 'unknown') return `unrecognized:${phase}`;
  return 'unknown';
}

function restartStep(scenario, observations, events, adapterObservations) {
  if (scenario === 'approved-ci-pending' && Array.isArray(observations)) {
    const facts = observations.find(item => item?.kind === 'approved-ci-worker-replay');
    const proof = approvedCiReplayEvidence(facts, events, adapterObservations);
    return proof ? { stage: facts.kind, outcome: 'resumed-same-run', eventId: String(proof.task.eventId),
      sha: facts.candidateSha, pr: facts.pr } : null;
  }
  if (scenario === 'known-pr-readback-unavailable' && Array.isArray(observations)) {
    const facts = observations.find(item => item?.kind === 'known-pr-readback-worker-replay');
    const proof = knownPrReadbackEvidence(facts, events, adapterObservations);
    return proof ? { stage: 'known-pr-readback-worker-replay', outcome: 'resumed-same-run',
      eventId: String(proof.task.eventId), sha: proof.candidateSha, pr: proof.pr } : null;
  }
  const cases = {
    'create-pr-receipt-lost': ['initial-publication-worker-replay', initialPublicationReplayEvidence],
    'initial-push-receipt-lost': ['initial-push-worker-replay', initialPushReplayEvidence],
  };
  if (!Array.isArray(observations) || !Object.hasOwn(cases, scenario)) return null;
  const [stage, verify] = cases[scenario];
  const facts = observations.find(item => item?.kind === stage);
  const proof = verify(facts, events, adapterObservations);
  return proof ? { stage, outcome: 'resumed-same-run', eventId: String(proof.task.eventId), sha: proof.candidateSha } : null;
}

function shaValid(value) { return typeof value === 'string' && SHA.test(value); }

function verdictOf(verdict, phase, failedWorkflow, hasActivityFailure) {
  if (failedWorkflow) return 'failed';
  const candidate = typeof verdict === 'string' ? RESULT_MAP.get(verdict.toLowerCase()) : null;
  if (candidate && candidate !== 'unknown') return candidate;
  if (phase === 'merged') return 'merged';
  if (phase === 'awaiting-approval') return 'passed';
  if (phase === 'repair-budget-exhausted') return 'repair-budget-exhausted';
  if (phase === 'reconciliation-required') return 'reconciliation-required';
  if (hasActivityFailure) return 'failed';
  return 'unknown';
}

function errorKind(events, activityFailure) {
  if (activityFailure) return 'activity-failure';
  if (events.some(event => typeOf(event) === 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED')) return 'workflow-failure';
  return null;
}

function terminalOutcome(event) {
  const type = typeOf(event);
  if (type === 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED') return 'completed';
  if (type === 'EVENT_TYPE_ACTIVITY_TASK_FAILED') return 'activity-failed';
  if (type === 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT') return 'activity-timed-out';
  if (type === 'EVENT_TYPE_ACTIVITY_TASK_CANCELED') return 'activity-canceled';
  return null;
}

function activityRows(events, includePendingChecks) {
  const rows = [];
  const schedules = events.filter(event => typeOf(event) === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED');
  for (const scheduled of schedules) {
    const scheduledAttrs = attrsOf(scheduled);
    const activityName = scheduledAttrs.activityType?.name ?? scheduledAttrs.activity_type?.name;
    const stage = ACTIVITY_STAGES[activityName] ??
      (typeof activityName === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(activityName)
        ? `activity:${activityName}` : 'other-activity');
    const scheduledEventId = safeId(scheduled.eventId ?? scheduled.event_id);
    if (!stage || !scheduledEventId) continue;
    const related = events.filter(event => safeId(attrsOf(event).scheduledEventId ?? attrsOf(event).scheduled_event_id) === scheduledEventId);
    const starts = related.filter(event => typeOf(event) === 'EVENT_TYPE_ACTIVITY_TASK_STARTED');
    const terminals = related.filter(event => terminalOutcome(event));
    const terminal = terminals.at(-1) ?? null;
    const activityAttempt = starts.map(event => Number(attrsOf(event).attempt)).filter(value => Number.isSafeInteger(value) && value > 0);
    const startAttrs = attrsOf(scheduled);
    const scheduledValues = valuesFrom(startAttrs.input ?? startAttrs);
    const terminalAttrs = terminal ? attrsOf(terminal) : {};
    const terminalValues = terminal && terminalOutcome(terminal) === 'completed'
      ? valuesFrom(terminalAttrs.result ?? terminalAttrs)
      : { sha: null, mergeSha: null, pr: null, checkUrl: null, status: null, hasValue: false };
    const values = {
      sha: terminalValues.sha ?? scheduledValues.sha,
      mergeSha: terminalValues.mergeSha,
      pr: terminalValues.pr ?? scheduledValues.pr,
      checkUrl: terminalValues.checkUrl ?? scheduledValues.checkUrl,
      status: terminalValues.status,
    };
    if (stage === 'initial-push' || stage === 'initial-push-reconciliation') {
      const [, candidate] = decode(scheduledAttrs.input)?.payloads ?? [];
      values.sha = shaValid(candidate) ? candidate : null;
    }
    if (stage === 'candidate-read' && terminal && terminalOutcome(terminal) === 'completed' && !terminalValues.sha) continue;
    if (stage === 'ci-check' && (!terminal ||
        (!includePendingChecks && terminalOutcome(terminal) === 'completed' && terminalValues.status === 'pending'))) continue;

    let outcome;
    if (!terminal) outcome = 'pending';
    else if (stage === 'merge' && terminalAttrs.failure?.applicationFailureInfo?.type === 'MergeCheckPendingBeforeWrite') outcome = 'ci-pending-before-merge';
    else if (terminalOutcome(terminal) !== 'completed') outcome = terminalOutcome(terminal);
    else if (stage === 'candidate-read') outcome = 'candidate-observed';
    else if (stage === 'initial-push') outcome = values.sha && terminalValues.sha === values.sha ? 'branch-ready' : 'activity-completed';
    else if (stage === 'initial-push-reconciliation') {
      const [binding, candidate] = decode(scheduledAttrs.input)?.payloads ?? [];
      outcome = initialPushStatus(decode(terminalAttrs.result)?.payloads?.[0], binding, candidate) ?? 'activity-completed';
    } else if (stage === 'candidate-publish') {
      const [created] = decode(terminalAttrs.result)?.payloads ?? [];
      outcome = created?.status === 'created' && Number.isSafeInteger(created.pr) && created.pr > 0
        ? 'created-pending-readback' : 'published';
      values.pr = Number.isSafeInteger(created?.pr) && created.pr > 0 ? created.pr : values.pr;
    }
    else if (stage === 'ci-check') {
      outcome = values.status === 'passed' ? 'ci-passed' : values.status === 'failed' ? 'ci-failed' :
        values.status === 'pending' ? 'ci-pending' : values.status === 'unknown' ? 'ci-unknown' : 'ci-unclassified';
    } else if (stage === 'feedback-delivery') outcome = 'delivered';
    else if (stage === 'feedback-reconciliation') {
      const result = decode(terminalAttrs.result)?.payloads?.[0];
      outcome = feedbackReceiptStatus(result) ?? 'activity-completed';
    } else if (stage === 'publication-reconciliation') {
      const [, candidateSha, repair] = decode(scheduledAttrs.input)?.payloads ?? [];
      const result = decode(terminalAttrs.result)?.payloads?.[0];
      outcome = publicationStatus(result, candidateSha, repair?.pr) ?? 'activity-completed';
      // A stale PR head describes the observation, not the candidate being reconciled.
      values.sha = SHA.test(candidateSha) ? candidateSha : null;
    } else if (stage === 'initial-publication-reconciliation') {
      const [binding, candidateSha] = decode(scheduledAttrs.input)?.payloads ?? [];
      const result = decode(terminalAttrs.result)?.payloads?.[0];
      const present = key => typeof result?.[key] === 'string';
      const mismatch = (present('repository') && result.repository !== binding?.repository) ||
        (present('branch') && result.branch !== binding?.branch) ||
        (present('baseBranch') && result.baseBranch !== binding?.baseBranch) ||
        (present('head') && result.head !== candidateSha);
      const completeBinding = result?.repository === binding?.repository && result?.branch === binding?.branch &&
        result?.baseBranch === binding?.baseBranch;
      const confirmed = result?.status === 'confirmed' && completeBinding &&
        Number.isSafeInteger(result.pr) && result.pr > 0 && SHA.test(result.head ?? '') && result.head === candidateSha;
      outcome = mismatch || result?.status === 'conflict' ? 'conflict' : confirmed ? 'confirmed' : 'pending';
      values.sha = SHA.test(candidateSha) ? candidateSha : null;
      values.pr = Number.isSafeInteger(result?.pr) && result.pr > 0 ? result.pr : null;
    } else if (stage === 'created-publication-confirmation') {
      const [binding, candidateSha, requestedPr] = decode(scheduledAttrs.input)?.payloads ?? [];
      const result = decode(terminalAttrs.result)?.payloads?.[0];
      const prMatches = Number.isSafeInteger(requestedPr) && requestedPr > 0 && result?.pr === requestedPr;
      const bindingMatches = result?.repository === binding?.repository && result?.branch === binding?.branch &&
        result?.baseBranch === binding?.baseBranch;
      const confirmed = result?.status === 'confirmed' && prMatches && bindingMatches &&
        result.head === candidateSha && result.remoteHead === candidateSha && SHA.test(candidateSha ?? '');
      const conflict = result?.status === 'conflict' || (result?.pr != null && !prMatches) ||
        (result?.repository != null && !bindingMatches) || (result?.head != null && result.head !== candidateSha) ||
        (result?.remoteHead != null && result.remoteHead !== candidateSha);
      outcome = confirmed ? 'confirmed' : conflict ? 'conflict' : 'pending';
      values.sha = SHA.test(candidateSha ?? '') ? candidateSha : null;
      values.pr = prMatches ? requestedPr : Number.isSafeInteger(result?.pr) ? result.pr : requestedPr;
    } else if (stage === 'merge-reconciliation') {
      const [binding, approval] = decode(scheduledAttrs.input)?.payloads ?? [];
      const result = decode(terminalAttrs.result)?.payloads?.[0];
      const status = mergeReceiptStatus(result, binding, approval);
      outcome = status ?? 'activity-completed';
      values.sha = SHA.test(approval?.sha) ? approval.sha : null;
      values.mergeSha = status === 'confirmed' ? result.mergeSha : null;
    } else if (stage === 'merge') outcome = 'merged';
    else outcome = 'activity-completed';

    const eventId = terminal ? safeId(terminal.eventId ?? terminal.event_id) : null;
    const row = { stage, outcome, scheduledEventId, eventId, attempt: activityAttempt.length ? Math.max(...activityAttempt) : null };
    if (values.sha) row.sha = values.sha;
    if (values.mergeSha) row.mergeSha = values.mergeSha;
    if (values.pr != null) row.pr = values.pr;
    if (values.checkUrl) row.checkUrl = values.checkUrl;
    rows.push(row);
  }
  return rows;
}

function approvalRows(events) {
  const accepted = events.filter(event => typeOf(event) === 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED')
    .filter(event => decode(attrsOf(event).acceptedRequest)?.input?.name === 'approve');
  const completed = events.filter(event => typeOf(event) === 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED');
  return accepted.flatMap(event => {
    const acceptedEventId = safeId(event.eventId ?? event.event_id);
    const result = completed.find(item => safeId(attrsOf(item).acceptedEventId ?? attrsOf(item).accepted_event_id) === acceptedEventId);
    const request = {
      stage: 'approval-request', outcome: 'accepted', scheduledEventId: null,
      eventId: acceptedEventId, acceptedEventId,
    };
    if (!result) return [request];
    const resultAttrs = attrsOf(result);
    const succeeded = resultAttrs.outcome?.success != null;
    return [request, {
      stage: 'approval-update', outcome: succeeded ? 'approved' : 'approval-failed',
      scheduledEventId: null, eventId: safeId(result.eventId ?? result.event_id), acceptedEventId,
    }];
  });
}

function workflowRows(events) {
  return events.flatMap(event => {
    const kind = typeOf(event);
    const outcome = kind === 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED' ? 'workflow-failed' :
      kind === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED' ? 'workflow-completed' :
      kind === 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED' ? 'workflow-terminated' : null;
    return outcome ? [{ stage: 'workflow', outcome, scheduledEventId: null, eventId: safeId(event.eventId ?? event.event_id), attempt: null }] : [];
  });
}

function collapseCandidateReads(rows) {
  const result = [];
  for (const row of rows) {
    const previous = result.at(-1);
    if (row.stage === 'candidate-read' && previous?.stage === 'candidate-read' && previous.sha === row.sha) {
      previous.repeatCount = (previous.repeatCount ?? 1) + (row.repeatCount ?? 1);
      previous.scheduledEventIds ??= [previous.scheduledEventId];
      previous.eventIds ??= [previous.eventId];
      previous.scheduledEventIds.push(row.scheduledEventId);
      previous.eventIds.push(row.eventId);
      continue;
    }
    result.push(row);
  }
  return result;
}

function assignIterations(rows) {
  const iterationBySha = new Map();
  let next = 0;
  const iterationFor = sha => {
    if (!sha) return null;
    if (!iterationBySha.has(sha)) iterationBySha.set(sha, ++next);
    return iterationBySha.get(sha);
  };
  for (const row of rows) {
    if (['candidate-read', 'initial-push', 'initial-push-reconciliation', 'candidate-publish', 'ci-check', 'feedback-delivery', 'feedback-reconciliation', 'publication-reconciliation', 'initial-publication-reconciliation', 'merge-reconciliation', 'merge'].includes(row.stage)) {
      const iteration = iterationFor(row.sha);
      if (iteration != null) row.iteration = iteration;
    }
  }
  return rows;
}

/** Project one fixed local simulation into a safe, deterministic behavioral trace. */
export function projectScenario({ scenario, verdict, state, history, observedRun, recoveryObservations, adapterObservations, deliveryCore, issueIntake, writerContention, sliceCollection, slicePrDelivery } = {}) {
  if (Object.hasOwn(slicePrScenarios, scenario)) {
    const {coverage, phase, steps} = slicePrTrace(history, slicePrDelivery, slicePrScenarios[scenario]);
    const supported = coverage === 'history';
    return {scenario, workflow: 'slicePrDelivery', verdict: supported ? 'passed' : 'unsupported',
      phase, buildIds: [], historyStatus: supported ? 'available' : 'not-started',
      stateStatus: supported ? 'available' : 'not-started', evidenceSource: supported ? 'slice-pr-history' : 'slice-pr-cli',
      steps: steps.map(({stage, outcome, eventId}) => ({stage, outcome, eventId}))};
  }
  if (scenario === SLICE_COLLECTION) {
    const {coverage, phase, steps} = sliceCollectionTrace(history, sliceCollection);
    const supported = coverage === 'history';
    return {scenario, workflow: 'parallelSliceCollection', verdict: supported ? 'passed' : 'unsupported',
      phase, buildIds: [], historyStatus: supported ? 'available' : 'not-started',
      stateStatus: supported ? 'available' : 'not-started', evidenceSource: supported ? 'slice-history' : 'slice-cli',
      steps: steps.map(({stage, outcome, eventId}) => ({stage, outcome, eventId}))};
  }
  if (scenario === WRITER_CONTENTION) {
    const {phase, steps} = writerTrace(writerContention);
    const supported = phase !== 'writer-unsupported';
    return { scenario, verdict: supported ? 'passed' : 'writer-unsupported', phase, buildIds: [],
      historyStatus: 'not-applicable', evidenceSource: supported ? 'writer-ledger' : 'writer-cli',
      stateStatus: 'available', steps: steps.map(({stage, outcome, eventId}) => ({stage, outcome, eventId})) };
  }
  if (scenario === ISSUE_INTAKE) {
    const rows = issueIntakeRows(history, issueIntake);
    const supported = issueIntake.report.status === 'passed';
    const workflow = history?.events?.[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name === DELIVERY_CORE
      ? DELIVERY_CORE : 'issueTaskIntake';
    return { scenario, workflow, verdict: supported ? 'passed' : 'unsupported',
      phase: supported ? (issueIntake.report.phaseAfterPublication ?? issueIntake.report.phase) : 'unsupported', buildIds: [],
      historyStatus: supported ? 'available' : 'not-started', stateStatus: supported ? 'available' : 'not-started',
      steps: rows.map(({ stage, outcome, eventId }) => ({ stage, outcome, eventId })) };
  }
  const events = historyEvents(history);
  const historyAvailable = Array.isArray(events) && events.length > 0;
  const observedEvents = historyAvailable ? events : [];
  if (deliveryCore || observedEvents[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name === DELIVERY_CORE) {
    const rows = deliveryCoreRows(history, state, deliveryCore, scenario).filter(row => !row.technical);
    const seen = new Set();
    const steps = rows.flatMap(({stage, outcome, eventId, iteration}) => {
      const key = JSON.stringify([stage, outcome, iteration]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{stage, outcome, eventId, ...(iteration && {iteration})}];
    });
    return {scenario: scenarioId(scenario), workflow: DELIVERY_CORE, verdict, phase: state.phase,
      historyStatus: 'available', stateStatus: 'available', buildIds: workerBuilds(observedEvents), steps};
  }
  const rawActivities = activityRows(observedEvents, scenario === 'approved-ci-pending');
  const hasActivityFailure = rawActivities.some(row => row.outcome === 'activity-failed');
  const failedWorkflow = observedEvents.some(event => typeOf(event) === 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED');
  const phase = phaseOf(state);
  const running = scenario === 'merge-receipt-lost' && phase === 'unknown'
    ? runningAfterMergeFailure(observedRun, observedEvents) : null;
  const restart = restartStep(scenario, recoveryObservations, observedEvents, adapterObservations);
  const steps = assignIterations(collapseCandidateReads([
    ...rawActivities,
    ...approvalRows(observedEvents),
    ...workflowRows(observedEvents),
    ...(restart ? [restart] : []),
    ...(running ? [{ stage: 'workflow-task-failed', outcome: 'run-still-running', eventId: running.workflowTaskFailedEventId }] : []),
  ]).sort((left, right) => {
    const leftId = Number(left.eventId ?? left.scheduledEventId ?? left.acceptedEventId ?? 0);
    const rightId = Number(right.eventId ?? right.scheduledEventId ?? right.acceptedEventId ?? 0);
    return leftId - rightId;
  }));
  const result = {
    scenario: scenarioId(scenario),
    verdict: verdictOf(verdict, phase, failedWorkflow, hasActivityFailure),
    phase,
    buildIds: workerBuilds(observedEvents),
    historyStatus: historyAvailable ? 'available' : 'missing',
    stateStatus: phase === 'unknown' ? 'missing' : 'available',
    steps,
    ...(running ? { observedRun: running } : {}),
  };
  const kind = errorKind(observedEvents, hasActivityFailure);
  if (kind) result.errorKind = kind;
  return result;
}

function workerBuilds(events) {
  return [...new Set(events.flatMap(event => {
    if (typeOf(event) !== 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED') return [];
    const id = attrsOf(event).workerVersion?.buildId;
    return typeof id === 'string' && BUILD_ID.test(id) ? [id] : [];
  }))];
}

function semanticStep(step) {
  if (!step || typeof step !== 'object') return null;
  const result = { stage: step.stage, outcome: step.outcome };
  if (Number.isSafeInteger(step.iteration)) result.iteration = step.iteration;
  return result;
}

function finalSemantic(projection) {
  return {
    phase: projection.phase,
    verdict: projection.verdict,
    errorKind: projection.errorKind ?? null,
  };
}

/** Compare business semantics while ignoring temporal IDs, candidate hashes, timestamps, and Worker builds. */
export function compareScenarios(previous, current) {
  const refusedIssueEntry = row => row?.scenario === ISSUE_INTAKE && row.verdict === 'unsupported' &&
    row.historyStatus === 'not-started' && row.phase === 'unsupported' && row.steps?.length === 1 &&
    row.steps[0].stage === 'issue-intake' && row.steps[0].outcome === 'unsupported';
  const refusedSliceEntry = row => row?.scenario === SLICE_COLLECTION && row.verdict === 'unsupported' &&
    row.evidenceSource === 'slice-cli' && row.historyStatus === 'not-started' && row.phase === 'unsupported' &&
    row.steps?.length === 1 && row.steps[0].stage === 'slice-collection-start' && row.steps[0].outcome === 'unsupported';
  const refusedSlicePrEntry = row => Object.hasOwn(slicePrScenarios, row?.scenario) && row.verdict === 'unsupported' &&
    row.evidenceSource === 'slice-pr-cli' && row.historyStatus === 'not-started' && row.phase === 'unsupported' &&
    row.steps?.length === 1 && row.steps[0].stage === 'slice-pr-start' && row.steps[0].outcome === 'unsupported';
  const observedHistory = row => row?.historyStatus === 'available' || refusedIssueEntry(row) || refusedSliceEntry(row) || refusedSlicePrEntry(row) ||
    (row?.scenario === WRITER_CONTENTION && ['writer-cli', 'writer-ledger'].includes(row.evidenceSource));
  if (!observedHistory(previous) || !observedHistory(current)) {
    return { status: 'incomparable', firstDifference: null, reason: 'history is missing or empty' };
  }
  const observedState = projection => refusedIssueEntry(projection) || refusedSliceEntry(projection) || refusedSlicePrEntry(projection) ||
    (projection.stateStatus === 'available' && projection.phase !== 'unknown') ||
    (projection.scenario === 'merge-receipt-lost' && projection.observedRun?.status === 'RUNNING');
  if (!observedState(previous) || !observedState(current)) {
    return { status: 'incomparable', firstDifference: null, reason: 'final state is missing or unknown' };
  }
  if (previous.scenario === 'unknown' || current.scenario === 'unknown') {
    return { status: 'incomparable', firstDifference: null, reason: 'scenario is not one of the fixed local simulations' };
  }
  if (previous.scenario !== current.scenario) {
    return { status: 'incomparable', firstDifference: null, reason: 'scenario identifiers differ' };
  }
  const left = previous.steps.map(semanticStep);
  const right = current.steps.map(semanticStep);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left[index] ?? null;
    const b = right[index] ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      return {
        status: 'changed',
        firstDifference: { index, previous: a, current: b },
        reason: 'business stage, outcome, or iteration differs',
      };
    }
  }
  const priorFinal = finalSemantic(previous);
  const currentFinal = finalSemantic(current);
  if (JSON.stringify(priorFinal) !== JSON.stringify(currentFinal)) {
    return {
      status: 'changed',
      firstDifference: { index: length, previous: { stage: 'final-state', ...priorFinal }, current: { stage: 'final-state', ...currentFinal } },
      reason: 'final phase, verdict, or failure state differs',
    };
  }
  return { status: 'same', firstDifference: null };
}
