import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createHash } from 'node:crypto';
import proto from '@temporalio/proto';
import { parseProject } from '../src/domain/project.mjs';
import { issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { createLiveDeliverySource } from '../packages/experiment-records/src/live-deliveries.mjs';
import { slicePrProjection } from '../packages/experiment-records/src/live-slice-pr-delivery.mjs';

const workflowId = 'publish-ambiguous';
const activeRunId = '9aa109e4-7f5e-4af3-9d69-a797bc7e9321';
const fixtureRunId = 'f0d511ae-5fb9-43ad-972f-e379d0410991';

async function makeHistory(withProfileDigest, issue, pathMode) {
  const history = JSON.parse(
    await readFile(new URL('./fixtures/feedback-closed-before-reconciliation.json', import.meta.url), 'utf8'),
  );
  if (withProfileDigest) {
    const attrs = history.events[0].workflowExecutionStartedEventAttributes;
    const input = JSON.parse(Buffer.from(attrs.input.payloads[0].data, 'base64').toString());
    input.profileDigest = 'a'.repeat(64);
    if (issue !== undefined) input.issue = issue;
    // 普通工单启动时固定的路径门禁：模式引入前启动的 Run 两者都不带。
    if (pathMode !== undefined) Object.assign(input, {pathPolicyDigest: 'f'.repeat(64), pathMode});
    attrs.input.payloads[0].data = Buffer.from(JSON.stringify(input)).toString('base64');
  }
  return proto.temporal.api.history.v1.History.fromObject(history);
}

function createClient(history, fixtureHistory, queryResult = { phase: 'awaiting-approval', sha: 'a'.repeat(40), pr: 12, checkUrl: 'https://github.com/local/mock/actions/runs/40', mergeSha: null }) {
  const executions = [
    { workflowId, runId: activeRunId, type: 'autoSinglePr', taskQueue: `xieshu-v2-${workflowId}`, status: { name: 'RUNNING' }, startTime: new Date('2026-11-20T10:00:00Z') },
    { workflowId, runId: fixtureRunId, type: 'autoSinglePr', taskQueue: `xieshu-v2-${workflowId}`, status: { name: 'RUNNING' }, startTime: new Date('2026-11-20T09:00:00Z') },
  ];
  const histories = new Map([[activeRunId, history], [fixtureRunId, fixtureHistory]]);
  const queries = [];
  const workflow = {
    options: { namespace: 'default' },
    async withDeadline(_deadline, callback) { return callback(); },
    async *list() { yield* executions; },
    workflowService: {
      async getWorkflowExecutionHistory({ execution }) {
        return { history: { events: [histories.get(execution.runId).events[0]] } };
      },
    },
    getHandle(id, runId) {
      return {
        async describe() { return executions.find((item) => item.workflowId === id && item.runId === runId); },
        async fetchHistory() { return histories.get(runId); },
        async query(name) {
          queries.push(name);
          if (queryResult instanceof Error) throw queryResult;
          return queryResult;
        },
      };
    },
  };
  return { workflow, queries, executions, histories };
}

function fakeConnection() {
  return { async ensureConnected() {}, async close() {} };
}

test('真实交付列表、指定 Run 和启动事件按项目接入规则核对仓库与分支', async t => {
  const start = (await makeHistory(true)).events[0].toJSON();
  const attrs = start.workflowExecutionStartedEventAttributes;
  const payload = attrs.input.payloads[0];
  const initial = JSON.parse(Buffer.from(payload.data, 'base64'));
  const temporal = createClient(null, await makeHistory(false));
  const source = createLiveDeliverySource({address: 'fixture', connectionFactory: fakeConnection, clientFactory: () => temporal});
  t.after(() => source.close());
  function setStart(input) {
    payload.data = Buffer.from(JSON.stringify({...initial, ...input})).toString('base64');
    temporal.histories.set(activeRunId, proto.temporal.api.history.v1.History.fromObject({events: [start]}));
  }
  for (const [repository, baseBranch] of [
    ['local/mock', 'main'], ['local/.github', 'main'], ['local/mock', '发布/稳定'],
    ['local/mock', 'abc+123'], ['local/mock', 'a'.repeat(201)], ['local/mock', '_topic'],
  ]) {
    const project = parseProject({repository, baseBranch});
    setStart({...project, branch: baseBranch});
    const [row] = await source.list();
    assert.equal(row?.repository, repository, baseBranch);
    const record = await source.read(row.workflowId, row.runId);
    assert.equal(record.targetBranch, baseBranch);
    assert.equal(record.phase, 'awaiting-approval');
    assert.equal(record.events[0]?.branch, baseBranch);
    const event = await source.event(row.workflowId, 1, row.runId);
    assert.equal(event.fields.repository, repository);
    assert.equal(event.fields.targetBranch, baseBranch);
  }
  async function rejected(input) {
    setStart(input);
    assert.deepEqual(await source.list(), [], JSON.stringify(input));
    await assert.rejects(source.read(workflowId, activeRunId), {status: 404});
  }
  for (const invalid of [{repository: 'owner-/name'}, {repository: 'local/a..b'},
    {baseBranch: 'topic.lock'}, {baseBranch: 'a'.repeat(256)}, {baseBranch: 'bad//branch'}]) {
    assert.throws(() => parseProject({repository: 'local/mock', baseBranch: 'main', ...invalid}));
    await rejected(invalid);
  }
  await rejected({branch: 'topic.lock'});
  await rejected({profileDigest: 'invalid'});
  await rejected({workflowId: 'other'});
  attrs.taskQueue.name = 'other';
  await rejected({});
});

test('lists only run-task workflows with the exact task queue and bound run input', async () => {
  const history = await makeHistory(true, 78);
  const fixtureHistory = await makeHistory(false);
  const temporal = createClient(history, fixtureHistory);
  const source = createLiveDeliverySource({
    address: 'unused-by-test',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  try {
    const rows = await source.list();
    assert.deepEqual(rows.map((row) => row.workflowId), [workflowId]);
    assert.equal(rows[0].runId, activeRunId);
    assert.deepEqual(rows[0].runs.map((run) => run.runId), [activeRunId]);
    assert.equal(rows[0].evidenceSource, 'live');
    assert.equal(rows[0].issue, 78);
  } finally {
    await source.close();
  }
});

test('reads a selected Run from its bound history without exposing session identifiers', async () => {
  const history = await makeHistory(true, 78);
  const fixtureHistory = await makeHistory(false);
  const temporal = createClient(history, fixtureHistory);
  const source = createLiveDeliverySource({
    address: 'unused-by-test',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  try {
    const record = await source.read(workflowId, activeRunId);
    assert.equal(record.runId, activeRunId);
    assert.equal(record.issue, 78);
    assert.equal(record.phase, 'awaiting-approval');
    assert.equal(record.pr, 'https://github.com/local/mock/pull/12');
    assert.equal(record.candidateSha, 'a'.repeat(40));
    assert.equal(record.evidenceSource, 'live');
    assert.equal(record.sessionId, undefined);
    assert.equal(record.binding.sessionFingerprint.length, 12);
    assert.ok(record.timeline.length > 0);

    const detail = await source.event(workflowId, 1, activeRunId);
    assert.equal(detail.source, 'live');
    assert.equal(detail.fields.issue, 78);
    assert.ok(detail.step);
    assert.equal(temporal.queries.length, 1);
  } finally {
    await source.close();
  }
});

test('a terminated Run keeps its exact status when full history is unavailable', async () => {
  const temporal = createClient(await makeHistory(true, 25), await makeHistory(false));
  const execution = temporal.executions[0];
  const getHandle = temporal.workflow.getHandle;
  temporal.workflow.getHandle = (...args) => ({
    ...getHandle(...args),
    async fetchHistory() { throw new Error('deadline exceeded'); },
  });
  const source = createLiveDeliverySource({
    address: 'unused-by-test',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  try {
    await assert.rejects(source.read(workflowId, activeRunId), { status: 503 });
    execution.status.name = 'TERMINATED';
    execution.historyLength = 51202;
    const record = await source.read(workflowId, activeRunId);
    assert.equal(record.runId, activeRunId);
    assert.equal(record.issue, 25);
    assert.equal(record.status, 'TERMINATED');
    assert.equal(record.historyUnavailable, true);
    assert.equal(record.eventCount, 51202);
    assert.deepEqual(record.timeline, []);
    assert.equal(record.pr, null);
    assert.equal(record.mergeSha, undefined);
    await assert.rejects(source.event(workflowId, 1, activeRunId), { status: 503 });
  } finally {
    await source.close();
  }
});

test('所选 Run 回读启动时固定的路径模式和策略摘要，引入前启动的 Run 核实为 null', async () => {
  for (const [pathMode, expected] of [[undefined, null], ['open', 'open'], ['strict', 'strict']]) {
    const temporal = createClient(await makeHistory(true, 78, pathMode), await makeHistory(false));
    const source = createLiveDeliverySource({
      address: 'unused-by-test',
      connectionFactory: fakeConnection,
      clientFactory: () => temporal,
    });
    try {
      const { gateEvidence } = await source.read(workflowId, activeRunId);
      assert.equal(gateEvidence.pathMode, expected);
      assert.equal(gateEvidence.pathPolicyDigest, pathMode ? 'f'.repeat(64) : null);
    } finally {
      await source.close();
    }
  }
});

test('rejects a same-queue autoSinglePr fixture without a product profile digest', async () => {
  const history = await makeHistory(false);
  const temporal = createClient(history, history);
  const source = createLiveDeliverySource({
    address: 'unused-by-test',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  try {
    assert.deepEqual(await source.list(), []);
    await assert.rejects(source.read(workflowId, fixtureRunId), { status: 404 });
  } finally {
    await source.close();
  }
});

test('live merge evidence must match the approved decision in the bound Run', async () => {
  const original = await makeHistory(true);
  const fixture = await makeHistory(false);
  const start = original.events[0].toJSON();
  const input = JSON.parse(Buffer.from(start.workflowExecutionStartedEventAttributes.input.payloads[0].data, 'base64'));
  const sha = 'a'.repeat(40), mergeSha = 'b'.repeat(40);
  const decision = { repository: input.repository, sha, pr: 12, decisionId: 'approved' };
  const payloads = (...values) => ({ payloads: values.map(v => ({ metadata: { encoding: 'anNvbi9wbGFpbg==' }, data: Buffer.from(JSON.stringify(v)).toString('base64') })) });
  const accepted = { eventId: '2', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
    workflowExecutionUpdateAcceptedEventAttributes: { acceptedRequest: { input: { name: 'approve', args: payloads(decision) } } } };
  const receipt = { repository: input.repository, pr: decision.pr, baseBranch: input.baseBranch, head: sha, mergeSha, status: 'confirmed' };
  for (const decisionId of ['approved', 'unrelated']) {
    const history = proto.temporal.api.history.v1.History.fromObject({ events: [start, accepted,
      { eventId: '3', eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', activityTaskScheduledEventAttributes: {
        activityType: { name: 'reconcileMerge' }, input: payloads(input, { ...decision, decisionId }),
      } },
      { eventId: '4', eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', activityTaskCompletedEventAttributes: { scheduledEventId: '3', result: payloads(receipt) } },
    ] });
    const temporal = createClient(history, fixture, { phase: 'merged', sha, pr: 12, mergeSha });
    const source = createLiveDeliverySource({ address: 'unused', connectionFactory: fakeConnection, clientFactory: () => temporal });
    try {
      const record = await source.read(workflowId, activeRunId);
      assert.equal(record.evidenceEvents.merge, decisionId === 'approved' ? 4 : null);
      assert.equal(record.mergeSha, decisionId === 'approved' ? mergeSha : null);
    } finally { await source.close(); }
  }
});

test('without a responding Worker, only an exact confirmed read binds the newly created PR', async t => {
  const history = (await makeHistory(true)).toJSON();
  const fixtureHistory = await makeHistory(false);
  const jsonPayload = value => ({
    metadata: { encoding: 'anNvbi9wbGFpbg==' }, data: Buffer.from(JSON.stringify(value)).toString('base64'),
  });
  const events = history.events;
  const start = events[0].workflowExecutionStartedEventAttributes.input.payloads[0];
  const input = JSON.parse(Buffer.from(start.data, 'base64').toString());
  const candidate = 'e'.repeat(40);
  const pr = 51;
  const created = events[12].activityTaskCompletedEventAttributes;
  created.result.payloads = [jsonPayload({ status: 'created', pr })];
  const read = events[16].activityTaskScheduledEventAttributes;
  read.activityType.name = 'confirmCreatedPublication';
  read.input.payloads = [start, jsonPayload(candidate), jsonPayload(pr)];
  const detail = events[18].activityTaskCompletedEventAttributes;
  for (const status of ['pending', 'confirmed']) {
    await t.test(status, async () => {
      detail.result.payloads = [jsonPayload({
        status, pr, head: status === 'confirmed' ? candidate : null, remoteHead: candidate,
        repository: input.repository, branch: input.branch, baseBranch: input.baseBranch,
      })];
      const active = proto.temporal.api.history.v1.History.fromObject({ events: events.slice(0, 19) });
      const source = createLiveDeliverySource({ address: 'unused-by-test', connectionFactory: fakeConnection,
        clientFactory: () => createClient(active, fixtureHistory, new Error('Worker unavailable')) });
      try {
        const record = await source.read(workflowId, activeRunId);
        assert.equal(record.queryStatus, 'unavailable');
        assert.equal(record.phase, null);
        assert.equal(record.pr, status === 'confirmed' ? 'https://github.com/local/mock/pull/51' : null);
        const receipt = record.events.find(event => event.eventId === 13);
        assert.equal(receipt.status, 'created');
        assert.equal(receipt.head, undefined);
      } finally {
        await source.close();
      }
    });
  }
});

test('登记中的工单可查回父 Run；绑定后默认打开唯一的交付记录，已复制的父事件仍指向父 Run', async () => {
  const repository = 'local/mock';
  const issue = 17;
  const id = 'issue-17-' + createHash('sha256').update(repository).digest('hex').slice(0, 24);
  const parentId = id + '-intake';
  const parentRun = activeRunId;
  const childRun = fixtureRunId;
  const payload = data => ({ payloads: [{ metadata: { encoding: 'anNvbi9wbGFpbg==' }, data: Buffer.from(JSON.stringify(data)).toString('base64') }] });
  const info = (workflowId, type, runId) => ({ workflowId, runId, type,
    taskQueue: 'xieshu-v2-' + workflowId, status: { name: 'RUNNING' }, startTime: new Date() });
  const history = (workflowId, type, data, events = []) => proto.temporal.api.history.v1.History.fromObject({ events: [
    { eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: {
      workflowType: { name: type }, taskQueue: { name: 'xieshu-v2-' + workflowId }, input: payload(data) } },
    ...events,
  ] });
  const data = {workflowId: id, repository, issue, baseBranch: 'main', profileDigest: 'a'.repeat(64)};
  const parent = history(parentId, 'issueTaskIntake', { ...data, stateRoot: '/private/operator/state' }, [
    { eventId: '2', eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', activityTaskScheduledEventAttributes:
      { activityType: { name: 'recoverIssueWorkspace' } } },
    { eventId: '3', eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', activityTaskCompletedEventAttributes:
      { scheduledEventId: '2', result: payload({ status: 'pending', reason: '/private/operator/state',
        writer: {eventId: 2, status: 'busy', reason: 'worktree-held',
          holder: {workflowId: 'intake-other', sliceId: 'A', workspaceIdentity: 'wt2:local:alternate', nativeOperationId: '/private/intent'}} }) } },
    { eventId: '4', eventType: 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED', workflowTaskScheduledEventAttributes: {} },
    { eventId: '5', eventType: 'EVENT_TYPE_WORKFLOW_TASK_STARTED', workflowTaskStartedEventAttributes: {
      scheduledEventId: '4', identity: '/private/worker/path' } },
  ]);
  const temporal = createClient(parent, parent, new Error('Worker offline'));
  temporal.executions.splice(0, 2, info(parentId, 'issueTaskIntake', parentRun));
  const source = createLiveDeliverySource({
    address: 'unused-by-test', connectionFactory: fakeConnection, clientFactory: () => temporal,
  });
  try {
    const rows = await source.list();
    assert.deepEqual(rows.map(row => [row.workflowId, row.issue, row.runId, row.registration]), [[id, issue, parentRun, true]]);
    const before = await source.read(id);
    assert.equal(before.phase, 'awaiting-worktree-reconciliation');
    assert.equal(before.binding, null);
    assert.equal(before.pr, null);
    assert.equal(before.temporalWorkflowId, parentId);
    assert.deepEqual(temporal.queries, ['issueStatus']);
    assert.equal(before.queryStatus, 'unavailable');
    assert.deepEqual(before.timeline.map(row => row.eventId), [1, 2, 3, 4, 5]);
    assert.equal(before.timeline[4].highlighted, false);
    const engineEvent = await source.event(id, 5, parentRun);
    assert.equal(engineEvent.eventType, 'EVENT_TYPE_WORKFLOW_TASK_STARTED');
    assert.deepEqual(engineEvent.fields, { scheduledEventId: 4 });
    assert.ok(!JSON.stringify(before).includes('/private/'));
    const evidence = await source.event(id, 3, parentRun);
    assert.equal(evidence.fields.scheduledEventId, 2);
    assert.equal(evidence.fields.writerRecordNumber, 2);
    assert.equal(evidence.fields.writerReason, 'worktree-held');
    assert.equal(evidence.fields.writerHolderTask, 'intake-other');
    assert.equal(evidence.fields.writerHolderSlice, 'A');
    assert.equal(evidence.fields.writerHolderWorkspace, 'wt2:local:alternate');
    assert.equal(evidence.temporalWorkflowId, parentId);
    assert.equal(evidence.runId, parentRun);
    assert.ok(!JSON.stringify(evidence).includes('/private/'));

    const child = history(id, 'autoSinglePr', { ...data, branch: 'xieshu/' + id, baseSha: 'f'.repeat(40),
      workspaceIdentity: 'wt2:tree', sessionId: fixtureRunId });
    temporal.executions.push(info(id, 'autoSinglePr', childRun));
    temporal.histories.set(childRun, child);
    const after = await source.list();
    assert.equal(after.length, 1);
    assert.equal(after[0].runId, childRun);
    assert.deepEqual(new Set(after[0].runs.map(({ runId }) => runId)), new Set([parentRun, childRun]));
    assert.equal((await source.read(id)).runId, childRun);
    assert.equal((await source.event(id, 1, childRun)).fields.workflowType, 'autoSinglePr');
    assert.equal((await source.event(id, 1, parentRun)).fields.workflowType, 'issueTaskIntake');
    await assert.rejects(source.event(id, 3, childRun), { status: 404 });
  } finally {
    await source.close();
  }
});

for (const type of ['issueTaskIntake', 'readOnlyAcceptance']) test(`${type} 的只读验收回读结论仅公开事件序号`, async () => {
  const repository = 'local/mock';
  const issue = 25;
  const id = 'issue-25-' + createHash('sha256').update(repository).digest('hex').slice(0, 24);
  const parentId = id + '-intake';
  const sessionId = '0f1e2d3c-private-session';
  const operationKey = 'issue-25:acceptance';
  const payload = data => ({ payloads: [{ metadata: { encoding: 'anNvbi9wbGFpbg==' }, data: Buffer.from(JSON.stringify(data)).toString('base64') }] });
  const scheduled = (eventId, name) => ({ eventId: String(eventId), eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
    activityTaskScheduledEventAttributes: { activityType: { name } } });
  const completed = (eventId, scheduledEventId, result) => ({ eventId: String(eventId), eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
    activityTaskCompletedEventAttributes: { scheduledEventId: String(scheduledEventId), result: payload(result) } });
  // 第一次回读失败后隔一分钟重读；读到结论前只等观察，读到结论即结案。
  const history = proto.temporal.api.history.v1.History.fromObject({ events: [
    { eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: {
      workflowType: { name: type }, taskQueue: { name: 'xieshu-v2-' + parentId },
      input: payload({ workflowId: id, repository, issue, baseBranch: 'main', profileDigest: 'a'.repeat(64), acceptance: 'read-only' }) } },
    scheduled(2, 'readAcceptanceBaseline'), completed(3, 2, { sessionId, sequence: 4 }),
    scheduled(4, 'readAcceptanceConclusion'),
    { eventId: '5', eventType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED',
      activityTaskFailedEventAttributes: { scheduledEventId: '4', failure: { message: 'private failure' } } },
    scheduled(6, 'readAcceptanceConclusion'), completed(7, 6, null),
    scheduled(8, 'watchAcceptanceConclusion'), completed(9, 8, true),
    scheduled(10, 'readAcceptanceConclusion'),
    completed(11, 10, { sequence: 6, eventId: 'evt-6', at: '2026-11-29T10:00:00Z', operationKey }),
    { eventId: '12', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', workflowExecutionCompletedEventAttributes:
      { result: payload({ phase: 'closed', acceptance: { status: 'read-back', sessionId, sequence: 6, eventId: 'evt-6' } }) } },
  ] });
  const temporal = createClient(history, history, new Error('Worker offline'));
  temporal.executions.splice(0, 2, { workflowId: parentId, runId: activeRunId, type,
    taskQueue: 'xieshu-v2-' + parentId, status: { name: 'RUNNING' }, startTime: new Date('2026-11-29T10:00:00Z') });
  const source = createLiveDeliverySource({
    address: 'unused-by-test', connectionFactory: fakeConnection, clientFactory: () => temporal,
  });
  try {
    const record = await source.read(id);
    assert.equal(record.registration, true);
    assert.equal(record.acceptance, true);
    assert.deepEqual(temporal.queries, ['issueStatus']);
    assert.equal((await source.event(id, 1)).fields.workflowType, type);
    assert.equal(record.phase, 'read-only-acceptance', 'Worker 离线时按最后一条重点事件判定阶段');
    assert.equal(record.queryStatus, 'unavailable');
    assert.deepEqual(record.timeline.filter(row => row.highlighted).map(row => [row.eventId, row.title, row.presentation.status]), [
      [1, '登记 GitHub 工单', '已记录'],
      [4, '回读只读验收结论', '已调度'], [5, '回读只读验收结论', '需核对'],
      [6, '回读只读验收结论', '已调度'], [7, '回读只读验收结论', '等待中'],
      [10, '回读只读验收结论', '已调度'], [11, '回读只读验收结论', '已收到回执'],
    ]);
    assert.match(record.timeline[10].presentation.description, /没有推送，也没有 PR/);
    assert.deepEqual((await source.event(id, 7)).fields, { activity: 'readAcceptanceConclusion', scheduledEventId: 6, phase: 'read-only-acceptance' });
    assert.deepEqual((await source.event(id, 11)).fields, { activity: 'readAcceptanceConclusion', scheduledEventId: 10, phase: 'read-only-acceptance', sequence: 6 });
    for (const exposed of [record, await source.event(id, 3), await source.event(id, 11)])
      assert.ok(!JSON.stringify(exposed).includes(sessionId) && !JSON.stringify(exposed).includes(operationKey),
        '会话标识与操作键不出现在登记记录里');
  } finally {
    await source.close();
  }
});

test('双切片父任务显示原 Run 的独立绑定、拒绝证据与终态', async () => {
  const id = 'parent-slices';
  const repository = 'local/mock';
  const type = 'parallelSliceCollection';
  const taskQueue = 'xieshu-v2-slice-collection/' + id;
  const plan = { workflowId: id, repository, profileDigest: 'c'.repeat(64), planDigest: 'd'.repeat(64),
    resourceDigest: 'e'.repeat(64), operatorPath: '/private/operator/plan.json',
    slices: ['A', 'B'].map((id, i) => ({ id, workspaceIdentity: 'wt2:local:/private/worktree-' + id, baseSha: 'f'.repeat(40),
      operationId: 'slice-' + ['a', 'b'][i].repeat(64) })) };
  const [a, b] = plan.slices;
  const [bindingA, bindingB] = plan.slices.map((item, i) => ({ workspaceIdentity: item.workspaceIdentity,
    branch: 'feature/' + item.id, sessionId: [activeRunId, fixtureRunId][i], writerEventId: i + 11,
    gitDirKey: ['1', '2'][i].repeat(64) }));
  const candidateA = { sha: '1'.repeat(40), reportId: '/private/report/A' };
  const candidateB = { sha: '2'.repeat(40), reportId: '/private/report/B' };
  const oldReport = '/private/report/rejected';
  const payload = (...args) => ({ payloads: args.map(data =>
    ({ metadata: { encoding: 'anNvbi9wbGFpbg==' }, data: Buffer.from(JSON.stringify(data)).toString('base64') })) });
  const start = (input, queue = taskQueue) => ({ eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
    workflowExecutionStartedEventAttributes: { workflowType: { name: type }, taskQueue: { name: queue }, input: payload(input) } });
  const schedule = (id, activity, ...args) => ({ eventId: String(id), eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
    activityTaskScheduledEventAttributes: { activityType: { name: activity }, input: payload(...args) } });
  const started = (id, scheduledEventId) => ({ eventId: String(id), eventType: 'EVENT_TYPE_ACTIVITY_TASK_STARTED',
    activityTaskStartedEventAttributes: { scheduledEventId: String(scheduledEventId), identity: '/private/worker' } });
  const result = (id, scheduledEventId, value) => ({ eventId: String(id), eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
    activityTaskCompletedEventAttributes: { scheduledEventId: String(scheduledEventId), result: payload(value) } });
  const finish = value => ({ eventId: '23', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
    workflowExecutionCompletedEventAttributes: { result: payload(value) } });
  const asHistory = (...events) => proto.temporal.api.history.v1.History.fromObject({ events });
  const base = [
    start(plan),
    schedule(2, 'dispatchSlice', a),
    schedule(3, 'dispatchSlice', b),
    started(4, 2),
    result(5, 2, { status: 'confirmed', binding: bindingA }),
    result(6, 3, { status: 'confirmed', binding: bindingB }),
    schedule(7, 'readSliceCandidate', a, bindingA, []),
    result(8, 7, { status: 'accepted', candidate: candidateA }),
    schedule(9, 'readSliceCandidate', b, bindingB, []),
    result(10, 9, { status: 'rejected', reason: 'report-for-other-slice', reportId: oldReport }),
    schedule(11, 'readSliceCandidate', b, bindingA, []),
    result(12, 11, { status: 'accepted', candidate: candidateA }),
    schedule(13, 'readSliceCandidate', b, bindingB, [oldReport]),
    result(14, 13, { status: 'rejected', reason: 'candidate-outside-allowed-paths', reportId: 'outside-scope' }),
    schedule(15, 'readSliceCandidate', b, bindingB, [oldReport, 'outside-scope']),
    result(16, 15, { status: 'rejected', reason: 'duplicate-report', reportId: oldReport }),
    schedule(17, 'readSliceCandidate', b, bindingB, ['unseen-report']),
    result(18, 17, { status: 'rejected', reason: 'duplicate-report', reportId: 'unseen-report' }),
  ];
  const full = [
    ...base,
    schedule(20, 'readSliceCandidate', b, bindingB, [oldReport, 'outside-scope']),
    result(21, 20, { status: 'accepted', candidate: candidateB }),
    finish({ workflowId: id, repository, phase: 'ready-for-integration', slices: [
      { ...a, phase: 'accepted', binding: bindingA, candidate: candidateA },
      { ...b, phase: 'accepted', binding: bindingB, candidate: candidateB },
    ] }),
  ];
  const observed = asHistory(...base);
  const another = asHistory(start({ ...plan, slices: [a, { ...b, workspaceIdentity: a.workspaceIdentity }] }));
  const temporal = createClient(observed, another, new Error('Worker offline'));
  const entry = (runId, queue) => ({ workflowId: id, runId, type, taskQueue: queue, status: { name: 'RUNNING' }, startTime: new Date() });
  temporal.executions.splice(0, 2, entry(activeRunId, taskQueue), entry(fixtureRunId, taskQueue));
  const source = createLiveDeliverySource({
    address: 'unused-by-test', connectionFactory: fakeConnection, clientFactory: () => temporal,
  });
  try {
    const rows = await source.list();
    assert.deepEqual(rows.map(row => [row.workflowId, row.runId, row.sliceCollection]), [[id, activeRunId, true]]);
    const before = await source.read(id);
    assert.deepEqual(temporal.queries, ['sliceCollectionStatus']);
    assert.equal(before.queryStatus, 'unavailable');
    assert.equal(before.phase, null);
    assert.deepEqual(before.slices.map(slice => [slice.id, slice.phase, slice.branch, slice.candidateSha]), [
      ['A', 'accepted', 'feature/A', candidateA.sha], ['B', 'awaiting-candidate', 'feature/B', undefined],
    ]);
    assert.deepEqual(before.slices.map(slice => [slice.bindingEventId, slice.candidateEventId]), [[5, 8], [6, undefined]]);
    assert.notEqual(before.slices[0].sessionFingerprint, before.slices[1].sessionFingerprint);
    const rejected = await source.event(id, 10, activeRunId);
    assert.equal(rejected.fields.sliceReason, 'report-for-other-slice');
    assert.equal(rejected.fields.sliceId, 'B');
    assert.equal(rejected.temporalWorkflowId, id);
    assert.ok(rejected.step.relatedEventIds.includes(6));
    const replay = await source.event(id, 16, activeRunId);
    assert.equal(replay.fields.sliceReason, 'duplicate-report');
    assert.ok(replay.step.relatedEventIds.includes(10));
    assert.equal((await source.event(id, 18, activeRunId)).fields.sliceReason, undefined);
    const wrongBinding = await source.event(id, 12, activeRunId);
    assert.equal(wrongBinding.fields.candidateSha, undefined);
    assert.equal(before.timeline.find(item => item.eventId === 12).highlighted, false);
    assert.ok(!JSON.stringify([before, rejected, replay]).includes('/private/'));
    assert.ok(!JSON.stringify([before, rejected, replay]).includes(bindingB.sessionId));

    temporal.executions[0].status.name = 'COMPLETED';
    temporal.histories.set(activeRunId, asHistory(...full));
    const after = await source.read(id);
    assert.equal(after.phase, 'ready-for-integration');
    assert.equal(after.evidenceEvents.readyForIntegration, 23);
    assert.equal(after.slices[1].candidateSha, candidateB.sha);
    const ready = await source.event(id, 23, activeRunId);
    assert.equal(ready.fields.phase, 'ready-for-integration');
    assert.deepEqual(ready.step.relatedEventIds, [8, 21]);
    assert.equal(after.pr, null);
    await assert.rejects(source.event(id, 23, fixtureRunId), { status: 404 });
  } finally {
    await source.close();
  }
});


test('发布父 Run 认出同一可返修子 Run 的新 SHA 与合并回执', () => {
  const input = {workflowId: 'release', sourceRunId: fixtureRunId, mode: 'split',
    deliveries: [{workflowId: 'release-2', branch: 'slice/b', sha: 'a'.repeat(40)}]};
  const item = input.deliveries[0];
  const event = (eventId, eventType, field, attributes) => ({eventId: String(eventId), eventType: 'EVENT_TYPE_' + eventType, [field]: attributes});
  const repaired = {phase: 'merged', sha: 'b'.repeat(40), pr: 13, mergeSha: 'c'.repeat(40), attempt: 2};
  const ending = {workflowId: input.workflowId, sourceRunId: input.sourceRunId, mode: input.mode, phase: 'merged'};
  function observe(maxRepairs, result = repaired, completedRun = activeRunId, type = 'autoSinglePr', sliceSource = {sourceRunId: input.sourceRunId}) {
    const v2 = type === 'deliveryCoreV2';
    const core = {engineVersion: 'v2', gateManifest: {manifestDigest: 'f'.repeat(64), entries: []},
      sliceDelivery: {mode: 'split', ...sliceSource}, profileDigest: 'd'.repeat(64), baseSha: 'e'.repeat(40), repository: 'local/mock'};
    const target = {pr: null, sha: item.sha, reportId: 'fixture-A', branch: item.branch, repository: core.repository,
      baseSha: core.baseSha, policyDigest: core.profileDigest};
    const history = {events: [
      event(1, 'WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStartedEventAttributes', {}),
      event(5, 'START_CHILD_WORKFLOW_EXECUTION_INITIATED', 'startChildWorkflowExecutionInitiatedEventAttributes', {workflowId: item.workflowId,
        workflowType: {name: type},
        input: {workflowId: item.workflowId, branch: item.branch, maxRepairs, ...(v2 ? {...core, target} : {candidateSha: item.sha})}}),
      event(7, 'CHILD_WORKFLOW_EXECUTION_STARTED', 'childWorkflowExecutionStartedEventAttributes', {initiatedEventId: '5',
        workflowType: {name: type}, workflowExecution: {workflowId: item.workflowId, runId: activeRunId}}),
      event(16, 'CHILD_WORKFLOW_EXECUTION_COMPLETED', 'childWorkflowExecutionCompletedEventAttributes', {
        workflowType: {name: type}, workflowExecution: {workflowId: item.workflowId, runId: completedRun},
        result: v2 ? {...result, engineVersion: 'v2', target: {...target, sha: result.sha, pr: result.pr}} : result}),
      event(20, 'WORKFLOW_EXECUTION_COMPLETED', 'workflowExecutionCompletedEventAttributes', {result: ending}),
    ]};
    return slicePrProjection(history, input, value => value);
  }
  const complete = observe(1);
  assert.equal(complete.phase, 'merged');
  assert.equal(complete.deliveries[0].sha, item.sha);
  assert.equal(complete.deliveries[0].repairedSha, repaired.sha);
  assert.equal(complete.deliveries[0].completionEventId, 16);
  assert.equal(complete.timeline.find(row => row.eventId === 16).fields.candidateSha, repaired.sha);
  assert.equal(observe(0, {...repaired, sha: item.sha, attempt: 1}).phase, 'merged');
  assert.equal(observe(0).phase, 'needs-attention');
  assert.equal(observe(1, {...repaired, attempt: 1}).phase, 'needs-attention');
  assert.equal(observe(1, repaired, fixtureRunId).phase, 'needs-attention');
  const completeV2 = observe(1, repaired, activeRunId, 'deliveryCoreV2');
  assert.equal(completeV2.phase, 'merged');
  assert.equal(completeV2.deliveries[0].workflowType, 'deliveryCoreV2');
  assert.equal(completeV2.deliveries[0].repairedSha, repaired.sha);
  assert.equal(observe(0, repaired, activeRunId, 'deliveryCoreV2').phase, 'needs-attention');
  assert.equal(observe(1, repaired, activeRunId, 'deliveryCoreV2', {}).phase, 'needs-attention');
  assert.equal(observe(1, repaired, activeRunId, 'deliveryCoreV2', {sourceRunId: activeRunId}).phase, 'needs-attention');
});

test('工作台从原发布队列回读 v2 子 Run 的查询、批准回执和独立的重测及合并证据', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/slice-pr-delivery-combined.json', import.meta.url), 'utf8'));
  const parent = proto.temporal.api.history.v1.History.fromObject({events: fixture.events});
  const child = proto.temporal.api.history.v1.History.fromObject(fixture.childHistory);
  const start = fixture.childHistory.events[0].workflowExecutionStartedEventAttributes;
  const input = JSON.parse(Buffer.from(start.input.payloads[0].data, 'base64'));
  const end = fixture.childHistory.events.at(-1).workflowExecutionCompletedEventAttributes;
  const merged = JSON.parse(Buffer.from(end.result.payloads[0].data, 'base64'));
  const run = {workflowId: input.workflowId, runId: start.originalExecutionRunId, type: 'deliveryCoreV2',
    taskQueue: start.taskQueue.name, status: {name: 'RUNNING'}};
  const parentRun = {workflowId: start.parentWorkflowExecution.workflowId, runId: start.parentWorkflowExecution.runId,
    type: 'slicePrDelivery', taskQueue: start.taskQueue.name, status: {name: 'COMPLETED'}};
  const running = {...merged, phase: 'awaiting-approval', mergeSha: undefined, verdict: 'wait'};
  const temporal = createClient(child, parent, running);
  temporal.executions.splice(0, 2, run, parentRun, {...run, runId: fixtureRunId, taskQueue: 'xieshu-v2-' + run.workflowId});
  temporal.histories.set(run.runId, child);
  temporal.histories.set(parentRun.runId, parent);
  const approvalReceipt = fixture.childHistory.events.find(event => event.workflowExecutionUpdateCompletedEventAttributes?.outcome?.success);
  const source = createLiveDeliverySource({address: 'fixture', connectionFactory: fakeConnection, clientFactory: () => temporal});
  try {
    const rows = await source.list();
    assert.deepEqual(rows.map(item => item.runId).sort(), [run.runId, parentRun.runId].sort());
    assert.equal(rows.find(item => item.runId === run.runId).workflowType, 'deliveryCoreV2');
    const before = await source.read(run.workflowId);
    assert.deepEqual(temporal.queries, ['state']);
    assert.equal(before.phase, 'awaiting-approval');
    assert.equal(before.candidateSha, input.target.sha);
    assert.equal(before.queryStatus, 'confirmed');

    run.status.name = 'COMPLETED';
    const after = await source.read(run.workflowId, run.runId);
    assert.equal(after.phase, 'merged');
    assert.equal(after.mergeSha, merged.mergeSha);
    assert.equal(after.gateEvidence.ci.status, 'passed');
    assert.equal(after.gateEvidence.verification.candidate.attempt, 1);
    assert.equal(after.gateEvidence.verification.premerge.attempt, 2);
    const approved = await source.event(run.workflowId, approvalReceipt.eventId, run.runId);
    assert.equal(approved.fields.status, 'accepted');
    assert.equal(approved.fields.candidateSha, input.target.sha);
    const merge = await source.event(run.workflowId, after.evidenceEvents.merge, run.runId);
    assert.equal(merge.fields.gateId, 'merge-candidate');
    assert.equal(merge.fields.activityType, 'dispatchGateOnce');
    assert.equal(merge.step.output.verdict, 'pass');
    assert.equal(merge.fields.mergeSha, merged.mergeSha);
    const release = await source.read(parentRun.workflowId, parentRun.runId);
    assert.equal(release.phase, 'merged');
    assert.equal(release.deliveries[0].workflowType, 'deliveryCoreV2');
    assert.equal(release.deliveries[0].mergeSha, merged.mergeSha);
    assert.ok(!JSON.stringify([after, merge]).includes(input.workspaceIdentity));

    const read = field => JSON.parse(Buffer.from(field.payloads[0].data, 'base64'));
    const schedules = fixture.childHistory.events.filter(event => event.activityTaskScheduledEventAttributes);
    const scheduled = schedules.find(event => {
      const activity = event.activityTaskScheduledEventAttributes;
      return activity.activityType.name === 'evaluateGate' && read(activity.input)?.gate?.id === 'verified-rerun';
    });
    const completed = fixture.childHistory.events.find(event =>
      event.activityTaskCompletedEventAttributes?.scheduledEventId === scheduled.eventId);
    const {verification} = read(scheduled.activityTaskScheduledEventAttributes.input);
    const observation = read(completed.activityTaskCompletedEventAttributes.result);
    for (const [status, verdict] of [['failed', 'block-for-human'], ['stale', 'block-for-human'], ['pending', 'wait']]) {
      const receipt = status === 'failed' ? {checkUrl: null} : undefined;
      const result = {...observation, verdict, receipt};
      const event = {...completed, activityTaskCompletedEventAttributes: {...completed.activityTaskCompletedEventAttributes,
        result: {payloads: [{metadata: {encoding: 'anNvbi9wbGFpbg=='}, data: Buffer.from(JSON.stringify(result)).toString('base64')}]}}};
      const history = {events: [...fixture.childHistory.events.filter(row => Number(row.eventId) < Number(event.eventId)), event]};
      temporal.histories.set(run.runId, proto.temporal.api.history.v1.History.fromObject(history));
      run.status.name = 'RUNNING';
      const observed = await source.event(run.workflowId, event.eventId, run.runId);
      assert.equal(observed.fields.status, status);
      assert.equal(observed.fields.verificationRunId, verification.runId);
      assert.equal(observed.fields.expectedAttempt, verification.attempt + 1);
      const summary = (await source.read(run.workflowId, run.runId)).gateEvidence.verification.premerge;
      assert.equal(summary.status, status);
      assert.equal(summary.eventId, Number(event.eventId));
      assert.equal(summary.runId, verification.runId);
      assert.equal(summary.expectedAttempt, verification.attempt + 1);
    }
  } finally {
    await source.close();
  }
});

test('普通单从真实门禁清单投影发布、首轮 CI、批准后重测和合并，跳过错误关联的回执', async t => {
  const repository = 'acme/tool';
  const id = 'issue-55-' + createHash('sha256').update(repository).digest('hex').slice(0, 24);
  const taskQueue = 'xieshu-v2-' + id + '-intake';
  const baseBranch = 'main';
  const target = {repository, pr: 12, branch: 'xieshu/' + id, sha: 'b'.repeat(40), baseSha: 'c'.repeat(40),
    policyDigest: 'd'.repeat(64), reportId: 'report-1'};
  const mergeSha = 'e'.repeat(40);
  const approval = {repository, pr: target.pr, sha: target.sha, decisionId: 'decision-12'};
  const verification = {repository, pr: target.pr, headBranch: target.branch, headSha: target.sha, baseBranch,
    baseSha: target.baseSha, testedSha: 'f'.repeat(40), runId: 7001, attempt: 1};
  const events = [];
  const payload = (...args) => ({payloads: args.map(value => ({
    metadata: {encoding: 'anNvbi9wbGFpbg=='}, data: Buffer.from(JSON.stringify(value)).toString('base64'),
  }))});
  function event(type, name, attributes) {
    const eventId = events.length + 1;
    events.push({eventId, eventType: 'EVENT_TYPE_' + type, [name + 'EventAttributes']: attributes});
    return eventId;
  }
  function completed(name, args, result) {
    const scheduledEventId = event('ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduled',
      {activityType: {name}, input: payload(...args)});
    return event('ACTIVITY_TASK_COMPLETED', 'activityTaskCompleted', {scheduledEventId, result: payload(result)});
  }
  function passed(gateId, receipt, context = {}, extra = {}) {
    const gate = issueDeliveryManifest.entries.find(entry => entry.id === gateId);
    const input = {gate, target, instanceId: activeRunId, stage: gate.timing, round: 1,
      manifestDigest: issueDeliveryManifest.manifestDigest, ...context};
    if (gate.kind === 'readonly') {
      return completed('evaluateGate', [input], {...target, verdict: 'pass', evidenceId: 'proof', receipt, ...extra});
    }
    const operationKey = 'delivery-gate:' + String(events.length).padStart(64, '0');
    return completed('dispatchGateOnce', [input, operationKey], {verdict: 'pass', operationKey, receipt, ...extra});
  }
  event('WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStarted', {
    workflowType: {name: 'deliveryCoreV2'}, taskQueue: {name: taskQueue}, originalExecutionRunId: activeRunId,
    input: payload({workflowId: id, issue: 55, engineVersion: 'v2', repository, baseBranch, gateManifest: issueDeliveryManifest,
      profileDigest: 'a'.repeat(64), pathPolicyDigest: target.policyDigest}),
  });
  const candidate = completed('watchDeliveryTarget', [], {...target, pr: null});
  passed('publish-candidate', {pr: target.pr, head: target.sha, needsReadback: true}, {target: {...target, pr: null}});
  const publication = passed('publication-readback');
  const ci = passed('candidate-verification', verification);
  passed('candidate-verification', verification, {instanceId: fixtureRunId});
  passed('candidate-verification', verification, {manifestDigest: '0'.repeat(64)});
  passed('candidate-verification', verification, {}, {sha: '0'.repeat(40)});
  passed('candidate-verification', {...verification, headBranch: 'unrelated'});
  passed('candidate-verification', {...verification, baseSha: '1'.repeat(40)});
  const accepted = event('WORKFLOW_EXECUTION_UPDATE_ACCEPTED', 'workflowExecutionUpdateAccepted',
    {acceptedRequest: {input: {name: 'approve', args: payload(approval)}}});
  event('WORKFLOW_EXECUTION_UPDATE_COMPLETED', 'workflowExecutionUpdateCompleted',
    {acceptedEventId: accepted, outcome: {success: payload({status: 'accepted', pr: target.pr, sha: target.sha})}});
  passed('verification-rerun', {runId: 7001, previousAttempt: 1, expectedAttempt: 2}, {approval, verification});
  const rerun = passed('verified-rerun', {...verification, attempt: 2}, {approval, verification});
  passed('verified-rerun', {...verification, attempt: 3}, {approval, verification});
  const merge = passed('merge-candidate', {mergeSha}, {approval});
  passed('merge-candidate', {mergeSha}, {approval}, {operationKey: 'delivery-gate:' + 'f'.repeat(64)});
  event('WORKFLOW_EXECUTION_COMPLETED', 'workflowExecutionCompleted',
    {result: payload({engineVersion: 'v2', phase: 'merged', target, mergeSha})});
  const temporal = createClient(proto.temporal.api.history.v1.History.fromObject({events}));
  temporal.executions.splice(0, 2, {workflowId: id + '-intake', runId: activeRunId, type: 'deliveryCoreV2',
    taskQueue, status: {name: 'COMPLETED'}, startTime: new Date()});
  const source = createLiveDeliverySource({address: 'fixture', connectionFactory: fakeConnection, clientFactory: () => temporal});
  t.after(() => source.close());
  const record = await source.read(id, activeRunId);
  const evidence = record.gateEvidence;
  assert.equal(record.ciStatus, 'passed');
  assert.deepEqual(record.evidenceEvents, {candidate, ci, merge});
  assert.equal(evidence.publication.eventId, publication);
  assert.equal(evidence.approval.eventId, accepted);
  assert.deepEqual(evidence.merge, {eventId: merge, sha: mergeSha});
  for (const [stage, eventId, attempt] of [['candidate', ci, 1], ['premerge', rerun, 2]]) {
    const checkUrl = 'https://github.com/acme/tool/actions/runs/7001/attempts/' + attempt;
    assert.deepEqual(evidence.verification[stage], {eventId, status: 'passed', runId: 7001, attempt, checkUrl,
      baseSha: target.baseSha, testedSha: verification.testedSha});
    assert.equal((await source.event(id, eventId, activeRunId)).fields.checkUrl, checkUrl);
  }
});

test('工作台在线交付源可列出并只读回读处于审查停损待人工裁决的普通单 PR deliveryCoreV2 Run', async () => {
  const {repository, baseBranch} = parseProject({repository: 'local/.github', baseBranch: '发布/稳定'});
  const issue = 88;
  const id = 'issue-88-' + createHash('sha256').update(repository).digest('hex').slice(0, 24);
  const intakeWorkflowId = id + '-intake';
  const taskQueue = 'xieshu-v2-' + intakeWorkflowId;
  const sha = 'd'.repeat(40);
  const baseSha = 'e'.repeat(40);
  const privateSessionId = '22222222-2222-4222-8222-222222222288';
  const privateWorkspace = 'wt2:local:/private/operator/tree-88';
  const payload = data => ({
    payloads: [{ metadata: { encoding: 'anNvbi9wbGFpbg==' }, data: Buffer.from(JSON.stringify(data)).toString('base64') }],
  });
  const startInput = {
    engineVersion: 'v2',
    workflowId: id,
    repository,
    issue,
    baseBranch,
    profileDigest: 'a'.repeat(64),
    maxReviewRounds: 3,
    gateManifest: { manifestDigest: 'b'.repeat(64), entries: [] },
  };
  const v2History = proto.temporal.api.history.v1.History.fromObject({
    events: [
      {
        eventId: '1',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        workflowExecutionStartedEventAttributes: {
          workflowType: { name: 'deliveryCoreV2' },
          taskQueue: { name: taskQueue },
          originalExecutionRunId: activeRunId,
          input: payload(startInput),
        },
      },
      {
        eventId: '2',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
        activityTaskScheduledEventAttributes: { activityType: { name: 'launchIssueWorkspace' } },
      },
      {
        eventId: '3',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
        activityTaskCompletedEventAttributes: {
          scheduledEventId: '2',
          result: payload({
            status: 'bound',
            binding: {
              input: {
                sessionId: privateSessionId,
                branch: 'xieshu/issue-88',
                baseSha,
                workspaceIdentity: privateWorkspace,
              },
              receipt: {},
            },
          }),
        },
      },
    ],
  });
  const olderRegistrationHistory = proto.temporal.api.history.v1.History.fromObject({
    events: [{
      eventId: '1',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
      workflowExecutionStartedEventAttributes: {
        workflowType: { name: 'issueTaskIntake' },
        taskQueue: { name: taskQueue },
        input: payload({ workflowId: id, repository, issue, baseBranch, profileDigest: 'a'.repeat(64) }),
      },
    }],
  });
  const unpinnedId = 'issue-89-' + createHash('sha256').update(repository).digest('hex').slice(0, 24);
  const unpinnedWorkflowId = unpinnedId + '-intake';
  const unpinnedV2History = proto.temporal.api.history.v1.History.fromObject({
    events: [{
      eventId: '1',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
      workflowExecutionStartedEventAttributes: {
        workflowType: { name: 'deliveryCoreV2' },
        taskQueue: { name: 'xieshu-v2-' + unpinnedWorkflowId },
        input: payload({ ...startInput, issue: 89, workflowId: unpinnedId, profileDigest: undefined }),
      },
    }],
  });
  const breaker = {
    roundCount: 3,
    maxRounds: 3,
    sha,
    delegationId: 'del-cb-88',
    findings: [{
      path: 'src/secret-internal.mjs',
      line: 12,
      side: 'candidate',
      severity: 'blocking',
      trigger: 'SECRET_REVIEW_TRIGGER',
      impact: 'SECRET_REVIEW_IMPACT',
      evidence: 'SECRET_REVIEW_EVIDENCE',
      counterevidence: 'SECRET_REVIEW_COUNTEREVIDENCE',
    }],
    totalFindings: 1,
    omittedFindings: 0,
    advisoryFindings: 2,
    summary: 'src/secret-internal.mjs:12 SECRET_REVIEW_SUMMARY',
    acceptedDecision: null,
  };
  let currentQueryState = {
    engineVersion: 'v2',
    phase: 'awaiting-review-risk-decision',
    verdict: 'block-for-human',
    reason: 'review-round-limit-reached',
    sha,
    pr: null,
    target: { repository, pr: null, branch: 'xieshu/issue-88', sha, baseSha, policyDigest: 'a'.repeat(64) },
    reviewCircuitBreaker: breaker,
  };
  const temporal = createClient(v2History, olderRegistrationHistory);
  const olderRegRunId = fixtureRunId;
  const unpinnedRunId = '33333333-3333-4333-8333-333333333389';
  temporal.executions.splice(
    0,
    2,
    { workflowId: intakeWorkflowId, runId: olderRegRunId, type: 'issueTaskIntake', taskQueue, status: { name: 'COMPLETED' }, startTime: new Date('2026-12-08T10:05:00Z') },
    { workflowId: intakeWorkflowId, runId: activeRunId, type: 'deliveryCoreV2', taskQueue, status: { name: 'RUNNING' }, startTime: new Date('2026-12-08T10:00:00Z') },
    { workflowId: unpinnedWorkflowId, runId: unpinnedRunId, type: 'deliveryCoreV2', taskQueue: 'xieshu-v2-' + unpinnedWorkflowId, status: { name: 'RUNNING' }, startTime: new Date('2026-12-08T10:01:00Z') },
  );
  temporal.histories.set(activeRunId, v2History);
  temporal.histories.set(olderRegRunId, olderRegistrationHistory);
  temporal.histories.set(unpinnedRunId, unpinnedV2History);
  const originalGetHandle = temporal.workflow.getHandle;
  temporal.workflow.getHandle = (wfId, runId) => ({
    ...originalGetHandle(wfId, runId),
    async query(name) {
      temporal.queries.push(name);
      return currentQueryState;
    },
  });

  const source = createLiveDeliverySource({
    address: 'unused-by-test',
    connectionFactory: fakeConnection,
    clientFactory: () => temporal,
  });
  try {
    const listed = await source.list();
    assert.equal(listed.length, 1, 'unpinned fixture without profileDigest must be filtered out');
    assert.equal(listed[0].workflowId, id);
    assert.equal(listed[0].runId, activeRunId, 'preferredRun must select deliveryCoreV2 over issueTaskIntake');
    assert.equal(listed[0].workflowType, 'deliveryCoreV2');
    assert.equal(listed[0].issue, issue);
    assert.equal(listed[0].runs.length, 2);
    assert.equal((await source.event(id, 1, olderRegRunId)).fields.targetBranch, baseBranch);
    assert.equal((await source.event(id, 1, activeRunId)).repository, repository);

    const record = await source.read(id);
    assert.equal(record.targetBranch, baseBranch);
    assert.deepEqual(temporal.queries, ['state']);
    assert.equal(record.workflowId, id);
    assert.equal(record.temporalWorkflowId, intakeWorkflowId);
    assert.equal(record.workflowType, 'deliveryCoreV2');
    assert.equal(record.runId, activeRunId);
    assert.equal(record.issue, issue);
    assert.equal(record.queryStatus, 'confirmed');
    assert.equal(record.phase, 'awaiting-review-risk-decision');
    assert.equal(record.verdict, 'block-for-human');
    assert.equal(record.reason, 'review-round-limit-reached');
    assert.equal(record.candidateSha, sha);
    assert.equal(record.pr, null);
    // B2a: public read model whitelists circuit-breaker metadata only and never leaks reviewer findings/summary text.
    assert.deepEqual(record.reviewCircuitBreaker, {
      sha,
      roundCount: 3,
      maxRounds: 3,
      delegationId: 'del-cb-88',
      totalFindings: 1,
      omittedFindings: 0,
      advisoryFindings: 2,
      acceptedDecision: null,
    });
    assert.equal(Object.hasOwn(record.reviewCircuitBreaker, 'findings'), false);
    assert.equal(Object.hasOwn(record.reviewCircuitBreaker, 'summary'), false);
    const serialized = JSON.stringify(record);
    for (const secret of ['SECRET_REVIEW_TRIGGER', 'SECRET_REVIEW_IMPACT', 'SECRET_REVIEW_EVIDENCE', 'SECRET_REVIEW_COUNTEREVIDENCE', 'SECRET_REVIEW_SUMMARY', privateSessionId, privateWorkspace]) {
      assert.ok(!serialized.includes(secret), `public response must not leak ${secret}`);
    }
    assert.equal(record.binding.branch, 'xieshu/issue-88');
    assert.equal(record.binding.initialHead, baseSha);
    assert.equal(record.binding.sessionFingerprint.length, 12);
    assert.equal(record.binding.workspaceFingerprint.length, 12);
    assert.ok(record.timeline.length >= 3);

    // B2b: awaiting-review phase is accepted and confirmed cleanly.
    currentQueryState = {
      engineVersion: 'v2',
      phase: 'awaiting-review',
      verdict: 'wait',
      reason: 'review-pending',
      sha,
      pr: null,
      target: { repository, pr: null, branch: 'xieshu/issue-88', sha, baseSha, policyDigest: 'a'.repeat(64) },
    };
    const reviewing = await source.read(id, activeRunId);
    assert.equal(reviewing.queryStatus, 'confirmed');
    assert.equal(reviewing.phase, 'awaiting-review');
    assert.equal(reviewing.verdict, 'wait');
    assert.equal(reviewing.reason, 'review-pending');

    // B2a: non-code reason strings (including host paths from realpath/ENOENT) are mapped to safe public codes.
    currentQueryState = {
      engineVersion: 'v2',
      phase: 'awaiting-worktree-reconciliation',
      verdict: 'reconcile-required',
      reason: "ENOENT: no such file or directory, realpath '/home/secret/profile.json'",
      sha: null,
      pr: null,
    };
    const reconciling = await source.read(id, activeRunId);
    assert.equal(reconciling.queryStatus, 'confirmed');
    assert.equal(reconciling.phase, 'awaiting-worktree-reconciliation');
    assert.equal(reconciling.reason, 'worktree-reconciliation-pending');
    assert.ok(!JSON.stringify(reconciling).includes('/home/secret/profile.json'));

    currentQueryState = {
      engineVersion: 'v2',
      phase: 'publishing',
      verdict: 'block-for-human',
      reason: 'unexpected failure at /var/private/runtime.sqlite',
      sha,
      pr: null,
      target: { repository, pr: null, branch: 'xieshu/issue-88', sha, baseSha, policyDigest: 'a'.repeat(64) },
    };
    const redacted = await source.read(id, activeRunId);
    assert.equal(redacted.queryStatus, 'confirmed');
    assert.equal(redacted.reason, 'internal-reason-redacted');
    assert.ok(!JSON.stringify(redacted).includes('/var/private/runtime.sqlite'));

    // TD-02 AC4: history-budget-paused is a safe public reason code and passes through unredacted.
    currentQueryState = {
      engineVersion: 'v2',
      phase: 'checking-ci',
      verdict: 'read-unavailable',
      reason: 'history-budget-paused',
      sha,
      pr: 7,
      target: { repository, pr: 7, branch: 'xieshu/issue-88', sha, baseSha, policyDigest: 'a'.repeat(64) },
    };
    const budgetPaused = await source.read(id, activeRunId);
    assert.equal(budgetPaused.queryStatus, 'confirmed');
    assert.equal(budgetPaused.phase, 'checking-ci');
    assert.equal(budgetPaused.verdict, 'read-unavailable');
    assert.equal(budgetPaused.reason, 'history-budget-paused');

    // Advisory 1: recoverIssueWorkspace binds initialHead to original baseSha even when state.target.baseSha advances.
    const originalBaseSha = '1'.repeat(40);
    const advancedBaseSha = '2'.repeat(40);
    const recoveredHistory = proto.temporal.api.history.v1.History.fromObject({
      events: [
        {
          eventId: '1',
          eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
          workflowExecutionStartedEventAttributes: {
            workflowType: { name: 'deliveryCoreV2' },
            taskQueue: { name: taskQueue },
            originalExecutionRunId: activeRunId,
            input: payload(startInput),
          },
        },
        {
          eventId: '2',
          eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
          activityTaskScheduledEventAttributes: { activityType: { name: 'recoverIssueWorkspace' } },
        },
        {
          eventId: '3',
          eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
          activityTaskCompletedEventAttributes: {
            scheduledEventId: '2',
            result: payload({
              status: 'bound',
              binding: {
                input: {
                  sessionId: privateSessionId,
                  branch: 'xieshu/issue-88-recovered',
                  baseSha: originalBaseSha,
                  workspaceIdentity: privateWorkspace,
                },
                receipt: {},
              },
            }),
          },
        },
      ],
    });
    temporal.histories.set(activeRunId, recoveredHistory);
    currentQueryState = {
      engineVersion: 'v2',
      phase: 'awaiting-review',
      verdict: 'wait',
      reason: 'review-pending',
      sha,
      pr: null,
      target: { repository, pr: null, branch: 'xieshu/issue-88-recovered', sha, baseSha: advancedBaseSha, policyDigest: 'a'.repeat(64) },
    };
    const recovered = await source.read(id, activeRunId);
    assert.equal(recovered.binding.branch, 'xieshu/issue-88-recovered');
    assert.equal(recovered.binding.initialHead, originalBaseSha, 'initialHead must retain bound baseSha, not advanced target.baseSha');
    assert.equal(recovered.binding.sessionFingerprint.length, 12);
    assert.equal(recovered.binding.workspaceFingerprint.length, 12);
    assert.ok(!JSON.stringify(recovered).includes(privateSessionId));
    assert.ok(!JSON.stringify(recovered).includes(privateWorkspace));

    // When no workspace bind receipt exists in history, initialHead stays null rather than misusing target.baseSha.
    const unboundHistory = proto.temporal.api.history.v1.History.fromObject({
      events: [recoveredHistory.events[0].toJSON()],
    });
    temporal.histories.set(activeRunId, unboundHistory);
    const unbound = await source.read(id, activeRunId);
    assert.equal(unbound.binding.initialHead, null);
    assert.equal(unbound.binding.branch, 'xieshu/issue-88-recovered');

    // A state whose target.repository does not match the bound input is rejected cleanly.
    currentQueryState = { ...currentQueryState, target: { ...currentQueryState.target, repository: 'other/repo' } };
    const mismatched = await source.read(id, activeRunId);
    assert.equal(mismatched.queryStatus, 'unavailable');
    assert.equal(mismatched.phase, null);
    assert.equal(mismatched.reviewCircuitBreaker, undefined);
  } finally {
    await source.close();
  }
});
