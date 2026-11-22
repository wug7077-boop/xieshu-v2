import test from 'node:test';
import assert from 'node:assert/strict';
import { projectLayerTrace } from '../packages/experiment-trace/layers.mjs';
import { withExperimentStatus } from '../packages/experiment-records/src/experiment-presentation.mjs';
import { projectTemporalEventEvidence } from '../packages/experiment-records/src/delivery-event.mjs';
import { knownPrReadbackEvidence } from '../packages/experiment-trace/initial-publication-replay.mjs';

const sha = 'a'.repeat(40);
const binding = {
  workflowId: 'known-pr-readback-unavailable',
  repository: 'wug7077-boop/xieshu-v2-pilot',
  branch: 'pilot/known-pr-readback',
  baseBranch: 'main',
};
const payload = value => ({
  metadata: { encoding: Buffer.from('json/plain').toString('base64') },
  data: Buffer.from(JSON.stringify(value)).toString('base64'),
});
const args = (...values) => ({ payloads: values.map(payload) });

function history(readStatus = 'pending') {
  const events = [];
  const add = (id, type, attrs) => events.push({ eventId: String(id), eventType: 'EVENT_TYPE_' + type,
    [type.replace(/_([a-z])/g, (_, part) => part.toUpperCase()).toLowerCase().split('_').map((part, index) =>
      index ? part[0].toUpperCase() + part.slice(1) : part).join('') + 'EventAttributes']: attrs });
  add(1, 'WORKFLOW_EXECUTION_STARTED', { workflowId: binding.workflowId, runId: 'run-1',
    originalExecutionRunId: 'run-1', input: args(binding) });
  add(2, 'WORKFLOW_TASK_COMPLETED', { identity: 'fixture-known-pr-readback-unavailable-first' });
  add(3, 'ACTIVITY_TASK_SCHEDULED', { activityId: 'create', activityType: { name: 'publishCandidate' },
    input: args(binding, sha, null, { recordCreatedPr: true }) });
  add(4, 'ACTIVITY_TASK_STARTED', { scheduledEventId: '3', identity: 'fixture-known-pr-readback-unavailable-first', attempt: 1 });
  add(5, 'ACTIVITY_TASK_COMPLETED', { scheduledEventId: '3', identity: 'fixture-known-pr-readback-unavailable-first',
    result: args({ status: 'created', pr: 51 }) });
  add(6, 'ACTIVITY_TASK_SCHEDULED', { activityId: 'first-read', activityType: { name: 'confirmCreatedPublication' },
    input: args(binding, sha, 51) });
  add(7, 'ACTIVITY_TASK_STARTED', { scheduledEventId: '6', identity: 'fixture-known-pr-readback-unavailable-first', attempt: 1 });
  add(8, 'ACTIVITY_TASK_COMPLETED', { scheduledEventId: '6', identity: 'fixture-known-pr-readback-unavailable-first',
    result: args({ status: 'pending', repository: binding.repository, branch: binding.branch,
      baseBranch: binding.baseBranch, pr: 51 }) });
  add(9, 'WORKFLOW_TASK_COMPLETED', { identity: 'fixture-known-pr-readback-unavailable-resumed' });
  add(10, 'ACTIVITY_TASK_SCHEDULED', { activityId: 'resume-read', activityType: { name: 'confirmCreatedPublication' },
    input: args(binding, sha, 51) });
  add(11, 'ACTIVITY_TASK_STARTED', { scheduledEventId: '10', identity: 'fixture-known-pr-readback-unavailable-resumed', attempt: 1 });
  add(12, 'ACTIVITY_TASK_COMPLETED', { scheduledEventId: '10', identity: 'fixture-known-pr-readback-unavailable-resumed', result: args({
    status: readStatus, repository: binding.repository, branch: binding.branch, baseBranch: binding.baseBranch,
    pr: 51, head: readStatus === 'confirmed' ? sha : null, remoteHead: readStatus === 'confirmed' ? sha : null,
  }) });
  if (readStatus === 'confirmed') {
    add(13, 'ACTIVITY_TASK_SCHEDULED', { activityId: 'ci', activityType: { name: 'inspectCandidate' },
      input: args(binding, 51, sha) });
  }
  return { events };
}

const recoveryObservations = [{
  kind: 'known-pr-readback-worker-replay', workflowId: binding.workflowId, runId: 'run-1',
  sameRun: true, previousWorkerIdentity: 'fixture-known-pr-readback-unavailable-first', workerIdentity: 'fixture-known-pr-readback-unavailable-resumed',
  eventId: '9', pr: 51, candidateSha: sha, resumedPhase: 'awaiting-initial-publication-reconciliation',
  createPostCount: 1, createPushCount: 1, readbackStatus: 'pending', prReadNumbers: [51, 51],
}];

const adapterObservations = {
  create: [{ title: 'GitHub 创建首个 PR', input: { repository: binding.repository, branch: binding.branch,
    baseBranch: binding.baseBranch, head: sha }, output: { pr: 51, createPostCount: 1, createPushCount: 1,
    acknowledgement: 'received', creationApplied: true } }],
  'first-read': [{ title: '按编号只读核对新 PR', output: { prReadNumber: 51, createPostCount: 1 } }],
  'resume-read': [{ title: '按编号只读核对新 PR', output: { prReadNumber: 51, createPostCount: 1 } }],
};

test('shows a created PR number as pending until the exact PR and ref are confirmed', () => {
  assert.ok(knownPrReadbackEvidence(recoveryObservations[0], history().events, adapterObservations));
  const trace = projectLayerTrace({ history: history(), scenario: 'known-pr-readback-unavailable',
    recoveryObservations, adapterObservations });
  const created = trace.rows.find(row => row.eventId === '5');
  const resumed = trace.rows.find(row => row.stage === 'known-pr-readback-worker-replay');
  const readback = trace.rows.find(row => row.eventId === '12');
  assert.equal(created.output.status, 'created');
  assert.equal(created.output.pr, 51);
  assert.equal(created.output.head, undefined);
  assert.equal(resumed.output.pr, 51);
  assert.equal(resumed.output.createPostCount, 1);
  assert.ok(resumed.relatedEventIds.includes('5'));
  assert.deepEqual(readback.input, { candidateSha: sha, pr: 51, branch: binding.branch, baseBranch: binding.baseBranch,
    repositoryMatched: true });
  assert.equal(readback.output.status, 'pending');
  assert.equal(readback.output.pr, 51);
  assert.equal(readback.output.head, undefined);
  assert.equal(readback.output.prReadNumber, 51);
  assert.equal(readback.relatedEventIds.includes('5'), true);
  assert.equal(trace.rows.some(row => row.stage === 'ci-check'), false);
});

test('confirms only the saved PR number and exact candidate and links the later CI read', () => {
  const trace = projectLayerTrace({ history: history('confirmed'), scenario: 'known-pr-readback-unavailable',
    recoveryObservations: [{ ...recoveryObservations[0], readbackStatus: 'confirmed', prReadNumbers: [51, 51, 51] }],
    adapterObservations: { ...adapterObservations, 'resume-read': [{ title: '按编号只读核对新 PR',
      output: { prReadNumber: 51, createPostCount: 1 } }] } });
  const readback = trace.rows.find(row => row.eventId === '12');
  assert.equal(readback.output.status, 'confirmed');
  assert.equal(readback.output.pr, 51);
  assert.equal(readback.output.head, sha);
  assert.equal(readback.output.remoteHead, sha);
  assert.ok(readback.relatedEventIds.includes('5'));
  assert.ok(readback.relatedEventIds.includes('13'));
});

test('omits the restart row when the run or either worker identity differs', () => {
  const capture = { history: history(), scenario: 'known-pr-readback-unavailable',
    recoveryObservations, adapterObservations };
  const rowsFor = facts => projectLayerTrace({ ...capture, recoveryObservations: [facts] }).rows;
  assert.equal(rowsFor({ ...recoveryObservations[0], runId: 'another-run' })
    .some(row => row.stage === 'known-pr-readback-worker-replay'), false);
  assert.equal(rowsFor({ ...recoveryObservations[0], previousWorkerIdentity: 'another-worker' })
    .some(row => row.stage === 'known-pr-readback-worker-replay'), false);
  assert.equal(rowsFor({ ...recoveryObservations[0], workerIdentity: 'another-worker' })
    .some(row => row.stage === 'known-pr-readback-worker-replay'), false);
});

test('exposes PR creation and readback evidence in the event detail projection', async () => {
  const trace = projectLayerTrace({ history: history(), scenario: 'known-pr-readback-unavailable',
    recoveryObservations, adapterObservations });
  const detailed = withExperimentStatus(trace);
  const created = detailed.rows.find(row => row.eventId === '5');
  const confirmed = detailed.rows.find(row => row.eventId === '12');
  assert.equal(detailed.display[detailed.rows.indexOf(created)].status, '已创建待核验');
  assert.equal(detailed.display[detailed.rows.indexOf(confirmed)].status, '需核对');
  const fields = projectTemporalEventEvidence(history());
  assert.equal(fields['5'].fields.status, 'created');
  assert.equal(fields['5'].fields.pr, 51);
  assert.equal(fields['5'].fields.head, undefined);
  assert.equal(fields['12'].fields.status, 'pending');
  assert.equal(fields['12'].fields.pr, 51);
});
