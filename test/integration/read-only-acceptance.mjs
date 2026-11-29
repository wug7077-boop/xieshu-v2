#!/usr/bin/env node
// 只读验收：从现有工单入口显式选择「只读验收」，建树和会话派发后回读原任务对话即结案。
// 只读验收不启动交付子 Run，因此没有推送、没有 PR；默认入口仍启动单 PR 交付子 Run 并等待有效候选。
// 用法：TEMPORAL_CLI=<temporal> node test/integration/read-only-acceptance.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import proto from '@temporalio/proto';
import { watchForChange } from '../../src/control/activity-watch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const intakeWorkflow = path.resolve(here, '../../src/engine/issue-intake.ts');
const deliveryWorkflow = path.resolve(here, '../../src/engine/auto-workflow.ts');
const cli = process.env.TEMPORAL_CLI || 'temporal';
const baseSha = '0'.repeat(40);
const failures = [];

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port: opened } = probe.address(); probe.close(() => resolve(opened)); });
  });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'read-only-acceptance-'));
  const address = `127.0.0.1:${port}`;
  const server = spawn(cli, ['server', 'start-dev', '--headless', '--port', String(port),
    '--db-filename', path.join(scratch, 'temporal.sqlite')], { stdio: 'ignore' });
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
async function startWorker(server, taskQueue, workflowsPath, activities) {
  const native = await NativeConnection.connect({ address: server.address });
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath, activities });
  const running = worker.run();
  return { async stop() { worker.shutdown(); await running; await native.close(); } };
}
async function until(predicate, message, timeoutMs = 40_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`等待超过 ${timeoutMs} 毫秒：${message}`);
}
async function historyOf(handle) {
  return proto.temporal.api.history.v1.History.toObject(await handle.fetchHistory(),
    { enums: String, bytes: String, longs: String, json: true });
}
// 按被调度的活动名统计失败事件。
function failuresOf(history, name) {
  const scheduled = new Map(history.events.filter(event => event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED')
    .map(event => [String(event.eventId), event.activityTaskScheduledEventAttributes?.activityType?.name]));
  return history.events.filter(event => event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_FAILED' &&
    scheduled.get(String(event.activityTaskFailedEventAttributes?.scheduledEventId)) === name);
}
async function run(name, fn) {
  try {
    await fn();
    console.log(`通过：${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`失败：${name}\n${String(error.message).split('\n').slice(0, 6).map(line => `  ${line}`).join('\n')}`);
  }
}

function intakeMocks(binding, world) {
  return {
    async planIssueWorkspace(request) {
      return { operationId: 'operation-1', repository: request.repository, issue: request.issue,
        workflowId: request.workflowId, baseRef: 'refs/remotes/origin/' + request.baseBranch };
    },
    async launchIssueWorkspace() { world.launches += 1; return { status: 'bound', binding: { input: binding, receipt: { eventId: 3 } } }; },
    async recoverIssueWorkspace() { throw new Error('只读验收不应核对建树回执'); },
    async attachIssueConversation(input) { world.attaches += 1; world.attached = input; return undefined; },
    async delegateIssueWork() { world.delegations += 1; return { status: 'recorded' }; },
  };
}

async function main() {
  const server = await startServer();
  try {
    await run('只读验收：建树和会话派发后回读任务对话即结案，零推送零 PR', async () => {
      const world = { launches: 0, attaches: 0, baselines: 0, conclusionReads: 0, watches: [], delegations: 0 };
      const baseline = { sessionId: 'session-main', sequence: 4 };
      // 第三处读取起才出现结论：先由工作流读一次，观察段内再读两次。
      let reads = 0;
      const conclusion = () => (++reads < 3 ? null
        : { sequence: 9, eventId: 'event-9', at: '2026-11-29T00:00:00.000Z', operationKey: 'issue-25:conclusion' });
      const request = { workflowId: 'issue-25', repository: 'local/mock', issue: 25, issueTitle: '只读验收',
        baseBranch: 'main', profileDigest: 'd'.repeat(64), bindTaskConversation: true, acceptance: 'read-only' };
      const binding = { workflowId: 'issue-25', repository: 'local/mock', issue: 25, branch: 'xieshu/issue-25',
        baseBranch: 'main', workspaceIdentity: 'wt2:test', sessionId: '00000000-0000-4000-8000-000000000011', baseSha, maxRepairs: 1 };
      const activities = {
        ...intakeMocks(binding, world),
        async readAcceptanceBaseline() { world.baselines += 1; return baseline; },
        async readAcceptanceConclusion(read) {
          world.conclusionReads += 1;
          assert.deepEqual(read, baseline);
          return conclusion();
        },
        async watchAcceptanceConclusion(read, prior) {
          world.watches.push(prior ?? null);
          return watchForChange(() => conclusion(), prior ?? null, { intervalMs: 100, sliceMs: 500 });
        },
      };
      const taskQueue = 'xieshu-v2-issue-25-intake';
      const worker = await startWorker(server, taskQueue, intakeWorkflow, activities);
      const handle = await server.client.workflow.start('issueTaskIntake',
        { workflowId: 'issue-25-intake', taskQueue, args: [request] });
      try {
        await until(async () => (await handle.query('issueStatus')).phase === 'read-only-acceptance', '进入只读验收等待');
        assert.deepEqual(await handle.executeUpdate('delegateIssueWork',
          { args: [{ actor: { role: 'operator', session: 'session-main' }, delegation: { operationKey: 'delegation-1' } }] }),
          { status: 'blocked', reason: '只读验收不受理派工' });
        const result = await handle.result();
        assert.deepEqual(result, { phase: 'closed', acceptance: { status: 'read-back', sessionId: 'session-main',
          sequence: 9, eventId: 'event-9', at: '2026-11-29T00:00:00.000Z', operationKey: 'issue-25:conclusion' } });
        assert.equal(world.launches, 1);
        assert.equal(world.attaches, 1);
        assert.equal(world.delegations, 0, '只读验收不受理派工写入');
        assert.equal(world.watches.length, 1, '等待回读使用观察活动');
        assert.equal(world.watches[0], null, '第一次观察没有先前结论');
        assert.equal(world.conclusionReads, 2, '观察前一次、收到变化后由 Workflow 再读一次');
        assert.equal(reads, 4, '观察段内两次读取后读到结论');
        assert.equal((await handle.query('issueStatus')).childRunId, undefined, '只读验收不登记交付子 Run');
        await assert.rejects(server.client.workflow.getHandle('issue-25').describe(),
          error => error.name === 'WorkflowNotFoundError', '只读验收没有交付子 Run');
        const history = await historyOf(handle);
        assert.equal(history.events.filter(event =>
          event.eventType === 'EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED').length, 0);
        assert.equal(history.events.filter(event =>
          ['pushInitialCandidate', 'publishCandidate', 'mergeCandidate'].includes(
            event.activityTaskScheduledEventAttributes?.activityType?.name)).length, 0, '没有推送或建 PR 活动');
      } finally {
        await worker.stop();
      }
    });

    await run('只读验收：观察失败不结束登记，稍后重新读取仍按原回执结案', async () => {
      const world = { launches: 0, attaches: 0, watches: 0, reads: 0 };
      // 第三次读取起才出现结论：先由工作流读一次，观察段内再读两次。
      const conclusion = () => ({ sequence: 9, eventId: 'event-9', at: '2026-11-29T00:00:00.000Z', operationKey: 'issue-27:conclusion' });
      const request = { workflowId: 'issue-27', repository: 'local/mock', issue: 27, issueTitle: '只读验收续等',
        baseBranch: 'main', profileDigest: 'd'.repeat(64), bindTaskConversation: true, acceptance: 'read-only' };
      const binding = { workflowId: 'issue-27', repository: 'local/mock', issue: 27, branch: 'xieshu/issue-27',
        baseBranch: 'main', workspaceIdentity: 'wt2:test', sessionId: '00000000-0000-4000-8000-000000000011', baseSha, maxRepairs: 1 };
      const activities = {
        ...intakeMocks(binding, world),
        async readAcceptanceBaseline() { return { sessionId: 'session-main', sequence: 4 }; },
        async readAcceptanceConclusion() { world.reads += 1; return world.reads >= 3 ? conclusion() : null; },
        // 第一次观察像登记进程中断后那样失败，第二次照常观察。
        async watchAcceptanceConclusion(_baseline, prior) {
          world.watches += 1;
          if (world.watches === 1) throw new Error('观察已超时');
          return watchForChange(() => (world.reads += 1, world.reads >= 3 ? conclusion() : null), prior ?? null,
            { intervalMs: 100, sliceMs: 500 });
        },
      };
      const taskQueue = 'xieshu-v2-issue-27-intake';
      const worker = await startWorker(server, taskQueue, intakeWorkflow, activities);
      const handle = await server.client.workflow.start('issueTaskIntake',
        { workflowId: 'issue-27-intake', taskQueue, args: [request] });
      try {
        const result = await handle.result();
        assert.deepEqual(result, { phase: 'closed', acceptance: { status: 'read-back', sessionId: 'session-main',
          sequence: 9, eventId: 'event-9', at: '2026-11-29T00:00:00.000Z', operationKey: 'issue-27:conclusion' } });
        assert.equal(world.watches, 2, '失败的观察只重新发起一次');
        const history = await historyOf(handle);
        assert.equal(failuresOf(history, 'watchAcceptanceConclusion').length, 1, '失败的观察记入历史一次');
      } finally {
        await worker.stop();
      }
    });

    await run('默认入口：仍启动单 PR 交付子 Run 并等待有效候选', async () => {
      const world = { launches: 0, attaches: 0, pushes: 0, reads: 0 };
      const request = { workflowId: 'issue-26', repository: 'local/mock', issue: 26, issueTitle: '默认交付',
        baseBranch: 'main', profileDigest: 'd'.repeat(64) };
      const binding = { workflowId: 'issue-26', repository: 'local/mock', issue: 26, branch: 'xieshu/issue-26',
        baseBranch: 'main', workspaceIdentity: 'wt2:test', sessionId: '00000000-0000-4000-8000-000000000011', baseSha, maxRepairs: 1 };
      const taskQueue = 'xieshu-v2-issue-26-intake';
      const idle = async () => { await delay(300); return false; };
      const intake = await startWorker(server, taskQueue, intakeWorkflow, intakeMocks(binding, world));
      const delivery = await startWorker(server, 'xieshu-v2-issue-26', deliveryWorkflow, {
        watchCandidate: idle, watchCandidateCheck: idle, watchIssueReview: idle,
        async readCandidate() { world.reads += 1; return null; },
        async readIssueReview() { return null; },
        async inspectCandidate() { throw new Error('没有候选不应检查 CI'); },
        async pushInitialCandidate() { world.pushes += 1; throw new Error('没有候选不应推送'); },
        async publishCandidate() { throw new Error('没有候选不应发布'); },
        async sendFeedback() { throw new Error('没有候选不应反馈'); },
        async mergeCandidate() { throw new Error('没有候选不应合并'); },
      });
      const handle = await server.client.workflow.start('issueTaskIntake',
        { workflowId: 'issue-26-intake', taskQueue, args: [request] });
      try {
        await until(async () => (await handle.query('issueStatus')).childRunId, '启动交付子 Run');
        const status = await handle.query('issueStatus');
        assert.equal(status.phase, 'delivering');
        assert.ok(status.childRunId);
        const child = server.client.workflow.getHandle('issue-26', status.childRunId);
        const childInfo = await child.describe();
        assert.equal(childInfo.type, 'autoSinglePr');
        assert.equal(childInfo.status.name, 'RUNNING');
        await until(() => world.reads > 0, '子 Run 读取候选');
        assert.equal((await child.query('state')).phase, 'discovering-candidate', '子 Run 在等待有效候选');
        assert.equal(world.pushes, 0, '默认交付在候选出现前不推送');
        assert.equal((await handle.describe()).status.name, 'RUNNING', '子 Run 仍在等待有效候选');
      } finally {
        await handle.terminate().catch(() => {});
        await delivery.stop();
        await intake.stop();
      }
    });
  } finally {
    await server.stop();
  }
  if (failures.length) {
    console.log(`未通过 ${failures.length} 项：${failures.join('；')}`);
    process.exitCode = 1;
  }
}

await main();
