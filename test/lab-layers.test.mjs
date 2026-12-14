import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { projectLayerTrace } from '../packages/experiment-trace/layers.mjs';
import { initialPushReplayEvidence } from '../packages/experiment-trace/initial-publication-replay.mjs';

const sha = letter => letter.repeat(40);
const payload = value => ({ payloads: [{ metadata: { encoding: Buffer.from('json/plain').toString('base64') }, data: Buffer.from(JSON.stringify(value)).toString('base64') }] });
const payloadArgs = (...args) => ({ payloads: args.map(value => payload(value).payloads[0]) });
function add(events, eventId, eventType, attrs = {}) {
  const attrName = eventType.replace('EVENT_TYPE_', '').toLowerCase().split('_')
    .map((part, index) => index ? part[0].toUpperCase() + part.slice(1) : part).join('') + 'EventAttributes';
  events.push({ eventId: String(eventId), eventType, [attrName]: attrs });
}
function activity(events, { scheduled, started, completed, name, input = [], result, attempt = 1, failure }) {
  add(events, scheduled, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', {
    activityId: String(scheduled), activityType: { name }, input: Array.isArray(input?.payloads) ? input : payload(input),
    retryPolicy: { maximumAttempts: 3 }, scheduleToStartTimeout: { seconds: '10' }, startToCloseTimeout: { seconds: '30' },
  });
  if (started !== undefined) add(events, started, 'EVENT_TYPE_ACTIVITY_TASK_STARTED', { scheduledEventId: String(scheduled), attempt });
  if (completed !== undefined) add(events, completed, failure
    ? 'EVENT_TYPE_ACTIVITY_TASK_FAILED'
    : 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', {
      scheduledEventId: String(scheduled), startedEventId: String(started),
      ...(result === undefined ? {} : { result: payload(result) }),
      ...(failure ? { failure: payload(failure) } : {}),
    });
}
function historyFixture() {
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', { input: payload({
    workflowId: 'PRIVATE-WORKFLOW', repository: 'PRIVATE/REPOSITORY', branch: 'PRIVATE/BRANCH',
    workspaceIdentity: 'PRIVATE-IDENTITY', sessionId: 'PRIVATE-SESSION', baseSha: sha('0'), maxRepairs: 1,
  }) });
  add(events, 2, 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED', { attempt: 1 });
  add(events, 3, 'EVENT_TYPE_WORKFLOW_TASK_STARTED', { scheduledEventId: '2', attempt: 1 });
  add(events, 4, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { scheduledEventId: '2', startedEventId: '3' });
  activity(events, { scheduled: 5, started: 6, completed: 7, name: 'readCandidate', attempt: 2,
    input: payloadArgs({ workflowId: 'PRIVATE-WORKFLOW', baseSha: sha('0'), sessionId: 'PRIVATE-SESSION' }, sha('0')),
    result: { sha: sha('a'), reportId: 'PRIVATE-REPORT' } });
  activity(events, { scheduled: 8, started: 9, completed: 10, name: 'publishCandidate',
    input: payloadArgs({ repository: 'PRIVATE/REPOSITORY' }, sha('a')), result: { pr: 42, head: sha('a') } });
  activity(events, { scheduled: 11, started: 12, completed: 13, name: 'inspectCandidate',
    input: payloadArgs({}, 42, sha('a')), result: { status: 'passed', head: sha('a'), checkUrl: 'https://private/path', summary: 'PRIVATE MESSAGE' } });
  activity(events, { scheduled: 14, started: 15, completed: 16, name: 'sendFeedback',
    input: payloadArgs({}, { key: 'PRIVATE-KEY', sha: sha('a'), pr: 42, checkUrl: 'https://private/path', summary: 'PRIVATE MESSAGE' }),
    result: { messageId: 'PRIVATE-MESSAGE-ID' } });
  add(events, 17, 'EVENT_TYPE_TIMER_STARTED', { timerId: 'PRIVATE-TIMER', startToFireTimeout: { seconds: '5' } });
  add(events, 18, 'EVENT_TYPE_TIMER_FIRED', { startedEventId: '17' });
  add(events, 19, 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED', { acceptedRequest: { input: {
    name: 'approve', args: payload([{ repository: 'PRIVATE/REPOSITORY', pr: 42, sha: sha('a'), decisionId: 'PRIVATE-DECISION' }]),
  } } });
  activity(events, { scheduled: 20, started: 21, completed: 22, name: 'mergeCandidate',
    input: payloadArgs({ approval: { repository: 'PRIVATE/REPOSITORY', pr: 42, sha: sha('a'), decisionId: 'PRIVATE-DECISION' } }, 42, sha('a')),
    result: { mergeSha: sha('f') } });
  add(events, 23, 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED', { acceptedEventId: '19', outcome: { success: payload({ mergeSha: sha('f') }) } });
  add(events, 24, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', { result: payload({ phase: 'merged' }) });
  return { events: events.reverse() };
}
function adapterObservations() {
  return {
    '5': [
      { title: '读取工作树绑定', input: { workflowId: 'PRIVATE-WORKFLOW' }, decision: '返回模拟身份与项目绑定', output: {
        simulated: true, identityMatched: true, repositoryMatched: true, worktreeMatched: true,
        path: '/PRIVATE/PATH', sessionId: 'PRIVATE-SESSION',
      } },
      { title: '列举会话数', input: { workflowId: 'PRIVATE-WORKFLOW' }, decision: '返回唯一模拟会话', output: {
        simulated: true, count: 1, matchingCount: 1, worktreeBoundCount: 1,
      } },
      { title: '回读会话位置', input: { workflowId: 'PRIVATE-WORKFLOW' }, decision: '返回模拟工作树位置', output: {
        simulated: true, sessionMatched: true, worktreePlaceCount: 1, matchingWorktreePlaceCount: 1,
      } },
      { title: '读取 Git HEAD', input: { workflowId: 'PRIVATE-WORKFLOW' }, decision: '返回模拟候选 SHA', output: { simulated: true, sha: sha('a'), shaMatches: true } },
      { title: '适配器候选判定', input: { workflowId: 'PRIVATE-WORKFLOW', previousSha: sha('0'), proposedSha: sha('a') }, decision: '适配器返回候选', output: {
        simulated: true, status: 'accepted', candidateSha: sha('a'), reportId: 'PRIVATE-REPORT',
      } },
    ],
    '20': [
      { title: '执行真实候选合并门禁', input: {
        workflowId: 'PRIVATE-WORKFLOW', repository: 'PRIVATE/REPOSITORY', pr: 42, candidateSha: sha('a'),
        approvalPresent: true, approvalRepositoryMatched: true, approvalPrMatched: true,
        approvalShaMatched: true, decisionIdPresent: true, headSource: 'local-fixture', ciSource: 'local-fixture',
      }, decision: '门禁准入', output: {
        simulated: true, verdict: 'eligible', headMatchesCandidate: true, ciStatus: 'passed', ciHeadMatchesCandidate: true,
      } },
      { title: '反例探针：过期候选 SHA', input: { workflowId: 'PRIVATE-WORKFLOW', repository: 'PRIVATE/REPOSITORY', pr: 42, candidateSha: sha('a') }, decision: '探针观察到预期拒绝', output: { simulated: true, probe: '过期 SHA', expected: 'stale-candidate', verdict: 'stale-candidate' } },
      { title: '反例探针：缺少人工授权', input: { workflowId: 'PRIVATE-WORKFLOW', repository: 'PRIVATE/REPOSITORY', pr: 42, candidateSha: sha('a') }, decision: '探针观察到预期拒绝', output: { simulated: true, probe: '未授权', expected: 'missing-approval', verdict: 'missing-approval' } },
      { title: '反例探针：CI 未通过', input: { workflowId: 'PRIVATE-WORKFLOW', repository: 'PRIVATE/REPOSITORY', pr: 42, candidateSha: sha('a') }, decision: '探针观察到预期拒绝', output: { simulated: true, probe: '失败 CI', expected: 'unverified-candidate', verdict: 'unverified-candidate' } },
    ],
  };
}

const environment = { mode: 'local-mock', domain: 'fixture', engine: 'Temporal' };

test('pre-publish review reads and watches belong to the appropriate report layers', () => {
  const candidate = sha('a');
  const snapshot = {head: candidate, review: {sha: candidate, status: 'completed'}};
  const events = [];
  activity(events, {scheduled: 1, started: 2, completed: 3, name: 'readPrePublishReview',
    input: payloadArgs({}, candidate), result: snapshot});
  activity(events, {scheduled: 4, started: 5, completed: 6, name: 'watchPrePublishReview',
    input: payloadArgs({}, candidate, snapshot), result: true});
  const {rows} = projectLayerTrace({history: {events}, environment});
  assert.deepEqual(rows.map(({layer, title}) => [layer, title]), [
    ['engine', '核对发布前审查与 HEAD已调度'],
    ['engine', '核对发布前审查与 HEAD已启动'],
    ['domain', '核对发布前审查与 HEAD结果'],
    ['engine', '观察发布前审查与 HEAD已调度'],
    ['engine', '观察发布前审查与 HEAD已启动'],
    ['pattern', '观察发布前审查与 HEAD结果'],
  ]);
  assert.equal(rows[2].input.candidateSha, candidate);
  assert.deepEqual(rows[2].output, {head: candidate, headMatches: true, status: 'completed'});
  assert.equal(rows[5].input.candidateSha, candidate);
  assert.deepEqual(rows[5].output, {recheck: true});
});

test('projects every Temporal event in numeric order with linked business facts and technical task rows', () => {
  const history = historyFixture();
  const trace = projectLayerTrace({ history, state: { phase: 'merged' }, environment, scenario: 'PRIVATE-SCENARIO' });
  assert.equal(trace.coverage, 'history');
  assert.equal(trace.phase, 'merged');
  assert.deepEqual(trace.rows.map(row => row.eventId), Array.from({ length: 24 }, (_, index) => String(index + 1)));
  assert.equal(trace.rows.length, history.events.length);
  assert.ok(trace.rows.filter(row => row.stage.startsWith('workflow-task-')).every(row => row.technical));
  const read = trace.rows.find(row => row.eventId === '7');
  assert.equal(read.layer, 'pattern');
  assert.equal(read.input.previousSha, sha('0'));
  assert.equal(read.output.candidateSha, sha('a'));
  assert.deepEqual(read.relatedEventIds, ['5', '6']);
  assert.equal(read.evidence, 'simulation');
  const publish = trace.rows.find(row => row.eventId === '10');
  assert.equal(publish.layer, 'domain');
  assert.equal(publish.output.pr, 42);
  assert.match(publish.decision, /请求候选 SHA 一致/);
  const inspect = trace.rows.find(row => row.eventId === '13');
  assert.equal(inspect.output.ciStatus, 'passed');
  assert.equal(inspect.output.headSha, sha('a'));
  const feedback = trace.rows.find(row => row.eventId === '16');
  assert.equal(feedback.output.receiptPresent, true);
  assert.equal(feedback.layer, 'pattern');
  const timer = trace.rows.find(row => row.eventId === '17');
  assert.equal(timer.output.intervalSeconds, 5);
  assert.deepEqual(timer.relatedEventIds, ['18']);
  const timerFired = trace.rows.find(row => row.eventId === '18');
  assert.deepEqual(timerFired.relatedEventIds, ['17']);
  const merge = trace.rows.find(row => row.eventId === '22');
  assert.equal(merge.layer, 'domain');
  assert.equal(merge.input.approvalSha, sha('a'));
  assert.equal(merge.output.mergeSha, sha('f'));
  assert.match(merge.decision, /adapter 内部授权校验不由此历史证明/);
  const update = trace.rows.find(row => row.eventId === '23');
  assert.equal(update.output.mergeSha, sha('f'));
  const serialized = JSON.stringify(trace);
  for (const secret of ['PRIVATE-WORKFLOW', 'PRIVATE/REPOSITORY', 'PRIVATE/BRANCH', 'PRIVATE-SESSION', 'PRIVATE-REPORT', 'PRIVATE-KEY', 'PRIVATE-MESSAGE', 'PRIVATE-DECISION', 'private/path']) {
    assert.equal(serialized.includes(secret), false, `must omit ${secret}`);
  }
});

test('attaches measured adapter observations with safe, checkable values including all three gate counterexamples', () => {
  const trace = projectLayerTrace({ history: historyFixture(), state: { phase: 'merged' }, environment, adapterObservations: adapterObservations() });
  const candidate = trace.rows.find(row => row.eventId === '7');
  assert.equal(candidate.evidence, 'adapter');
  assert.equal(candidate.details.length, 5);
  assert.equal(candidate.details[0].title, '读取工作树绑定');
  assert.deepEqual(candidate.details[0].output, { simulated: true, identityMatched: true, repositoryMatched: true, worktreeMatched: true });
  assert.equal(candidate.details[1].title, '列举会话数');
  assert.deepEqual(candidate.details[1].output, { simulated: true, count: 1, matchingCount: 1, worktreeBoundCount: 1 });
  assert.equal(candidate.details[2].title, '回读会话位置');
  assert.deepEqual(candidate.details[2].output, { simulated: true, sessionMatched: true, worktreePlaceCount: 1, matchingWorktreePlaceCount: 1 });
  assert.deepEqual(candidate.details[3].output, { simulated: true, sha: sha('a'), shaMatches: true });
  assert.deepEqual(candidate.details[4].input, { previousSha: sha('0'), proposedSha: sha('a') });
  const merge = trace.rows.find(row => row.eventId === '22');
  assert.equal(merge.evidence, 'adapter');
  assert.deepEqual(merge.details[0].output, {
    simulated: true, verdict: 'eligible', headMatchesCandidate: true, ciStatus: 'passed', ciHeadMatchesCandidate: true,
  });
  assert.equal(merge.details[0].input.decisionIdPresent, true);
  assert.deepEqual(merge.details.slice(1).map(detail => [detail.output.expected, detail.output.verdict]), [
    ['stale-candidate', 'stale-candidate'],
    ['missing-approval', 'missing-approval'],
    ['unverified-candidate', 'unverified-candidate'],
  ]);
  const serialized = JSON.stringify(trace);
  for (const secret of ['PRIVATE-WORKFLOW', 'PRIVATE-REPOSITORY', 'PRIVATE/PATH', 'PRIVATE-SESSION', 'PRIVATE-REPORT', 'PRIVATE-DECISION']) {
    assert.equal(serialized.includes(secret), false, `must omit ${secret}`);
  }
});

test('links an explicitly completed same-SHA null reread to its one acknowledged feedback', () => {
  const sessionId = '12345678-1234-1234-1234-123456789abc';
  const sessionFingerprint = createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
  const candidateSha = sha('d');
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', { input: payload({
    workflowId: 'publish-duplicate', repository: 'example/pilot', branch: 'topic', baseBranch: 'main',
    workspaceIdentity: 'workspace-1', sessionId, baseSha: sha('0'),
  }) });
  activity(events, { scheduled: 2, started: 3, completed: 4, name: 'readCandidate',
    input: payloadArgs({ workflowId: 'publish-duplicate', sessionId, repository: 'example/pilot', branch: 'topic', workspaceIdentity: 'workspace-1' }, sha('0')),
    result: { sha: candidateSha, reportId: 'entry-1' } });
  activity(events, { scheduled: 5, started: 6, completed: 7, name: 'sendFeedback',
    input: payloadArgs({ workflowId: 'publish-duplicate', sessionId }, {
      key: 'failed-candidate', sha: candidateSha, pr: 42, checkUrl: 'https://example.invalid/ci', summary: 'failed',
    }), result: { messageId: 'message-1' } });
  activity(events, { scheduled: 8, started: 9, completed: 10, name: 'readCandidate',
    input: payloadArgs({ workflowId: 'publish-duplicate', sessionId, repository: 'example/pilot', branch: 'topic', workspaceIdentity: 'workspace-1' }, candidateSha),
    result: null });

  const adapterObservations = {
    '5': [{ title: 'Orca 外部反馈传输', decision: '已发送并返回回执', input: {}, output: {
      targetSessionId: sessionId, operationId: 'operation-1',
      simulated: true, candidateSha, sendCount: 1, acknowledgement: 'received', phase: 'initial',
    } }],
    '8': [
      { title: '回读最终候选', decision: '返回模拟完成态与候选标记', input: {}, output: {
        simulated: true, sessionMatched: true, state: 'done', entryCount: 1, finalCandidateMatched: true, candidateSha,
      } },
      { title: '适配器候选判定', decision: '适配器返回空值', input: {
        previousSha: candidateSha, proposedSha: candidateSha,
      }, output: { simulated: true, status: 'null' } },
    ],
  };
  const duplicateReadObservation = {
    activityId: '8', workflowId: 'publish-duplicate', sessionId, workspaceIdentity: 'workspace-1',
    previousSha: candidateSha, proposedSha: candidateSha, returnedSha: null, completedEventId: '10',
  };
  const trace = projectLayerTrace({ history: { events }, state: { phase: 'awaiting-repair-candidate' },
    environment: { mode: 'local-mock' }, scenario: 'publish-duplicate', adapterObservations, duplicateReadObservation });
  const read = trace.rows.find(row => row.eventId === '10');
  assert.equal(read.output.repeatedCandidateSha, candidateSha);
  assert.equal(read.output.priorFeedbackSendCount, 1);
  assert.equal(read.output.priorFeedbackEventId, '7');
  assert.ok(read.relatedEventIds.includes('7'));
  assert.ok(read.relatedEventIds.includes('5'));
  assert.match(read.decision, /此前对应的失败反馈已发送一次并取得回执/);

  const unsupported = projectLayerTrace({ history: { events }, scenario: 'publish-duplicate', adapterObservations,
    duplicateReadObservation: { ...duplicateReadObservation, completedEventId: '9' } });
  assert.equal(unsupported.rows.find(row => row.eventId === '10').output.repeatedCandidateSha, undefined);

  const mismatchedSession = projectLayerTrace({ history: { events }, scenario: 'publish-duplicate', adapterObservations,
    duplicateReadObservation: { ...duplicateReadObservation, sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } });
  assert.equal(mismatchedSession.rows.find(row => row.eventId === '10').output.repeatedCandidateSha, undefined);

  const twoFeedbackEvents = events.map(event => JSON.parse(JSON.stringify(event)));
  for (const event of twoFeedbackEvents) {
    if (Number(event.eventId) >= 8) event.eventId = String(Number(event.eventId) + 3);
    for (const key of ['activityTaskStartedEventAttributes', 'activityTaskCompletedEventAttributes']) {
      const attrs = event[key];
      if (!attrs) continue;
      if (Number(attrs.scheduledEventId) >= 8) attrs.scheduledEventId = String(Number(attrs.scheduledEventId) + 3);
      if (Number(attrs.startedEventId) >= 8) attrs.startedEventId = String(Number(attrs.startedEventId) + 3);
    }
  }
  activity(twoFeedbackEvents, { scheduled: 8, started: 9, completed: 10, name: 'sendFeedback',
    input: payloadArgs({ workflowId: 'publish-duplicate', sessionId }, {
      key: 'failed-candidate-retry', sha: candidateSha, pr: 42, checkUrl: 'https://example.invalid/ci', summary: 'failed',
    }), result: { messageId: 'message-2' } });
  const twoFeedbackObservations = { ...adapterObservations,
    '8': [{ title: 'Orca 外部反馈传输', decision: '已发送并返回回执', input: {}, output: {
      targetSessionId: sessionId, operationId: 'operation-2',
      simulated: true, candidateSha, sendCount: 1, acknowledgement: 'received', phase: 'initial',
    } }],
  };
  const repeatedObservation = { ...duplicateReadObservation, activityId: '11', completedEventId: '13' };
  const ambiguousFeedback = projectLayerTrace({ history: { events: twoFeedbackEvents }, scenario: 'publish-duplicate',
    adapterObservations: { ...twoFeedbackObservations, '11': adapterObservations['8'] }, duplicateReadObservation: repeatedObservation });
  assert.equal(ambiguousFeedback.rows.find(row => row.eventId === '13').output.repeatedCandidateSha, undefined);
});

test('keeps failed, timed out, cancelled-pending, missing-result, unknown activity and retry facts distinct', () => {
  const events = [];
  activity(events, { scheduled: 1, started: 2, completed: 4, name: 'sendFeedback', attempt: 3,
    input: payloadArgs({}, { sha: sha('b'), pr: 8, summary: 'secret' }), failure: { message: 'PRIVATE FAILURE' } });
  add(events, 3, 'EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED', { scheduledEventId: '1' });
  add(events, 5, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', { activityId: 'new', activityType: { name: 'unmappedActivity' }, retryPolicy: { maximumAttempts: 4 } });
  add(events, 6, 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT', { scheduledEventId: 'missing-schedule', failure: { message: 'PRIVATE TIMEOUT' } });
  add(events, 7, 'EVENT_TYPE_TIMER_FIRED', { startedEventId: 'missing-timer' });
  const trace = projectLayerTrace({ history: { events }, environment: { mode: 'mock', domain: 'mock' } });
  assert.match(trace.rows.find(row => row.eventId === '3').outcome, /已请求取消/);
  assert.equal(trace.rows.find(row => row.eventId === '3').layer, 'engine');
  const failedFeedback = trace.rows.find(row => row.eventId === '4');
  assert.equal(failedFeedback.layer, 'pattern');
  assert.deepEqual(failedFeedback.output, { receiptObserved: false });
  assert.match(failedFeedback.decision, /不能证明远端是否收到/);
  const unknownSchedule = trace.rows.find(row => row.eventId === '5');
  assert.equal(unknownSchedule.layer, 'engine');
  assert.equal(unknownSchedule.output.attemptLimit, 4);
  const missingTerminal = trace.rows.find(row => row.eventId === '6');
  assert.equal(missingTerminal.evidence, 'unknown');
  assert.match(missingTerminal.decision, /没有该 Activity 的领域映射/);
  assert.equal(trace.rows.find(row => row.eventId === '7').input.intervalSeconds, undefined);
  assert.equal(JSON.stringify(trace).includes('PRIVATE FAILURE'), false);
  assert.equal(JSON.stringify(trace).includes('PRIVATE TIMEOUT'), false);
});

test('supports protobuf numeric and camelCase event type representations and preserves unknown events', () => {
  const history = { events: [
    { eventId: 5, eventType: 41, workflowExecutionUpdateAcceptedEventAttributes: { acceptedRequest: { input: { name: 'approve', args: payloadArgs({ pr: 42, sha: sha('c') }) } } } },
    { eventId: 3, eventType: 12, activityTaskCompletedEventAttributes: { scheduledEventId: '1', result: payload({ sha: sha('c') }) } },
    { eventId: 2, eventType: 'activityTaskStarted', activityTaskStartedEventAttributes: { scheduledEventId: '1', attempt: 1 } },
    { eventId: 1, eventType: 10, activityTaskScheduledEventAttributes: { activityId: '7', activityType: { name: 'readCandidate' }, input: payloadArgs({}, sha('0')) } },
    { eventId: 4, eventType: 'EVENT_TYPE_FUTURE_EXPANSION', futureEventAttributes: { privateText: 'HIDE ME' } },
  ] };
  const trace = projectLayerTrace({ history, environment: { mode: 'simulation' } });
  assert.deepEqual(trace.rows.map(row => row.eventId), ['1', '2', '3', '4', '5']);
  assert.equal(trace.rows[2].output.candidateSha, sha('c'));
  assert.equal(trace.rows[3].evidence, 'unknown');
  assert.equal(trace.rows[4].stage, 'workflow-execution-update-accepted');
  assert.equal(trace.rows[4].input.approvalSha, sha('c'));
  assert.equal(JSON.stringify(trace).includes('HIDE ME'), false);
});

test('returns missing coverage without raw history and derives terminal phase when state is unavailable', () => {
  assert.deepEqual(projectLayerTrace({ state: { phase: 'awaiting-approval' } }), { coverage: 'missing', rows: [], phase: 'awaiting-approval' });
  assert.deepEqual(projectLayerTrace({ history: { events: [] } }), { coverage: 'missing', rows: [], phase: null });
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', { result: payload({ phase: 'merged' }) });
  assert.equal(projectLayerTrace({ history: { events } }).phase, 'merged');
  add(events, 2, 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED', {});
  assert.equal(projectLayerTrace({ history: { events } }).phase, 'terminated');
});

test('connects an observed feedback write and explicit recovery to the same failed Activity', () => {
  const events = [];
  const sessionId = '00000000-0000-4000-8000-000000000011';
  const operationId = 'da151d05-78a5-59f7-83fd-1afbe3859222';
  const operationKey = 'PRIVATE-FEEDBACK-KEY';
  const receipt = { key: operationKey, sha: sha('e'), pr: 42 };
  activity(events, { scheduled: 1, started: 2, completed: 3, name: 'sendFeedback',
    input: payloadArgs({ sessionId }, receipt), failure: 'acknowledgement lost' });
  add(events, 4, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', { result: payload({ phase: 'reconciliation-required' }) });
  const feedback = { sessionId, candidateSha: receipt.sha, operationKey };
  const observations = { '1': [
    { title: 'Orca 外部反馈传输', input: feedback, decision: '已发送，模拟回执丢失',
      output: { targetSessionId: sessionId, operationId, sendCount: 1, acknowledgement: 'lost' } },
    { title: '适配器反馈状态', input: feedback, decision: '发送结果待核对',
      output: { status: 'pending', operationId, sendCount: 1 } },
  ] };
  const check = { title: '沿原操作键核对反馈回执', operationKey,
    output: { workerRestarted: true, activityId: '1', phase: 'reconciliation-required', operationId,
      sendCountBefore: 1, sendCount: 1, status: 'complete', messageIdMatched: true } };
  const trace = projectLayerTrace({ history: { events }, adapterObservations: observations,
    recoveryObservations: [check, { ...check, operationKey: 'wrong' }, { ...check, title: 'PRIVATE-TITLE' }] });
  assert.equal(trace.rows.length, events.length + 1);
  const failed = trace.rows.find(row => row.eventId === '3');
  assert.equal(failed.evidence, 'adapter');
  assert.equal(failed.input.candidateSha, receipt.sha);
  assert.match(failed.input.boundSessionFingerprint, /^[a-f0-9]{12}$/);
  assert.equal(failed.output.targetSessionFingerprint, failed.input.boundSessionFingerprint);
  assert.equal(failed.output.acknowledgement, 'lost');
  assert.equal(failed.output.intentState, 'pending');
  assert.equal(failed.output.sendCount, 1);
  assert.match(failed.decision, /回执丢失/);
  const recovery = trace.rows.at(-1);
  assert.equal(recovery.eventId, null);
  assert.deepEqual(recovery.relatedEventIds, ['1', '3', '4']);
  assert.equal(recovery.evidence, 'scenario');
  assert.equal(recovery.input.candidateSha, receipt.sha);
  assert.match(recovery.input.operationFingerprint, /^[a-f0-9]{12}$/);
  assert.equal(recovery.input.operationFingerprint, failed.output.operationFingerprint);
  assert.equal(recovery.output.sendCountBefore, 1);
  assert.equal(recovery.output.sendCount, 1);
  assert.equal(recovery.output.phase, 'reconciliation-required');
  assert.equal(recovery.output.intentState, 'complete');
  assert.match(recovery.decision, /历史消息与持久回执/);
  const json = JSON.stringify(trace);
  for (const raw of [sessionId, operationId, operationKey, 'PRIVATE-TITLE']) assert.ok(!json.includes(raw));
});

test('distinguishes a pending readback with missing feedback from a later match for the same operation', () => {
  const events = [];
  const sessionId = '00000000-0000-4000-8000-000000000011';
  const operationKey = 'PRIVATE-RECONCILIATION-KEY';
  add(events, 23, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', {
    activityType: { name: 'sendFeedback' }, activityId: '4', input: payloadArgs({ sessionId }, { key: operationKey, sha: sha('e'), pr: 42 }),
  });
  add(events, 25, 'EVENT_TYPE_ACTIVITY_TASK_FAILED', { scheduledEventId: '23', identity: 'initial' });
  add(events, 28, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { identity: 'resumed' });
  add(events, 29, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', {
    workflowTaskCompletedEventId: '28', result: payload({ phase: 'reconciliation-required' }),
  });

  const check = {
    title: '沿原操作键核对反馈回执', operationKey, output: {
      workerRestarted: true, activityId: '4', phase: 'reconciliation-required', resumedTaskEventId: '28',
      operationId: 'da151d05-78a5-59f7-83fd-1afbe3859222', sendCountBefore: 1, sendCount: 1,
    },
  };
  const readback = (status, matched) => ({
    ...check, output: { ...check.output, status, historyBodyMatched: matched, messageIdMatched: matched },
  });
  const trace = projectLayerTrace({ history: { events }, recoveryObservations: [readback('pending', false), readback('complete', true)] });
  const [missing, matched] = trace.rows.filter(row => row.evidence === 'scenario');
  assert.equal(missing.title, '原会话缺少匹配的反馈消息');
  assert.equal(missing.outcome, '本地回执仍为待核对');
  assert.match(missing.decision, /可见历史中缺少与反馈正文匹配的消息/);
  assert.equal(matched.title, check.title);
  assert.deepEqual(missing.input, matched.input);
  assert.equal(missing.output.intentState, 'pending');
  assert.equal(matched.output.intentState, 'complete');
  assert.equal(missing.output.historyBodyMatched, false);
  assert.equal(matched.output.historyBodyMatched, true);
  const unmeasured = projectLayerTrace({ history: { events }, recoveryObservations: [{
    ...check, output: { ...check.output, status: 'pending', messageIdMatched: false },
  }] }).rows.at(-1);
  assert.equal(unmeasured.title, check.title);
  assert.equal(Object.hasOwn(unmeasured.output, 'historyBodyMatched'), false);

  for (const row of [missing, matched]) {
    assert.equal(row.layer, 'pattern');
    assert.equal(row.eventId, null);
    assert.deepEqual(row.relatedEventIds, ['23', '25', '28', '29']);
    assert.equal(row.output.phase, 'reconciliation-required');
    assert.equal(row.output.sendCountBefore, 1);
    assert.equal(row.output.sendCount, 1);
  }
});

test('projects read-only feedback checks with the failed candidate and the original send event', () => {
  const events = [];
  const session = { workflowId: 'test', sessionId: '00000000-0000-4000-8000-000000000011' };
  const feedback = { key: 'private-key', pr: 42, sha: sha('e'), summary: 'private-feedback' };
  const input = payloadArgs(session, feedback);
  add(events, 1, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', { activityType: { name: 'sendFeedback' }, input });
  add(events, 2, 'EVENT_TYPE_ACTIVITY_TASK_FAILED', { scheduledEventId: '1' });
  for (const [id, result] of [[3, { status: 'pending' }], [6, { status: 'confirmed', messageId: 'private-id' }]]) {
    activity(events, { scheduled: id, started: id + 1, completed: id + 2, name: 'reconcileFeedback', input, result });
  }
  activity(events, { scheduled: 9, completed: 10, name: 'reconcileFeedback',
    input: payloadArgs(session, { ...feedback, key: 'different' }), result: { status: 'confirmed' } });
  const trace = projectLayerTrace({ history: { events }, state: { phase: 'awaiting-feedback-reconciliation' } });
  const results = trace.rows.filter(row => row.stage === 'activity-reconcileFeedback-completed');
  assert.equal(trace.phase, 'awaiting-feedback-reconciliation');
  assert.deepEqual(results.map(row => row.output.status), ['pending', 'confirmed', undefined]);
  assert.ok(results.every(row => row.layer === 'pattern' && row.input.candidateSha === feedback.sha));
  assert.ok(results.slice(0, 2).every(row => row.relatedEventIds.includes('2')));
  assert.ok(!results[2].relatedEventIds.includes('2'));
  assert.doesNotMatch(JSON.stringify(trace), /private-key|private-feedback|private-id/);
});

test('publication readback shows the old PR head separately from the pushed SHA, with same-run Worker evidence', () => {
  const old = sha('a'), repaired = sha('b');
  const runId = '00000000-0000-4000-8000-000000000012';
  const binding = { workflowId: 'test-repair', sessionId: 'private-session' };
  const args = payloadArgs(binding, repaired, { pr: 42, previousSha: old });
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', { input: payload(binding), originalExecutionRunId: runId });
  activity(events, { scheduled: 2, started: 3, completed: 4, name: 'publishCandidate', input: args, failure: 'private-error' });
  events.at(-1).activityTaskFailedEventAttributes.identity = 'worker-A';
  add(events, 5, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { identity: 'worker-B' });
  activity(events, { scheduled: 6, started: 7, completed: 8, name: 'reconcilePublication', input: args,
    result: { status: 'pending', reason: 'previous-head-visible', pr: 42, head: old, remoteHead: repaired } });
  activity(events, { scheduled: 9, started: 10, completed: 11, name: 'reconcilePublication', input: args,
    result: { status: 'confirmed', pr: 42, head: repaired, remoteHead: repaired } });
  const read = (readNumber, head) => ({ title: '核对原 PR 的发布结果', input: { pr: 42, previousSha: old, candidateSha: repaired },
    decision: head === old ? '原 PR 仍显示失败候选' : '原 PR 已显示修复候选',
    output: { readNumber, head, pushCount: 1, sendCount: 1 } });
  const facts = { kind: 'publication-worker-replay', workflowId: binding.workflowId, runId,
    previousWorkerIdentity: 'worker-A', workerIdentity: 'worker-B', readbackActivityId: '6',
    phase: 'awaiting-publication-reconciliation', pushCount: 1, sendCount: 1 };
  const capture = { history: { events }, state: { phase: facts.phase }, recoveryObservations: [facts],
    adapterObservations: { 2: [1, 2, 3, 4, 5].map(n => read(n, old)), 6: [read(6, old)], 9: [read(7, repaired)] } };
  const rows = projectLayerTrace(capture).rows;
  const row = id => rows.find(item => item.eventId === String(id));
  assert.deepEqual(row(4).details.map(step => step.output.readNumber), [1, 2, 3, 4, 5]);
  assert.match(row(4).decision, /第 5 次回读/);
  assert.equal(row(5).stage, 'publication-worker-replay');
  assert.equal(row(5).output.sameRun, true);
  assert.deepEqual(row(5).relatedEventIds, ['1', '2', '4', '6']);
  assert.equal(row(8).input.candidateSha, repaired);
  assert.equal(row(8).output.head, old);
  assert.equal(row(8).output.remoteHead, repaired);
  assert.equal(row(8).output.status, 'pending');
  assert.equal(row(8).output.readNumber, 6);
  assert.ok(row(8).relatedEventIds.includes('4'));
  assert.equal(row(11).output.status, 'confirmed');
  assert.equal(row(11).output.readNumber, 7);
  assert.doesNotMatch(JSON.stringify(rows), /private-session|private-error|00000000-0000/);
  const unbound = projectLayerTrace({ ...capture, recoveryObservations: [{ ...facts, runId: '00000000-0000-4000-8000-000000000013' }] });
  assert.ok(!unbound.rows.some(item => item.stage === 'publication-worker-replay'));
});

test('merge receipt evidence links the approved write, replacement Worker and read-only confirmation', () => {
  const runId = '00000000-0000-4000-8000-000000000012';
  const binding = { workflowId: 'receipt-test', repository: 'demo/repo', baseBranch: 'main' };
  const approval = { repository: binding.repository, pr: 42, sha: sha('a'), decisionId: 'original-decision' };
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', { originalExecutionRunId: runId, input: payload(binding) });
  add(events, 2, 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED', { acceptedRequest: { input: { name: 'approve', args: payload(approval) } } });
  activity(events, { scheduled: 3, started: 4, completed: 5, name: 'mergeCandidate', failure: 'private-message',
    input: payloadArgs({ ...binding, approval }, approval.pr, approval.sha) });
  Object.assign(events.at(-1).activityTaskFailedEventAttributes, {
    identity: 'first', failure: { applicationFailureInfo: { type: 'MergeReceiptUncertain' } },
  });
  add(events, 6, 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED', { identity: 'resumed' });
  const receipt = { repository: binding.repository, baseBranch: binding.baseBranch, pr: approval.pr };
  const input = payloadArgs(binding, approval);
  activity(events, { scheduled: 7, started: 8, completed: 9, name: 'reconcileMerge', input,
    result: { ...receipt, status: 'pending', head: null, mergeSha: null } });
  activity(events, { scheduled: 10, started: 11, completed: 12, name: 'reconcileMerge', input,
    result: { ...receipt, status: 'confirmed', head: approval.sha, mergeSha: sha('b') } });
  const facts = { kind: 'merge-worker-replay', workflowId: binding.workflowId, runId,
    previousWorkerIdentity: 'first', workerIdentity: 'resumed', phase: 'awaiting-merge-reconciliation',
    readbackActivityId: '7', mergeWriteCount: 1 };
  const observe = (title, decision, output) => [{ title, decision, input: { pr: approval.pr, candidateSha: approval.sha }, output }];
  const read = readNumber => observe('只读核对 GitHub 合并回执', '回读原 PR 的合并结果', { readNumber, mergeWriteCount: 1 });
  const capture = { scenario: 'merge-receipt-lost', history: { events }, recoveryObservations: [facts], adapterObservations: {
    3: observe('GitHub 合并请求', '模拟 GitHub 已合并，回执丢失', { mergeWriteCount: 1, acknowledgement: 'lost' }), 7: read(1), 10: read(2),
  } };
  const rows = projectLayerTrace(capture).rows;
  const at = id => rows.find(r => r.eventId === String(id));
  assert.equal(at(5).output.acknowledgement, 'lost');
  assert.equal(at(5).output.mergeWriteCount, 1);
  assert.equal(at(5).evidence, 'adapter');
  assert.equal(at(6).stage, 'merge-worker-replay');
  assert.equal(at(6).evidence, 'scenario');
  assert.equal(at(6).output.sameRun, true);
  assert.deepEqual(at(6).relatedEventIds, ['1', '2', '3', '5', '7']);
  assert.equal(at(9).output.status, 'pending');
  assert.equal(at(9).output.mergeSha, undefined);
  assert.deepEqual(at(12).output, { status: 'confirmed', head: approval.sha, mergeSha: sha('b'), mergeWriteCount: 1, readNumber: 2 });
  assert.equal(at(12).input.candidateSha, approval.sha);
  assert.deepEqual(at(12).relatedEventIds, ['10', '11', '2', '3', '5']);
  const unchecked = projectLayerTrace({ history: { events }, recoveryObservations: [{ ...facts, runId: runId.replace('12', '13') }] }).rows;
  assert.ok(!unchecked.some(row => row.stage === 'merge-worker-replay'));
  assert.equal(unchecked.find(row => row.eventId === '5').output.receiptUncertain, true);
  assert.equal(unchecked.find(row => row.eventId === '12').output.mergeWriteCount, undefined);
});

test('initialPushReplayEvidence handles null adapterObservations and projectLayerTrace keeps phase null when COMPLETED omits phase', () => {
  const candidate = sha('a');
  const events = [];
  add(events, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', {
    workflowType: { name: 'deliveryCoreV2' },
    input: payload({ workflowId: 'w-1', repository: 'acme/repo', branch: 'feat/x', baseBranch: 'main' }),
  });
  add(events, 2, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED', {
    activityId: 'push-1',
    activityType: { name: 'pushInitialCandidate' },
    input: payloadArgs({ workflowId: 'w-1', repository: 'acme/repo', branch: 'feat/x', baseBranch: 'main' }, candidate),
  });
  add(events, 3, 'EVENT_TYPE_ACTIVITY_TASK_STARTED', { scheduledEventId: '2' });
  add(events, 4, 'EVENT_TYPE_ACTIVITY_TASK_FAILED', {
    scheduledEventId: '2',
    failure: { applicationFailureInfo: { type: 'InitialPushUncertain' } },
  });
  add(events, 5, 'EVENT_TYPE_WORKFLOW_TASK_STARTED', {});
  const facts = {
    kind: 'initial-push-worker-replay',
    resumedPhase: 'awaiting-initial-push-reconciliation',
    failedEventId: '4',
    resumedEventId: '5',
    pushCount: 1,
    createPostCount: 0,
    remoteHead: candidate,
  };
  assert.equal(initialPushReplayEvidence(facts, events, null), null);

  const completedEvents = [];
  add(completedEvents, 1, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', { workflowId: 'unknown-result', input: payload({}) });
  add(completedEvents, 2, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', { result: payload({ note: 'no-phase' }) });
  const projected = projectLayerTrace({ history: { events: completedEvents } });
  assert.equal(projected.phase, null);
});
