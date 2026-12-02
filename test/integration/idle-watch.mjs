#!/usr/bin/env node
// 空闲观察：候选与审查的等待放在带心跳的观察 Activity 内，不随读取次数增长工作流历史。
// 每个场景各用一个独立的 Workflow 队列；历史事件数取自隔离服务的只读描述与历史。
// 用法：TEMPORAL_CLI=<temporal> node test/integration/idle-watch.mjs
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Client, Connection } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
import proto from '@temporalio/proto';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { continuationItems } from '../../src/domain/issue-continuation.mjs';
import { STARTUP_CONTINUATION_PLAN } from '../../src/domain/issue-continuation-plan.mjs';

const self = fileURLToPath(import.meta.url);
const productWorkflow = path.resolve(path.dirname(self), '../../src/engine/auto-workflow.ts');
const controlWorkflow = path.resolve(path.dirname(self), 'idle-watch-control.ts');
const cli = process.env.TEMPORAL_CLI || 'temporal';
const candidate = 'a'.repeat(40);
const input = { repository: 'local/mock', branch: 'topic', baseBranch: 'main', baseSha: '0'.repeat(40),
  workspaceIdentity: 'local-test', sessionId: '00000000-0000-4000-8000-000000000011', maxRepairs: 1 };
const INTERVAL = 150;
const SLICE = 900;
const HEARTBEAT_TIMEOUT_MS = 25_000;
const LIMIT = 50;
const failures = [];

// 场景里的外部读取：候选在第 candidateOnRead 次读取、且不早于 candidateAfter 之后出现；
// 第 rejectFrom 次到第 rejectUntil-1 次读取被拒绝；首次推送前的 readFailures 次远端读取失败。
function world({ candidateOnRead = 1, candidateAfter = 0, review = false, reviewDoneAfter = 0, sliceMs = SLICE,
  rejectFrom = 0, rejectUntil = 0, readFailures = 0 } = {}) {
  return { reads: 0, reviewReads: 0, watches: [], watchStarts: 0, pushes: [], publications: [], merges: [], pushAttempts: 0,
    candidateOnRead, candidateAfter, review, reviewDoneAfter, sliceMs, rejectFrom, rejectUntil, readFailures, lengthAtPush: null };
}
function reviewOf(w) {
  return { sha: candidate, selectedSha: candidate, operationId: 'review-1', required: true, enabled: true,
    status: Date.now() < w.reviewDoneAfter ? 'awaiting-review' : 'completed', reason: null };
}
async function readCandidate(w) {
  w.reads += 1;
  if (w.reads >= w.rejectFrom && w.reads < w.rejectUntil) throw new Error('变更路径为空、非法或超出受信任 allowlist');
  if (w.reads < w.candidateOnRead || Date.now() < w.candidateAfter) return null;
  return { sha: candidate, reportId: 'report-1' };
}
async function readIssueReview(w) {
  w.reviewReads += 1;
  return w.review && w.reads >= w.candidateOnRead && Date.now() >= w.candidateAfter ? reviewOf(w) : null;
}

// 对照工作流只认字符串 SHA，候选同样在第六次读取出现。
function controlActivities(w) {
  return { readCandidate: async () => { w.reads += 1; return w.reads >= 6 ? candidate : null; } };
}
function productActivities(w, handleRef) {
  const watch = (read, prior, kind) => {
    const reads = w.reads + w.reviewReads;
    w.watchStarts += 1;
    return watchForChange(read, prior, { intervalMs: INTERVAL, sliceMs: w.sliceMs })
      .then(changed => {
        w.watches.push({ changed, reads: w.reads + w.reviewReads - reads, ...(kind && { kind }) });
        return changed;
      });
  };
  return {
    watchCandidate: (_input, _previousSha, prior) => watch(() => readCandidate(w), prior),
    watchCandidateCheck: (_input, _pr, _sha, prior) => watch(async () => ({ status: 'passed', head: candidate }), prior),
    watchIssueReview: (_input, _sha, prior) => watch(() => readIssueReview(w), prior, 'review'),
    readCandidate: () => readCandidate(w),
    readIssueReview: () => readIssueReview(w),
    checkPreReviewBaseDrift: async () => ({ drifted: false }),
    inspectCandidate: async (_input, _pr, sha) => ({ status: 'passed', head: sha, checkUrl: 'https://ci.example.invalid/check' }),
    async pushInitialCandidate(_input, sha) {
      w.pushAttempts += 1;
      if (w.pushAttempts <= w.readFailures) {
        throw ApplicationFailure.nonRetryable('首次推送前未能读到目标分支、同源 PR 或远端分支', 'InitialReadUnavailable');
      }
      w.pushes.push(sha);
      w.lengthAtPush = Number((await handleRef.current.describe()).historyLength);
      return { head: sha, observedPr: null };
    },
    async publishCandidate(_input, sha) { w.publications.push(sha); return { pr: 42, head: sha }; },
    async mergeCandidate(_input, _pr, sha) { w.merges.push(sha); return { mergeSha: '9'.repeat(40) }; },
  };
}

async function startServer(config = []) {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port: opened } = probe.address(); probe.close(() => resolve(opened)); });
  });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'idle-watch-'));
  const address = `127.0.0.1:${port}`;
  const server = spawn(cli, ['server', 'start-dev', '--headless', '--port', String(port),
    '--db-filename', path.join(scratch, 'temporal.sqlite'),
    ...config.flatMap(value => ['--dynamic-config-value', value])], { stdio: 'ignore' });
  let open = false;
  for (const deadline = Date.now() + 30_000; !open && Date.now() < deadline;) {
    if (server.exitCode !== null) throw new Error(`Temporal CLI 提前退出（${server.exitCode}）`);
    open = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (!open) await delay(100);
  }
  if (!open) throw new Error(`等待隔离 Temporal 服务超时；cli=${cli}`);
  const connection = await Connection.connect({ address });
  return {
    client: new Client({ connection }), address,
    async stop() {
      await connection.close();
      const exited = once(server, 'exit');
      server.kill('SIGTERM');
      await exited;
      await fs.rm(scratch, { recursive: true, force: true });
    },
  };
}
async function startWorker(server, taskQueue, activities, workflowsPath = productWorkflow) {
  const native = await NativeConnection.connect({ address: server.address });
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath, activities });
  const running = worker.run();
  return { taskQueue, async stop() { worker.shutdown(); await running; await native.close(); } };
}
async function until(predicate, message, timeoutMs = 40_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`等待超过 ${timeoutMs} 毫秒：${message}`);
}
async function historyOf(handle) {
  const history = await handle.fetchHistory();
  return proto.temporal.api.history.v1.History.toObject(history, { enums: String, bytes: String, longs: String, json: true });
}
function scheduled(history, name) {
  return history.events.filter(event => event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED' &&
    event.activityTaskScheduledEventAttributes?.activityType?.name === name);
}
const eventId = event => String(event.eventId);
const attributesOf = event => Object.values(event).find(value => value && typeof value === 'object' && 'scheduledEventId' in value);
function ended(history, type, name) {
  const names = new Map(scheduled(history, name).map(event => [eventId(event), name]));
  return history.events.filter(event => event.eventType === type && names.has(String(attributesOf(event)?.scheduledEventId)));
}
function describeHistory(history) {
  const names = new Map(history.events.filter(event => event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED')
    .map(event => [eventId(event), event.activityTaskScheduledEventAttributes?.activityType?.name]));
  return history.events.filter(event => names.size === 0 || !['WORKFLOW_TASK_SCHEDULED', 'WORKFLOW_TASK_STARTED', 'WORKFLOW_TASK_COMPLETED'].includes(event.eventType.replace('EVENT_TYPE_', '')))
    .map(event => {
      const name = names.get(String(attributesOf(event)?.scheduledEventId));
      const result = event.activityTaskCompletedEventAttributes?.result?.payloads?.[0]?.data;
      return `${eventId(event)} ${event.eventType.replace('EVENT_TYPE_', '')}${name ? `(${name})` : ''}${result ? ` ${Buffer.from(result, 'base64').toString().slice(0, 60)}` : ''}`;
    }).join('\n');
}
async function run(name, fn) {
  if (process.env.IDLE_WATCH_ONLY && !name.includes(process.env.IDLE_WATCH_ONLY)) return;
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`失败：${name}\n${String(error.message).split('\n').slice(0, 6).map(line => `  ${line}`).join('\n')}`);
  }
}
async function approve(handle) {
  const decision = { repository: input.repository, pr: 42, sha: candidate, decisionId: 'approval-1' };
  const [result] = await Promise.all([handle.result(), handle.executeUpdate('approve', { args: [decision] })]);
  return result;
}

// 被主进程派出的首个 Worker：候选一直不出现，开始观察后通知主进程，直到被强制结束。
async function beWatchWorker(address, taskQueue) {
  const w = world({ candidateOnRead: Infinity });
  const activities = productActivities(w);
  const watching = activities.watchCandidate;
  activities.watchCandidate = async (...args) => { process.send({ type: 'watching' }); return watching(...args); };
  const native = await NativeConnection.connect({ address });
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath: productWorkflow, activities });
  await worker.run();
}

async function main() {
  const limited = await startServer([`limit.historyCount.error=${LIMIT}`]);
  try {
    await run(`历史上限 ${LIMIT}：第六次读取才出现的候选仍被收到`, async () => {
      const w = world({ candidateOnRead: 6 });
      const handleRef = {};
      const taskQueue = 'idle-watch-limit-product';
      const worker = await startWorker(limited, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await limited.client.workflow.start('autoSinglePr',
        { workflowId: 'limit-product', taskQueue, args: [{ ...input, workflowId: 'limit-product' }] });
      try {
        await until(() => w.pushes.length > 0, '收到候选并进入首次推送');
        assert.deepEqual(w.pushes, [candidate]);
        assert.equal(w.reads, 7, '首读、观察内五次读取和收到后的一次决策读取');
        assert.equal(w.watches.length, 1);
        assert.deepEqual(w.watches[0], { changed: true, reads: 5 });
        assert.ok(w.lengthAtPush < LIMIT, `收到候选并调度首次推送时历史为 ${w.lengthAtPush} 个事件`);
        assert.equal(scheduled(await historyOf(handle), 'watchCandidate').length, 1);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run(`历史上限 ${LIMIT}：每次读取都记入历史的对照在第六次读取前被终止`, async () => {
      const w = world({ candidateOnRead: 6 });
      const taskQueue = 'idle-watch-limit-control';
      const worker = await startWorker(limited, taskQueue, controlActivities(w), controlWorkflow);
      const handle = await limited.client.workflow.start('pollInWorkflow',
        { workflowId: 'limit-control', taskQueue });
      try {
        await until(async () => (await handle.describe()).status.name !== 'RUNNING', '对照被终止');
        const history = await historyOf(handle);
        assert.equal((await handle.describe()).status.name, 'TERMINATED');
        assert.ok(w.reads >= 2 && w.reads < 6, `对照在第 ${w.reads} 次读取后被终止`);
        assert.equal(history.events.length, LIMIT, `终止时历史为 ${history.events.length} 个事件`);
      } finally {
        await worker.stop();
      }
    });
  } finally {
    await limited.stop();
  }

  const open = await startServer();
  try {
    await run('对照在不限历史的服务里读到第六次读取的候选', async () => {
      const w = world({ candidateOnRead: 6 });
      const taskQueue = 'idle-watch-open-control';
      const worker = await startWorker(open, taskQueue, controlActivities(w), controlWorkflow);
      try {
        const result = await open.client.workflow.execute('pollInWorkflow',
          { workflowId: 'open-control', taskQueue });
        assert.deepEqual(result, { sha: candidate });
        assert.equal(w.reads, 6);
      } finally {
        await worker.stop();
      }
    });
    await run('观察内读取被拒绝：失败照原样记入历史，读取恢复后候选仍只被收到一次', async () => {
      // 第 3 次读取（观察内）和第 4 次读取（Workflow 自己）被拒绝，第 6 次读取起出现候选。
      const w = world({ candidateOnRead: 6, rejectFrom: 3, rejectUntil: 5 });
      const handleRef = {};
      const taskQueue = 'idle-watch-rejected-read';
      const worker = await startWorker(open, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        { workflowId: 'rejected-read', taskQueue, args: [{ ...input, workflowId: 'rejected-read' }] });
      try {
        await until(() => w.pushes.length > 0, '读取恢复后收到候选并进入首次推送');
        assert.deepEqual(w.pushes, [candidate]);
        assert.deepEqual(w.watches, [{ changed: true, reads: 2 }, { changed: true, reads: 1 }], '两次观察都提前返回');
        assert.equal(w.reads, 7, '首读、观察内一次、被拒绝两次、再读一次、观察内读到、收到后一次决策读取');
        const history = await historyOf(handle);
        const rejected = ended(history, 'EVENT_TYPE_ACTIVITY_TASK_FAILED', 'readCandidate');
        assert.equal(rejected.length, 1, 'Workflow 自己读取时的失败照原样记入历史');
        assert.ok(rejected[0].activityTaskFailedEventAttributes.failure.message.includes('超出受信任 allowlist'));
        assert.equal(scheduled(history, 'watchCandidate').length, 2);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    // 首次发布前同源 PR 查询或远端分支读取失败 readFailures 次后恢复：留在原 Run 里退避重试。
    async function initialReadRetries(name, taskQueue, workflowId, readFailures) {
      const w = world({ readFailures });
      const handleRef = {};
      const worker = await startWorker(open, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        { workflowId, taskQueue, args: [{ ...input, workflowId }] });
      try {
        const phases = new Set();
        await until(async () => {
          if ((await handle.describe()).status.name !== 'RUNNING') return true;
          phases.add((await handle.query('state')).phase);
          return (await handle.query('state')).phase === 'awaiting-approval';
        }, '读取恢复后进入待批准', 150_000);
        assert.ok(phases.has('awaiting-remote-read'), '等待期间显示读取受阻');
        assert.equal((await approve(handle)).phase, 'merged');
        assert.equal(w.pushAttempts, readFailures + 1);
        assert.deepEqual([w.pushes, w.publications, w.merges], [[candidate], [candidate], [candidate]], '只推送、发布和合并一次');
        const history = await historyOf(handle);
        assert.equal(scheduled(history, 'pushInitialCandidate').length, readFailures + 1);
        const failed = ended(history, 'EVENT_TYPE_ACTIVITY_TASK_FAILED', 'pushInitialCandidate');
        assert.equal(failed.length, readFailures);
        for (const event of failed) {
          assert.equal(event.activityTaskFailedEventAttributes.failure.applicationFailureInfo.type, 'InitialReadUnavailable');
        }
        assert.deepEqual(history.events.filter(event => event.eventType === 'EVENT_TYPE_TIMER_STARTED')
          .map(event => event.timerStartedEventAttributes.startToFireTimeout.seconds), ['10', '20', '40'].slice(0, readFailures),
          '每次失败后按十秒起翻倍退避');
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    }
    await run('首次发布前查询同源 PR 先失败、随后恢复：原 Run 继续且只推送、发布一次', () =>
      initialReadRetries('initial-read-recovers', 'idle-watch-initial-read-recovers', 'initial-read-recovers', 1));
    await run('首次发布前读取连续失败三次、随后恢复：退避后原 Run 继续且仍只发布一次', () =>
      initialReadRetries('initial-read-retries', 'idle-watch-initial-read-retries', 'initial-read-retries', 3));
    await run('首次发布前读取用尽退避：返回待核对，候选报告保留，原工单据此生成只读核对待办', async () => {
      const w = world({ readFailures: 4 });
      const handleRef = {};
      const taskQueue = 'idle-watch-initial-read-exhausted';
      const worker = await startWorker(open, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        { workflowId: 'initial-read-exhausted', taskQueue, args: [{ ...input, workflowId: 'initial-read-exhausted' }] });
      try {
        const phases = new Set();
        await until(async () => {
          if ((await handle.describe()).status.name !== 'RUNNING') return true;
          phases.add((await handle.query('state')).phase);
          return false;
        }, '退避用尽后 Run 返回待核对', 150_000);
        assert.ok(phases.has('awaiting-remote-read'), '等待期间显示读取受阻');
        const result = await handle.result();
        assert.deepEqual([result.phase, result.sha, result.pr], ['reconciliation-required', candidate, null]);
        assert.equal(result.reportId, 'report-1', '候选报告保留');
        assert.equal(result.initialPush?.prCreation, 'not-started');
        assert.equal(w.pushAttempts, 4);
        assert.deepEqual([w.pushes, w.publications, w.merges], [[], [], []], '远端零写入');
        const [item] = continuationItems(STARTUP_CONTINUATION_PLAN, { delivery: { state: 'ended', ...result } });
        assert.deepEqual([item.ready, item.reason, item.evidence.sha, item.evidence.reportId],
          [true, '首次发布待核对', candidate, 'report-1'], '原工单按返回的候选生成只读核对待办');
        const history = await historyOf(handle);
        assert.equal(scheduled(history, 'pushInitialCandidate').length, 4);
        const failed = ended(history, 'EVENT_TYPE_ACTIVITY_TASK_FAILED', 'pushInitialCandidate');
        assert.equal(failed.length, 4);
        for (const event of failed) {
          assert.equal(event.activityTaskFailedEventAttributes.failure.applicationFailureInfo.type, 'InitialReadUnavailable');
        }
        assert.deepEqual(history.events.filter(event => event.eventType === 'EVENT_TYPE_TIMER_STARTED')
          .map(event => event.timerStartedEventAttributes.startToFireTimeout.seconds), ['10', '20', '40'],
          '退避十秒起翻倍，最多三次');
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run('候选跨夜等待：读取持续进行，历史只按观察段增长', async () => {
      const w = world({candidateAfter: Infinity});
      const handleRef = {};
      const taskQueue = 'idle-watch-overnight-candidate';
      const worker = await startWorker(open, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        { workflowId: 'overnight-candidate', taskQueue, args: [{ ...input, workflowId: 'overnight-candidate' }] });
      try {
        await until(() => w.watches.filter(entry => !entry.changed).length >= 2 && w.reads >= 18,
          '候选尚未出现且已跨多个观察段');
        w.candidateAfter = 0;
        await until(() => w.pushes.length > 0, '收到候选并进入首次推送');
        const slices = w.watches.filter(entry => !entry.changed).length;
        assert.ok(slices >= 2 && slices <= 6, `没有变化的观察段数为 ${slices}`);
        assert.ok(w.reads >= 18, `共读取 ${w.reads} 次`);
        assert.ok(w.lengthAtPush < 6 * w.reads, `读取 ${w.reads} 次后历史为 ${w.lengthAtPush} 个事件`);
        assert.ok(w.lengthAtPush <= 40 + 12 * slices, `${slices} 个观察段后历史为 ${w.lengthAtPush} 个事件`);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run('发布前待审期间关闭交付面板，按锁定的候选发布', async () => {
      const w = world();
      const handleRef = {};
      const workflowId = 'review-panel-closed';
      const taskQueue = 'idle-watch-' + workflowId;
      const waiting = {sha: candidate, selectedSha: candidate, operationId: 'review-1', required: true, enabled: true,
        status: 'awaiting-review', reason: 'missing-conclusion'};
      let review = waiting;
      let panelClosed = false;
      const readPrePublishReview = async () => ({head: candidate, review});
      const activities = {
        ...productActivities(w, handleRef),
        async readCandidate() {
          w.reads++;
          if (panelClosed) throw new Error('Orca target session is not unique and bound to the requested worktree');
          return {sha: candidate, reportId: 'report-1', review};
        },
        readIssueReview: async () => review,
        readPrePublishReview,
        watchPrePublishReview: (_input, _sha, prior) =>
          watchForChange(readPrePublishReview, prior, {intervalMs: INTERVAL, sliceMs: SLICE}),
      };
      const worker = await startWorker(open, taskQueue, activities);
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        {workflowId, taskQueue, args: [{...input, workflowId, issue: 17}]});
      try {
        await until(async () => (await handle.query('state')).phase === 'awaiting-review', '候选锁定后待审');
        assert.equal((await handle.query('continuationEvidence')).reportId, 'report-1');
        assert.deepEqual(w.pushes, []);
        panelClosed = true;
        review = {...waiting, status: 'completed', reason: null};
        await until(async () => (await handle.query('state')).phase === 'awaiting-approval', '审查完成后创建 PR', 10_000);
        assert.deepEqual(w.pushes, [candidate]);
        assert.deepEqual(w.publications, [candidate]);
        assert.equal(w.reads, 1);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run('发布前派审发现同一 SHA 的报告已换版，重新发现并派审', async () => {
      const w = world();
      const handleRef = {};
      const workflowId = 'review-report-changed';
      const taskQueue = 'idle-watch-' + workflowId;
      const advances = [];
      let reportId = 'report-1';
      let review = {sha: candidate, selectedSha: candidate, operationId: 'review-1', required: true, enabled: true,
        automatic: true, assigned: false, status: 'awaiting-review', reason: 'missing-conclusion'};
      const readPrePublishReview = async () => ({head: candidate, review});
      const worker = await startWorker(open, taskQueue, {
        ...productActivities(w, handleRef),
        async readCandidate() {
          w.reads++;
          return {sha: candidate, reportId, review};
        },
        async advanceIssueReview(_input, requested) {
          advances.push(requested);
          reportId = 'report-2';
          if (requested.reportId !== reportId) return {status: 'candidate-changed'};
          review = {...review, operationId: 'review-2', assigned: true};
          return {status: 'assigned'};
        },
        readIssueReview: async () => review,
        readPrePublishReview,
        watchPrePublishReview: (_input, _sha, prior) =>
          watchForChange(readPrePublishReview, prior, {intervalMs: INTERVAL, sliceMs: SLICE}),
      });
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        {workflowId, taskQueue, args: [{...input, workflowId, issue: 17}]});
      try {
        await until(() => advances.some(entry => entry.reportId === 'report-2'), 'HEAD 未变时以新报告重新派审', 5_000);
        assert.deepEqual(advances, [{sha: candidate, reportId: 'report-1'}, {sha: candidate, reportId: 'report-2'}]);
        assert.equal(w.reads, 2);
        assert.equal((await handle.query('continuationEvidence')).reportId, 'report-2');
        assert.deepEqual(w.pushes, []);
        review = {...review, status: 'completed', reason: null};
        await until(async () => (await handle.query('state')).phase === 'awaiting-approval', '换版报告的审查完成后创建 PR');
        assert.deepEqual(w.pushes, [candidate]);
        assert.deepEqual(w.publications, [candidate]);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run('审查跨夜等待：审查结论在多个观察段之后才被读到', async () => {
      const w = world({ review: true, reviewDoneAfter: Infinity });
      const handleRef = {};
      const taskQueue = 'idle-watch-overnight-review';
      const worker = await startWorker(open, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        { workflowId: 'overnight-review', taskQueue, args: [{ ...input, workflowId: 'overnight-review', issue: 7 }] });
      try {
        const unchangedReviewWatches = () => w.watches.filter(entry => entry.kind === 'review' && !entry.changed).length;
        await until(() => unchangedReviewWatches() >= 2 && w.reviewReads >= 12, '审查结论未变化且已跨多个观察段');
        w.reviewDoneAfter = 0;
        await until(async () => (await handle.query('state')).phase === 'awaiting-approval', '审查完成后进入待批准');
        const state = await handle.query('state');
        assert.equal(state.sha, candidate);
        assert.equal(state.review.status, 'completed');
        const slices = unchangedReviewWatches();
        const length = Number((await handle.describe()).historyLength);
        assert.ok(length < 6 * w.reviewReads, `读取审查 ${w.reviewReads} 次后历史为 ${length} 个事件`);
        assert.ok(length <= 100 + 12 * slices, `${slices} 个观察段后历史为 ${length} 个事件`);
      } finally {
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run('批准会取消等待中的审查观察并立即合并', async () => {
      const w = world({ review: true, sliceMs: 60_000 });
      const handleRef = {};
      const taskQueue = 'idle-watch-approve-cancels-watch';
      const worker = await startWorker(open, taskQueue, productActivities(w, handleRef));
      const handle = handleRef.current = await open.client.workflow.start('autoSinglePr',
        { workflowId: 'approve-cancels-watch', taskQueue, args: [{ ...input, workflowId: 'approve-cancels-watch', issue: 7 }] });
      try {
        await until(async () => (await handle.query('state')).phase === 'awaiting-approval' && w.watchStarts > 0, '进入待批准并开始观察');
        const started = Date.now();
        const result = await Promise.race([approve(handle), delay(10_000).then(() => { throw new Error('批准后仍在等待观察段结束'); })]);
        assert.equal(result.phase, 'merged');
        assert.deepEqual(w.merges, [candidate]);
        assert.ok(Date.now() - started < 10_000);
        const history = await historyOf(handle);
        assert.equal(ended(history, 'EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED', 'watchIssueReview').length, 1, '观察被请求取消一次');
        assert.equal(ended(history, 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', 'watchIssueReview').length, 0, '观察没有等到段结束');
        assert.equal(history.events.at(-1).eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED');
      } finally {
        if (process.env.IDLE_WATCH_DEBUG) console.log(describeHistory(await historyOf(handle)));
        await handle.terminate().catch(() => {});
        await worker.stop();
      }
    });
    await run('Worker 在观察中失联：观察超时后重新发起，候选仍只被收到一次', async () => {
      const taskQueue = 'idle-watch-worker-lost';
      const child = fork(self, ['--watch-worker', open.address, taskQueue], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const handle = await open.client.workflow.start('autoSinglePr',
        { workflowId: 'worker-lost', taskQueue, args: [{ ...input, workflowId: 'worker-lost' }] });
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('首个 Worker 没有开始观察')), 30_000);
          child.once('message', message => { if (message?.type === 'watching') { clearTimeout(timer); resolve(); } });
          child.once('exit', code => { clearTimeout(timer); reject(new Error(`首个 Worker 提前退出（${code}）`)); });
        });
        const lost = Date.now();
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
        // 接班的 Worker 上候选在第三次读取出现。
        const w = world({ candidateOnRead: 3 });
        const handleRef = { current: handle };
        const replacement = await startWorker(open, taskQueue, productActivities(w, handleRef));
        try {
          await until(() => w.pushes.length > 0, '重新观察后收到候选', 60_000);
          assert.ok(Date.now() - lost >= HEARTBEAT_TIMEOUT_MS, '失联的观察由心跳超时结束');
          assert.deepEqual(w.pushes, [candidate]);
          assert.equal(w.reads, 4, '重新观察内两次读取、第三次读到候选，随后一次决策读取');
          const history = await historyOf(handle);
          const timeouts = ended(history, 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT', 'watchCandidate');
          assert.equal(timeouts.length, 1);
          assert.equal(timeouts[0].activityTaskTimedOutEventAttributes.failure.timeoutFailureInfo.timeoutType,
            'TIMEOUT_TYPE_HEARTBEAT');
          assert.equal(scheduled(history, 'watchCandidate').length, 2, '观察被重新发起一次');
        } finally {
          if (process.env.IDLE_WATCH_DEBUG) {
            console.log(JSON.stringify({ reads: w.reads, watches: w.watches, pushes: w.pushes }));
            console.log(describeHistory(await historyOf(handle)));
          }
          await replacement.stop();
          await handle.terminate().catch(() => {});
        }
      } finally {
        child.kill('SIGKILL');
      }
    });
  } finally {
    await open.stop();
  }
  if (failures.length) {
    console.log(`未通过 ${failures.length} 项：${failures.join('；')}`);
    process.exitCode = 1;
  }
}

if (process.argv[2] === '--watch-worker') {
  await beWatchWorker(process.argv[3], process.argv[4]);
} else {
  await main();
}
