import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { candidateMergeGate } from '../../src/domain/shadow.mjs';
import { createMergeFixture } from './merge-fixture.mjs';

const mergeSha = '9'.repeat(40);
const puts = calls => calls.filter(call => call.method === 'PUT');

export async function inspectApproved(s, activityId, input, pr, candidateSha) {
  const f = s.mergeFixture;
  const check = await f.invoke('inspectCandidate', input, pr, candidateSha);
  const calls = s.mergeTransport = await f.calls();
  const binding = { repository: input.repository, pr, candidateSha };
  if (s.approved) binding.decisionId = f.approval.decisionId;
  s.observations[activityId] = [{ title: '核对获批候选的 CI', decision: '按原 PR 和候选 SHA 读取 GitHub 检查',
    input: binding, output: { ...check, mergeWriteCount: puts(calls).length } }];
  return check;
}

export async function mergeApproved(s, activityId, input, pr, candidateSha) {
  const f = s.mergeFixture;
  assert.deepEqual(input.approval, f.approval);
  const binding = { repository: input.repository, pr, candidateSha, decisionId: input.approval.decisionId };
  // Simulate a new run becoming pending between inspectCandidate and mergeCandidate's independent final check.
  const pendingPreflight = s.deferPreflight;
  s.deferPreflight = false;
  if (pendingPreflight) await f.setCheck('pending');
  try {
    const result = await f.invoke('mergeCandidate', input, pr, candidateSha);
    assert.ok(!pendingPreflight, 'a pending final check must not write');
    const calls = s.mergeTransport = await f.calls();
    const writes = puts(calls);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].sha, candidateSha);
    assert.equal(writes[0].acknowledgement, 'received');
    s.observations[activityId] = [{ title: 'GitHub 合并请求', decision: '模拟 GitHub 已按获批 SHA 合并并返回回执',
      input: binding, output: { sha: writes[0].sha, acknowledgement: writes[0].acknowledgement, mergeWriteCount: writes.length } }];
    return result;
  } catch (error) {
    if (pendingPreflight) {
      const calls = s.mergeTransport = await f.calls();
      assert.equal(puts(calls).length, 0);
      assert.equal(calls.at(-1)?.checkStatus, 'pending');
      s.observations[activityId] = [{ title: '合并写入前复核 CI', decision: '合并适配器读到同一 SHA 仍在等待，尚未发送 PUT',
        input: binding, output: { status: 'pending', head: candidateSha, mergeWriteCount: 0 } }];
      await f.setCheck('passed');
    }
    throw error;
  }
}

async function resumedPendingEvent(handle, historyJson, identity) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { events } = historyJson(await handle.fetchHistory());
    const schedules = new Set(events.filter(e => e.activityTaskScheduledEventAttributes?.activityType.name === 'inspectCandidate').map(e => e.eventId));
    const started = new Set(events.filter(e => {
      const a = e.activityTaskStartedEventAttributes;
      return a?.identity === identity && schedules.has(a.scheduledEventId);
    }).map(e => e.eventId));
    const done = events.find(e => {
      const a = e.activityTaskCompletedEventAttributes;
      if (!a || !started.has(a.startedEventId)) return false;
      const result = JSON.parse(Buffer.from(a.result.payloads[0].data, 'base64').toString());
      return result.status === 'pending';
    });
    if (done) {
      const replay = events.find(e => e.workflowTaskCompletedEventAttributes?.identity === identity);
      if (replay) return replay.eventId;
    }
    await delay(150);
  }
  throw new Error('replacement Worker did not record an inspection of the pending approved SHA');
}

export async function exerciseApprovedCi(id, terminal, capture, s, { startWorker, startWorkflow, waitFor, historyJson }) {
  const f = s.mergeFixture = await createMergeFixture({ workflowId: id, mergeResponse: { merged: true, sha: mergeSha }, readbacks: ['merged'] });
  s.fixtureCleanup = () => f.cleanup();
  const sha = f.candidateSha;
  const binding = { repository: f.input.repository, pr: f.pr, sha, decisionId: f.approval.decisionId };
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  const handle = capture.handle = await startWorkflow(id);
  s.runId = handle.firstExecutionRunId;
  const ready = await waitFor(handle, state => state.phase === 'awaiting-approval', capture);
  assert.equal(ready.sha, sha);
  await f.setCheck('pending');
  s.approved = true;
  const approval = await handle.startUpdate('approve', { args: [f.approval], waitForStage: 'ACCEPTED' });
  // The previous product and the candidate run the same driver. The old gate rejects the first pending read.
  const updated = candidateMergeGate({ ...binding, currentHead: sha, approval: f.approval, check: { status: 'pending', head: sha } }) === 'pending-check';
  if (!updated) {
    await assert.rejects(approval.result(), { name: 'WorkflowUpdateFailedError' });
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'reconciliation-required');
    assert.equal(puts(await f.calls()).length, 0);
    assert.equal(s.inspections, 2);
    if (terminal !== 'passed') s.unavailable = '旧版在第一次复核 pending 即结束，无法观察后续 CI 或候选变化';
    return;
  }

  const waiting = await waitFor(handle, state => state.phase === 'rechecking-for-merge' && state.approvedCheck?.status === 'pending', capture);
  for (const [key, value] of Object.entries(binding)) assert.equal(waiting.approvedCheck[key], value);
  assert.equal(waiting.approvedCheck.observedHead, sha);
  assert.equal(puts(await f.calls()).length, 0);
  if (terminal === 'passed') {
    await capture.worker.stop();
    capture.worker = null;
    capture.worker = await startWorker(id, 'fixture-' + id + '-resumed');
    const replayed = await waitFor(handle, state => state.phase === 'rechecking-for-merge', capture);
    assert.deepEqual(replayed.approvedCheck, waiting.approvedCheck);
    const resumedIdentity = capture.worker.identity;
    const eventId = await resumedPendingEvent(handle, historyJson, resumedIdentity);
    assert.equal((await handle.describe()).runId, s.runId);
    const count = puts(await f.calls()).length;
    assert.equal(count, 0);
    s.recoveryObservations.push({ kind: 'approved-ci-worker-replay', eventId, workflowId: id, runId: s.runId,
      sameRun: true, previousWorkerIdentity: firstIdentity, workerIdentity: resumedIdentity, phase: replayed.phase,
      repository: binding.repository, pr: f.pr, candidateSha: sha, decisionId: binding.decisionId, mergeWriteCount: count });
    await assert.rejects(handle.executeUpdate('approve', { args: [f.approval] }), { name: 'WorkflowUpdateFailedError' });
    s.deferPreflight = true;
  }
  const changedHead = terminal === 'stale' ? f.previousSha : sha;
  await f.setCheck(terminal === 'stale' ? 'passed' : terminal, changedHead);
  if (terminal === 'passed') {
    assert.equal((await approval.result()).mergeSha, mergeSha);
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'merged');
    assert.equal(capture.result.mergeSha, mergeSha);
    assert.equal(s.deferPreflight, false);
  } else {
    await assert.rejects(approval.result(), { name: 'WorkflowUpdateFailedError' });
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'reconciliation-required');
    assert.equal(capture.result.approvedCheck.status, terminal);
    assert.equal(capture.result.approvedCheck.observedHead, changedHead);
    for (const [key, value] of Object.entries(binding)) assert.equal(capture.result.approvedCheck[key], value);
  }
  const { events } = historyJson(await handle.fetchHistory());
  assert.equal(events.filter(e => e.workflowExecutionUpdateAcceptedEventAttributes).length, 1, 'only the original approval was accepted');
  assert.equal((await handle.describe()).runId, s.runId);
  assert.equal(puts(await f.calls()).length, terminal === 'passed' ? 1 : 0);
}
