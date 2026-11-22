import assert from 'node:assert/strict';
import { createInitialPublicationFixture } from './initial-publication-fixture.mjs';
import { transportSnapshot } from './initial-publication-scenario.mjs';

function target(input, head) {
  return { repository: input.repository, baseBranch: input.baseBranch, branch: input.branch, head };
}

async function counts(f) {
  const [snapshot, remoteHead] = await Promise.all([transportSnapshot(f), f.remoteHead()]);
  return { pushCount: snapshot.createPushCount, createPostCount: snapshot.createPostCount, remoteHead };
}

// On old revisions the failed push is inside publishCandidate. Both drivers
// observe the same subprocess failure and the same independently queried bare ref.
export async function measurePush(s, activityId, method, input, sha) {
  const f = s.initialFixture;
  try {
    return await f.invoke(method, input, sha);
  } catch (error) {
    const binding = target(input, sha);
    const snapshot = await counts(f);
    assert.deepEqual(snapshot, { pushCount: 1, createPostCount: 0, remoteHead: sha });
    s.observations[activityId] = [{
      title: 'Git 首次推送候选', decision: '临时远端已接收候选分支，Git 推送回执丢失',
      input: binding, output: { ...binding, ...snapshot, acknowledgement: 'lost' },
    }];
    throw error;
  }
}

export async function measureRead(s, activityId, input, sha) {
  const f = s.initialFixture;
  const before = await counts(f);
  const start = (await f.transportLog()).length;
  const result = await f.invoke('reconcileInitialPush', input, sha);
  const log = (await f.transportLog()).slice(start);
  assert.ok(log.some(({ command, args }) => command === 'git' && args[0] === 'ls-remote' && args.includes('refs/heads/' + input.branch)));
  const after = await counts(f);
  assert.deepEqual(after, before);
  assert.deepEqual([result.repository, result.baseBranch, result.branch], [input.repository, input.baseBranch, input.branch]);
  s.observations[activityId] = [{
    title: '只读核对首次推送',
    decision: result.status === 'confirmed' ? '同仓同分支回读到完整候选 SHA，允许继续建 PR' : '远端分支暂时不可读，保留原 Run 等待',
    input: target(input, sha),
    output: { head: sha, ...after, actualRemoteHead: after.remoteHead, ...result },
  }];
  return result;
}

export async function measureCreate(s, activityId, input, sha, prepared) {
  const f = s.initialFixture;
  assert.equal(prepared.head, sha);
  const before = await counts(f);
  const result = await f.invoke('publishCandidate', input, sha, null, prepared);
  const snapshot = await counts(f);
  assert.equal(snapshot.pushCount, before.pushCount);
  const posts = (await f.requests()).filter(request => request.method === 'POST');
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.equal(post.acknowledgement, 'received');
  const separateRead = prepared.recordCreatedPr === true;
  assert.deepEqual(result, separateRead ? { status: 'created', pr: post.pr } : { pr: post.pr, head: sha });
  const binding = target(input, sha);
  s.observations[activityId] = [{
    title: 'GitHub 创建首个 PR', decision: separateRead
      ? 'GitHub 返回 PR 编号，详情核对由只读活动完成' : 'GitHub 返回创建回执并确认原候选',
    input: binding, output: { ...snapshot, createPushCount: snapshot.pushCount, pr: result.pr,
      ...(separateRead ? {} : binding),
      creationApplied: post.applied, acknowledgement: post.acknowledgement },
  }];
  return result;
}

export async function measureCreatedPrRead(s, activityId, input, sha, pr) {
  const f = s.initialFixture;
  const before = await f.requests();
  const result = await f.invoke('confirmCreatedPublication', input, sha, pr);
  const after = await f.requests();
  const reads = after.slice(before.length);
  assert.ok(reads.every(request => request.endpoint === `repos/${input.repository}/pulls/${pr}`));
  assert.equal(result.pr, pr);
  const totals = await counts(f);
  s.observations[activityId] = [{
    title: '按编号只读核对新 PR',
    decision: result.status === 'confirmed' ? 'PR 编号与仓库、分支、候选和远端 ref 均匹配' : 'PR 详情暂不可用，原 Run 保留该编号继续等待',
    input: target(input, sha), output: { ...totals, pr, head: result.head, remoteHead: result.remoteHead,
      status: result.status, prReadNumber: reads.at(-1)?.readNumber },
  }];
  return result;
}

export async function exerciseInitialPush(capture, s, { startWorker, startWorkflow, waitFor, historyJson, readCli }) {
  const id = 'initial-push-receipt-lost';
  const f = s.initialFixture = await createInitialPublicationFixture({ workflowId: id, losePushReply: true });
  s.fixtureCleanup = () => f.cleanup();
  const { candidateSha, input } = f;
  const product = await import('../../src/github/activities.mjs');
  const supportsRecovery = typeof product.pushInitialCandidate === 'function';
  const pendingPhase = 'awaiting-initial-push-reconciliation';
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  const handle = capture.handle = await startWorkflow(id);
  s.runId = handle.firstExecutionRunId;
  const state = await waitFor(handle, value => [pendingPhase, 'reconciliation-required', 'awaiting-approval'].includes(value.phase), capture);
  const pushed = await counts(f);
  assert.deepEqual(pushed, { pushCount: 1, createPostCount: 0, remoteHead: candidateSha });
  const initialEvidence = { candidateSha, repository: input.repository, branch: input.branch, baseBranch: input.baseBranch };
  if (!supportsRecovery) {
    assert.equal(state.phase, 'reconciliation-required');
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'reconciliation-required');
    assert.equal(s.inspections, 0);
    s.initialPushTransport = { ...initialEvidence, final: pushed, log: await f.transportLog() };
    return;
  }

  assert.equal(state.phase, pendingPhase);
  const binding = { repository: input.repository, branch: input.branch, baseBranch: input.baseBranch, sha: candidateSha, prCreation: 'not-started' };
  assert.deepEqual(state.initialPush, binding);
  await capture.worker.stop();
  capture.worker = null;
  capture.worker = await startWorker(id, 'fixture-' + id + '-resumed');
  const resumed = await waitFor(handle, value => value.phase === pendingPhase, capture);
  assert.deepEqual(resumed.initialPush, binding);
  assert.equal((await handle.describe()).runId, s.runId);
  assert.deepEqual(await counts(f), pushed);
  await assert.rejects(handle.executeUpdate('reconcilePublication', { args: [f.previousSha] }), { name: 'WorkflowUpdateFailedError' });
  assert.equal(s.readbackActivityIds.length, 0);

  await f.holdRemoteRead(true);
  const pending = await readCli(id, candidateSha);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.remoteHead, null);
  assert.equal((await handle.query('state')).phase, pendingPhase);
  assert.deepEqual(await counts(f), pushed);
  await f.holdRemoteRead(false);

  const history = historyJson(await handle.fetchHistory()).events;
  const pushes = history.filter(event => event.activityTaskScheduledEventAttributes?.activityType?.name === 'pushInitialCandidate');
  assert.equal(pushes.length, 1);
  const failed = history.find(event => event.activityTaskFailedEventAttributes?.scheduledEventId === pushes[0].eventId);
  const replay = history.find(event => event.workflowTaskCompletedEventAttributes?.identity === capture.worker.identity);
  const firstRead = history.find(event => event.activityTaskScheduledEventAttributes?.activityType?.name === 'reconcileInitialPush');
  assert.ok(failed && replay && firstRead && Number(failed.eventId) < Number(replay.eventId) && Number(replay.eventId) < Number(firstRead.eventId));
  s.recoveryObservations.push({
    kind: 'initial-push-worker-replay', eventId: replay.eventId, failedEventId: failed.eventId, workflowId: id, runId: s.runId,
    previousWorkerIdentity: firstIdentity, workerIdentity: capture.worker.identity, sameRun: true, resumedPhase: resumed.phase,
    head: candidateSha, ...pushed,
  });

  // Accept a second update while the CLI's read is held in flight. Both must
  // share the same read and only the main workflow can schedule PR creation.
  s.readbackGate = Promise.withResolvers();
  s.readbackEntered = Promise.withResolvers();
  const cli = readCli(id, candidateSha);
  let concurrent;
  try {
    await Promise.race([s.readbackEntered.promise, cli.then(() => { throw new Error('CLI returned before read gate'); })]);
    concurrent = await handle.startUpdate('reconcilePublication', { args: [candidateSha], waitForStage: 'ACCEPTED' });
  } finally {
    s.readbackGate.resolve();
    s.readbackGate = null;
  }
  const [confirmed, duplicate] = await Promise.all([cli, concurrent.result()]);
  assert.deepEqual(duplicate, confirmed);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.remoteHead, candidateSha);
  const ready = await waitFor(handle, value => value.phase === 'awaiting-approval', capture);
  assert.deepEqual([ready.pr, ready.sha, ready.checkUrl], [f.pr, candidateSha, 'https://github.com/' + input.repository + '/actions/runs/111']);
  assert.equal(s.inspections, 1);
  assert.deepEqual([s.inspectedPr, s.inspectedSha], [f.pr, candidateSha]);
  assert.equal((await handle.describe()).runId, s.runId);
  const separateRead = typeof product.confirmCreatedPublication === 'function';
  assert.equal(s.readbackActivityIds.length, separateRead ? 3 : 2);
  const events = historyJson(await handle.fetchHistory()).events;
  const scheduled = events.flatMap(event => event.activityTaskScheduledEventAttributes ? [event.activityTaskScheduledEventAttributes.activityType.name] : []);
  const expected = ['readCandidate', 'pushInitialCandidate', 'reconcileInitialPush', 'reconcileInitialPush', 'publishCandidate'];
  if (separateRead) expected.push('confirmCreatedPublication');
  assert.deepEqual(scheduled, [...expected, 'inspectCandidate']);
  const final = await counts(f);
  assert.deepEqual(final, { pushCount: 1, createPostCount: 1, remoteHead: candidateSha });
  assert.equal((await f.mergeCalls()).some(call => call.method === 'PUT'), false);
  s.initialPushTransport = { ...initialEvidence, beforeRestart: pushed, final, log: await f.transportLog() };
}
