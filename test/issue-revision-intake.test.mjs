import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
    start: async (_type, options) => {
      starts.push(options.args[0]);
      throw new Error('start receipt unavailable');
    },
  }};
  const register = reader => registerIssueTask(client, binding, profile, {filename, health, readIssue: reader});
  await enable(true);
  const card = await approve('first');
  await assert.rejects(register(readIssue), /start receipt unavailable/);
  assert.deepEqual(starts[0].issueCard, card);
  assert.deepEqual(store.operation(profile.repository, binding.workflowId + '-intake').intakeRequest, starts[0]);
  observed.title = 'revised';
  await approve('later');
  await enable(false);
  const noRead = () => assert.fail('a reserved operation must not read the Issue again');
  await assert.rejects(register(noRead), /start receipt unavailable/);
  assert.deepEqual(starts, [starts[0], starts[0]]);
  await assert.rejects(reserveIssueIntake(profile, {...binding, controllerHost: 'other'}, {filename, readIssue: noRead}), /预留的原项目配置/);
  assert.equal(store.operations(profile.repository).length, 1);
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
