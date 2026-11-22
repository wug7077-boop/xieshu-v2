import test from 'node:test';
import assert from 'node:assert/strict';
import { projectScenario } from '../packages/experiment-trace/index.mjs';
import { projectLayerTrace } from '../packages/experiment-trace/layers.mjs';
import { withExperimentStatus } from '../packages/experiment-records/src/experiment-presentation.mjs';

const sha = 'a'.repeat(40);
const binding = { workflowId: 'approved-ci-pending', repository: 'owner/repo' };
const approval = { repository: binding.repository, pr: 21, sha, decisionId: 'private-operator-decision' };
const args = (...values) => ({ payloads: values.map(value => ({
  metadata: { encoding: Buffer.from('json/plain').toString('base64') },
  data: Buffer.from(JSON.stringify(value)).toString('base64'),
})) });

function capture() {
  const events = [];
  const observations = {};
  const add = (id, eventType, fields) => {
    const key = eventType.toLowerCase().replace(/_(.)/g, (_, char) => char.toUpperCase()) + 'EventAttributes';
    events.push({ eventId: String(id), eventType: 'EVENT_TYPE_' + eventType, [key]: fields });
  };
  const read = (id, worker) => {
    const activityId = 'check-' + id;
    add(id, 'ACTIVITY_TASK_SCHEDULED', {activityId, activityType: {name: 'inspectCandidate'}, input: args(binding, 21, sha)});
    add(id + 1, 'ACTIVITY_TASK_COMPLETED', {scheduledEventId: String(id), identity: worker, result: args({status: 'pending', head: sha})});
    observations[activityId] = [{title: '核对获批候选的 CI', input: {...approval, candidateSha: sha},
      output: {head: sha, status: 'pending', mergeWriteCount: 0}}];
  };
  add(1, 'WORKFLOW_EXECUTION_STARTED', { workflowId: binding.workflowId, originalExecutionRunId: 'run-A', input: args(binding) });
  add(2, 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED', {acceptedRequest: {input: {name: 'approve', args: args(approval)}}});
  read(3, 'worker-A');
  add(5, 'WORKFLOW_TASK_COMPLETED', {identity: 'worker-B'});
  read(6, 'worker-B');
  return {
    scenario: binding.workflowId, history: {events}, adapterObservations: observations,
    recoveryObservations: [{kind: 'approved-ci-worker-replay', eventId: '5', ...binding, runId: 'run-A', sameRun: true,
      workerIdentity: 'worker-B', previousWorkerIdentity: 'worker-A', phase: 'rechecking-for-merge', pr: 21,
      candidateSha: sha, decisionId: approval.decisionId, mergeWriteCount: 0}],
  };
}

test('获批 CI 等待的业务步骤可定位到两端 pending、原批准和同 Run 重启', () => {
  const record = capture();
  const projection = projectScenario(record);
  assert.equal(projection.scenario, 'approved-ci-pending');
  assert.deepEqual(projection.steps.map(({stage, outcome, eventId}) => [stage, outcome, eventId]), [
    ['approval-request', 'accepted', '2'], ['ci-check', 'ci-pending', '4'],
    ['approved-ci-worker-replay', 'resumed-same-run', '5'], ['ci-check', 'ci-pending', '7'],
  ]);
  const {rows, display} = withExperimentStatus(projectLayerTrace(record));
  const replay = rows.find(row => row.eventId === '5');
  assert.equal(replay.stage, 'approved-ci-worker-replay');
  assert.deepEqual(replay.relatedEventIds, ['1', '2', '4', '7']);
  assert.equal(replay.output.mergeWriteCount, 0);
  assert.equal(replay.evidence, 'scenario');
  assert.equal(display[rows.indexOf(replay)].status, '等待中');
  const pending = rows.find(row => row.eventId === '4');
  assert.equal(pending.input.approvalSha, sha);
  assert.equal(pending.input.pr, 21);
  assert.equal(pending.output.mergeWriteCount, 0);
  assert.equal(pending.evidence, 'adapter');
  assert.ok(!JSON.stringify(rows).includes(approval.decisionId));
});

test('缺少独立传输观测或原批准不匹配时不生成零写入和重启证明', () => {
  for (const change of [
    record => { record.adapterObservations = {}; },
    record => { record.adapterObservations['check-3'][0].input.decisionId = 'different'; },
    record => { record.adapterObservations['check-3'][0].output.head = 'b'.repeat(40); },
  ]) {
    const record = capture();
    change(record);
    const rows = projectLayerTrace(record).rows;
    assert.equal(rows.some(row => row.stage === 'approved-ci-worker-replay'), false);
    assert.equal(rows.find(row => row.eventId === '4').output.mergeWriteCount, undefined);
  }
  const record = capture();
  record.recoveryObservations[0].runId = 'another-run';
  assert.equal(projectScenario(record).steps.some(row => row.stage === 'approved-ci-worker-replay'), false);
});
