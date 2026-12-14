import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import test from 'node:test';
import { WorkflowNotFoundError } from '@temporalio/client';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import allowedPaths from '../src/control/gate-providers/allowed-paths.mjs';
import { overallStatus } from '../src/control/gate-providers/index.mjs';
import sensitivePath from '../src/control/gate-providers/sensitive-path.mjs';
import { publicationEvidence, readPublication, worktreePathPolicy } from '../src/control/gate-publication-evidence.mjs';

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
/** 按一份路径快照组装登记 Run 与交付 Run 的历史读取器：登记输入与活动输入都绑定该快照的摘要。 */
const historyOf = (bound, events) => {
  const boundScope = {...scope, pathPolicyDigest: bound.digest};
  const parent = [
    {workflowExecutionStartedEventAttributes: {originalExecutionRunId: parentRunId, workflowType: {name: 'issueTaskIntake'},
      input: payloads({...intakeScope, pathPolicyDigest: bound.digest})}},
    {childWorkflowExecutionStartedEventAttributes: {workflowExecution: {workflowId: taskId, runId}, workflowType: {name: 'autoSinglePr'}}},
  ];
  return async (id, execution) => {
    assert.deepEqual([id, execution], id === parentId ? [parentId, undefined] : [taskId, runId]);
    return id === parentId ? parent : [...started(boundScope), ...events];
  };
};
const readFixture = events => historyOf(policy, events);
const scheduled = (eventId, name, sha, input = scope) => [{eventId, activityTaskScheduledEventAttributes: {
  activityType: {name}, input: payloads(input, sha)}}];
const blocked = (version = policy.version, bound = policy) => [
  ...scheduled('4', 'pushInitialCandidate', 'a'.repeat(40), {...scope, pathPolicyDigest: bound.digest}),
  {eventId: '5', eventTime: '2023-11-14T22:13:21.000000789Z', activityTaskFailedEventAttributes: {scheduledEventId: '4', failure: {
    applicationFailureInfo: {type: 'SensitivePathsBlocked', details: payloads({sha: 'a'.repeat(40), baseSha: 'd'.repeat(40), version,
      violations: [{path: 'private/key', rule: 'project.private'}]})}}}},
];
const passed = () => [
  ...scheduled('6', 'publishCandidate', 'b'.repeat(40)),
  {eventId: '7', eventTime: '2023-11-14T22:14:02.987654321Z', activityTaskCompletedEventAttributes: {scheduledEventId: '6',
    result: payloads({head: 'b'.repeat(40), observedPr: null})}},
];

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

test('读不到可核对的发布历史时保留未知或待验证', async () => {
  const read = options => readPublication({profile, tree, policy, address: 'temporal.invalid:7233', ...options});
  assert.equal((await read({address: undefined})).status, 'unknown');
  assert.equal((await read({address: undefined, readHistory: readFixture(blocked())})).status, 'verified');
  const failing = error => read({readHistory: async () => { throw error; }});
  assert.equal((await failing(new WorkflowNotFoundError('原交付 Run 不存在'))).status, 'pending');
  assert.equal((await failing(new Error('连接失败'))).status, 'unknown');
  const registered = (await readFixture([])(parentId)).slice(0, 1);
  assert.equal((await read({readHistory: async () => registered})).status, 'pending');
  // 没有注入读取器时连接原登记的 Temporal；连不上时同样落在未知，原因是连接失败而不是读取器缺失。
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  const offline = await read({address: '127.0.0.1:' + port});
  assert.equal(offline.status, 'unknown');
  assert.match(offline.detail, /无法读取原 Temporal 发布证据/);
});

test('工作树的路径快照只认带工单与分支绑定的普通工单工作树', () => {
  const registration = {profile, onboardPlan: 'plan'};
  const intake = (managed, onboardPlan = 'plan', type = 'issueTaskIntake') => () => ({type, onboardPlan, managed});
  assert.equal(worktreePathPolicy(registration, tree, intake({pathPolicy: policy})), policy);
  // 切片、治理、澄清树或其他分支：没有路径快照可核对。
  for (const other of [{...tree, branch: 'refs/heads/feature/x'}, {...tree, linkedIssue: undefined}, {...tree, linkedIssue: 0}]) {
    assert.equal(worktreePathPolicy(registration, other, intake({pathPolicy: policy})), undefined);
  }
  // 登记不属于当前接入计划、不是工单登记，或模式引入前没有固定路径策略：同样没有快照，不猜测。
  assert.equal(worktreePathPolicy(registration, tree, intake({pathPolicy: policy}, 'old-plan')), undefined);
  assert.equal(worktreePathPolicy(registration, tree, intake({pathPolicy: policy}, 'plan', 'sliceCollection')), undefined);
  assert.equal(worktreePathPolicy(registration, tree, intake({})), undefined);
  assert.equal(worktreePathPolicy(registration, tree, () => undefined), undefined);
  assert.equal(worktreePathPolicy(registration, tree), undefined);
  // 快照属于别的仓库或任务：拒绝采用。
  for (const foreign of [{...policy, repository: 'other/repo'}, {...policy, taskId: issueTaskId(repository, 18)}]) {
    assert.throws(() => worktreePathPolicy(registration, tree, intake({pathPolicy: foreign})), /工作树与原工单路径门禁绑定不符/);
  }
});

test('敏感路径门禁只核对发布执行证据，读不到历史时如实报告', async () => {
  const intake = {type: 'issueTaskIntake', onboardPlan: 'plan', managed: {pathPolicy: policy}};
  const context = {registration: {profile, onboardPlan: 'plan'}, tree, readOperation: () => intake};
  const statusOf = (events, operation = intake) =>
    sensitivePath.health({...context, readOperation: () => operation, readHistory: readFixture(events)});
  // 不是普通工单工作树：没有路径快照可核对，呈现不可用而不是健康或待验证。
  const outside = await sensitivePath.health({...context, tree: {...tree, branch: 'refs/heads/feature/x'}});
  assert.equal(outside.status, 'unavailable');
  assert.match(outside.detail, /不是带路径快照的普通工单工作树/);
  // 没有发布活动或只有其他版本的活动：停在待验证；读不到历史：呈现未知。
  const empty = await statusOf([]);
  assert.deepEqual([empty.status, empty.stages, empty.evidence.taskId, empty.evidence.policyVersion,
    empty.evidence.publication.status], ['pending', undefined, taskId, policy.version, 'pending']);
  assert.match(empty.evidence.publication.detail, /尚无可核对的发布门禁执行证据/);
  assert.equal((await statusOf(blocked('old'))).status, 'pending');
  const unknown = await sensitivePath.health({...context, readHistory: async () => { throw new Error('连接失败'); }});
  assert.deepEqual([unknown.status, unknown.evidence.publication.status], ['unknown', 'unknown']);
  const verified = await statusOf(blocked());
  assert.deepEqual([verified.status, verified.evidence.publication.events.length], ['healthy', 1]);
  assert.match(verified.detail, /已读取原交付 Run 的发布门禁执行证据/);
  // 登记里的快照与工单不符：探针故障，不降级成任何正常状态。
  const mismatched = await statusOf(blocked(), {...intake, managed: {pathPolicy: {...policy, repository: 'other/repo'}}});
  assert.equal(mismatched.status, 'error');
  assert.match(mismatched.detail, /只读探针无法核对敏感路径门禁：工作树与原工单路径门禁绑定不符/);
  assert.equal(overallStatus({'sensitive-path': verified, 'allowed-paths': empty}), 'pending');
});

test('路径范围检查只核对严格白名单的发布记录，一般路径模式按关闭报告', async () => {
  const configured = {rules: policy.rules, exceptions: policy.exceptions};
  const strict = bindPathPolicy(repository, taskId, configured, {mode: 'strict', paths: ['README.md']});
  const open = bindPathPolicy(repository, taskId, configured, {mode: 'open'});
  const context = (bound, worktree = tree) => ({registration: {profile, onboardPlan: 'plan'}, tree: worktree,
    readOperation: () => ({type: 'issueTaskIntake', onboardPlan: 'plan', managed: {pathPolicy: bound}})});
  // 开工时固定为一般路径模式：明确报告关闭，不计入总健康状态。
  const closed = await allowedPaths.health(context(open));
  assert.deepEqual([closed.status, closed.inactive, closed.stages, closed.evidence], ['disabled', true, undefined, undefined]);
  assert.match(closed.detail, /未启用严格白名单/);
  assert.equal(overallStatus({'sensitive-path': {status: 'pending'}, 'allowed-paths': closed}), 'pending');
  assert.equal(overallStatus({'allowed-paths': closed}), 'unavailable');
  // 既没有登记快照、也不是普通工单的工作树：没有范围可核对。
  assert.equal((await allowedPaths.health(context(strict, {...tree, branch: 'refs/heads/feature/x'}))).status, 'unavailable');

  // 严格白名单的普通工单：候选推送前按开工时固定的清单核对；尚无发布活动时停在待验证。
  const verified = await allowedPaths.health({...context(strict), readHistory: historyOf(strict, blocked(strict.version, strict))});
  assert.deepEqual([verified.status, verified.stages, verified.evidence.mode, verified.evidence.taskId, verified.evidence.policyVersion],
    ['healthy', undefined, 'strict', taskId, strict.version]);
  assert.equal((await allowedPaths.health({...context(strict), readHistory: historyOf(strict, [])})).status, 'pending');
  // 读不到历史时为未知；没有 Temporal 地址也没有注入读取器时同样不猜测。
  assert.equal((await allowedPaths.health(context(strict))).status, 'unknown');
  // 模式引入前的登记同样只在发布前核对路径。
  const legacy = await allowedPaths.health({...context(policy), readHistory: readFixture(blocked())});
  assert.deepEqual([legacy.status, legacy.evidence.mode, legacy.evidence.policyVersion], ['healthy', 'legacy', policy.version]);
});

test('V2 普通工单 deliveryCoreV2 的门禁健康探针区分待验证、已核对与绑定不一致', async () => {
  const strict = bindPathPolicy(repository, taskId, {rules: policy.rules, exceptions: policy.exceptions},
    {mode: 'strict', paths: ['README.md']});
  const v2Start = (bound = strict) => ({
    eventId: '1',
    workflowExecutionStartedEventAttributes: {
      originalExecutionRunId: parentRunId,
      workflowType: {name: 'deliveryCoreV2'},
      input: payloads({...intakeScope, engineVersion: 'v2', pathPolicyDigest: bound.digest}),
    },
  });
  const v2Context = (gateId, shaHex, bound = strict) => ({
    instanceId: parentRunId,
    gate: {id: gateId, timing: 'pre-publish', kind: 'side-effect', implementationVersion: 'v2'},
    target: {repository, pr: null, branch: scope.branch, sha: shaHex, baseSha: 'd'.repeat(40), policyDigest: bound.digest},
    task: {input: {...scope, pathPolicyDigest: bound.digest}},
  });
  const v2Blocked = [
    {eventId: '4', activityTaskScheduledEventAttributes: {activityType: {name: 'dispatchGateOnce'},
      input: payloads(v2Context('push-initial-candidate', 'a'.repeat(40)), 'delivery-gate:' + '1'.repeat(64))}},
    {eventId: '5', eventTime: '2026-12-14T08:00:00.000000123Z', activityTaskCompletedEventAttributes: {scheduledEventId: '4',
      result: payloads({verdict: 'reject-to-author', reason: '敏感路径被拒', receipt: {kind: 'path-gate', pathGate: {
        sha: 'a'.repeat(40), baseSha: 'd'.repeat(40), version: strict.version,
        violations: [{path: 'private/key', rule: 'project.private'}],
      }}})}},
  ];
  const v2Passed = [
    {eventId: '6', activityTaskScheduledEventAttributes: {activityType: {name: 'dispatchGateOnce'},
      input: payloads(v2Context('publish-candidate', 'b'.repeat(40)), 'delivery-gate:' + '2'.repeat(64))}},
    {eventId: '7', eventTime: '2026-12-14T08:01:00.000000456Z', activityTaskCompletedEventAttributes: {scheduledEventId: '6',
      result: payloads({verdict: 'pass', receipt: {head: 'b'.repeat(40), pr: 19}})}},
  ];
  const makeContext = events => ({
    registration: {profile, onboardPlan: 'plan'},
    tree,
    readOperation: () => ({type: 'issueTaskIntake', engineVersion: 'v2', onboardPlan: 'plan', managed: {pathPolicy: strict}}),
    readHistory: async id => {
      assert.equal(id, parentId);
      return events;
    },
  });

  // 刚启动尚无发布活动：pending 而非 invalid。
  const emptySensitive = await sensitivePath.health(makeContext([v2Start()]));
  const emptyAllowed = await allowedPaths.health(makeContext([v2Start()]));
  assert.equal(emptySensitive.status, 'pending');
  assert.equal(emptyAllowed.status, 'pending');

  // 有阻断与通过记录：healthy 并保留两条证据。
  const verified = await sensitivePath.health(makeContext([v2Start(), ...v2Blocked, ...v2Passed]));
  assert.equal(verified.status, 'healthy');
  assert.deepEqual(verified.evidence.publication.events.map(row => row.outcome), ['blocked', 'passed']);
  assert.equal(verified.evidence.publication.events[0].type, 'SensitivePathsBlocked');
  assert.equal(verified.evidence.publication.events[1].activity, 'publishCandidate');

  // 路径策略摘要不匹配：仍判 invalid。
  const badStart = {
    ...v2Start(),
    workflowExecutionStartedEventAttributes: {
      ...v2Start().workflowExecutionStartedEventAttributes,
      input: payloads({...intakeScope, engineVersion: 'v2', pathPolicyDigest: '0'.repeat(64)}),
    },
  };
  const mismatched = await sensitivePath.health(makeContext([badStart]));
  assert.equal(mismatched.status, 'invalid');
});
