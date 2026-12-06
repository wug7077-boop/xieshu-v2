import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WorkflowNotFoundError } from '@temporalio/client';
import { registerIssueTask } from '../src/control/run-issue-task.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { admitProjectTask, reserveIssueIntake } from '../src/control/project-admission.mjs';
import { previewIssue, readIssueForIntake } from '../src/control/issue-admission.mjs';
import { approveIssue } from '../src/control/issue-approval.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'revision-intake-'));
  const filename = path.join(root, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(async () => { store.close(); await rm(root, {recursive: true, force: true}); });
  const profile = {repository: 'org/pilot', baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['a']};
  const {repository} = profile;
  store.put({profile, repositoryId: 3, workflowBlob: 'ci-blob', issuePolicy: 'off', onboardPlan: 'onboard', state: 'active'});
  const binding = {workflowId: issueTaskId(repository, 3), issue: 3, repository, baseBranch: 'main',
    profileDigest: projectDigest(profile), controllerHost: 'host', stateRoot: root};
  const observed = {title: '验证', body: '## 目标\n可恢复\n## 范围\n试点仓\n## 验收条件\nAC1: 失败'};
  const request = async () => ({...observed, number: 3, state: 'open', html_url: 'https://github.com/org/pilot/issues/3'});
  const health = async () => ({checks: []});
  const readIssue = (project, issue, options) => readIssueForIntake(project, issue, {...options, request});
  const reserve = options => reserveIssueIntake(profile, binding, {filename, health, readIssue, ...options});
  const enable = enabled => setFlowPluginEnabled('issue-revision-admission', enabled, {filename, repository});
  const approve = async id => {
    const {card} = await previewIssue(repository, 3, {request});
    await approveIssue(repository, 3, card.revision, id, {filename, request});
    return card;
  };
  return {filename, store, profile, binding, observed, health, readIssue, reserve, enable, approve};
}

test('reservation rechecks plugin changes in either direction and uses the last committed approval', async t => {
  const {store, profile, reserve, enable, approve, observed} = await setup(t);
  for (const enabled of [true, false]) {
    await assert.rejects(reserve({health: async () => {
      await enable(enabled);
      return {checks: []};
    }}), /定稿核对设置已变化/);
    assert.deepEqual(store.operations(profile.repository), []);
  }
  await enable(true);
  const oldCard = await approve('old');
  let currentCard;
  const racing = reserve({health: async () => {
    observed.body = observed.body.replace('失败', '告警');
    currentCard = await approve('new');
    return {checks: []};
  }});
  await assert.rejects(racing, err => [oldCard.revision, currentCard.revision, 'AC1', '失败', '告警'].every(s => err.message.includes(s)));
  assert.deepEqual(store.operations(profile.repository), []);
  const reserved = await reserve();
  assert.deepEqual(reserved.request.issueCard, currentCard);
});

test('lost start response reuses the reserved input despite a new approval or toggle, before any Issue read', async t => {
  const {store, profile, binding, observed, enable, approve, filename, health, readIssue} = await setup(t);
  const starts = [];
  const client = {workflow: {
    getHandle: () => ({describe: async () => { throw new WorkflowNotFoundError('missing', binding.workflowId); }}),
    start: async (type, options) => {
      assert.equal(type, 'deliveryCoreV2');
      starts.push(options.args[0]);
      throw new Error('start receipt unavailable');
    },
  }};
  const starter = {sessionId: '11111111-1111-4111-8111-111111111111', workspaceIdentity: 'original-workspace'};
  const register = (reader, resolveContinuationStarter, engineVersion = '') => registerIssueTask(client, binding, profile,
    {filename, health, readIssue: reader, resolveContinuationStarter, engineVersion});
  await enable(true);
  const card = await approve('first');
  await assert.rejects(register(readIssue, async () => starter), /start receipt unavailable/);
  assert.equal(starts[0].engineVersion, 'v2');
  assert.deepEqual(starts[0].issueCard, card);
  assert.deepEqual(starts[0].startupContinuation, {starter});
  assert.deepEqual(store.operation(profile.repository, binding.workflowId + '-intake').intakeRequest, starts[0]);
  observed.title = 'revised';
  await approve('later');
  await enable(false);
  const noRead = () => assert.fail('a reserved operation must not read the Issue again');
  await assert.rejects(register(noRead, () => assert.fail('reuse the originally reserved starter'), 'v1'), /start receipt unavailable/);
  assert.deepEqual(starts, [starts[0], starts[0]]);
  await assert.rejects(registerIssueTask(client, {...binding, controllerHost: 'other'}, profile,
    {filename, readIssue: noRead, engineVersion: 'v1'}), /预留的原项目配置/);
  assert.equal(store.operations(profile.repository).length, 1);
});

for (const [workflowType, mode, otherType] of [
  ['readOnlyAcceptance', {acceptance: 'read-only'}, 'issueCoordination'],
  ['issueCoordination', {coordinationOnly: true}, 'readOnlyAcceptance'],
]) {
  test(`resumes ${workflowType} and its matching legacy Run, rejecting a different mode`, async t => {
    const {binding, profile, filename, health, readIssue} = await setup(t);
    const bound = {...binding, ...mode};
    const {request} = await reserveIssueIntake(profile, bound, {filename, health, readIssue});
    const id = binding.workflowId + '-intake';
    const runId = '11111111-1111-4111-8111-111111111111';
    let type = workflowType;
    const client = {workflow: {
      getHandle: () => ({
        describe: async () => ({runId}),
        fetchHistory: async () => ({events: [{workflowExecutionStartedEventAttributes: {
          workflowType: {name: type}, originalExecutionRunId: runId, taskQueue: {name: 'xieshu-v2-' + id},
          input: {payloads: [{data: Buffer.from(JSON.stringify(request))}]},
        }}]}),
      }),
      start: () => assert.fail('continuation must use the original Run'),
    }};
    const resume = options => registerIssueTask(client, options, profile, {filename, engineVersion: 'v2',
      readIssue: () => assert.fail('continuation must keep the original input')});
    const current = await resume(bound);
    assert.equal(current.workflowType, workflowType);
    assert.equal(current.runId, runId);
    type = 'issueTaskIntake';
    const legacy = await resume(bound);
    assert.equal(legacy.workflowType, type);
    assert.equal(legacy.runId, runId);
    await assert.rejects(resume(binding), /工单已登记/);
    type = otherType;
    await assert.rejects(resume(bound), /工单已登记/);
  });
}

for (const winningEngine of ['', 'v1']) {
  const winningType = winningEngine === 'v1' ? 'issueTaskIntake' : 'deliveryCoreV2';
  test(`concurrent default and rollback starts both use the ${winningType} reservation`, async t => {
    const {store, profile, binding, filename, health, readIssue, observed} = await setup(t);
    const starts = [];
    const client = {workflow: {
      getHandle: () => ({describe: async () => { throw new WorkflowNotFoundError('missing', binding.workflowId); }}),
      start: async (type, {args}) => {
        starts.push({type, request: args[0]});
        throw new Error('start receipt unavailable');
      },
    }};
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    const losingEngine = winningEngine === 'v1' ? '' : 'v1';
    const loser = assert.rejects(registerIssueTask(client, binding, profile, {filename, readIssue,
      engineVersion: losingEngine, health: async () => {
        waiting.resolve();
        return release.promise;
      },
    }), /start receipt unavailable/);
    let winner;
    try {
      await waiting.promise;
      observed.title = 'winning Issue snapshot';
      await assert.rejects(registerIssueTask(client, binding, profile, {filename, readIssue, health,
        engineVersion: winningEngine}), /start receipt unavailable/);
      winner = store.operation(profile.repository, binding.workflowId + '-intake');
    } finally {
      release.resolve({checks: []});
    }
    await loser;
    assert.equal(winner.intakeRequest.issueTitle, observed.title);
    assert.deepEqual(starts, Array(2).fill({type: winningType, request: winner.intakeRequest}));
    assert.deepEqual(store.operations(profile.repository), [winner]);
  });
}

test('a competing parent coordination reservation cannot start through an ordinary caller', async t => {
  const {store, profile, binding, filename, health, readIssue} = await setup(t);
  const client = {workflow: {
    getHandle: () => ({describe: async () => { throw new WorkflowNotFoundError('missing', binding.workflowId); }}),
    start: () => assert.fail('ordinary caller must reject before starting the parent Workflow'),
  }};
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ordinary = assert.rejects(registerIssueTask(client, binding, profile, {filename, readIssue,
    engineVersion: '', health: async () => {
      waiting.resolve();
      return release.promise;
    },
  }), /工单预留的启动模式与本次不同/);
  try {
    await waiting.promise;
    await reserveIssueIntake(profile, {...binding, coordinationOnly: true}, {filename, health, readIssue});
  } finally {
    release.resolve({checks: []});
  }
  await ordinary;
  const [winner] = store.operations(profile.repository);
  assert.equal(winner.intakeRequest.coordinationOnly, true);
});

test('standalone intake falls back to v1 unless v2 was explicitly requested', async t => {
  const {filename, profile, binding, readIssue} = await setup(t);
  const missing = path.join(path.dirname(filename), 'missing.sqlite');
  const starts = [];
  const client = {workflow: {
    getHandle: () => ({describe: async () => { throw new WorkflowNotFoundError('missing', binding.workflowId); }}),
    start: async type => { starts.push(type); throw new Error('start attempted'); },
  }};
  await assert.rejects(registerIssueTask(client, binding, profile, {filename: missing, engineVersion: 'v2',
    readIssue: () => assert.fail('explicit v2 must require registration before reading the Issue')}),
  /v2 交付需要已接入项目和本地登记库/);
  assert.deepEqual(starts, []);
  await assert.rejects(registerIssueTask(client, binding, profile,
    {filename: missing, engineVersion: '', readIssue}), /start attempted/);
  assert.deepEqual(starts, ['issueTaskIntake']);
  await assert.rejects(access(missing), {code: 'ENOENT'});
});

test('pilot admission is independent of general policy and applies only to the managed single-tree pilot', async t => {
  const {store, profile, filename, health, reserve, enable} = await setup(t);
  await enable(true);
  await assert.rejects(reserve(), /批准|定稿/);
  assert.deepEqual(store.operations(profile.repository), []);
  const other = {...profile, repository: 'org/other'};
  store.put({profile: other, onboardPlan: 'onboard-other', state: 'active', issuePolicy: 'off'});
  const operation = {id: 'slices', workflowId: 'slices', type: 'parallelSliceCollection'};
  assert.ok(await admitProjectTask(profile, operation, {filename, health, issueMode: 'off'}));
  store.put({...store.get(profile.repository), issuePolicy: 'required'});
  await assert.rejects(admitProjectTask(profile, operation, {filename, health, issueMode: 'off'}), /准入设置已变化/);
  const binding = {workflowId: issueTaskId(other.repository, 3), issue: 3, repository: other.repository};
  const readIssue = (p, i, options) => readIssueForIntake(p, i, {...options, request: async () => ({
    number: i, state: 'open', html_url: 'https://github.com/org/other/issues/3', title: 'Issue', body: '## 目标\ng\n## 范围\ns\n## 验收条件\na',
  })});
  assert.ok((await reserveIssueIntake(other, binding, {filename, health, readIssue})).request.issueCard);
});

test('a legacy reservation without a Run or input remains pending in the pilot', async t => {
  const {filename, store, profile, binding, observed, enable, approve, health, readIssue} = await setup(t);
  const id = binding.workflowId + '-intake';
  const operation = {id, workflowId: id, type: 'issueTaskIntake'};
  const managed = await admitProjectTask(profile, operation, {filename, health});
  const original = store.operation(profile.repository, id);
  assert.equal(original.intakeRequest, undefined);
  const {card: originalCard} = await readIssue(profile, binding.issue, {mode: 'required'});
  observed.body = observed.body.replace('失败', '告警');
  const historicRequest = {...binding, issueTitle: originalCard.title, issueCard: originalCard,
    pathPolicyDigest: managed.pathPolicy.digest, pathMode: managed.pathPolicy.mode};
  let history;
  const starts = [];
  const client = {workflow: {
    getHandle: () => ({
      describe: async () => {
        if (!history) throw new WorkflowNotFoundError('missing', id);
        return {runId: 'original'};
      },
      fetchHistory: async () => history,
    }),
    start: async (type, {args}) => {
      assert.equal(type, 'issueTaskIntake');
      starts.push(...args);
      throw new Error('start attempted');
    },
  }};
  const register = (reader, engineVersion = '') => registerIssueTask(client, binding, profile,
    {filename, readIssue: reader, health, engineVersion});
  const noRead = () => assert.fail('cannot reconstruct a pilot reservation by rereading the Issue');
  await enable(true);
  await assert.rejects(register(noRead), /旧预留待核对/);
  await approve('later');
  await assert.rejects(register(noRead), /旧预留待核对/);
  await enable(false);
  await assert.rejects(register(async (...args) => {
    await enable(true);
    return readIssue(...args);
  }), /旧预留待核对/);
  assert.deepEqual(starts, []);
  assert.deepEqual(store.operation(profile.repository, id), original);

  history = {events: [{workflowExecutionStartedEventAttributes: {
    workflowType: {name: 'issueTaskIntake'}, taskQueue: {name: 'xieshu-v2-' + id}, originalExecutionRunId: 'original',
    input: {payloads: [{data: Buffer.from(JSON.stringify(historicRequest))}]},
  }}]};
  const resumed = await register(noRead);
  assert.equal(resumed.runId, 'original');
  assert.deepEqual(resumed.request, historicRequest);
  assert.deepEqual(starts, []);
  assert.deepEqual(store.operation(profile.repository, id), original);

  history = undefined;
  await enable(false);
  await assert.rejects(register(readIssue, 'v2'), /start attempted/);
  assert.equal(starts[0].issueCard.acceptanceItems.AC1, '告警');
  assert.deepEqual(store.operation(profile.repository, id).intakeRequest, starts[0]);
});

test('failure to verify the Issue identity yields no invented current revision or new reservation', async t => {
  const {approve, enable, reserve, profile, store} = await setup(t);
  await approve('ready');
  await enable(true);
  const readIssue = (project, number, options) => readIssueForIntake(project, number, {...options, request: async () =>
    ({number, title: 'untrusted', body: '', state: 'open', html_url: 'https://github.com/org/other/issues/' + number})});
  await assert.rejects(reserve({readIssue}), error =>
    error.message.includes('工单所属仓库与项目清单不符') && !error.issueObservation && !error.message.includes('revision='));
  assert.deepEqual(store.operations(profile.repository), []);
  assert.equal(store.issueApproval(profile.repository, 3).decisionId, 'ready');
});
