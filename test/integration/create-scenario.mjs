import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createCreateFixture } from './create-fixture.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const id = 'create-pr-receipt-lost';

export async function measureCreate(s, activityId, method, ...args) {
  const f = s.createFixture;
  const observations = s.observations[activityId] = [];
  assert.deepEqual(args[0], { ...f.input, ...(method === 'mergeCandidate' ? { approval: f.approval } : {}), maxRepairs: 1 });
  assert.equal(args[1] === f.candidateSha || args[2] === f.candidateSha, true, 'Activity 绑定本次候选');
  const before = await f.calls();
  let result;
  try {
    result = await f.invoke(method, ...args);
    return result;
  } finally {
    const calls = s.createTransport = await f.calls();
    const posts = calls.ledger.filter(call => call.method === 'POST' && call.applied);
    const puts = calls.ledger.filter(call => call.method === 'PUT' && call.applied);
    const input = { candidateSha: f.candidateSha };
    const added = calls.ledger.slice(before.ledger.length);
    if (method === 'publishCandidate') {
      assert.equal(args.length, 2, '首次发布不携带返修绑定');
      const lost = added.find(call => call.method === 'POST' && call.applied && call.acknowledgement === 'lost');
      assert.ok(lost, 'GitHub 夹具在建 PR 生效后丢弃响应');
      observations.push({ title: 'GitHub 建 PR 请求', decision: '模拟 GitHub 已创建 PR，响应丢失',
        input, output: { createPostCount: posts.length, pushCount: calls.pushes, acknowledgement: 'lost' } });
    } else if (method === 'reconcileCreatePublication') {
      assert.ok(added.every(call => call.method === 'GET'), '核对只发出读取请求');
      const listReads = calls.ledger.filter(call => call.method === 'GET' && call.afterCreate && call.endpoint?.includes('/pulls?'));
      const last = listReads.at(-1);
      s.readbackActivityIds.push(activityId);
      observations.push({ title: '只读核对首次建 PR',
        decision: last?.observation === 'empty' ? '列表中尚未出现原 PR' : '列表中出现唯一原 PR',
        input, output: { createPostCount: posts.length, listReadNumber: last?.listReadNumber, pushCount: calls.pushes,
          ...(result?.remoteHead ? { remoteHead: result.remoteHead } : {}) } });
    } else {
      const put = added.find(call => call.method === 'PUT' && call.applied);
      assert.ok(put, '夹具执行唯一一次合并写入');
      observations.push({ title: 'GitHub 合并请求', decision: '模拟 GitHub 已合并并返回回执',
        input, output: { mergeWriteCount: puts.length, acknowledgement: 'received' } });
    }
  }
}

export async function exerciseCreateReceipt(capture, s, { startWorker, startWorkflow, waitFor, historyJson, address }) {
  const f = s.createFixture = await createCreateFixture();
  const product = await import('../../src/github/activities.mjs');
  s.readbackActivityIds = [];
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  const handle = capture.handle = await startWorkflow(id);
  s.runId = handle.firstExecutionRunId;
  const waiting = 'awaiting-create-reconciliation';
  if (typeof product.reconcileCreatePublication !== 'function') {
    // 基线产品：首建回执丢失直接转人工，托管端已生效的 PR 无从找回。
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'reconciliation-required');
    assert.equal(capture.result.sha, f.candidateSha);
    assert.equal(capture.result.pr, null);
    capture.state = capture.result;
    const calls = await f.calls();
    assert.equal(calls.ledger.filter(call => call.method === 'POST').length, 1);
    assert.equal(calls.pushes, 1);
    return;
  }

  const uncertain = await waitFor(handle, state => state.phase === waiting, capture);
  assert.equal(uncertain.sha, f.candidateSha);
  assert.equal(uncertain.pr, null, '丢失响应后工作流不知道 PR 编号');
  assert.equal(uncertain.phase, waiting);
  assert.deepEqual(uncertain.create, { sha: f.candidateSha });
  await capture.worker.stop();
  capture.worker = null;
  capture.worker = await startWorker(id, 'fixture-' + id + '-resumed');
  const replayed = await waitFor(handle, state => state.phase === waiting, capture);
  assert.deepEqual(replayed.create, uncertain.create);
  assert.equal((await handle.describe()).runId, s.runId);
  await assert.rejects(handle.executeUpdate('reconcileCreatePublication', { args: [f.previousSha] }), { name: 'WorkflowUpdateFailedError' });
  await assert.rejects(handle.executeUpdate('approve', { args: [{ repository: f.input.repository, pr: f.pr, sha: f.candidateSha, decisionId: 'premature-approval' }] }),
    { name: 'WorkflowUpdateFailedError' });
  assert.deepEqual(s.readbackActivityIds, []);

  async function read() {
    const { stdout } = await exec('npm', ['run', '--silent', 'delivery', '--', 'reconcile-create', id, f.candidateSha],
      { cwd: root, env: { ...process.env, TEMPORAL_ADDRESS: address }, timeout: 30000 });
    const reply = JSON.parse(stdout);
    assert.equal(reply.workflowId, id);
    return reply.result;
  }
  const first = await read();
  assert.equal(first.status, 'pending');
  assert.equal(first.pr, null);
  assert.equal(first.reason, 'pull-request-not-visible');
  const stillWaiting = await handle.query('state');
  assert.equal(stillWaiting.phase, waiting);
  assert.equal(stillWaiting.create.lastRead.status, 'pending');
  const afterFirst = await f.calls();
  assert.equal(afterFirst.pushes, 1, '核对不增加推送');
  s.recoveryObservations.push({ kind: 'create-worker-replay', workflowId: id, runId: s.runId,
    previousWorkerIdentity: firstIdentity, workerIdentity: capture.worker.identity, phase: replayed.phase,
    readbackActivityId: s.readbackActivityIds[0], createPostCount: 1, pushCount: afterFirst.pushes });

  const confirmed = await read();
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.pr, f.pr);
  assert.equal(confirmed.head, f.candidateSha);
  assert.equal(confirmed.remoteHead, f.candidateSha);
  const ready = await waitFor(handle, state => state.phase === 'awaiting-approval', capture);
  assert.equal(ready.pr, f.pr, '确认后工作流绑定找回的 PR');
  assert.equal(ready.sha, f.candidateSha);
  assert.equal(s.inspections, 1, 'CI 检查在找回原 PR 后才开始');

  const original = await handle.startUpdate('approve', { args: [f.approval], waitForStage: 'ACCEPTED' });
  const [approved, result] = await Promise.all([original.result(), handle.result()]);
  capture.result = result;
  assert.equal(approved.mergeSha, f.mergeSha);
  assert.equal(result.phase, 'merged');
  assert.equal(result.mergeSha, f.mergeSha);
  assert.equal(result.pr, f.pr);
  assert.equal((await handle.describe()).runId, s.runId);

  const calls = await f.calls();
  const posts = calls.ledger.filter(call => call.method === 'POST');
  const puts = calls.ledger.filter(call => call.method === 'PUT');
  assert.equal(posts.length, 1, '整个任务只有一次建 PR POST');
  assert.equal(puts.length, 1, '确认后只执行一次合并写入');
  assert.equal(calls.pushes, 1, '整个任务只有一次推送');
  assert.deepEqual(calls.ledger.filter(call => call.afterCreate && call.endpoint?.includes('/pulls?')).map(call => call.observation),
    ['empty', 'unique'], '先空后唯一的列表回读');
  assert.equal(s.readbackActivityIds.length, 2);
  const { events } = historyJson(await handle.fetchHistory());
  const scheduled = name => events.filter(event => event.activityTaskScheduledEventAttributes?.activityType?.name === name);
  assert.equal(scheduled('publishCandidate').length, 1);
  assert.equal(scheduled('reconcileCreatePublication').length, 2);
  assert.equal(scheduled('inspectCandidate').length, 2);
  assert.equal(scheduled('mergeCandidate').length, 1);
  const workerOf = schedule => events.find(event =>
    event.activityTaskStartedEventAttributes?.scheduledEventId === schedule.eventId).activityTaskStartedEventAttributes.identity;
  assert.equal(workerOf(scheduled('publishCandidate')[0]), firstIdentity);
  assert.ok(scheduled('reconcileCreatePublication').every(schedule => workerOf(schedule) === capture.worker.identity));
}
