import test from 'node:test';
import assert from 'node:assert/strict';
import { projectLayerTrace } from '../packages/experiment-trace/layers.mjs';
import ExperimentRecords from '../packages/experiment-records/src/index.mjs';
import { projectScenario } from '../packages/experiment-trace/index.mjs';

const sha = char => char.repeat(40);
const payload = value => ({
  metadata: { encoding: Buffer.from('json/plain').toString('base64') },
  data: Buffer.from(JSON.stringify(value)).toString('base64'),
});
const args = (...values) => ({ payloads: values.map(payload) });

function add(events, eventId, eventType, attributes = {}) {
  const key = eventType.replace('EVENT_TYPE_', '').toLowerCase().split('_')
    .map((part, index) => index ? part[0].toUpperCase() + part.slice(1) : part).join('') + 'EventAttributes';
  events.push({ eventId: String(eventId), eventType, [key]: attributes });
}

function activity(events, { schedule, start, terminal, name, input, result, failure, identity }) {
  add(events, schedule, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', {
    activityId: String(schedule), activityType: { name }, input,
  });
  if (start) add(events, start, 'EVENT_TYPE_ACTIVITY_TASK_STARTED', {
    scheduledEventId: String(schedule), identity, attempt: 1,
  });
  if (terminal) add(events, terminal, result === undefined ? 'EVENT_TYPE_ACTIVITY_TASK_FAILED' : 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', {
    scheduledEventId: String(schedule), identity,
    ...(result === undefined ? { failure: { applicationFailureInfo: { type: failure ?? 'InitialPublicationUncertain' } } }
      : { result: payload(result) }),
  });
}

function capturedRun({ confirmedRepository = 'wug7077-boop/xieshu-v2-pilot' } = {}) {
  const workflowId = 'initial-publication-receipt-lost';
  const runId = '018cbb41-1722-4db8-b18a-80a9813a6f05';
  const candidate = sha('a');
  const repository = 'wug7077-boop/xieshu-v2-pilot';
  const branch = 'pilot/initial-publication-receipt-lost';
  const baseBranch = 'main';
  const input = { workflowId, repository, branch, baseBranch };
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', {
    originalExecutionRunId: runId, workflowId, input: payload(input),
  });
  add(events, 2, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { identity: 'worker-before-restart' });
  activity(events, { schedule: 3, start: 4, terminal: 5, name: 'publishCandidate',
    input: args(input, candidate), identity: 'worker-before-restart' });
  add(events, 6, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { identity: 'worker-after-restart' });
  activity(events, { schedule: 7, start: 8, terminal: 9, name: 'reconcileInitialPublication',
    input: args(input, candidate), result: { repository, branch, baseBranch, pr: null, head: null, status: 'pending' },
    identity: 'worker-after-restart' });
  activity(events, { schedule: 10, start: 11, terminal: 12, name: 'reconcileInitialPublication',
    input: args(input, candidate), result: { repository: confirmedRepository, branch, baseBranch, pr: 42, head: candidate, status: 'confirmed' },
    identity: 'worker-after-restart' });
  activity(events, { schedule: 13, start: 14, terminal: 15, name: 'inspectCandidate',
    input: args(input, 42, candidate), result: { status: 'passed', head: candidate },
    identity: 'worker-after-restart' });
  const observations = {
    3: [{ title: 'GitHub 创建首个 PR', decision: '创建已生效，POST 回执丢失', input: {}, output: {
      creationApplied: true, acknowledgement: 'lost', createPostCount: 1, createPushCount: 1,
      repository, branch, baseBranch, pr: 42, head: candidate,
    } }],
    7: [{ title: '只读核对初次 PR 创建回执', decision: '没有唯一匹配 PR', input: {}, output: {
      repository, branch, baseBranch, pr: null, head: null, status: 'pending', readNumber: 1,
      createPostCount: 1, createPushCount: 1, repositoryMatched: true, branchMatched: true,
      baseBranchMatched: true, workflowMarkerMatched: true,
    } }],
    10: [{ title: '只读核对初次 PR 创建回执', decision: '逐 PR 回读确认绑定', input: {}, output: {
      repository: confirmedRepository, branch, baseBranch, pr: 42, head: candidate, status: 'confirmed', readNumber: 2,
      createPostCount: 1, createPushCount: 1, repositoryMatched: confirmedRepository === repository,
      branchMatched: true, baseBranchMatched: true, workflowMarkerMatched: true,
    } }],
  };
  const recoveryObservations = [{
    kind: 'initial-publication-worker-replay', workflowId, runId,
    previousWorkerIdentity: 'worker-before-restart', workerIdentity: 'worker-after-restart',
    eventId: '6', sameRun: true, resumedPhase: 'awaiting-initial-publication-reconciliation', head: candidate,
    createPushCount: 1, createPostCount: 1,
  }];
  return { scenario: 'create-pr-receipt-lost', history: { events }, state: { phase: 'awaiting-approval' },
    environment: 'local-temporal-fixture-adapters', adapterObservations: observations, recoveryObservations };
}

test('projects initial PR creation after a lost reply, same-Run recovery, and CI in event order', () => {
  const trace = projectLayerTrace(capturedRun());
  const record = capturedRun();
  const business = projectScenario({ ...record, verdict: 'passed' });
  const row = id => trace.rows.find(item => item.eventId === String(id));
  const creation = row(5);
  assert.equal(creation.output.creationApplied, true);
  assert.equal(creation.output.acknowledgement, 'lost');
  assert.equal(creation.output.createPostCount, 1);
  assert.equal(creation.output.createPushCount, 1);

  const restart = row(6);
  assert.equal(restart.stage, 'initial-publication-worker-replay');
  assert.equal(restart.output.sameRun, true);
  assert.equal(restart.output.phase, 'awaiting-initial-publication-reconciliation');
  assert.equal(restart.output.createPostCount, 1);
  assert.equal(Object.hasOwn(restart.output, 'pr'), false);
  assert.equal(Object.hasOwn(restart.output, 'ciStatus'), false);
  assert.ok(restart.relatedEventIds.includes('12'));
  assert.ok(Number(restart.eventId) < Number(row(12).eventId));
  assert.equal(row(9).output.status, 'pending');
  assert.equal(row(12).output.status, 'confirmed');
  assert.equal(row(15).stage, 'activity-inspectCandidate-completed');
  assert.ok(business.steps.some(step => step.stage === 'initial-publication-worker-replay' && step.eventId === '6'));
});

test('does not project a confirmed PR when its repository response differs from the original binding', () => {
  const trace = projectLayerTrace(capturedRun({ confirmedRepository: 'attacker/other' }));
  const confirmed = trace.rows.find(item => item.eventId === '12');
  assert.equal(confirmed.output.status, 'pending');
  assert.equal(confirmed.output.pr, undefined);
  assert.equal(confirmed.output.head, undefined);
  assert.match(confirmed.decision, /继续等待/);
});

test('工作台在本地与归档轨迹均能依次展开待核对、已确认和对应的调度事件', async () => {
  const capture = capturedRun();
  const projection = { captureFile: 'initial.json', layerTrace: projectLayerTrace(capture) };
  for (const source of ['local', 'archive']) {
    const service = {
      read: async () => ({ source, manifest: { sides: { candidate: { scenarios: { initial: projection } } } } }),
      catalog: { capture: async () => capture },
    };
    const trace = await ExperimentRecords.prototype.layers.call(service, 'round', 'candidate', 'initial');
    const status = id => trace.display[trace.rows.findIndex(row => row.eventId === String(id))].status;
    assert.equal(status(6), '需核对');
    assert.equal(status(9), '需核对');
    assert.equal(status(12), '已收到回执');
    assert.equal(status(15), '已通过');
    const scheduled = trace.rows.findIndex(row => row.stage === 'activity-reconcileInitialPublication-scheduled');
    assert.equal(trace.display[scheduled].status, '已调度');
  }
});

test('Worker 已重启而尚无回读时，历史能显示当时的等待状态', () => {
  const capture = capturedRun();
  capture.history.events = capture.history.events.filter(e => Number(e.eventId) <= 6);
  const trace = projectLayerTrace(capture);
  const restart = trace.rows.find(row => row.eventId === '6');
  assert.equal(restart.stage, 'initial-publication-worker-replay');
  assert.equal(restart.output.phase, 'awaiting-initial-publication-reconciliation');
  assert.deepEqual(restart.relatedEventIds, ['1', '3', '5']);
  assert.equal(restart.output.pr, undefined);
});

function capturedPush() {
  const head = sha('b');
  const workflowId = 'initial-push-receipt-lost';
  const runId = '018cbb41-1722-4db8-b18a-80a9813a6f05';
  const binding = { workflowId, repository: 'owner/repo', branch: 'pilot/push', baseBranch: 'main' };
  const before = 'first-worker', after = 'second-worker';
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', {
    originalExecutionRunId: runId, workflowId, input: args(binding),
  });
  activity(events, { schedule: 2, start: 3, terminal: 4, name: 'pushInitialCandidate', input: args(binding, head),
    identity: before, failure: 'InitialPushUncertain' });
  add(events, 5, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { identity: after });
  for (const [schedule, remoteHead] of [[6, null], [9, head]]) {
    activity(events, { schedule, start: schedule + 1, terminal: schedule + 2, name: 'reconcileInitialPush',
      input: args(binding, head), identity: after,
      result: { ...binding, remoteHead, status: remoteHead ? 'confirmed' : 'pending' } });
  }
  activity(events, { schedule: 12, start: 13, terminal: 14, name: 'publishCandidate',
    input: args(binding, head, null, { head }), identity: after, result: { pr: 47, head } });
  const pre = { remoteHead: head, pushCount: 1, createPostCount: 0 };
  return { scenario: workflowId, history: { events }, environment: 'local-temporal-fixture-adapters',
    state: { phase: 'awaiting-approval' }, recoveryObservations: [
      { kind: 'initial-push-worker-replay', head, eventId: '5', failedEventId: '4', workflowId, runId,
        sameRun: true, resumedPhase: 'awaiting-initial-push-reconciliation', workerIdentity: after, previousWorkerIdentity: before, ...pre },
    ], adapterObservations: {
      2: [{ title: 'Git 首次推送候选', output: { ...binding, head, ...pre, acknowledgement: 'lost' } }],
      6: [{ title: '只读核对首次推送', output: { ...pre, remoteHead: null } }],
      9: [{ title: '只读核对首次推送', output: pre }],
      12: [{ title: 'GitHub 创建首个 PR', output: { ...pre, pr: 47, head, createPostCount: 1, creationApplied: true, acknowledgement: 'received' } }],
    } };
}

test('首次推送的独立事件区分重启时零次建 PR、只读核对后一次建 PR', async () => {
  const capture = capturedPush();
  const scenario = capture.scenario;
  const layerTrace = projectLayerTrace(capture);
  const service = {
    read: async () => ({ source: 'archive', manifest: { sides: { candidate: { scenarios: { [scenario]: { layerTrace } } } } } }),
  };
  const trace = await ExperimentRecords.prototype.layers.call(service, 'round', 'candidate', scenario);
  const row = id => trace.rows.find(item => item.eventId === String(id));
  const status = id => trace.display[trace.rows.indexOf(row(id))].status;
  assert.deepEqual([4, 5, 8, 11, 14].map(status), ['需核对', '需核对', '需核对', '已收到回执', '已发布']);
  assert.deepEqual([4, 5, 8, 11, 14].map(id => [row(id).output.pushCount, row(id).output.createPostCount]),
    [[1, 0], [1, 0], [1, 0], [1, 0], [1, 1]]);
  assert.deepEqual(row(5).relatedEventIds, ['1', '2', '4', '6', '9', '8', '11', '12', '14']);
  assert.equal(row(5).output.pr, undefined);
  assert.equal(row(5).output.phase, 'awaiting-initial-push-reconciliation');
  assert.equal(row(11).output.remoteHead, row(11).input.candidateSha);
  assert.equal(row(14).output.pr, 47);
  const business = projectScenario(capture);
  assert.equal(business.scenario, scenario);
  assert.deepEqual(business.steps.map(({ stage }) => stage), [
    'initial-push', 'initial-push-worker-replay', 'initial-push-reconciliation', 'initial-push-reconciliation', 'candidate-publish',
  ]);
  const truncated = { ...capture, history: { events: capture.history.events.slice(0, 5) } };
  assert.deepEqual(projectLayerTrace(truncated).rows.at(-1).relatedEventIds, ['1', '2', '4']);
});

test('首次推送的恢复投影拒绝另一分支或另一 Run 的证据', () => {
  const capture = capturedPush();
  capture.recoveryObservations[0].runId = '018cbb41-1722-4db8-b18a-80a9813a6f06';
  assert.equal(projectLayerTrace(capture).rows.find(row => row.eventId === '5').stage, 'workflow-task-completed');
  const read = capture.history.events.at(10).activityTaskCompletedEventAttributes;
  read.result = args({ repository: 'owner/repo', branch: 'another', baseBranch: 'main', status: 'confirmed', remoteHead: sha('b') });
  assert.notEqual(projectLayerTrace(capture).rows.find(row => row.eventId === '11').output.status, 'confirmed');
  assert.notEqual(projectScenario(capture).steps.find(row => row.eventId === '11').outcome, 'confirmed');
});
