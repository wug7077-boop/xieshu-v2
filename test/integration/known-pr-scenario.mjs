import assert from 'node:assert/strict';
import { createInitialPublicationFixture } from './initial-publication-fixture.mjs';

export const knownPrScenario = 'known-pr-readback-unavailable';

async function snapshot(f) {
  const [gitCalls, requests] = await Promise.all([f.calls(), f.requests()]);
  const pushes = gitCalls.git.filter(line => line.startsWith('push '));
  return {
    createPushCount: pushes.length,
    createPostCount: requests.filter(request => request.method === 'POST').length,
    requests,
    prReadNumbers: requests.filter(request => request.method === 'GET' && request.kind === 'created-pr-read').map(request => request.pr),
    ciPrReadNumbers: requests.filter(request => request.method === 'GET' && request.kind === 'ci-pr-read').map(request => request.pr),
  };
}

function createdPull(result, f) {
  const post = result.requests.find(request => request.method === 'POST');
  assert.equal(post?.applied, true);
  assert.equal(post?.pr, f.pr);
  return post;
}

export async function publishKnownPr(s, input, candidateSha, prepared) {
  const f = s.initialFixture;
  const activityId = s.currentActivityId;
  const observations = s.observations[activityId] = [];
  try {
    const result = await f.invoke('publishCandidate', input, candidateSha, undefined, prepared);
    const state = await snapshot(f);
    const post = createdPull(state, f);
    observations.push({
      title: 'GitHub 创建首个 PR',
      decision: result?.status === 'created'
        ? '已取得创建响应中的 PR 编号，详情回读由独立只读活动完成'
        : 'PR 创建已返回',
      input: { repository: input.repository, branch: input.branch, baseBranch: input.baseBranch, head: candidateSha },
      output: { pr: result.pr, head: result.head, acknowledgement: post.acknowledgement,
        creationApplied: post.applied, createPushCount: state.createPushCount, createPostCount: state.createPostCount },
    });
    return result;
  } catch (error) {
    const state = await snapshot(f);
    const post = state.requests.find(request => request.method === 'POST');
    if (post) {
      observations.push({
        title: 'GitHub 创建首个 PR',
        decision: '创建已生效，随后按 PR 编号读取详情时暂不可用',
        input: { repository: input.repository, branch: input.branch, baseBranch: input.baseBranch, head: candidateSha },
        output: { pr: post.pr, acknowledgement: post.acknowledgement, creationApplied: post.applied,
          createPushCount: state.createPushCount, createPostCount: state.createPostCount },
      });
    }
    throw error;
  }
}

export async function confirmKnownPr(s, input, candidateSha, pr) {
  const f = s.initialFixture;
  const activityId = s.currentActivityId;
  const before = await f.requests();
  const result = await f.invoke('confirmCreatedPublication', input, candidateSha, pr);
  const state = await snapshot(f);
  const reads = state.requests.slice(before.length);
  assert.ok(reads.every(request => request.endpoint === `repos/${input.repository}/pulls/${pr}`),
    'known-number recovery must GET that PR directly, without listing PRs');
  assert.ok(reads.every(request => request.method === 'GET'));
  assert.equal(result.pr, pr);
  const readNumbers = reads.filter(request => request.kind === 'created-pr-read').map(request => request.pr);
  assert.deepEqual(readNumbers, [pr], 'each confirmation makes one exact GET of the recorded number');
  s.observations[activityId] = [{
    title: '按编号只读核对新 PR',
    decision: result.status === 'confirmed'
      ? '按已记录编号确认仓库、分支、候选 SHA 和远端 ref'
      : '该编号的详情或远端 ref 尚未完成核对，原 Run 继续等待',
    input: { repository: input.repository, branch: input.branch, baseBranch: input.baseBranch, pr, candidateSha },
    output: { pr, head: result.head, remoteHead: result.remoteHead, status: result.status,
      reason: result.reason, createPushCount: state.createPushCount, createPostCount: state.createPostCount,
      prReadNumber: readNumbers[0], prReadNumbers: state.prReadNumbers, readNumber: state.prReadNumbers.length, readsThisCall: reads.length },
  }];
  return result;
}

export async function exerciseKnownPrReadback(capture, s, {
  startWorker, startWorkflow, waitFor, historyJson, readCli,
}) {
  const id = knownPrScenario;
  const f = s.initialFixture = await createInitialPublicationFixture({
    workflowId: id, prReadbacks: ['unavailable', 'unavailable', 'found'],
  });
  s.fixtureCleanup = () => f.cleanup();
  const product = await import('../../src/github/activities.mjs');
  const supportsRecovery = typeof product.confirmCreatedPublication === 'function';
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  const handle = capture.handle = await startWorkflow(id);
  s.runId = handle.firstExecutionRunId;
  const state = await waitFor(handle, value =>
    value.phase === 'awaiting-initial-publication-reconciliation' ||
    value.phase === 'reconciliation-required' || value.phase === 'awaiting-approval', capture);
  const initial = await snapshot(f);
  assert.equal(initial.createPushCount, 1);
  assert.equal(initial.createPostCount, 1);
  assert.equal(initial.prReadNumbers.length, 1);
  assert.deepEqual(initial.prReadNumbers, [f.pr]);

  if (!supportsRecovery) {
    assert.equal(state.phase, 'reconciliation-required');
    capture.result = await handle.result();
    assert.equal(state.pr, null);
    assert.equal(s.inspections, 0);
    s.knownPrTransport = { initial, final: await snapshot(f) };
    return;
  }

  assert.equal(state.phase, 'awaiting-initial-publication-reconciliation');
  assert.equal(state.initialPublication.createdPr, f.pr);
  assert.equal(state.initialPublication.observedPr, f.pr);
  assert.equal(state.pr, null);
  await capture.worker.stop();
  capture.worker = null;
  const resumedIdentity = `fixture-${id}-resumed`;
  capture.worker = await startWorker(id, resumedIdentity);
  const resumed = await waitFor(handle, value => value.phase === 'awaiting-initial-publication-reconciliation', capture);
  assert.equal((await handle.describe()).runId, s.runId);
  assert.equal(resumed.initialPublication.createdPr, f.pr);
  const readsBeforeInvalidSha = s.readbackActivityIds.length;
  await assert.rejects(handle.executeUpdate('reconcilePublication', { args: [f.previousSha] }), { name: 'WorkflowUpdateFailedError' });
  assert.equal(s.readbackActivityIds.length, readsBeforeInvalidSha,
    'an invalid SHA must be rejected before scheduling another read');

  s.readbackGate = Promise.withResolvers();
  s.readbackEntered = Promise.withResolvers();
  const cliPending = readCli(id, f.candidateSha);
  let update;
  try {
    await Promise.race([
      s.readbackEntered.promise,
      cliPending.then(() => { throw new Error('reconciliation returned before the read gate'); }),
    ]);
    update = await handle.startUpdate('reconcilePublication', {
      args: [f.candidateSha], waitForStage: 'ACCEPTED',
    });
  } finally {
    s.readbackGate.resolve();
    s.readbackGate = null;
  }
  const [pending, concurrent] = await Promise.all([cliPending, update.result()]);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(concurrent, pending);
  assert.equal((await handle.query('state')).phase, 'awaiting-initial-publication-reconciliation');
  assert.equal((await handle.query('state')).initialPublication.createdPr, f.pr);

  const confirmed = await readCli(id, f.candidateSha);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.pr, f.pr);
  const ready = await waitFor(handle, value => value.phase === 'awaiting-approval', capture);
  assert.equal(ready.pr, f.pr);
  assert.equal(ready.sha, f.candidateSha);
  assert.equal(ready.initialPublication.lastRead.status, 'confirmed');
  assert.equal(ready.initialPublication.createdPr, f.pr);
  assert.equal(s.inspections, 1);
  assert.equal(s.inspectedPr, f.pr);
  assert.equal(s.inspectedSha, f.candidateSha);
  assert.equal((await handle.describe()).runId, s.runId);

  const final = await snapshot(f);
  assert.equal(final.createPushCount, 1);
  assert.equal(final.createPostCount, 1);
  assert.deepEqual(final.prReadNumbers, [f.pr, f.pr, f.pr]);
  assert.deepEqual(final.ciPrReadNumbers, [f.pr]);
  const postIndex = final.requests.findIndex(request => request.method === 'POST');
  assert.ok(postIndex >= 0);
  assert.equal(final.requests.slice(postIndex + 1).some(request =>
    request.method === 'GET' && request.endpoint.startsWith(`repos/${f.input.repository}/pulls?`)), false,
  'all recovery reads must use the PR number already returned by POST');
  assert.equal(final.requests.some(request => request.method === 'POST' && request.pr !== f.pr), false);

  const { events } = historyJson(await handle.fetchHistory());
  const schedules = events.filter(event => event.activityTaskScheduledEventAttributes);
  const scheduled = name => schedules.filter(event => event.activityTaskScheduledEventAttributes.activityType.name === name);
  assert.equal(scheduled('publishCandidate').length, 1);
  assert.equal(scheduled('confirmCreatedPublication').length, 3,
    'the initial read, pending recovery, and confirmed recovery each use the persisted PR number');
  assert.equal(scheduled('inspectCandidate').length, 1);
  const confirmedRead = events.find(event => event.activityTaskCompletedEventAttributes?.result?.payloads?.some(payload =>
    Buffer.from(payload.data, 'base64').toString().includes('"status":"confirmed"')) &&
    events.find(schedule => schedule.eventId === event.activityTaskCompletedEventAttributes.scheduledEventId)
      ?.activityTaskScheduledEventAttributes.activityType.name === 'confirmCreatedPublication');
  assert.ok(confirmedRead);
  assert.ok(Number(scheduled('inspectCandidate')[0].eventId) > Number(confirmedRead.eventId),
    'CI cannot start before the exact PR and remote ref are confirmed');
  const resumedTask = events.find(event => event.workflowTaskCompletedEventAttributes?.identity === resumedIdentity);
  const replay = {
    kind: 'known-pr-readback-worker-replay', eventId: String(resumedTask?.eventId ?? ''),
    workflowId: id, runId: s.runId, sameRun: true, previousWorkerIdentity: firstIdentity,
    workerIdentity: resumedIdentity, pr: f.pr, candidateSha: f.candidateSha,
    resumedPhase: resumed.phase, readbackStatus: pending.status,
    createPostCount: final.createPostCount, createPushCount: final.createPushCount,
    prReadNumbers: final.prReadNumbers, ciPrReadNumbers: final.ciPrReadNumbers,
  };
  assert.ok(replay.eventId);
  s.recoveryObservations.push(replay);
  s.knownPrTransport = { initial, final };
}
