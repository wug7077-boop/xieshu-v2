import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Connection, WorkflowClient } from '@temporalio/client';
import { inspectOperations, projectHealth } from '../src/control/project-health.mjs';
import { projectLifecycle } from '../src/control/project-lifecycle.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'example/project-health';
const profileDigest = 'd'.repeat(64);
const acceptance = {acceptance: 'read-only'};
const coordination = {coordinationOnly: true};

test('doctor 按显式参数、环境和当前项目选择 Temporal 地址，未配置时不连接', async t => {
  const store = openProjectStore(':memory:');
  const previous = process.env.TEMPORAL_ADDRESS;
  t.after(() => {
    store.close();
    if (previous === undefined) delete process.env.TEMPORAL_ADDRESS;
    else process.env.TEMPORAL_ADDRESS = previous;
  });
  delete process.env.TEMPORAL_ADDRESS;
  const saved = '127.0.0.1:17349';
  const other = 'example/no-address';
  const project = {profile: {repository, baseBranch: 'main'}, state: 'active', repositoryId: 17};
  store.put({...project, temporalAddress: saved});
  store.put({...project, profile: {...project.profile, repository: other}, repositoryId: 18});
  const addresses = [];
  t.mock.method(Connection, 'connect', async ({address}) => {
    addresses.push(address);
    return {workflowService: {describeNamespace: async () => ({})}, close: async () => {}};
  });
  function doctor(repo, address) {
    return projectLifecycle(store, {
      readWriters: async () => [],
      request: async () => { throw new Error('offline'); },
      health: (row, options) => projectHealth(row, {...options, address,
        findOrca: async () => ({}), inspectSender: async () => ({status: 'unknown'})}),
    }).doctor(repo);
  }
  await doctor(repository);
  assert.deepEqual(addresses, [saved]);
  const missing = await doctor(other);
  assert.equal(missing.project.health.checks.find(check => check.name === 'Temporal').status, 'unknown');
  assert.deepEqual(addresses, [saved]);
  process.env.TEMPORAL_ADDRESS = '';
  await doctor(repository);
  process.env.TEMPORAL_ADDRESS = 'environment:7233';
  await doctor(repository);
  await doctor(repository, 'explicit:7233');
  assert.deepEqual(addresses, [saved, saved, 'environment:7233', 'explicit:7233']);
  assert.equal(store.get(repository).temporalAddress, saved);
  assert.equal(store.get(other).temporalAddress, undefined);
});

function fixture(t) {
  const runs = new Map();
  t.mock.method(Connection, 'connect', async () => ({close: async () => {}}));
  t.mock.method(WorkflowClient.prototype, 'getHandle', (id, runId) => {
    const run = runs.get(id);
    return {
      describe: async () => ({runId: run.runId, status: {name: run.status}}),
      async fetchHistory() {
        assert.equal(runId, run.runId);
        return {events: [{workflowExecutionStartedEventAttributes: {
          workflowType: {name: run.type},
          input: {payloads: [{data: Buffer.from(JSON.stringify(run.input))}]},
        }}]};
      },
    };
  });
  return (id, {type, local, remote = local, status = 'COMPLETED', flat = false}) => {
    const workflowId = id + '-intake';
    const run = {runId: id + '-run', type, status, input: {repository, profileDigest, workflowId: id, ...remote}};
    runs.set(workflowId, run);
    const operation = {id: workflowId, workflowId, repository, profileDigest, type: 'issueTaskIntake',
      address: 'test-temporal:7233', state: 'reserved', ...(flat ? local : {intakeRequest: local})};
    return {run, operation};
  };
}

test('inspection reads running and completed non-delivery Runs while retaining the registration type', async t => {
  const prepare = fixture(t);
  for (const [type, local] of [['readOnlyAcceptance', acceptance], ['issueCoordination', coordination]]) {
    const {run, operation} = prepare(type, {type, local, status: 'RUNNING'});
    assert.deepEqual(await inspectOperations([operation]), [{...operation, runId: run.runId}]);
    run.status = 'COMPLETED';
    assert.deepEqual(await inspectOperations([operation]), [{...operation, runId: run.runId, state: 'done'}]);
  }
  const {run, operation} = prepare('flat-acceptance', {type: 'readOnlyAcceptance', local: acceptance, flat: true});
  assert.deepEqual(await inspectOperations([operation]), [{...operation, runId: run.runId, state: 'done'}]);
});

test('inspection requires matching non-delivery modes in the reservation and history', async t => {
  const prepare = fixture(t);
  const cases = [
    ['readOnlyAcceptance', {}, acceptance],
    ['issueCoordination', {}, coordination],
    ['readOnlyAcceptance', coordination, acceptance],
    ['issueCoordination', acceptance, coordination],
    ['readOnlyAcceptance', acceptance, {}],
    ['issueCoordination', coordination, {}],
    ['readOnlyAcceptance', acceptance, {...acceptance, ...coordination}],
    ['issueCoordination', coordination, {...acceptance, ...coordination}],
  ];
  const operations = cases.map(([type, local, remote], index) => prepare('mismatch-' + index, {type, local, remote}).operation);
  assert.deepEqual(await inspectOperations(operations), []);
});

test('inspection keeps historical issueTaskIntake registrations readable', async t => {
  const prepare = fixture(t);
  for (const [index, local] of [undefined, acceptance, coordination].entries()) {
    const {run, operation} = prepare('legacy-' + index, {type: 'issueTaskIntake', local});
    assert.deepEqual(await inspectOperations([operation]), [{...operation, runId: run.runId, state: 'done'}]);
  }
});

test('doctor settles a completed parent so offboard can proceed while a mismatched Run remains outstanding', async t => {
  const prepare = fixture(t);
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  store.put({profile: {repository, baseBranch: 'main'}, repositoryId: 17, onboardPlan: 'onboard', state: 'paused'});
  const {run, operation} = prepare('parent', {type: 'issueCoordination', local: coordination, status: 'RUNNING'});
  store.putOperation(repository, operation);
  const service = projectLifecycle(store, {readWriters: async () => [], health: async () => ({checks: []})});
  assert.equal((await service.doctor(repository)).outstanding[0].id, operation.id);
  await assert.rejects(service.planOffboard(repository), /仍有在途任务/);

  run.status = 'COMPLETED';
  assert.deepEqual((await service.doctor(repository)).outstanding, []);
  assert.equal(store.operation(repository, operation.id).state, 'done');
  assert.equal(store.operation(repository, operation.id).runId, run.runId);
  assert.equal((await service.planOffboard(repository)).kind, 'offboard');

  const mismatch = prepare('wrong-mode', {type: 'readOnlyAcceptance', local: {}, remote: acceptance}).operation;
  store.putOperation(repository, mismatch);
  assert.equal((await service.doctor(repository)).outstanding[0].id, mismatch.id);
  assert.equal(store.operation(repository, mismatch.id).state, 'reserved');
  await assert.rejects(service.planOffboard(repository), /仍有在途任务/);
});
