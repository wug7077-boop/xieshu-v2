import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createMergeFixture } from './merge-fixture.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const id = 'merge-receipt-lost';

export async function measureMerge(s, activityId, method, ...args) {
  const f = s.mergeFixture;
  const approval = method === 'mergeCandidate' ? args[0].approval : args[1];
  assert.deepEqual(approval, f.approval);
  const observations = s.observations[activityId] = [];
  const before = await f.calls();
  try {
    return await f.invoke(method, ...args);
  } finally {
    const calls = s.mergeTransport = await f.calls();
    const writes = calls.filter(call => call.method === 'PUT');
    const input = { pr: f.pr, candidateSha: f.candidateSha };
    const added = calls.slice(before.length);
    if (method === 'mergeCandidate') {
      const lost = added.find(call => call.method === 'PUT' && call.applied && call.acknowledgement === 'lost');
      assert.ok(lost, 'GitHub fixture applied the approved PUT before losing its response');
      assert.equal(lost.sha, f.candidateSha);
      observations.push({ title: 'GitHub 合并请求', decision: '模拟 GitHub 已合并，回执丢失',
        input, output: { mergeWriteCount: writes.length, acknowledgement: lost.acknowledgement } });
    } else {
      const readNumber = calls.filter(call => call.afterMerge && call.method === 'GET').length;
      assert.deepEqual(added.map(call => [call.method, call.endpoint]), [['GET', 'repos/' + approval.repository + '/pulls/' + f.pr]]);
      s.readbackActivityIds.push(activityId);
      observations.push({ title: '只读核对 GitHub 合并回执', decision: '回读原 PR 的合并结果',
        input, output: { mergeWriteCount: writes.length, readNumber } });
    }
  }
}

// Old SDKs can leave the approval handler's plain Error as a failed Workflow Task.
// Inspect the actual history before teardown without querying an unresponsive Worker.
async function legacyResult(capture, s, historyJson) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const { events } = historyJson(await capture.handle.fetchHistory());
    const schedule = events.find(event => event.activityTaskScheduledEventAttributes?.activityType.name === 'mergeCandidate');
    const failure = schedule && events.find(event => event.activityTaskFailedEventAttributes?.scheduledEventId === schedule.eventId);
    if (failure) {
      const end = events.at(-1);
      if (end.workflowExecutionCompletedEventAttributes) {
        capture.result = await capture.handle.result();
        assert.equal(capture.result.phase, 'reconciliation-required');
        return;
      }
      const failedTask = events.find(event => event.workflowTaskFailedEventAttributes && Number(event.eventId) > Number(failure.eventId));
      if (failedTask) {
        const status = (await capture.handle.describe()).status.name;
        assert.equal(status, 'RUNNING');
        s.observedRun = { status, workflowTaskFailedEventId: failedTask.eventId, mergeActivityFailedEventId: failure.eventId };
        capture.state = null;
        capture.skipStateQuery = true;
        return;
      }
    }
    await delay(100);
  }
  throw new Error('baseline did not record the unresolved merge failure');
}

export async function exerciseMergeReceipt(capture, s, { startWorker, startWorkflow, waitFor, historyJson, address }) {
  const f = s.mergeFixture = await createMergeFixture();
  const product = await import('../../src/github/activities.mjs');
  s.readbackActivityIds = [];
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  const handle = capture.handle = await startWorkflow(id);
  s.runId = handle.firstExecutionRunId;
  const ready = await waitFor(handle, state => state.phase === 'awaiting-approval', capture);
  assert.equal(ready.sha, f.candidateSha);
  const original = await handle.startUpdate('approve', { args: [f.approval], waitForStage: 'ACCEPTED' });
  if (typeof product.reconcileMerge !== 'function') {
    await legacyResult(capture, s, historyJson);
    const calls = await f.calls();
    assert.equal(calls.filter(call => call.method === 'PUT').length, 1);
    return;
  }

  const waiting = 'awaiting-merge-reconciliation';
  const pending = await waitFor(handle, state => state.phase === waiting, capture);
  const operation = { ...f.approval, baseBranch: f.input.baseBranch };
  for (const [key, value] of Object.entries(operation)) assert.equal(pending.merge[key], value);
  await capture.worker.stop();
  capture.worker = null;
  capture.worker = await startWorker(id, 'fixture-' + id + '-resumed');
  const replayed = await waitFor(handle, state => state.phase === waiting, capture);
  assert.deepEqual(replayed.merge, pending.merge);
  assert.equal((await handle.describe()).runId, s.runId);
  await assert.rejects(handle.executeUpdate('approve', { args: [f.approval] }), { name: 'WorkflowUpdateFailedError' });
  await assert.rejects(handle.executeUpdate('reconcileMerge', { args: [f.previousSha] }), { name: 'WorkflowUpdateFailedError' });
  assert.deepEqual(s.readbackActivityIds, []);
  async function read() {
    const { stdout } = await exec('npm', ['run', '--silent', 'delivery', '--', 'reconcile-merge', id, f.candidateSha],
      { cwd: root, env: { ...process.env, TEMPORAL_ADDRESS: address }, timeout: 30000 });
    const reply = JSON.parse(stdout);
    assert.equal(reply.workflowId, id);
    return reply.result;
  }
  const first = await read();
  assert.equal(first.status, 'pending');
  const stillWaiting = await handle.query('state');
  assert.equal(stillWaiting.phase, waiting);
  assert.equal(stillWaiting.merge.lastRead.status, 'pending');
  const confirmed = await read();
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.pr, f.pr);
  assert.equal(confirmed.head, f.candidateSha);
  assert.equal(confirmed.mergeSha, f.mergeSha);
  assert.equal(confirmed.repository, f.input.repository);
  assert.equal(confirmed.baseBranch, f.input.baseBranch);
  const [approved, result] = await Promise.all([original.result(), handle.result()]);
  capture.result = result;
  assert.equal(approved.mergeSha, f.mergeSha);
  assert.equal(result.phase, 'merged');
  assert.equal(result.mergeSha, f.mergeSha);
  assert.equal((await handle.describe()).runId, s.runId);
  const calls = await f.calls();
  const writes = calls.filter(call => call.method === 'PUT');
  assert.equal(writes.length, 1);
  assert.deepEqual(calls.filter(call => call.afterMerge).map(call => [call.method, call.available]), [['GET', false], ['GET', true]]);
  const { events } = historyJson(await handle.fetchHistory());
  const scheduled = name => events.filter(e => e.activityTaskScheduledEventAttributes?.activityType?.name === name);
  const merge = scheduled('mergeCandidate');
  const reads = scheduled('reconcileMerge');
  assert.equal(merge.length, 1);
  assert.equal(reads.length, 2);
  function workerOf(schedule) {
    return events.find(e => e.activityTaskStartedEventAttributes?.scheduledEventId === schedule.eventId).activityTaskStartedEventAttributes.identity;
  }
  assert.equal(workerOf(merge[0]), firstIdentity);
  assert.ok(reads.every(e => workerOf(e) === capture.worker.identity));
  s.recoveryObservations.push({ kind: 'merge-worker-replay', workflowId: id, runId: s.runId,
    previousWorkerIdentity: firstIdentity, workerIdentity: capture.worker.identity, phase: replayed.phase,
    readbackActivityId: s.readbackActivityIds[0], mergeWriteCount: writes.length });
}
