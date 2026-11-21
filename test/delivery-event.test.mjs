import assert from 'node:assert/strict';
import test from 'node:test';
import {
  projectDeliveryEvent,
  temporalEventDetail,
  temporalTimeline,
} from '../packages/experiment-records/src/delivery-event.mjs';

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
  assert.deepEqual(temporalTimeline(null, index), [{ ...rows[2], source: 'index', time: null }]);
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
