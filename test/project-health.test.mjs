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

test('inspection and doctor archive completed ordinary V2 deliveryCoreV2 runs idempotently while keeping running runs and independent writers', async t => {
  const runs = new Map();
  t.mock.method(Connection, 'connect', async () => ({close: async () => {}}));
  t.mock.method(WorkflowClient.prototype, 'getHandle', (id, runId) => {
    const run = runs.get(id);
    return {
      describe: async () => {
        if (!run) throw new Error('missing');
        if (runId && run.strictRunLookup && runId !== run.runId) {
          const {WorkflowNotFoundError} = await import('@temporalio/client');
          throw new WorkflowNotFoundError('not found', id, runId);
        }
        return {runId: run.runId, type: run.describeType ?? run.type, taskQueue: run.taskQueue, status: {name: run.status}};
      },
      async fetchHistory() {
        assert.equal(runId, run.runId);
        if (run.historyError) throw new Error(run.historyError);
        return {events: [{workflowExecutionStartedEventAttributes: {
          workflowType: {name: run.type},
          originalExecutionRunId: run.originalRunId ?? run.runId,
          taskQueue: run.taskQueue ? {name: run.taskQueue} : undefined,
          input: {payloads: [{data: Buffer.from(run.rawInput ?? JSON.stringify(run.input))}]},
        }}]};
      },
    };
  });

  const makeV2 = (id, {issue = 81, status = 'RUNNING', runId = id + '-run', op = {}, remote = {}, runOverrides = {}} = {}) => {
    const workflowId = id + '-intake';
    const taskQueue = 'xieshu-v2-' + workflowId;
    const run = {
      runId, type: 'deliveryCoreV2', status, taskQueue,
      input: {repository, profileDigest, workflowId: id, issue, engineVersion: 'v2', ...remote},
      ...runOverrides,
    };
    runs.set(workflowId, run);
    const operation = {
      id: workflowId, workflowId, repository, profileDigest, type: 'issueTaskIntake',
      engineVersion: 'v2', runId, address: 'test-temporal:7233', state: 'reserved',
      intakeRequest: {repository, profileDigest, workflowId: id, issue, engineVersion: 'v2'},
      ...op,
    };
    return {run, operation};
  };

  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  store.put({profile: {repository, baseBranch: 'main'}, repositoryId: 17, onboardPlan: 'onboard', state: 'paused'});
  const {run: childRun, operation: childOp} = makeV2('issue-81-child', {status: 'RUNNING'});
  store.putOperation(repository, childOp);

  let writers = [{id: 'writer-1', type: 'writer', state: 'held', workflowId: 'issue-81-child', workspaceIdentity: 'wt:1'}];
  const service = projectLifecycle(store, {readWriters: async () => writers, health: async () => ({checks: []})});

  // Running deliveryCoreV2 stays reserved and in outstanding.
  const whileRunning = await service.doctor(repository);
  assert.deepEqual(whileRunning.outstanding.map(row => row.id), [childOp.id, 'writer-1']);
  assert.equal(store.operation(repository, childOp.id).state, 'reserved');
  await assert.rejects(service.planOffboard(repository), /仍有在途任务/);

  // Completed deliveryCoreV2 settles to done, independent writer still blocks offboard.
  childRun.status = 'COMPLETED';
  const afterMerge = await service.doctor(repository);
  assert.deepEqual(afterMerge.outstanding.map(row => row.id), ['writer-1']);
  assert.equal(store.operation(repository, childOp.id).state, 'done');
  assert.equal(store.operation(repository, childOp.id).runId, childRun.runId);
  await assert.rejects(service.planOffboard(repository), /仍有在途任务/);

  // Repeated doctor stays idempotent and offboard proceeds once writer is released.
  writers = [];
  const repeated = await service.doctor(repository);
  assert.deepEqual(repeated.outstanding, []);
  assert.equal(store.operation(repository, childOp.id).state, 'done');
  assert.equal((await service.planOffboard(repository)).kind, 'offboard');

  // Negative cases: wrong Run, repo, digest, task, mode, discarded, unknown status, malformed payload, or query failure.
  const badCases = [
    makeV2('wrong-run', {status: 'COMPLETED', op: {runId: 'other-run'}}),
    makeV2('missing-bound-run', {status: 'COMPLETED', op: {runId: 'other-run'}, runOverrides: {strictRunLookup: true}}),
    makeV2('wrong-original-run', {status: 'COMPLETED', runOverrides: {originalRunId: 'different-origin'}}),
    makeV2('wrong-repo', {status: 'COMPLETED', remote: {repository: 'other/repo'}}),
    makeV2('wrong-digest', {status: 'COMPLETED', remote: {profileDigest: 'e'.repeat(64)}}),
    makeV2('missing-digest', {status: 'COMPLETED', op: {profileDigest: undefined}, remote: {profileDigest: undefined}}),
    makeV2('wrong-workflow', {status: 'COMPLETED', remote: {workflowId: 'other-task'}}),
    makeV2('wrong-issue', {status: 'COMPLETED', remote: {issue: 99}}),
    makeV2('wrong-queue', {status: 'COMPLETED', runOverrides: {taskQueue: 'xieshu-v2-other'}}),
    makeV2('wrong-v1-remote', {status: 'COMPLETED', runOverrides: {type: 'issueTaskIntake'}}),
    makeV2('wrong-non-v2-op', {status: 'COMPLETED', op: {engineVersion: undefined}}),
    makeV2('wrong-v2-coord', {status: 'COMPLETED', op: {intakeRequest: {engineVersion: 'v2', coordinationOnly: true}}}),
    makeV2('wrong-v2-accept', {status: 'COMPLETED', remote: {acceptance: 'read-only'}}),
    makeV2('discarded-v2', {status: 'COMPLETED', op: {discarded: true}}),
    makeV2('unknown-status', {status: 'UNSPECIFIED'}),
    makeV2('bad-payload', {status: 'COMPLETED', runOverrides: {rawInput: '{not-json'}}),
    makeV2('history-failure', {status: 'COMPLETED', runOverrides: {historyError: 'temporal unavailable'}}),
  ];
  for (const {operation} of badCases) {
    assert.deepEqual(await inspectOperations([operation]), [], operation.id);
  }
});

test('accessCheck allows GitHub merge_queue branch rules while still blocking required_linear_history', async () => {
  const baseSha = 'a'.repeat(40);
  const workflowBlob = 'b'.repeat(40);
  const workflowText = 'name: ci\non: [pull_request]\njobs:\n  checks:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
  const profile = {
    repository: 'example/merge-queue-repo',
    baseBranch: 'main',
    workflow: 'ci.yml',
    job: 'checks',
    allowedPaths: ['src'],
  };
  const registered = {
    profile,
    state: 'active',
    repositoryId: 42,
    workflowBlob,
  };
  let rules = [{type: 'merge_queue'}];
  let protection = {required_status_checks: {contexts: ['checks']}};
  const request = async (_repo, endpoint) => {
    if (endpoint === '') {
      return {id: 42, full_name: profile.repository, archived: false, disabled: false,
        allow_merge_commit: true, permissions: {push: true}};
    }
    if (endpoint === 'git/ref/heads/main') return {object: {sha: baseSha}};
    if (endpoint === 'contents/.github/workflows/ci.yml?ref=' + baseSha) {
      return {sha: workflowBlob, content: Buffer.from(workflowText).toString('base64'), encoding: 'base64'};
    }
    if (endpoint === 'actions/workflows/ci.yml') {
      return {state: 'active', path: '.github/workflows/ci.yml'};
    }
    if (endpoint === 'issues?state=open&per_page=1' || endpoint === 'pulls?state=open&per_page=1') return [];
    if (endpoint === 'actions/runs?per_page=1' || endpoint.startsWith('actions/workflows/ci.yml/runs')) return {workflow_runs: []};
    if (endpoint === 'branches/main') return {name: 'main', protected: true};
    if (endpoint === 'rules/branches/main') return rules;
    if (endpoint === 'branches/main/protection') return protection;
    throw new Error('unexpected endpoint: ' + endpoint);
  };
  const inspect = () => projectHealth(registered, {
    request,
    address: 'fixture:7233',
    findOrca: async () => ({id: 'repo-1', path: '/tmp/repo'}),
    inspectTemporal: async () => ({name: 'Temporal', status: 'pass', detail: 'ok'}),
    inspectSender: async () => ({name: '4330 唤醒发件身份', status: 'pass', detail: 'ready'}),
  });

  // merge_queue alone MUST pass and record mergeQueue: true in evidence
  const withQueue = await inspect();
  const accessQueue = withQueue.checks.find(check => check.name === 'GitHub 访问');
  assert.equal(accessQueue.status, 'pass');
  assert.deepEqual(accessQueue.evidence.rules, ['merge_queue']);
  assert.equal(accessQueue.evidence.mergeQueue, true);

  // required_linear_history (even alongside merge_queue) MUST remain blocked
  rules = [{type: 'merge_queue'}, {type: 'required_linear_history'}];
  const withLinear = await inspect();
  const accessLinear = withLinear.checks.find(check => check.name === 'GitHub 访问');
  assert.equal(accessLinear.status, 'blocked');
  assert.match(accessLinear.detail, /线性历史/);
  assert.doesNotMatch(accessLinear.detail, /合并队列/);

  // Branch protection required_linear_history.enabled also stays blocked
  rules = [{type: 'merge_queue'}];
  protection = {required_linear_history: {enabled: true}};
  const withProtectionLinear = await inspect();
  assert.equal(withProtectionLinear.checks.find(check => check.name === 'GitHub 访问').status, 'blocked');
});
