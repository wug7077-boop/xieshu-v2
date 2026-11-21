import assert from 'node:assert/strict';
import test from 'node:test';
import { projectTemporalEventEvidence } from '../packages/experiment-records/src/delivery-event.mjs';
import ExperimentRecords from '../packages/experiment-records/src/index.mjs';

const sha = 'a'.repeat(40);
const repo = 'owner/pilot';

function payloads(...values) {
  return {
    payloads: values.map((value) => ({
      metadata: { encoding: 'anNvbi9wbGFpbg==' },
      data: Buffer.from(JSON.stringify(value)).toString('base64'),
    })),
  };
}

test('event evidence extracts allowlisted business and technical fields from a local history', () => {
  const history = {
    events: [
      {
        eventId: '1',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        eventTime: { seconds: '1795260597', nanos: 744544330 },
        workflowExecutionStartedEventAttributes: {
          workflowType: { name: 'autoSinglePr' },
          input: payloads({
            repository: repo,
            branch: 'task/example',
            baseBranch: 'main',
            baseSha: 'b'.repeat(40),
            workspaceIdentity: '/private/worktree',
            sessionId: 'private-session',
            prompt: 'private prompt',
          }),
        },
      },
      {
        eventId: '20',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
        eventTime: { seconds: '1795260600', nanos: 0 },
        activityTaskScheduledEventAttributes: {
          activityType: { name: 'inspectCandidate' },
          input: payloads({ repository: repo }, 4, sha),
          scheduleToStartTimeout: { seconds: '1', nanos: 250_000_000 },
          startToCloseTimeout: { seconds: '30' },
          retryPolicy: { maximumAttempts: 3 },
        },
      },
      {
        eventId: '22',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
        eventTime: { seconds: '1795260601', nanos: 100_000_001 },
        activityTaskCompletedEventAttributes: {
          scheduledEventId: '20',
          result: payloads({
            status: 'passed',
            head: sha,
            checkUrl: 'https://example.test/private?token=secret',
            summary: 'private summary',
          }),
        },
      },
      {
        eventId: '23',
        eventType: 'EVENT_TYPE_TIMER_STARTED',
        eventTime: { seconds: '1795260602', nanos: 0 },
        timerStartedEventAttributes: {
          timerId: '2',
          startToFireTimeout: { seconds: '10', nanos: 5_000_000 },
          path: '/private/worktree',
        },
      },
      {
        eventId: '24',
        eventType: 'EVENT_TYPE_FUTURE_EVENT',
        eventTime: { seconds: '1795260603', nanos: 0 },
        futureEventEventAttributes: { prompt: 'private future data' },
      },
    ],
  };

  const evidence = projectTemporalEventEvidence(history);
  assert.equal(evidence['1'].eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED');
  assert.equal(evidence['1'].time, '2026-11-21T11:29:57.74454433Z');
  assert.deepEqual(
    Object.keys(evidence['1'].fields).sort(),
    ['branch', 'initialHead', 'repository', 'sessionFingerprint', 'targetBranch', 'workflowType', 'workspaceFingerprint'].sort(),
  );
  assert.equal(evidence['1'].fields.repository, repo);
  assert.equal(evidence['1'].fields.branch, 'task/example');
  assert.equal(evidence['1'].fields.targetBranch, 'main');
  assert.equal(evidence['1'].fields.initialHead, 'b'.repeat(40));
  assert.match(evidence['1'].fields.workspaceFingerprint, /^[a-f0-9]{12}$/);
  assert.match(evidence['1'].fields.sessionFingerprint, /^[a-f0-9]{12}$/);
  assert.deepEqual(evidence['20'].fields, {
    activity: 'inspectCandidate',
    maximumAttempts: 3,
    scheduleToStartTimeout: '1.25s',
    startToCloseTimeout: '30s',
    repository: repo,
    pr: 4,
    candidateSha: sha,
  });
  assert.equal(evidence['22'].time, '2026-11-21T11:30:01.100000001Z');
  assert.deepEqual(evidence['22'].fields, {
    activity: 'inspectCandidate',
    scheduledEventId: 20,
    repository: repo,
    pr: 4,
    candidateSha: sha,
    head: sha,
    status: 'passed',
    checkUrlPresent: true,
  });
  assert.deepEqual(evidence['23'].fields, {
    timerId: '2',
    startToFireTimeout: '10.005s',
  });
  assert.deepEqual(evidence['24'].fields, {});
  assert.doesNotMatch(JSON.stringify(evidence), /private|secret|example\.test|workspaceIdentity|sessionId|summary|path/);
});

test('event evidence retains only a check-link fact for unapproved URLs and skips malformed time or duration values', () => {
  const history = {
    events: [
      {
        eventId: '1',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
        eventTime: { seconds: '1795260600', nanos: 1_000_000_000 },
        activityTaskScheduledEventAttributes: {
          activityType: { name: 'inspectCandidate' },
          input: payloads({ repository: repo }, 4, sha),
          startToCloseTimeout: { seconds: '-1', nanos: 0 },
          scheduleToStartTimeout: { seconds: 'not-a-duration' },
        },
      },
      {
        eventId: '2',
        eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
        activityTaskCompletedEventAttributes: {
          scheduledEventId: '1',
          result: payloads({
            status: 'passed',
            head: sha,
            checkUrl: 'https://github.com/other/repo/actions/runs/123?token=secret',
          }),
        },
      },
    ],
  };

  const evidence = projectTemporalEventEvidence(history);
  assert.equal(evidence['1'].time, null);
  assert.equal(evidence['1'].fields.startToCloseTimeout, undefined);
  assert.equal(evidence['1'].fields.scheduleToStartTimeout, undefined);
  assert.equal(evidence['2'].fields.checkUrl, undefined);
  assert.equal(evidence['2'].fields.checkUrlPresent, true);
  assert.doesNotMatch(JSON.stringify(evidence), /other\/repo|token|secret/);
});

test('layers returns raw-event evidence only for a trusted local capture', async () => {
  const capture = {
    history: {
      events: [{
        eventId: '1',
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        eventTime: { seconds: '1795260597', nanos: 0 },
        workflowExecutionStartedEventAttributes: {
          workflowType: { name: 'autoSinglePr' },
          input: payloads({
            repository: repo,
            branch: 'task/example',
            baseBranch: 'main',
            baseSha: 'b'.repeat(40),
            workspaceIdentity: '/private/worktree',
            sessionId: 'private-session',
          }),
        },
      }],
    },
    state: { phase: 'initial' },
    adapterObservations: {},
    recoveryObservations: [],
  };
  const projection = { captureFile: 'candidate/private-name.json' };
  const localService = {
    read: async () => ({
      source: 'local',
      manifest: { sides: { candidate: { scenarios: { 'publish-green': projection } } } },
    }),
    catalog: { capture: async () => capture },
  };
  const layers = (service) =>
    ExperimentRecords.prototype.layers.call(service, 'run', 'candidate', 'publish-green');

  const local = await layers(localService);
  assert.equal(local.source, 'capture');
  assert.equal(local.evidenceFile, 'candidate/private-name.json');
  assert.deepEqual(Object.keys(local.eventEvidence), ['1']);
  assert.equal(local.eventEvidence['1'].fields.repository, repo);

  const archiveService = {
    read: async () => ({
      source: 'archive',
      manifest: { sides: { candidate: { scenarios: { 'publish-green': {
        layerTrace: { coverage: 'history', rows: [{ eventId: '1', stage: 'workflow-started' }] },
      } } } } },
    }),
    catalog: { capture: async () => assert.fail('archived data must not read local capture') },
  };
  const archived = await layers(archiveService);
  assert.equal(archived.source, 'recorded-trace');
  assert.equal('evidenceFile' in archived, false);
  assert.equal('eventEvidence' in archived, false);
});
