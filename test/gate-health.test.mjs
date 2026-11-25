import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkflowNotFoundError } from '@temporalio/client';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import { hookStatus } from '../src/control/gate-health.mjs';
import { publicationEvidence, readPublication } from '../src/control/gate-publication-evidence.mjs';
import sensitivePath from '../src/control/gate-providers/sensitive-path.mjs';
import stagedDiff from '../src/control/gate-providers/staged-diff.mjs';
import { precommitGate } from '../src/control/precommit-gate.mjs';
import { openFixture, precommitSmoke } from '../src/control/precommit-smoke.mjs';

const repository = 'owner/repo';
const taskId = issueTaskId(repository, 17);
const policy = bindPathPolicy(repository, taskId,
  parsePathPolicy(repository, {rules: [{id: 'project.private', path: 'private/'}]}));
const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md']};
const identity = {key: 'wt2:local:test'};
const tree = {identity, linkedIssue: 17, branch: 'refs/heads/xieshu/' + taskId};
const parentId = taskId + '-intake';
const parentRunId = '11111111-1111-1111-1111-111111111111';
const runId = '22222222-2222-2222-2222-222222222222';
const intakeScope = {repository, workflowId: taskId, issue: tree.linkedIssue, baseBranch: profile.baseBranch,
  profileDigest: projectDigest(profile), pathPolicyDigest: policy.digest};
const scope = {...intakeScope, workspaceIdentity: identity.key, branch: tree.branch.slice(11)};
const bind = {scope, policy, runId, parentId, parentRunId};
const payloads = (...values) => ({payloads: values.map(value => ({metadata: {encoding: 'anNvbi9wbGFpbg=='},
  data: Buffer.from(JSON.stringify(value)).toString('base64')}))});
// 事件形状取自真实 Temporal 历史的规范 JSON，与 test/integration/gate-publication-history.mjs 导出的一致：
// 详情与结果都是 {payloads: [...]}，字节是 base64 字符串，事件时间是带纳秒的 RFC 3339 字符串。
const started = input => [{workflowExecutionStartedEventAttributes: {originalExecutionRunId: runId,
  workflowType: {name: 'autoSinglePr'}, parentWorkflowExecution: {workflowId: parentId, runId: parentRunId}, input: payloads(input)}}];
const parent = [
  {workflowExecutionStartedEventAttributes: {originalExecutionRunId: parentRunId, workflowType: {name: 'issueTaskIntake'},
    input: payloads(intakeScope)}},
  {childWorkflowExecutionStartedEventAttributes: {workflowExecution: {workflowId: taskId, runId}, workflowType: {name: 'autoSinglePr'}}},
];
const readFixture = events => async (id, execution) => {
  assert.deepEqual([id, execution], id === parentId ? [parentId, undefined] : [taskId, runId]);
  return id === parentId ? parent : [...started(scope), ...events];
};
const scheduled = (eventId, name, sha, input = scope) => [{eventId, activityTaskScheduledEventAttributes: {
  activityType: {name}, input: payloads(input, sha)}}];
const blocked = (version = policy.version) => [
  ...scheduled('4', 'pushInitialCandidate', 'a'.repeat(40)),
  {eventId: '5', eventTime: '2023-11-14T22:13:21.000000789Z', activityTaskFailedEventAttributes: {scheduledEventId: '4', failure: {
    applicationFailureInfo: {type: 'SensitivePathsBlocked', details: payloads({sha: 'a'.repeat(40), baseSha: 'd'.repeat(40), version,
      violations: [{path: 'private/key', rule: 'project.private'}]})}}}},
];
const passed = () => [
  ...scheduled('6', 'publishCandidate', 'b'.repeat(40)),
  {eventId: '7', eventTime: '2023-11-14T22:14:02.987654321Z', activityTaskCompletedEventAttributes: {scheduledEventId: '6',
    result: payloads({head: 'b'.repeat(40), observedPr: null})}},
];

const exec = (program, args, cwd) => spawnSync(program, args, {cwd, encoding: 'utf8',
  env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}});
const failure = result => Object.assign(new Error((result.stderr || result.stdout || String(result.error)).trim()),
  {code: result.status, stderr: result.stderr});
// 健康探针经 (program, args, cwd) 读 Git；precommitGate 用 (cwd, args, {missing}) 并靠 code 与 stderr 区分缺失的配置。
const run = async (program, args, cwd) => {
  const result = exec(program, args, cwd);
  if (result.status !== 0) throw failure(result);
  return result.stdout;
};
const git = async (cwd, args, {missing = false} = {}) => {
  const result = exec('git', args, cwd);
  if (result.status === 0) return result.stdout.replace(/\n$/, '');
  if (missing && result.status === 1 && !result.stderr) return undefined;
  throw failure(result);
};

test('发布证据只统计当前路径快照版本的活动', () => {
  const evidence = publicationEvidence([...started(scope), ...blocked(), ...blocked('old'), ...passed()], bind);
  assert.equal(evidence.status, 'verified');
  assert.deepEqual(evidence.events.map(row => row.outcome), ['blocked', 'passed']);
  const [blockedEvent, passedEvent] = evidence.events;
  assert.equal(blockedEvent.sha, 'a'.repeat(40));
  assert.equal(blockedEvent.version, policy.version);
  assert.deepEqual(blockedEvent.violations, [{path: 'private/key', rule: 'project.private'}]);
  assert.equal(blockedEvent.at, '2023-11-14T22:13:21.000Z');
  // 成功返回的活动不带版本：摘要已与 Run 启动时的输入核对，归属当前版本。
  assert.equal(passedEvent.activity, 'publishCandidate');
  assert.equal(passedEvent.sha, 'b'.repeat(40));
  assert.equal(passedEvent.at, '2023-11-14T22:14:02.987Z');
  // 交付 Run 固定的摘要与登记快照不同，或尚无活动：都不能作为当前版本的执行证据。
  const stale = publicationEvidence([...started({...scope, pathPolicyDigest: 'other'}), ...blocked()], bind);
  assert.equal(stale.status, 'invalid');
  assert.deepEqual(stale.events, []);
  assert.equal(publicationEvidence(started(scope), bind).status, 'pending');
  const activityMismatch = publicationEvidence([...started(scope),
    ...scheduled('4', 'pushInitialCandidate', 'a'.repeat(40), {...scope, workspaceIdentity: 'other'}), blocked()[1]], bind);
  assert.deepEqual(activityMismatch.events, []);
});

test('hook 已启用但没有执行记录时停在待验证，并如实给出不可用状态', () => {
  assert.equal(hookStatus({effective: 'enabled'}), 'pending');
  assert.equal(hookStatus({effective: 'disabled'}), 'disabled');
  assert.equal(hookStatus({effective: 'uninstalled'}), 'uninstalled');
  assert.equal(hookStatus({effective: 'unavailable', reason: '目标仓库须先启用 extensions.worktreeConfig'}), 'unavailable');
  assert.equal(hookStatus({effective: 'unavailable', reason: '已有 hook', intended: 'enabled'}), 'invalid');
  assert.equal(hookStatus({effective: 'unavailable', intended: 'enabled'}), 'invalid');
});

test('读不到可核对的发布历史时保留未知或待验证', async () => {
  const read = options => readPublication({profile, tree, policy, address: 'temporal.invalid:7233', ...options});
  assert.equal((await read({address: undefined})).status, 'unknown');
  assert.equal((await read({address: undefined, readHistory: readFixture(blocked())})).status, 'verified');
  const failing = error => read({readHistory: async () => { throw error; }});
  assert.equal((await failing(new WorkflowNotFoundError('原交付 Run 不存在'))).status, 'pending');
  assert.equal((await failing(new Error('连接失败'))).status, 'unknown');
  assert.equal((await read({readHistory: async () => parent.slice(0, 1)})).status, 'pending');
  // 没有注入读取器时连接原登记的 Temporal；连不上时同样落在未知，原因是连接失败而不是读取器缺失。
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  const offline = await read({address: '127.0.0.1:' + port});
  assert.equal(offline.status, 'unknown');
  assert.match(offline.detail, /无法读取原 Temporal 发布证据/);
});

test('暂存差异门禁启用后停在待验证，缺少工作树配置时呈现不可用', async t => {
  const trees = await precommitSmoke('init');
  t.after(() => rm(trees.root, {recursive: true, force: true}));
  const {target, expectedCommon} = await openFixture(trees.root);
  const context = {tree: {path: target}, resource: {}, run};
  assert.equal((await stagedDiff.health(context)).status, 'uninstalled');
  await precommitGate('enable', {target, expectedCommon}, git);
  // hook 已启用但没有真实提交的执行记录：是待验证，不是已验证生效。
  const enabled = await stagedDiff.health(context);
  assert.equal(enabled.status, 'pending');
  assert.equal(enabled.evidence.hook.effective, 'enabled');
  const plain = await mkdtemp(path.join(await realpath(tmpdir()), 'gate-plain-repo-'));
  t.after(() => rm(plain, {recursive: true, force: true}));
  // 仓库未启用 extensions.worktreeConfig：hook 装不到链接工作树，呈现不可用并给出原因。
  const base = path.join(plain, 'main');
  const linked = path.join(plain, 'linked');
  const identity = ['-c', 'user.name=Gate Health', '-c', 'user.email=gate@example.invalid'];
  run('git', ['init', '-q', '-b', 'main', base], plain);
  run('git', [...identity, 'commit', '--allow-empty', '-q', '-m', 'baseline'], base);
  run('git', ['worktree', 'add', '-q', '-b', 'task', linked], base);
  const withoutConfig = await stagedDiff.health({...context, tree: {path: linked}});
  assert.equal(withoutConfig.status, 'unavailable');
  assert.match(withoutConfig.detail, /extensions\.worktreeConfig/);
  // 目标不是链接工作树时探针无法核对：报告探针故障，不降级成任何正常状态。
  const mismatched = await stagedDiff.health({...context, tree: {path: base}});
  assert.equal(mismatched.status, 'error');
  assert.match(mismatched.detail, /linked worktree/);
});

test('敏感路径门禁分别核对本地提示状态与发布执行证据', async t => {
  const trees = await precommitSmoke('init');
  t.after(() => rm(trees.root, {recursive: true, force: true}));
  const {target, expectedCommon} = await openFixture(trees.root);
  const intake = {type: 'issueTaskIntake', onboardPlan: 'plan', managed: {pathPolicy: policy}};
  const context = {
    registration: {profile, onboardPlan: 'plan'},
    tree: {...tree, path: target},
    resource: {}, run, readOperation: () => intake,
  };
  const withHistory = readHistory => ({...context, readHistory});

  // 不是普通工单工作树：没有路径快照可核对，呈现不可用而不是健康或待验证。
  const outside = await sensitivePath.health({...context, tree: {...context.tree, branch: 'refs/heads/feature/x'}});
  assert.equal(outside.status, 'unavailable');
  await precommitGate('enable', {target, expectedCommon, policy}, git);
  // hook 已启用但没有发布活动或只有其他版本的活动：停在待验证；读不到历史：呈现未知。
  const statusOf = events => sensitivePath.health(withHistory(readFixture(events)));
  const empty = await statusOf([]);
  assert.equal(empty.status, 'pending');
  assert.match(empty.evidence.publication.detail, /尚无可核对的发布门禁执行证据/);
  assert.equal((await statusOf(blocked('old'))).status, 'pending');
  assert.equal((await sensitivePath.health(withHistory(async () => { throw new Error('连接失败'); }))).status, 'unknown');
  const verified = await statusOf(blocked());
  assert.equal(verified.status, 'pending');
  assert.deepEqual(verified.stages, {commit: 'pending', publish: 'healthy'});
  assert.equal(verified.evidence.publication.events.length, 1);
  assert.equal(verified.evidence.policyVersion, policy.version);

  // 发布证据不能代替当前安装状态：卸载后同一份历史不再构成已验证生效。
  await precommitGate('uninstall', {target, expectedCommon, policy}, git);
  const removed = await statusOf(blocked());
  assert.equal(removed.status, 'uninstalled');
  assert.deepEqual(removed.stages, {commit: 'uninstalled', publish: 'healthy'});
  assert.equal(removed.evidence.publication.status, 'verified');
});
