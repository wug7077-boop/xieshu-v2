import test from 'node:test';
import assert from 'node:assert/strict';
import { compareScenarios, projectScenario } from '../src/lab/trace.mjs';

const sha = letter => letter.repeat(40);
const build = hash => `@temporalio/worker@1.26.0+${hash.repeat(64).slice(0, 64)}`;
const payload = value => ({ payloads: [{ metadata: { encoding: 'json/plain' }, data: Buffer.from(JSON.stringify(value)).toString('base64') }] });

function add(events, eventId, eventType, attrs = {}) {
  const key = eventType.replace('EVENT_TYPE_', '').toLowerCase().split('_').map((part, index) =>
    index === 0 ? part : part[0].toUpperCase() + part.slice(1)).join('') + 'EventAttributes';
  events.push({ eventId: String(eventId), eventType, [key]: attrs });
}

function baseHistory({ offset = 0, buildHash = 'a' } = {}) {
  const events = [];
  add(events, 1 + offset, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', { workflowType: { name: 'autoSinglePr' } });
  add(events, 2 + offset, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { workerVersion: { buildId: build(buildHash) } });
  return events;
}

function activity(events, { scheduled, start, terminal, name, result, failure, attempt = 1, terminalType = 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', input = {} }) {
  add(events, scheduled, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', {
    activityType: { name }, input: payload(input),
  });
  if (start != null) add(events, start, 'EVENT_TYPE_ACTIVITY_TASK_STARTED', { scheduledEventId: String(scheduled), attempt });
  if (terminal != null) add(events, terminal, terminalType, {
    scheduledEventId: String(scheduled), ...(result === undefined ? {} : { result: payload(result) }),
    ...(failure === undefined ? {} : { failure: payload(failure) }),
  });
}

function greenHistory({ offset = 0, buildHash = 'a', candidateSha = sha('a'), pr = 42, status = 'passed' } = {}) {
  const e = baseHistory({ offset, buildHash });
  activity(e, { scheduled: 3 + offset, start: 4 + offset, terminal: 5 + offset, name: 'readCandidate', result: { sha: candidateSha, reportId: 'PRIVATE-REPORT' } });
  activity(e, { scheduled: 6 + offset, start: 7 + offset, terminal: 8 + offset, name: 'publishCandidate', input: { sha: candidateSha }, result: { pr, head: candidateSha } });
  activity(e, { scheduled: 9 + offset, start: 10 + offset, terminal: 11 + offset, name: 'inspectCandidate', input: { pr, sha: candidateSha }, result: { status: 'pending', head: candidateSha } });
  activity(e, { scheduled: 12 + offset, start: 13 + offset, terminal: 14 + offset, name: 'inspectCandidate', input: { pr, sha: candidateSha }, result: {
    status, head: candidateSha, checkUrl: `https://github.com/acme/repo/actions/runs/${1000 + offset}`,
    summary: 'PRIVATE SUMMARY',
  } });
  return { events: e };
}

function approveAndMerge(events, offset = 0) {
  add(events, 16 + offset, 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED', {
    acceptedRequest: { input: { name: 'approve', args: payload({ decisionId: 'PRIVATE-DECISION', sha: sha('a') }) } },
  });
  activity(events, { scheduled: 18 + offset, start: 19 + offset, terminal: 20 + offset, name: 'mergeCandidate', result: { mergeSha: sha('f') } });
  add(events, 21 + offset, 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED', {
    acceptedEventId: String(16 + offset), outcome: { success: payload({ mergeSha: sha('f') }) },
  });
  add(events, 22 + offset, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', { result: payload({ phase: 'merged' }) });
}

test('projects safe steps, removes empty and pending reads, and orders approval request before merge response', () => {
  const events = baseHistory();
  activity(events, { scheduled: 3, start: 4, terminal: 5, name: 'readCandidate', result: { sha: sha('a'), reportId: 'PRIVATE-REPORT' } });
  activity(events, { scheduled: 6, start: 7, terminal: 8, name: 'readCandidate', result: { payloads: [] } });
  activity(events, { scheduled: 9, start: 10, terminal: 11, name: 'probeCandidate', terminalType: 'EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED' });
  activity(events, { scheduled: 12, start: 13, terminal: 14, name: 'publishCandidate', result: { pr: 42, head: sha('a') } });
  activity(events, { scheduled: 15, start: 16, terminal: 17, name: 'inspectCandidate', result: { status: 'pending', head: sha('a') } });
  activity(events, { scheduled: 18, start: 19, terminal: 20, name: 'inspectCandidate', result: { status: 'passed', head: sha('a') } });
  approveAndMerge(events, 2);

  const projection = projectScenario({ scenario: 'publish-green', verdict: 'passed', state: { phase: 'merged' }, history: { events }, error: 'cleanup note, not a workflow error' });
  assert.equal(projection.phase, 'merged');
  assert.equal(projection.verdict, 'passed');
  assert.equal(projection.errorKind, undefined);
  assert.equal(projection.steps.some(step => step.stage === 'candidate-read' && step.scheduledEventId === '6'), false);
  assert.equal(projection.steps.some(step => step.outcome === 'ci-pending'), false);
  const probe = projection.steps.find(step => step.stage === 'activity:probeCandidate');
  assert.equal(probe.outcome, 'pending', 'cancel request is not an activity terminal event');
  assert.equal(probe.eventId, null);
  assert.equal(projection.steps.some(step => step.stage === 'approval-request' && step.eventId === '18'), true);
  const requestIndex = projection.steps.findIndex(step => step.stage === 'approval-request');
  const mergeIndex = projection.steps.findIndex(step => step.stage === 'merge');
  const updateIndex = projection.steps.findIndex(step => step.stage === 'approval-update');
  assert.ok(requestIndex < mergeIndex && mergeIndex < updateIndex);
  assert.deepEqual(projection.steps.find(step => step.stage === 'ci-check'), {
    stage: 'ci-check', outcome: 'ci-passed', scheduledEventId: '18', eventId: '20', attempt: 1,
    sha: sha('a'), iteration: 1,
  });
  const serialized = JSON.stringify(projection);
  for (const secret of ['PRIVATE-REPORT', 'PRIVATE-DECISION', 'PRIVATE SUMMARY']) assert.equal(serialized.includes(secret), false);
});

test('collapses repeated reads for one candidate while preserving every Temporal event id', () => {
  const events = baseHistory();
  for (const [scheduled, start, terminal] of [[3, 4, 5], [6, 7, 8], [9, 10, 11]]) {
    activity(events, { scheduled, start, terminal, name: 'readCandidate', result: { sha: sha('b'), reportId: `report-${scheduled}` } });
  }
  const trace = projectScenario({ scenario: 'publish-repair', state: { phase: 'awaiting-repair-candidate' }, history: { events } });
  assert.equal(trace.steps.length, 1);
  assert.deepEqual(trace.steps[0].scheduledEventIds, ['3', '6', '9']);
  assert.deepEqual(trace.steps[0].eventIds, ['5', '8', '11']);
  assert.equal(trace.steps[0].repeatCount, 3);
});

test('compares semantics across different event ids, SHA, PR, URL, and build id', () => {
  const previous = projectScenario({ scenario: 'publish-green', verdict: 'passed', state: { phase: 'awaiting-approval' }, history: greenHistory() });
  const current = projectScenario({ scenario: 'publish-green', verdict: 'passed', state: { phase: 'awaiting-approval' }, history: greenHistory({ offset: 100, buildHash: 'b', candidateSha: sha('c'), pr: 99 }) });
  assert.deepEqual(compareScenarios(previous, current), { status: 'same', firstDifference: null });
});

test('reports the first business divergence and refuses cross-scenario comparison', () => {
  const passed = projectScenario({ scenario: 'publish-repair', verdict: 'passed', state: { phase: 'awaiting-approval' }, history: greenHistory() });
  const failed = projectScenario({ scenario: 'publish-repair', verdict: 'failed', state: { phase: 'repair-budget-exhausted' }, history: greenHistory({ status: 'failed' }) });
  const changed = compareScenarios(passed, failed);
  assert.equal(changed.status, 'changed');
  assert.deepEqual(changed.firstDifference, {
    index: 2,
    previous: { stage: 'ci-check', outcome: 'ci-passed', iteration: 1 },
    current: { stage: 'ci-check', outcome: 'ci-failed', iteration: 1 },
  });
  const otherScenario = projectScenario({ scenario: 'publish-green', verdict: 'passed', state: { phase: 'awaiting-approval' }, history: greenHistory() });
  assert.equal(compareScenarios(passed, otherScenario).status, 'incomparable');
});

test('distinguishes CI failure from activity failure and keeps unknown activity stages visible', () => {
  const events = baseHistory();
  activity(events, { scheduled: 3, start: 4, terminal: 5, name: 'inspectCandidate', result: { status: 'failed', head: sha('d') } });
  activity(events, { scheduled: 6, start: 7, terminal: 8, name: 'inspectCandidate', terminalType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED', failure: { message: 'PRIVATE ACTIVITY ERROR' } });
  activity(events, { scheduled: 9, start: 10, terminal: 11, name: 'newSafetyGate', result: { approved: true, decisionId: 'PRIVATE-DECISION', sha: sha('d') } });
  const trace = projectScenario({ scenario: 'publish-ambiguous', verdict: 'failed', state: { phase: 'reconciliation-required' }, history: { events } });
  assert.deepEqual(trace.steps.map(step => [step.stage, step.outcome]), [
    ['ci-check', 'ci-failed'], ['ci-check', 'activity-failed'], ['activity:newSafetyGate', 'activity-completed'],
  ]);
  assert.equal(trace.errorKind, 'activity-failure');
  assert.equal(JSON.stringify(trace).includes('PRIVATE ACTIVITY ERROR'), false);
  assert.equal(JSON.stringify(trace).includes('PRIVATE-DECISION'), false);
});

test('represents missing history or state as incomparable without exposing supplied error text', () => {
  const missingHistory = projectScenario({ scenario: 'publish-duplicate', verdict: 'passed', state: { phase: 'awaiting-repair-candidate' }, error: 'bounded cleanup after success' });
  const missingState = projectScenario({ scenario: 'publish-duplicate', verdict: 'passed', history: { events: baseHistory() } });
  const complete = projectScenario({ scenario: 'publish-duplicate', verdict: 'passed', state: { phase: 'awaiting-repair-candidate' }, history: { events: baseHistory() }, error: 'bounded cleanup after success' });
  assert.equal(missingHistory.phase, 'awaiting-repair-candidate');
  assert.equal(missingHistory.verdict, 'passed');
  assert.equal(missingHistory.errorKind, undefined);
  assert.equal(compareScenarios(missingHistory, complete).status, 'incomparable');
  assert.equal(compareScenarios(missingState, complete).status, 'incomparable');
  assert.equal(projectScenario({ scenario: 'publish-green', state: { phase: 'future-safe-phase' }, history: { events: baseHistory() } }).phase, 'unrecognized:future-safe-phase');
  assert.equal(JSON.stringify(missingHistory).includes('bounded cleanup'), false);
});

test('uses a terminal workflow failure over a passed cleanup verdict without publishing its payload', () => {
  const events = baseHistory();
  add(events, 3, 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED', { failure: payload({ message: 'PRIVATE WORKFLOW ERROR' }) });
  const trace = projectScenario({
    scenario: 'publish-duplicate', verdict: 'passed', state: { phase: 'reconciliation-required' },
    history: { events }, error: 'cleanup note',
  });
  assert.equal(trace.verdict, 'failed');
  assert.equal(trace.errorKind, 'workflow-failure');
  assert.equal(trace.steps.at(-1).outcome, 'workflow-failed');
  assert.equal(JSON.stringify(trace).includes('PRIVATE WORKFLOW ERROR'), false);
});

test('a verified running observation makes the failed merge task comparable without inventing a final phase', () => {
  const events = [
    { eventId: '3', eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', activityTaskScheduledEventAttributes: { activityType: { name: 'mergeCandidate' } } },
    { eventId: '5', eventType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED', activityTaskFailedEventAttributes: { scheduledEventId: '3' } },
    { eventId: '8', eventType: 'EVENT_TYPE_WORKFLOW_TASK_FAILED', workflowTaskFailedEventAttributes: {} },
  ];
  const record = { scenario: 'merge-receipt-lost', history: { events }, observedRun: { status: 'RUNNING', workflowTaskFailedEventId: '8', mergeActivityFailedEventId: '5' } };
  const trace = projectScenario(record);
  assert.equal(trace.stateStatus, 'missing');
  assert.equal(trace.phase, 'unknown');
  assert.equal(trace.observedRun.status, 'RUNNING');
  assert.deepEqual(trace.steps.at(-1), { stage: 'workflow-task-failed', outcome: 'run-still-running', eventId: '8' });
  const candidate = projectScenario({ scenario: record.scenario, history: { events: events.slice(0, 2) }, state: { phase: 'merged' } });
  assert.equal(compareScenarios(trace, candidate).status, 'changed');
  const unsupported = projectScenario({ ...record, observedRun: { ...record.observedRun, workflowTaskFailedEventId: '5' } });
  assert.equal(compareScenarios(unsupported, candidate).status, 'incomparable');
  const closed = projectScenario({ ...record, history: { events: [...events, { eventId: '9', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED' }] } });
  assert.equal(closed.observedRun, undefined);
});

test('a lost creation receipt diverges at the rediscovery step between base and candidate', () => {
  const candidateSha = sha('a');
  const events = () => {
    const list = [];
    activity(list, { scheduled: 3, start: 4, terminal: 5, name: 'readCandidate', result: { sha: candidateSha, reportId: 'PRIVATE-REPORT' } });
    activity(list, { scheduled: 6, start: 7, terminal: 8, name: 'publishCandidate', input: { sha: candidateSha },
      terminalType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED', failure: 'lost reply' });
    return list;
  };
  const base = projectScenario({ scenario: 'create-pr-receipt-lost', verdict: 'passed', state: { phase: 'reconciliation-required' }, history: { events: [...events(), completedEvent(9, 'reconciliation-required')] } });
  const recovered = [...events()];
  const twoArgs = { payloads: [payload({ workflowId: 'PRIVATE-WORKFLOW' }).payloads[0], payload(candidateSha).payloads[0]] };
  addRaw(recovered, 9, 10, 11, 'reconcileCreatePublication', twoArgs, { status: 'pending', pr: null, head: null, remoteHead: candidateSha });
  addRaw(recovered, 12, 13, 14, 'reconcileCreatePublication', twoArgs, { status: 'confirmed', pr: 42, head: candidateSha, remoteHead: candidateSha });
  activity(recovered, { scheduled: 15, start: 16, terminal: 17, name: 'inspectCandidate', input: { pr: 42, sha: candidateSha }, result: { status: 'passed', head: candidateSha } });
  approveAndMerge(recovered, 2);
  const current = projectScenario({ scenario: 'create-pr-receipt-lost', verdict: 'passed', state: { phase: 'merged' }, history: { events: recovered } });
  assert.equal(base.scenario, 'create-pr-receipt-lost');
  assert.equal(base.phase, 'reconciliation-required');
  assert.deepEqual(base.steps.map(step => step.stage + ':' + step.outcome), [
    'candidate-read:candidate-observed', 'candidate-publish:activity-failed', 'workflow:workflow-completed',
  ]);
  assert.deepEqual(current.steps.map(step => step.stage + ':' + step.outcome).slice(0, 5), [
    'candidate-read:candidate-observed', 'candidate-publish:activity-failed',
    'create-reconciliation:pending', 'create-reconciliation:confirmed', 'ci-check:ci-passed',
  ]);
  const comparison = compareScenarios(base, current);
  assert.equal(comparison.status, 'changed');
  assert.equal(comparison.firstDifference.index, 2);
  assert.deepEqual(comparison.firstDifference.current, { stage: 'create-reconciliation', outcome: 'pending', iteration: 1 });
  assert.deepEqual(comparison.firstDifference.previous, { stage: 'workflow', outcome: 'workflow-completed' });
});

function addRaw(events, scheduled, start, terminal, name, input, result) {
  add(events, scheduled, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', { activityType: { name }, input });
  add(events, start, 'EVENT_TYPE_ACTIVITY_TASK_STARTED', { scheduledEventId: String(scheduled), attempt: 1 });
  add(events, terminal, 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', { scheduledEventId: String(scheduled), result: payload(result) });
}

function completedEvent(eventId, phase) {
  return { eventId: String(eventId), eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', workflowExecutionCompletedEventAttributes: { result: payload({ phase }) } };
}
