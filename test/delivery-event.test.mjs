import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deliveryGateEvidence } from '../packages/experiment-records/src/delivery-gates.mjs';
import {
  projectDeliveryEvent,
  temporalEventDetail,
  temporalTimeline,
} from '../packages/experiment-records/src/delivery-event.mjs';
import {
  appearances,
  eventStatus,
} from '../packages/experiment-records/src/temporal-event-presentation.mjs';
import { deliveryCoreActivityRow } from '../packages/experiment-trace/delivery-core.mjs';

const candidate = 'a'.repeat(40);
const merged = 'b'.repeat(40);
const repo = 'owner/pilot';
const input = {
  repository: repo,
  branch: 'task/one',
  baseBranch: 'main',
  baseSha: 'c'.repeat(40),
  workspaceIdentity: '/private/worktree',
  sessionId: 'private-session',
  prompt: 'private prompt',
};
const approval = {
  repository: repo,
  pr: 4,
  sha: candidate,
  decisionId: 'decision-4',
  source: 'private source',
};

function payloads(...values) {
  return {
    payloads: values.map((value) => ({
      metadata: { encoding: 'anNvbi9wbGFpbg==' },
      data: Buffer.from(JSON.stringify(value)).toString('base64'),
    })),
  };
}

function started() {
  return {
    eventId: '1',
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
    workflowExecutionStartedEventAttributes: {
      workflowType: { name: 'autoSinglePr' },
      input: payloads(input),
    },
  };
}

function activity(name, args, result) {
  return {
    events: [
      started(),
      {
        eventId: '20',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
        activityTaskScheduledEventAttributes: {
          activityType: { name },
          input: payloads(input, ...args),
        },
      },
      {
        eventId: '22',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
        activityTaskCompletedEventAttributes: { scheduledEventId: '20', result: payloads(result) },
      },
    ],
  };
}

test('real event projection links the Orca binding, approval and receipts without emitting the source messages', () => {
  const history = activity('mergeCandidate', [4, candidate], {
    mergeSha: merged,
    identity: 'private identity',
  });
  history.events.splice(1, 0, {
    eventId: '17',
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
    workflowExecutionUpdateAcceptedEventAttributes: {
      acceptedRequest: { input: { name: 'approve', args: payloads(approval) } },
    },
  });
  history.events.push(
    {
      eventId: '23',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED',
      workflowExecutionUpdateCompletedEventAttributes: {
        acceptedEventId: '17',
        outcome: { success: payloads({ mergeSha: merged }) },
      },
    },
    {
      eventId: '24',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
      workflowExecutionCompletedEventAttributes: {
        result: payloads({ phase: 'merged', attempt: 1, pr: 4, sha: candidate, mergeSha: merged }),
      },
    },
  );

  const fields = (id) => projectDeliveryEvent(history, id).fields;
  assert.match(fields(1).sessionFingerprint, /^[a-f0-9]{12}$/);
  assert.notEqual(fields(1).workspaceFingerprint, fields(1).sessionFingerprint);
  assert.deepEqual(fields(17), {
    update: 'approve',
    repository: repo,
    pr: 4,
    candidateSha: candidate,
    decisionId: 'decision-4',
  });
  assert.deepEqual(fields(22), {
    activity: 'mergeCandidate',
    scheduledEventId: 20,
    repository: repo,
    pr: 4,
    candidateSha: candidate,
    mergeSha: merged,
  });
  assert.deepEqual(fields(23), { ...fields(17), acceptedEventId: 17, mergeSha: merged });
  assert.deepEqual(fields(24), {
    repository: repo,
    phase: 'merged',
    attempt: 1,
    pr: 4,
    candidateSha: candidate,
    mergeSha: merged,
  });
  assert.doesNotMatch(JSON.stringify([1, 17, 22, 23, 24].map(fields)), /private/);
});

test('candidate and CI evidence retains the actual activity output and only links that repository’s GitHub run', () => {
  const url = 'https://github.com/owner/pilot/actions/runs/42';
  const result = { status: 'passed', head: candidate, summary: 'private summary' };
  const fields = (name, args, outcome) =>
    projectDeliveryEvent(activity(name, args, outcome), 22).fields;
  assert.equal(
    fields('readCandidate', [], { sha: candidate, reportId: 'private report' }).candidateSha,
    candidate,
  );
  assert.equal(fields('publishCandidate', [candidate], { pr: 4, head: candidate }).head, candidate);
  assert.deepEqual(fields('inspectCandidate', [4, candidate], { ...result, checkUrl: url }), {
    activity: 'inspectCandidate',
    scheduledEventId: 20,
    repository: repo,
    pr: 4,
    candidateSha: candidate,
    head: candidate,
    status: 'passed',
    checkUrl: url,
  });
  for (const checkUrl of [
    url.replace('pilot', 'other'),
    url + '?token=private',
    'javascript:alert(1)',
  ]) {
    assert.equal(
      fields('inspectCandidate', [4, candidate], { ...result, checkUrl }).checkUrl,
      undefined,
    );
  }
});

test('真实交付把候选、已批准的重测请求和下一轮实际回执绑定到同一 PR 与 SHA', () => {
  const runId = 42;
  const log = 'https://github.com/' + repo + '/actions/runs/42';
  const baseline = {repository: repo, pr: 4, headSha: candidate, headBranch: input.branch, baseBranch: input.baseBranch,
    runId, attempt: 3, baseSha: input.baseSha, testedSha: 'd'.repeat(40)};
  const result = {head: candidate, status: 'passed', checkUrl: log, verification: baseline};
  const history = activity('inspectCandidate', [4, candidate], result);
  history.events.push({eventId: '23', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
    workflowExecutionUpdateAcceptedEventAttributes: {acceptedRequest: {input: {name: 'approve', args: payloads(approval)}}}});
  function append(name, args, outcome) {
    const [, schedule, completion] = activity(name, args, outcome).events;
    const id = Number(history.events.at(-1).eventId) + 1;
    schedule.eventId = String(id);
    completion.eventId = String(id + 1);
    completion.activityTaskCompletedEventAttributes.scheduledEventId = String(id);
    history.events.push(schedule, completion);
    return id + 1;
  }
  const scope = {repository: repo, candidateSha: candidate, pr: 'https://github.com/' + repo + '/pull/4'};
  const verification = () => deliveryGateEvidence(history, scope).verification;
  assert.deepEqual(verification().candidate, {eventId: 22, status: 'passed', runId, attempt: 3,
    baseSha: input.baseSha, testedSha: baseline.testedSha, checkUrl: log + '/attempts/3'});
  const requestArgs = [approval, 4, candidate, baseline];
  const accepted = {status: 'requested', runId, previousAttempt: 3, expectedAttempt: 4};
  const requestId = append('requestVerificationRerun', requestArgs, accepted);
  assert.deepEqual(verification().premerge, {eventId: requestId, status: 'requested', runId, expectedAttempt: 4, checkUrl: null});
  const requested = temporalTimeline(history, {events: []}).at(-1);
  assert.equal(requested.presentation.status, '已触发');
  assert.equal(requested.layer, 'domain');

  const read = [4, candidate, baseline];
  const pending = append('inspectVerificationRerun', read, {status: 'pending', head: candidate, checkUrl: log.replace('42','41')});
  assert.deepEqual(verification().premerge, {eventId: pending, status: 'pending', runId, expectedAttempt: 4, checkUrl: null});
  const failed = append('inspectVerificationRerun', read, {status: 'failed', head: candidate, checkUrl: log});
  assert.deepEqual(verification().premerge, {eventId: failed, status: 'failed', runId, expectedAttempt: 4, checkUrl: log});
  const advancedBase = 'e'.repeat(40);
  const finalId = append('inspectVerificationRerun', read, {...result,
    verification: {...baseline, attempt: 4, baseSha: advancedBase, testedSha: merged}});
  assert.deepEqual(verification().premerge, {eventId: finalId, status: 'passed', runId, attempt: 4,
    baseSha: advancedBase, testedSha: merged, checkUrl: log + '/attempts/4'});
  assert.equal(temporalTimeline(history, {events: []}).at(-1).presentation.description, '合并前重测通过');
  for (const mismatch of [{attempt: 3}, {pr: 3}, {headSha: merged}, {baseSha: 'broken'}, {testedSha: 'broken'}, {runId: 11}]) {
    const bad = activity('inspectVerificationRerun', read, {...result, verification: {...baseline, attempt: 4, ...mismatch}});
    assert.throws(() => projectDeliveryEvent(bad, 22), {status: 422});
  }
  const wrongPR = activity('requestVerificationRerun', [{...approval, pr: 3}, 4, candidate, baseline], accepted);
  assert.throws(() => projectDeliveryEvent(wrongPR, 22), {status: 422});
  const missingReceipt = activity('inspectVerificationRerun', read, {status: 'passed', head: candidate});
  assert.throws(() => projectDeliveryEvent(missingReceipt, 22), {status: 422});
  const unconfirmed = activity('requestVerificationRerun', requestArgs, accepted);
  unconfirmed.events[2] = {eventId: '22', eventType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED',
    activityTaskFailedEventAttributes: {scheduledEventId: '20', failure: {applicationFailureInfo: {type: 'VerificationRerunUncertain'}}}};
  assert.equal(temporalTimeline(unconfirmed, {events: []}).at(-1).presentation.status, '需核对');
  assert.equal(verification().candidate.attempt, 3);
  assert.equal(deliveryGateEvidence(history, {...scope, candidateSha: merged}).verification, undefined);
});

test('real event projection distinguishes unknown evidence from malformed or unrelated activity data', () => {
  const history = activity('inspectCandidate', [4, candidate], {
    head: candidate,
    status: 'passed',
  });
  assert.throws(() => projectDeliveryEvent(history, 99), { status: 404 });
  const attrs = history.events[2].activityTaskCompletedEventAttributes;
  attrs.scheduledEventId = '1';
  assert.throws(() => projectDeliveryEvent(history, 22), { status: 422 });
  attrs.scheduledEventId = '20';
  attrs.result.payloads[0].data = 'corrupt';
  assert.throws(() => projectDeliveryEvent(history, 22), { status: 422 });
});

test('first PR readback projects only the original task binding and complete confirmed evidence', () => {
  const read = (status, extra = {}) => activity('reconcileInitialPublication', [candidate], {
    status, repository: repo, branch: input.branch, baseBranch: input.baseBranch,
    ...extra,
  });
  const evidence = history => projectDeliveryEvent(history, 22).fields;
  const pending = evidence(read('pending', { pr: 4 }));
  assert.deepEqual(pending, {
    activity: 'reconcileInitialPublication', scheduledEventId: 20, repository: repo,
    status: 'pending', targetBranch: 'main', candidateSha: candidate, pr: 4,
  });
  const confirmed = evidence(read('confirmed', { pr: 4, head: candidate, remoteHead: candidate }));
  assert.deepEqual(confirmed, {
    activity: 'reconcileInitialPublication', scheduledEventId: 20, repository: repo,
    status: 'confirmed', targetBranch: 'main', candidateSha: candidate, pr: 4,
    head: candidate, remoteHead: candidate,
  });
  const legacy = evidence(read('confirmed', { pr: 4, head: candidate }));
  assert.equal(legacy.remoteHead, undefined);
  const conflict = evidence(read('conflict', { pr: 4, head: 'b'.repeat(40), remoteHead: 'c'.repeat(40) }));
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.remoteHead, 'c'.repeat(40));
  const presentation = history => temporalTimeline(history, { events: [] }).at(-1).presentation;
  assert.equal(presentation(read('pending', { pr: 4 })).status, '需核对');
  assert.match(presentation(read('pending', { pr: 4 })).description, /继续等待/);
  assert.equal(presentation(read('conflict', { pr: 4, head: 'b'.repeat(40) })).status, '需核对');
  assert.match(presentation(read('conflict', { pr: 4, head: 'b'.repeat(40) })).description, /冲突/);
  assert.equal(presentation(read('confirmed', { pr: 4, head: candidate })).status, '已收到回执');
  for (const result of [
    { status: 'confirmed', pr: 4, head: 'b'.repeat(40) },
    { status: 'confirmed', pr: 4 },
    { status: 'confirmed', head: candidate },
    { status: 'confirmed', pr: 4, head: candidate, remoteHead: 'b'.repeat(40) },
  ]) assert.throws(() => evidence(read(result.status, result)), { status: 422 });
  const moved = read('confirmed', { pr: 4, head: candidate, branch: 'other' });
  assert.throws(() => evidence(moved), { status: 422 });
});

test('a completed workflow that needs reconciliation retains its actual terminal phase', () => {
  const history = {
    events: [
      started(),
      {
        eventId: '2',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
        workflowExecutionCompletedEventAttributes: {
          result: payloads({
            phase: 'reconciliation-required',
            attempt: 1,
            sha: candidate,
            pr: null,
            mergeSha: null,
            feedback: 'private',
          }),
        },
      },
    ],
  };
  assert.deepEqual(projectDeliveryEvent(history, 2).fields, {
    repository: repo,
    phase: 'reconciliation-required',
    attempt: 1,
    candidateSha: candidate,
  });
});

test('timeline lists the full history, preserves nanoseconds and highlights only signed milestones', () => {
  const history = activity('mergeCandidate', [4, candidate], { mergeSha: merged });
  history.events[1].eventTime = '2026-11-21T06:10:00.123456701Z';
  history.events[2].eventTime = '2026-11-21T06:10:00.123456790Z';
  const index = {
    events: [{ eventId: 22, eventType: history.events[2].eventType, activity: 'mergeCandidate' }],
  };
  const rows = temporalTimeline(history, index);
  assert.deepEqual(
    rows.map((row) => row.key),
    ['1', '20', '22'],
  );
  assert.deepEqual(
    rows.map((row) => row.highlighted),
    [false, false, true],
  );
  assert.deepEqual(
    rows.map((row) => row.time),
    [null, history.events[1].eventTime, history.events[2].eventTime],
  );
  assert.match(rows[1].title, /调度.*合并候选 PR/);
  const [archived] = temporalTimeline(null, index);
  assert.equal(archived.source, 'index');
  assert.equal(archived.time, null);
  assert.match(archived.title, /Activity 返回结果/);
  assert.equal(archived.presentation.status, '已返回');
  assert.equal(rows[2].presentation.status, '已收到回执');
  const detail = temporalEventDetail(history, index, 20);
  assert.deepEqual(detail.fields, {
    activity: 'mergeCandidate',
    repository: repo,
    pr: 4,
    candidateSha: candidate,
  });
  assert.deepEqual(
    [detail.source, detail.evidenceFile, detail.time],
    ['history', 'history-final.json', history.events[1].eventTime],
  );
  assert.throws(() => temporalEventDetail(history, index, 777), { status: 404 });
});

test('timer, failure, retry and unknown events retain readable metadata without private payloads', () => {
  const history = activity('readCandidate', [], { sha: candidate });
  history.events.pop();
  history.events.push(
    {
      eventId: '21',
      eventType: 'EVENT_TYPE_ACTIVITY_TASK_STARTED',
      activityTaskStartedEventAttributes: {
        attempt: 2,
        scheduledEventId: '20',
        identity: 'private host',
      },
    },
    {
      eventId: '22',
      eventType: 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT',
      activityTaskTimedOutEventAttributes: {
        scheduledEventId: '20',
        startedEventId: '21',
        retryState: 'RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED',
        failure: {
          message: 'private trace',
          timeoutFailureInfo: { timeoutType: 'TIMEOUT_TYPE_HEARTBEAT' },
        },
      },
    },
    {
      eventId: '23',
      eventType: 'EVENT_TYPE_TIMER_STARTED',
      timerStartedEventAttributes: {
        timerId: '1',
        startToFireTimeout: '10s',
      },
    },
    {
      eventId: '24',
      eventType: 'EVENT_TYPE_TIMER_FIRED',
      timerFiredEventAttributes: { timerId: '1', startedEventId: '23' },
    },
    {
      eventId: '25',
      eventType: 'EVENT_TYPE_FUTURE_EVENT',
      futureEventEventAttributes: { input: 'private text' },
    },
  );
  const index = { events: [] };
  const detail = (id) => temporalEventDetail(history, index, id).fields;
  assert.equal(detail(21).attempt, 2);
  assert.deepEqual(detail(22), {
    activity: 'readCandidate',
    scheduledEventId: 20,
    startedEventId: 21,
    retryState: 'RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED',
    failureKind: 'timeoutFailureInfo',
    timeoutType: 'TIMEOUT_TYPE_HEARTBEAT',
  });
  assert.equal(detail(23).startToFireTimeout, '10s');
  assert.equal(detail(24).startedEventId, 23);
  assert.deepEqual(detail(25), {});
  assert.doesNotMatch(JSON.stringify(history.events.map((row) => detail(row.eventId))), /private/);
  assert.match(temporalTimeline(history, index).at(-1).title, /FUTURE_EVENT/);
});

test('pre-merge rechecks follow approval for the same PR and candidate', () => {
  const history = activity('inspectCandidate', [4, candidate], { status: 'passed', head: candidate });
  const [first, schedule, completion] = history.events;
  const accept = {
    eventId: '21', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
    workflowExecutionUpdateAcceptedEventAttributes: {
      acceptedRequest: { input: { name: 'approve', args: payloads(approval) } },
    },
  };
  const job = (scheduledEventId, eventId, pr, sha, result) => [
    { ...schedule, eventId: String(scheduledEventId), activityTaskScheduledEventAttributes: {
      activityType: { name: 'inspectCandidate' }, input: payloads(input, pr, sha),
    } },
    { ...completion, eventId: String(eventId), activityTaskCompletedEventAttributes: {
      scheduledEventId: String(scheduledEventId), result: payloads(result),
    } },
  ];
  const other = 'f'.repeat(40);
  history.events = [first, schedule, accept, completion,
    ...job(25, 27, 4, candidate, { status: 'passed', head: candidate }),
    ...job(28, 30, 5, candidate, { status: 'passed', head: candidate }),
    ...job(31, 33, 4, other, { status: 'passed', head: other }),
    ...job(34, 36, 4, candidate, { status: 'passed', head: other }),
    ...job(37, 39, 4, candidate, { status: 'failed', head: candidate }),
  ];
  const rows = new Map(temporalTimeline(history, { events: [] }).map(row => [row.eventId, row.presentation]));
  assert.equal(rows.get(1).description, '绑定会话');
  assert.equal(rows.get(21).description, '接受指定 SHA 的批准');
  assert.equal(rows.get(22).description, 'CI 通过'); // Scheduled before approval
  assert.equal(rows.get(27).description, '合并前复核');
  assert.equal(rows.get(30).description, 'CI 通过');
  assert.equal(rows.get(33).description, 'CI 通过');
  assert.equal(rows.get(36).status, '需核对');
  assert.equal(rows.get(39).tone, 'danger');
});

test('engine completion, absent candidates and workflow business outcomes retain distinct states', () => {
  const present = (history) => temporalTimeline(history, { events: [] }).at(-1).presentation;
  assert.equal(present(activity('readCandidate', [candidate], null)).status, '等待中');
  assert.equal(present(activity('readCandidate', [candidate], { sha: candidate })).description, '取得候选');
  assert.equal(present(activity('readCandidate', [candidate], { invalid: true })).status, '已返回');
  for (const [status, label] of [['pending', '待定'], ['failed', '已失败'], ['stale', '已过期']]) {
    assert.equal(present(activity('inspectCandidate', [4, candidate], { status, head: candidate })).status, label);
  }
  const terminal = {
    eventId: '8', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
    workflowExecutionCompletedEventAttributes: { result: payloads({ phase: 'reconciliation-required', attempt: 1 }) },
  };
  assert.equal(present({ events: [started(), terminal] }).status, '需核对');
  assert.equal(present({ events: [{ eventId: '15', eventType: 'EVENT_TYPE_FUTURE_EVENT' }] }).status, '已记录');
});

test('only a read-only confirmation of the bound PR and approved head is a merge receipt', () => {
  const confirmed = { status: 'confirmed', repository: repo, baseBranch: input.baseBranch, pr: approval.pr, head: candidate, mergeSha: merged };
  const parse = result => projectDeliveryEvent(activity('reconcileMerge', [approval], result), 22).fields;
  const receipt = parse(confirmed);
  assert.equal(receipt.mergeSha, merged);
  assert.equal(receipt.decisionId, approval.decisionId);
  assert.equal(receipt.targetBranch, input.baseBranch);
  assert.equal(parse({ ...confirmed, status: 'conflict' }).mergeSha, undefined);
  const pending = parse({ ...confirmed, status: 'pending', head: null, mergeSha: null, reason: 'github-read-unavailable' });
  assert.equal(pending.mergeSha, undefined);
  assert.match(pending.reason, /未能取得 PR/);
  for (const change of [{ pr: 99 }, { repository: 'other/repo' }, { head: merged }, { baseBranch: 'other' }, { mergeSha: null }]) {
    assert.throws(() => parse({ ...confirmed, ...change }), { status: 422 });
  }
  const timeline = temporalTimeline(activity('reconcileMerge', [approval], confirmed), { events: [] });
  assert.equal(timeline.at(-1).presentation.status, '已收到回执');
  const lost = activity('mergeCandidate', [approval.pr, candidate], null);
  lost.events[2] = { eventId: '22', eventType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED',
    activityTaskFailedEventAttributes: { scheduledEventId: '20', failure: { applicationFailureInfo: { type: 'MergeReceiptUncertain' } } } };
  assert.equal(temporalTimeline(lost, { events: [] }).at(-1).presentation.status, '需核对');
});

test('an awaiting-review activity result projects a 待审 milestone instead of failing the detail', () => {
  const review = { sha: candidate, status: 'awaiting-review', reason: 'missing-conclusion' };
  const history = activity('readCandidate', [], { review });
  assert.equal(projectDeliveryEvent(history, 22).fields.reviewStatus, 'awaiting-review');
  assert.deepEqual(temporalTimeline(history, { events: [] }).at(-1).presentation, {
    status: '待审', icon: '◷', tone: 'waiting',
    description: '等待该候选的独立审查', group: '会话、候选与 PR',
  });
});

test('pre-publish review reads and watches have labels, layers and readable event details', () => {
  const snapshot = {head: candidate, review: {sha: candidate, status: 'awaiting-review', reason: 'missing-conclusion'}};
  for (const [name, label, layer, args, result, expected] of [
    ['readPrePublishReview', '核对发布前审查与 HEAD', 'domain', [candidate], snapshot,
      {head: candidate, reviewStatus: 'awaiting-review', reviewReason: 'missing-conclusion'}],
    ['watchPrePublishReview', '观察发布前审查与 HEAD', 'pattern', [candidate, snapshot], true, {recheck: true}],
  ]) {
    const history = activity(name, args, result);
    const index = {events: [{eventId: 20}, {eventId: 22}]};
    const [, scheduled, completed] = temporalTimeline(history, index);
    assert.deepEqual([scheduled.layer, scheduled.activityLabel, completed.layer, completed.activityLabel],
      ['engine', label, layer, label]);
    assert.match(completed.title, new RegExp(label, 'u'));
    assert.equal(temporalEventDetail(history, index, 20).fields.reviewSha, candidate);
    assert.deepEqual(projectDeliveryEvent(history, 22).fields, {
      activity: name, scheduledEventId: 20, repository: repo, reviewSha: candidate, ...expected,
    });
  }
  const drift = activity('readPrePublishReview', [candidate], {head: merged, review: null});
  assert.deepEqual(projectDeliveryEvent(drift, 22).fields, {
    activity: 'readPrePublishReview', scheduledEventId: 20, repository: repo, reviewSha: candidate, head: merged,
  });
  assert.equal(temporalTimeline(drift, {events: []}).at(-1).presentation.status, '已过期');
});

test('an unregistered status keeps its own text and falls back to a neutral appearance', () => {
  assert.deepEqual(eventStatus('未登记状态'), { status: '未登记状态', icon: '—', tone: 'neutral' });
});

test('every status passed to present() has a registered appearance', () => {
  const source = readFileSync(
    new URL('../packages/experiment-records/src/temporal-event-presentation.mjs', import.meta.url),
    'utf8',
  );
  const statuses = new Set([
    ...[...source.matchAll(/present\('([^']+)'/g)].map((match) => match[1]),
    ...[...source.matchAll(/^ {2}[A-Z_]+: \['([^']+)'/gm)].map((match) => match[1]),
  ]);
  assert.ok(statuses.size >= 15, `只收集到 ${statuses.size} 个状态`);
  assert.ok(statuses.has('待审'));
  for (const status of statuses) assert.ok(Object.hasOwn(appearances, status), `缺少外观：${status}`);
});

test('pre-review base drift check projects drifted and clean remote base evidence', () => {
  const remoteBaseSha = 'd'.repeat(40);
  const driftedHistory = activity('checkPreReviewBaseDrift', [candidate], {
    drifted: true, sha: candidate, baseSha: input.baseSha, remoteBaseSha, baseBranch: 'main',
  });
  const driftedEvent = projectDeliveryEvent(driftedHistory, 22);
  assert.equal(driftedEvent.fields.drifted, true);
  assert.equal(driftedEvent.fields.remoteBaseSha, remoteBaseSha);
  assert.equal(temporalTimeline(driftedHistory, {events: []}).at(-1).presentation.status, '已前移');

  const cleanHistory = activity('checkPreReviewBaseDrift', [candidate], { drifted: false, remoteBaseSha });
  const cleanEvent = projectDeliveryEvent(cleanHistory, 22);
  assert.equal(cleanEvent.fields.drifted, false);
  assert.equal(cleanEvent.fields.remoteBaseSha, remoteBaseSha);
  assert.equal(temporalTimeline(cleanHistory, {events: []}).at(-1).presentation.status, '未阻塞');
});

test('TD-01b AC4: projects acceptReviewRisk updates, circuit-breaker transitions, and read-only deliveries.js labels without write buttons', () => {
  const riskDecision = {
    repository: repo,
    sha: candidate,
    decisionId: 'risk-dec-9',
    reason: '已核对剩余风险并批准放行',
  };
  const history = {
    events: [
      started(),
      {
        eventId: '10',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
        workflowExecutionUpdateAcceptedEventAttributes: {
          acceptedRequest: { input: { name: 'acceptReviewRisk', args: payloads(riskDecision) } },
        },
      },
      {
        eventId: '11',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED',
        workflowExecutionUpdateCompletedEventAttributes: {
          acceptedEventId: '10',
          outcome: { success: payloads({ status: 'accepted', sha: candidate, decisionId: 'risk-dec-9' }) },
        },
      },
    ],
  };
  assert.deepEqual(projectDeliveryEvent(history, 10).fields, {
    update: 'acceptReviewRisk',
    repository: repo,
    candidateSha: candidate,
    decisionId: 'risk-dec-9',
    reason: '已核对剩余风险并批准放行',
  });
  assert.deepEqual(projectDeliveryEvent(history, 11).fields, {
    update: 'acceptReviewRisk',
    repository: repo,
    candidateSha: candidate,
    decisionId: 'risk-dec-9',
    reason: '已核对剩余风险并批准放行',
    acceptedEventId: 10,
    status: 'accepted',
  });
  const timeline = temporalTimeline(history, { events: [{ eventId: 10 }, { eventId: 11 }] });
  assert.equal(timeline[1].title, '接受审查风险放行决定');
  assert.equal(timeline[1].presentation.status, '已接受');
  assert.equal(timeline[1].presentation.description, '接收指定 SHA 的审查风险放行请求');
  assert.match(timeline[2].presentation.description, /重新执行发布前门禁/);

  // Non-ASCII single-line decisionId (matching validateReviewRiskAcceptance) projects cleanly without 422 fallback.
  const cjkDecision = { ...riskDecision, decisionId: '维护者-1' };
  const cjkHistory = {
    events: [
      started(),
      {
        eventId: '10',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
        workflowExecutionUpdateAcceptedEventAttributes: {
          acceptedRequest: { input: { name: 'acceptReviewRisk', args: payloads(cjkDecision) } },
        },
      },
      {
        eventId: '11',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED',
        workflowExecutionUpdateCompletedEventAttributes: {
          acceptedEventId: '10',
          outcome: { success: payloads({ status: 'accepted', sha: candidate, decisionId: '维护者-1' }) },
        },
      },
    ],
  };
  assert.equal(projectDeliveryEvent(cjkHistory, 10).fields.decisionId, '维护者-1');
  assert.equal(projectDeliveryEvent(cjkHistory, 11).fields.status, 'accepted');
  assert.equal(temporalTimeline(cjkHistory, { events: [{ eventId: 10 }, { eventId: 11 }] })[1].presentation.status, '已接受');
  const badDecisionHistory = {
    events: [
      started(),
      {
        eventId: '10',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
        workflowExecutionUpdateAcceptedEventAttributes: {
          acceptedRequest: { input: { name: 'acceptReviewRisk', args: payloads({ ...riskDecision, decisionId: 'bad\nid' }) } },
        },
      },
    ],
  };
  assert.throws(() => projectDeliveryEvent(badDecisionHistory, 10), { status: 422 });

  // deliveryCoreActivityRow projects circuit-broken and risk-accepted transitions cleanly.
  const startAttrs = {
    workflowType: { name: 'deliveryCoreV2' },
    originalExecutionRunId: 'run-cb-1',
    input: payloads({ engineVersion: 'v2', workflowId: 'issue-9', repository: repo }),
  };
  const brokenTransition = {
    stream: 'issue-9', epoch: 'run-cb-1', sequence: 5, kind: 'delivery.review-circuit-broken',
    payload: {
      state: {
        phase: 'awaiting-review-risk-decision', verdict: 'block-for-human', reason: 'review-round-limit-reached',
        sha: candidate, publishedSequence: 5,
        reviewCircuitBreaker: { roundCount: 3, maxRounds: 3, totalFindings: 2 },
      },
    },
  };
  const brokenRow = deliveryCoreActivityRow(
    startAttrs,
    { eventId: '30', activityTaskScheduledEventAttributes: { activityType: { name: 'publishTransitionEvent' }, input: payloads(brokenTransition) } },
    { eventId: '31', activityTaskCompletedEventAttributes: { result: payloads({ sequence: 5 }) } },
  );
  assert.equal(brokenRow.stage, 'review-circuit-breaker');
  assert.equal(brokenRow.title, '发布前审查停损熔断');
  assert.equal(brokenRow.outcome, 'block-for-human');
  assert.equal(brokenRow.output.roundCount, 3);
  assert.equal(brokenRow.output.maxRounds, 3);
  assert.equal(brokenRow.output.totalFindings, 2);

  const acceptedTransition = {
    stream: 'issue-9', epoch: 'run-cb-1', sequence: 6, kind: 'delivery.review-risk-accepted',
    payload: {
      state: {
        phase: 'publishing', sha: candidate, publishedSequence: 6,
        reviewCircuitBreaker: { acceptedDecision: { decisionId: 'risk-dec-9', reason: 'ok', acceptedAt: '2026-12-08T00:00:00.000Z' } },
      },
    },
  };
  const acceptedRow = deliveryCoreActivityRow(
    startAttrs,
    { eventId: '32', activityTaskScheduledEventAttributes: { activityType: { name: 'publishTransitionEvent' }, input: payloads(acceptedTransition) } },
    { eventId: '33', activityTaskCompletedEventAttributes: { result: payloads({ sequence: 6 }) } },
  );
  assert.equal(acceptedRow.stage, 'review-risk-acceptance');
  assert.equal(acceptedRow.title, '记录审查风险接受放行');
  assert.equal(acceptedRow.output.decisionId, 'risk-dec-9');

  // deliveries.js displays awaiting-review-risk-decision & reviewCircuitBreaker read-only labels without write endpoints.
  const deliveriesJs = readFileSync(new URL('../packages/experiment-workbench/client/deliveries.js', import.meta.url), 'utf8');
  assert.match(deliveriesJs, /"awaiting-review-risk-decision":\s*"审查超限待人工裁决"/);
  assert.match(deliveriesJs, /review-round-limit-reached/);
  assert.match(deliveriesJs, /record\.reviewCircuitBreaker/);
  assert.match(deliveriesJs, /circuitBreaker\.delegationId/);
  assert.doesNotMatch(deliveriesJs, /circuitBreaker\.summary|circuitBreaker\.findings/);
  assert.doesNotMatch(deliveriesJs, /accept-review-risk|acceptReviewRisk|method:\s*["']POST["']/);
});
