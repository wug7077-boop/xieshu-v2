import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import proto from '@temporalio/proto';
import { createLiveDeliverySource } from '../packages/experiment-records/src/live-deliveries.mjs';

const workflowId = 'publish-ambiguous';
const activeRunId = '9aa109e4-7f5e-4af3-9d69-a797bc7e9321';
const fixtureRunId = 'f0d511ae-5fb9-43ad-972f-e379d0410991';

async function makeHistory(withProfileDigest, issue) {
  const history = JSON.parse(
    await readFile(new URL('./fixtures/feedback-closed-before-reconciliation.json', import.meta.url), 'utf8'),
  );
  if (withProfileDigest) {
    const attrs = history.events[0].workflowExecutionStartedEventAttributes;
    const input = JSON.parse(Buffer.from(attrs.input.payloads[0].data, 'base64').toString());
    input.profileDigest = 'a'.repeat(64);
    if (issue !== undefined) input.issue = issue;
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
  return { workflow, queries };
}

function fakeConnection() {
  return { async ensureConnected() {}, async close() {} };
}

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
