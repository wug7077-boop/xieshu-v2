import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import proto from '@temporalio/proto';
import { createLiveDeliverySource } from '../packages/experiment-records/src/live-deliveries.mjs';

const workflowId = 'publish-ambiguous';
const activeRunId = '9aa109e4-7f5e-4af3-9d69-a797bc7e9321';
const fixtureRunId = 'f0d511ae-5fb9-43ad-972f-e379d0410991';

async function makeHistory(withProfileDigest) {
  const history = JSON.parse(
    await readFile(new URL('./fixtures/feedback-closed-before-reconciliation.json', import.meta.url), 'utf8'),
  );
  if (withProfileDigest) {
    const attrs = history.events[0].workflowExecutionStartedEventAttributes;
    const input = JSON.parse(Buffer.from(attrs.input.payloads[0].data, 'base64').toString());
    input.profileDigest = 'a'.repeat(64);
    attrs.input.payloads[0].data = Buffer.from(JSON.stringify(input)).toString('base64');
  }
  return proto.temporal.api.history.v1.History.fromObject(history);
}

function createClient(history, fixtureHistory) {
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
        async query(name) { queries.push(name); return { phase: 'awaiting-approval', sha: 'a'.repeat(40), pr: 12, checkUrl: 'https://github.com/local/mock/actions/runs/40', mergeSha: null }; },
      };
    },
  };
  return { workflow, queries };
}

function fakeConnection() {
  return { async ensureConnected() {}, async close() {} };
}

test('lists only run-task workflows with the exact task queue and bound run input', async () => {
  const history = await makeHistory(true);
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
  } finally {
    await source.close();
  }
});

test('reads a selected Run from its bound history without exposing session identifiers', async () => {
  const history = await makeHistory(true);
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
    assert.equal(record.phase, 'awaiting-approval');
    assert.equal(record.pr, 'https://github.com/local/mock/pull/12');
    assert.equal(record.candidateSha, 'a'.repeat(40));
    assert.equal(record.evidenceSource, 'live');
    assert.equal(record.sessionId, undefined);
    assert.equal(record.binding.sessionFingerprint.length, 12);
    assert.ok(record.timeline.length > 0);

    const detail = await source.event(workflowId, 1, activeRunId);
    assert.equal(detail.source, 'live');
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
