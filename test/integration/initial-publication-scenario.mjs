import assert from 'node:assert/strict';
import { createInitialPublicationFixture } from './initial-publication-fixture.mjs';

export const initialPublicationScenario = 'create-pr-receipt-lost';

export async function transportSnapshot(f) {
  const [calls, requests] = await Promise.all([f.calls(), f.requests()]);
  const pushes = calls.git.filter(line => line.startsWith('push ')).map(line => {
    const [, refspec = ''] = line.split(' ', 2);
    const separator = refspec.indexOf(':');
    assert.ok(separator > 0, 'the external push ledger must contain an explicit refspec');
    return { head: refspec.slice(0, separator), ref: refspec.slice(separator + 1) };
  });
  const createPushCount = pushes.length;
  const createPostCount = requests.filter(request => request.method === 'POST').length;
  const mergeCalls = await f.mergeCalls();
  const mergeWrites = mergeCalls.filter(request => request.method === 'PUT');
  return { requests, pushes, mergeCalls, mergeWrites, createPushCount, createPostCount };
}

export async function mergeInitialCandidate(s, input, pr, candidateSha) {
  const f = s.initialFixture;
  const approval = input.approval;
  assert.deepEqual({ repository: approval.repository, pr: approval.pr, sha: approval.sha },
    { repository: f.input.repository, pr: f.pr, sha: f.candidateSha });
  const activityId = s.currentActivityId;
  const observations = s.observations[activityId] = [];
  const result = await f.invoke('mergeCandidate', input, pr, candidateSha);
  const writes = (await f.mergeCalls()).filter(call => call.method === 'PUT');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].applied, true);
  assert.equal(writes[0].sha, f.candidateSha);
  assert.equal(result.mergeSha, '9'.repeat(40));
  observations.push({
    title: 'GitHub 按批准的 PR 和候选 SHA 合并',
    decision: '检查、人工决定和 PR head 对齐后执行唯一一次合并写入',
    input: { pr, candidateSha, decisionId: approval.decisionId },
    output: { mergeWriteCount: 1, acknowledgement: writes[0].acknowledgement, mergeSha: result.mergeSha },
  });
  return result;
}

export async function publishInitialCandidate(s, input, candidateSha, prepared) {
  const f = s.initialFixture;
  assert.ok(f, 'initial PR fixture must exist before the publication Activity runs');
  const observations = s.observations;
  const activityId = s.publishActivityId;
  try {
    return await f.invoke('publishCandidate', input, candidateSha, ...(prepared ? [null, prepared] : []));
  } catch (error) {
    const snapshot = await transportSnapshot(f);
    const create = snapshot.requests.find(request => request.method === 'POST');
    if (create) {
      observations[activityId] = [{
        title: 'GitHub 创建首个 PR',
        decision: '创建已生效，POST 回执丢失',
        input: { repository: input.repository, branch: input.branch, baseBranch: input.baseBranch, head: candidateSha },
        output: {
          creationApplied: create.applied,
          acknowledgement: create.acknowledgement,
          createPushCount: snapshot.createPushCount,
          createPostCount: snapshot.createPostCount,
          repository: create.repository,
          branch: create.branch,
          baseBranch: create.baseBranch,
          pr: create.pr,
          head: create.head,
        },
      }];
    }
    throw error;
  }
}

export async function reconcileInitialCandidate(s, input, candidateSha) {
  const f = s.initialFixture;
  const activityId = s.currentActivityId;
  const before = await f.requests();
  const result = await f.invoke('reconcileInitialPublication', input, candidateSha);
  const snapshot = await transportSnapshot(f);
  const readsThisCall = snapshot.requests.slice(before.length)
    .filter(request => request.method === 'GET' && request.createPostCount === 1);
  const observation = {
    title: '只读核对初次 PR 创建回执',
    decision: result.status === 'confirmed'
      ? '逐 PR 回读确认原仓库、分支、流程标记和候选 SHA'
      : '当前没有唯一且完整匹配的 PR，保留原 Run 等待',
    input: { repository: input.repository, branch: input.branch, baseBranch: input.baseBranch, head: candidateSha },
    output: {
      repository: result.repository,
      branch: result.branch,
      baseBranch: result.baseBranch,
      pr: result.pr,
      head: result.head,
      remoteHead: result.remoteHead,
      status: result.status,
      reason: result.reason,
      createPushCount: snapshot.createPushCount,
      createPostCount: snapshot.createPostCount,
      readNumber: s.readbackActivityIds.length,
      readsThisCall: readsThisCall.length,
    },
  };
  s.observations[activityId] = [observation];
  return result;
}

export async function exerciseInitialPublication(capture, s, {
  startWorker, startWorkflow, waitFor, historyJson, address, readCli,
}) {
  const f = s.initialFixture = await createInitialPublicationFixture({ workflowId: initialPublicationScenario });
  s.fixtureCleanup = () => f.cleanup();
  const product = await import('../../src/github/activities.mjs');
  const supportsRecovery = typeof product.reconcileInitialPublication === 'function';
  const id = initialPublicationScenario;
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  const handle = capture.handle = await startWorkflow(id);
  s.runId = handle.firstExecutionRunId;
  const pendingPhase = 'awaiting-initial-publication-reconciliation';
  const state = await waitFor(handle, value =>
    value.phase === pendingPhase || value.phase === 'awaiting-approval' || value.phase === 'reconciliation-required', capture);
  if (!supportsRecovery) {
    assert.equal(state.phase, 'reconciliation-required');
    capture.result = await handle.result();
    const snapshot = await transportSnapshot(f);
    const { requests } = snapshot;
    assert.equal(snapshot.createPushCount, 1);
    assert.equal(snapshot.createPostCount, 1);
    assert.equal(snapshot.mergeWrites.length, 0);
    assert.equal(requests.filter(request => request.method === 'POST').length, 1);
    assert.equal(requests.find(request => request.method === 'POST').applied, true);
    s.initialPublicationTransport = {
      requests,
      pushes: snapshot.pushes,
    };
    assert.equal(snapshot.pushes[0].head, f.candidateSha);
    assert.equal(snapshot.pushes[0].ref, 'refs/heads/' + f.input.branch);
    return;
  }

  assert.equal(state.phase, pendingPhase);
  assert.deepEqual(state.initialPublication, {
    repository: f.input.repository,
    branch: f.input.branch,
    baseBranch: f.input.baseBranch,
    sha: f.candidateSha,
  });
  await capture.worker.stop();
  capture.worker = null;
  capture.worker = await startWorker(id, `fixture-${id}-resumed`);
  const resumed = await waitFor(handle, value => value.phase === pendingPhase, capture);
  assert.deepEqual(resumed.initialPublication, state.initialPublication);
  assert.equal((await handle.describe()).runId, s.runId);
  const wrongCandidate = f.previousSha;
  await assert.rejects(handle.executeUpdate('reconcilePublication', { args: [wrongCandidate] }), { name: 'WorkflowUpdateFailedError' });
  assert.deepEqual(s.readbackActivityIds, []);

  const first = await readCli(id, f.candidateSha);
  assert.equal(first.status, 'pending');
  assert.equal(first.pr, null);
  assert.equal((await handle.query('state')).phase, pendingPhase);
  const historyAtResume = historyJson(await handle.fetchHistory()).events;
  const resumedTask = historyAtResume.find(event => event.workflowTaskCompletedEventAttributes?.identity === capture.worker.identity);
  assert.ok(resumedTask, 'record the first Workflow Task completed by the resumed Worker');
  const firstReconcile = historyAtResume.find(event =>
    event.activityTaskScheduledEventAttributes?.activityType?.name === 'reconcileInitialPublication');
  assert.ok(firstReconcile && Number(resumedTask.eventId) < Number(firstReconcile.eventId),
    'the resumed Workflow Task establishes the pending phase before the reconciliation Activity is scheduled');
  const resumedTransport = await transportSnapshot(f);
  const recovery = {
    kind: 'initial-publication-worker-replay',
    eventId: resumedTask.eventId,
    workflowId: id,
    runId: s.runId,
    previousWorkerIdentity: firstIdentity,
    workerIdentity: capture.worker.identity,
    sameRun: true,
    resumedPhase: resumed.phase,
    head: f.candidateSha,
    createPushCount: resumedTransport.createPushCount,
    createPostCount: resumedTransport.createPostCount,
  };
  s.recoveryObservations.push(recovery);
  const pendingRequests = await f.requests();
  assert.equal(pendingRequests.filter(request => request.method === 'POST').length, 1);
  assert.equal(pendingRequests.filter(request => request.method === 'GET' && request.createPostCount === 1).length, 1);
  assert.equal((await f.mergeCalls()).filter(request => request.method === 'PUT').length, 0,
    'Worker restart and the first empty readback must not attempt a merge');

  const confirmed = await readCli(id, f.candidateSha);
  assert.deepEqual({
    status: confirmed.status,
    repository: confirmed.repository,
    baseBranch: confirmed.baseBranch,
    branch: confirmed.branch,
    pr: confirmed.pr,
    head: confirmed.head,
  }, {
    status: 'confirmed', repository: f.input.repository, baseBranch: f.input.baseBranch,
    branch: f.input.branch, pr: f.pr, head: f.candidateSha,
  });
  assert.equal(confirmed.remoteHead, f.candidateSha);
  const ready = await waitFor(handle, value => value.phase === 'awaiting-approval', capture);
  assert.equal(ready.pr, f.pr);
  assert.equal(ready.sha, f.candidateSha);
  assert.equal(ready.initialPublication.lastRead.status, 'confirmed');
  assert.equal(ready.checkUrl, `https://github.com/${f.input.repository}/actions/runs/111`);
  assert.equal(s.inspections, 1, 'the recovered PR receives one initial CI inspection');
  assert.equal(s.inspectedPr, f.pr);
  assert.equal(s.inspectedSha, f.candidateSha);
  await assert.rejects(handle.executeUpdate('approve', { args: [{
    repository: f.input.repository, pr: f.pr + 1, sha: f.candidateSha, decisionId: id + '-wrong-pr',
  }] }), { name: 'WorkflowUpdateFailedError' });
  await assert.rejects(handle.executeUpdate('approve', { args: [{
    repository: f.input.repository, pr: f.pr, sha: wrongCandidate, decisionId: id + '-wrong-sha',
  }] }), { name: 'WorkflowUpdateFailedError' });

  const recoverySnapshot = await transportSnapshot(f);
  assert.equal(recoverySnapshot.createPushCount, 1);
  assert.equal(recoverySnapshot.createPostCount, 1);
  assert.equal(recoverySnapshot.mergeWrites.length, 0,
    'only the correct approval after readback may authorize the merge');
  const recoveryReads = recoverySnapshot.requests.filter(request =>
    request.method === 'GET' && (request.kind === 'publication-confirmation' ||
      (request.kind === 'create-readback' && request.createPostCount === 1)));

  const approval = await f.approve();
  const [approved, result] = await Promise.all([
    handle.executeUpdate('approve', { args: [approval] }),
    handle.result(),
  ]);
  capture.result = result;
  assert.equal(approved.mergeSha, '9'.repeat(40));
  assert.equal(result.phase, 'merged');
  assert.equal(result.pr, f.pr);
  assert.equal(result.sha, f.candidateSha);
  assert.equal(result.mergeSha, '9'.repeat(40));
  assert.equal((await handle.describe()).runId, s.runId);

  const snapshot = await transportSnapshot(f);
  const posts = snapshot.requests.filter(request => request.method === 'POST');
  assert.equal(snapshot.createPushCount, 1);
  assert.equal(snapshot.createPostCount, 1);
  assert.equal(snapshot.mergeWrites.length, 1);
  assert.equal(snapshot.mergeWrites[0].sha, f.candidateSha);
  assert.equal(snapshot.mergeWrites[0].applied, true);
  assert.equal(snapshot.mergeWrites[0].acknowledgement, 'received');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].applied, true);
  assert.equal(posts[0].acknowledgement, 'lost');
  assert.equal(posts[0].head, f.candidateSha);
  assert.equal(recoveryReads.length, 3);
  assert.deepEqual(recoveryReads.map(request => request.available), [false, true, true]);
  const { events } = historyJson(await handle.fetchHistory());
  const scheduled = name => events.filter(event => event.activityTaskScheduledEventAttributes?.activityType?.name === name);
  const publishes = scheduled('publishCandidate');
  const reconciles = scheduled('reconcileInitialPublication');
  const inspections = scheduled('inspectCandidate');
  const merges = scheduled('mergeCandidate');
  assert.equal(publishes.length, 1);
  assert.equal(reconciles.length, 2);
  assert.equal(inspections.length, 2);
  assert.equal(s.inspections, 2, 'approval causes one more candidate-bound CI inspection');
  assert.equal(merges.length, 1);
  assert.ok(Number(merges[0].eventId) > Number(inspections.at(-1).eventId),
    'merge scheduling must follow the passing CI inspection');
  assert.equal(s.inspectedPr, f.pr);
  assert.equal(s.inspectedSha, f.candidateSha);
  assert.equal(scenarioWorkflowCompleted(events), true);
  const approvalEvent = events.find(event => event.workflowExecutionUpdateAcceptedEventAttributes
    ?.acceptedRequest?.input?.name === 'approve');
  const approvalCompletion = approvalEvent && events.find(event =>
    event.workflowExecutionUpdateCompletedEventAttributes?.acceptedEventId === approvalEvent.eventId);
  assert.ok(approvalEvent, 'the correct approval update must be accepted');
  assert.ok(approvalCompletion, 'the approval update must complete');
  const approvalPayload = approvalEvent.workflowExecutionUpdateAcceptedEventAttributes
    .acceptedRequest.input.args.payloads[0];
  const acceptedApproval = JSON.parse(Buffer.from(approvalPayload.data, 'base64').toString('utf8'));
  assert.deepEqual({ repository: acceptedApproval.repository, pr: acceptedApproval.pr, sha: acceptedApproval.sha },
    { repository: f.input.repository, pr: f.pr, sha: f.candidateSha });
  assert.equal(approvalCompletion.workflowExecutionUpdateCompletedEventAttributes.outcome.success.payloads[0]
    .data, Buffer.from(JSON.stringify({ mergeSha: '9'.repeat(40) })).toString('base64'));
  const mergeStarted = events.find(event => event.activityTaskStartedEventAttributes
    ?.scheduledEventId === merges[0].eventId);
  assert.ok(mergeStarted);
  const mergeCompleted = events.find(event => event.activityTaskCompletedEventAttributes
    ?.scheduledEventId === merges[0].eventId);
  assert.ok(mergeCompleted);
  assert.equal(snapshot.mergeCalls.filter(call => call.kind === 'ci').length, 6,
    'both workflow inspections and the adapter preflight read the same simulated CI endpoints');
  const receipts = snapshot.requests.filter(call => call.kind === 'merge-receipt');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].method, 'GET');
  assert.equal(receipts[0].afterMerge, true);
  assert.equal(snapshot.mergeWrites[0].mergeSha, result.mergeSha);
  const workerOf = event => events.find(item => item.activityTaskStartedEventAttributes?.scheduledEventId === event.eventId)
    .activityTaskStartedEventAttributes.identity;
  assert.equal(workerOf(publishes[0]), firstIdentity);
  assert.ok(reconciles.map(workerOf).every(identity => identity === capture.worker.identity));
  assert.equal(workerOf(inspections[0]), capture.worker.identity);
  assert.equal((await handle.describe()).runId, s.runId);
  assert.ok(recovery.previousWorkerIdentity !== recovery.workerIdentity);
  s.initialPublicationTransport = {
    requests: snapshot.requests,
    pushes: snapshot.pushes,
    mergeCalls: snapshot.mergeCalls,
  };
}

function scenarioWorkflowCompleted(events) {
  return events.at(-1)?.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED';
}
