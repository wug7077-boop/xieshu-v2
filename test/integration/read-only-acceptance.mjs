#!/usr/bin/env node
// 只读验收：从现有工单入口显式选择「只读验收」，建树和会话派发后回读原任务对话即结案。
// 核对同一工单的独立验收与 V2 交付，以及两种业务不能接回对方的 Run。
// 用法：TEMPORAL_CLI=<temporal> node test/integration/read-only-acceptance.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker';
import proto from '@temporalio/proto';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { acceptanceDefinition, acceptanceDigest, acceptanceSubject } from '../../src/business/acceptance/index.mjs';
import { communicationService } from '../../src/control/communication.mjs';
import { communicationClient, listenCommunication } from '../../src/control/communication-http.mjs';
import { issueContinuationClient } from '../../src/control/issue-continuation-client.mjs';
import { issueDelegationClient } from '../../src/control/issue-delegation-client.mjs';
import { registerIssueTask } from '../../src/control/run-issue-task.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { projectDigest } from '../../src/domain/project.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { createLiveDeliverySource } from '../../packages/experiment-records/src/live-deliveries.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nonDeliveryWorkflow = path.resolve(here, '../../src/engine/issue-non-delivery.ts');
const deliveryWorkflow = path.resolve(here, '../../src/engine/delivery-core-v2.ts');
const cli = process.env.TEMPORAL_CLI || 'temporal';
const baseSha = '0'.repeat(40);
const failures = [];
const control = fileURLToPath(new URL('../../', import.meta.url));

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port: opened } = probe.address(); probe.close(() => resolve(opened)); });
  });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'read-only-acceptance-'));
  const address = `127.0.0.1:${port}`;
  let server;
  const terminateServer = async () => {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit').catch(() => {});
    server.kill('SIGTERM');
    await Promise.race([exited, delay(2_000)]);
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGKILL');
      await Promise.race([exited, delay(1_000)]);
    }
  };
  try {
    server = spawn(cli, ['server', 'start-dev', '--headless', '--port', String(port),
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
        try {
          await connection.close();
        } finally {
          await terminateServer();
          await fs.rm(scratch, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await terminateServer().catch(() => {});
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
const bundleCache = new Map();
function workflowBundleFor(workflowsPath) {
  let pending = bundleCache.get(workflowsPath);
  if (!pending) {
    pending = bundleWorkflowCode({ workflowsPath });
    bundleCache.set(workflowsPath, pending);
  }
  return pending;
}
async function startWorker(server, taskQueue, workflowsPath, activities) {
  const [native, workflowBundle] = await Promise.all([
    NativeConnection.connect({ address: server.address }),
    workflowBundleFor(workflowsPath),
  ]);
  const worker = await Worker.create({ connection: native, taskQueue, workflowBundle, activities });
  const running = worker.run();
  return { async stop() { worker.shutdown(); await running; await native.close(); } };
}
async function until(predicate, message, timeoutMs = 40_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    const value = await predicate();
    if (value) return value;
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

async function scopedAcceptance(server, {cancelled = false} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scoped-acceptance-'));
  const repository = cancelled ? 'example/acceptance-cancelled' : 'example/acceptance-report';
  const issue = 17;
  const source = path.join(root, 'base');
  const profile = path.join(root, 'project.json');
  const filename = path.join(root, 'registry.sqlite');
  const home = path.join(root, 'communication');
  const bin = path.join(root, 'bin');
  const env = {...process.env, ISSUE_TRIAL_DIR: root, ISSUE_TRIAL_GIT: execFileSync('which', ['git'], {encoding: 'utf8'}).trim(),
    XIESHU_ACCEPTANCE_TRIAL: repository, XIESHU_ORCA_AGENT: 'claude', XIESHU_MANUAL_CONTINUATION: '1',
    TEMPORAL_ADDRESS: server.address, XIESHU_PROJECT_STATE: filename, XIESHU_COMMUNICATION_HOME: home,
    ORCA_CLI_COMMAND: path.join(bin, 'orca'), PATH: bin + path.delimiter + process.env.PATH,
    XIESHU_STATE_DIR: path.join(root, 'tasks')};
  let child, exited, listening, store, records;
  let stdout = '', stderr = '';
  const git = (...args) => execFileSync(env.ISSUE_TRIAL_GIT, args, {stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8'}).trim();
  function start() {
    stdout = stderr = '';
    child = spawn(process.execPath, ['bin/run-task.mjs', '--issue', String(issue), profile, '--accept', 'read-only'],
      {cwd: control, env, stdio: ['ignore', 'pipe', 'pipe']});
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    exited = once(child, 'close');
  }
  function command(...args) {
    return JSON.parse(execFileSync(process.execPath, ['bin/project.mjs', ...args], {cwd: control, env, encoding: 'utf8'}));
  }
  try {
    git('init', '-q', '-b', 'main', source);
    git('-C', source, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Starting commit');
    git('-C', source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
    git('-C', source, 'update-ref', 'refs/remotes/origin/main', git('-C', source, 'rev-parse', 'HEAD'));
    await fs.mkdir(bin);
    for (const name of ['gh', 'orca', 'git']) {
      const script = path.join(bin, name);
      await fs.copyFile(new URL('./issue-intake-transport.mjs', import.meta.url), script);
      await fs.chmod(script, 0o755);
    }
    await fs.writeFile(profile, JSON.stringify({repository, baseBranch: 'main',
      ...(cancelled && {containers: {acceptance: {}}})}));
    assert.equal(command('apply', command('plan', 'onboard', profile).id).state, 'active');
    store = openProjectStore(filename);
    const {projectId} = store.projectIdentity(repository);
    const scope = acceptanceSubject(repository, projectId, issue);
    const {threadId, containerId, instanceId} = scope;
    listening = await listenCommunication(communicationService(store), {port: 0,
      delegations: issueDelegationClient(store), continuation: issueContinuationClient(store)});
    env.XIESHU_COMMUNICATION_API = listening.url;
    start();
    const handle = server.client.workflow.getHandle(threadId + '-intake');
    await until(async () => {
      if (child.exitCode !== null) throw new Error(stderr.split('\n').slice(-8).join('\n'));
      return store.communicationThread(threadId);
    }, '原验收会话接入');
    const info = await handle.describe();
    assert.equal(info.type, 'readOnlyAcceptance');
    assert.equal(store.operation(repository, handle.workflowId).type, 'issueTaskIntake');
    const thread = store.communicationThread(threadId);
    assert.deepEqual([thread.projectId, thread.containerId, thread.instanceId], [projectId, containerId, instanceId]);
    const workspace = store.resourceBindings(projectId, containerId, instanceId)[0];
    assert.equal(workspace.resourceKind, 'readonly-workspace');
    const {token} = JSON.parse(await fs.readFile(path.join(home, thread.sessionId + '.json')));
    const agent = communicationClient(listening.url, {token, session: thread.sessionId});
    assert.deepEqual((await agent.view(threadId)).thread.capabilities, acceptanceDefinition.capabilities);
    await assert.rejects(agent.delegate(threadId, {}),
      {code: 'delegation-not-authorized'});
    await until(async () => (await handle.query('issueStatus')).phase === 'read-only-acceptance', '验收等待回读');
    assert.deepEqual(await handle.executeUpdate('delegateIssueWork', {args: [{}]}),
      {status: 'blocked', reason: '只读验收不受理派工'});
    assert.equal((await agent.continuation(threadId)).mode, 'unregistered');
    records = createLiveDeliverySource({address: server.address});
    await until(async () => (await records.list()).some(row => row.workflowId === threadId), '在线记录识别独立验收 Run');
    const live = await records.read(threadId);
    assert.equal(live.runId, info.runId);
    assert.equal(live.phase, 'read-only-acceptance');
    assert.equal(live.queryStatus, 'confirmed');
    assert.equal(live.registration, true);
    assert.equal(live.acceptance, true);
    assert.deepEqual(live.capabilities, acceptanceDefinition.capabilities);
    assert.equal((await records.event(threadId, 1)).fields.workflowType, 'readOnlyAcceptance');
    if (cancelled) {
      await handle.terminate();
      assert.equal((await exited)[0], 1, 'terminated run reports its failure');
    } else {
      const report = await agent.message(threadId, {operationKey: 'acceptance-conclusion', text: 'AC1 已逐项核对，证据位于本次 Run。'});
      assert.equal((await handle.result()).acceptance.eventId, report.eventId);
      assert.equal((await exited)[0], 0, stderr);
      assert.match(stdout, /"status":"read-back"/);
      assert.equal(store.instance(projectId, containerId, instanceId).data.report.eventId, report.eventId);
    }
    assert.equal(store.instance(projectId, containerId, instanceId).state, 'closed');
    assert.equal(store.operation(repository, handle.workflowId).state, 'done');
    assert.equal(store.threadDriveSnapshot(threadId).terminal, cancelled ? 'cancelled' : 'closed');
    const claims = new DatabaseSync(path.join(source, '.git/xieshu-v2/writer-claims.sqlite'), {readOnly: true});
    try {
      const countMarkers = () => claims.prepare('SELECT count(*) AS n FROM readonly_workspaces').get().n;
      assert.equal(countMarkers(), 1, 'Orca is still attached after Workflow end');
      assert.equal(claims.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('writer_operations','writer_bindings')").get().n, 0);
      await fs.writeFile(path.join(root, 'delivery-panel-closed'), '');
      start();
      assert.equal((await exited)[0], cancelled ? 1 : 0, stderr);
      assert.equal(store.resourceBinding(workspace.bindingId).state, 'released');
      assert.equal(countMarkers(), 0, 'rerunning the same command verifies detachment and releases both sides');
    } finally { claims.close(); }
    const transport = (await fs.readFile(path.join(root, 'transport.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(transport.filter(row => row.action === 'agent-launch-request').length, 1);
    assert.ok(!transport.some(row => ['git-push', 'create-pr', 'merge-pr'].includes(row.action)));
    const history = await handle.fetchHistory();
    assert.ok(history.events.every(event => !event.startChildWorkflowExecutionInitiatedEventAttributes));
    const ended = await records.read(threadId, info.runId);
    assert.equal(ended.queryStatus, 'terminal');
    assert.equal(ended.status, cancelled ? 'TERMINATED' : 'COMPLETED');
    if (!cancelled) assert.ok(ended.events.some(row => row.activity === 'readAcceptanceConclusion' && row.sequence));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
    await records?.close();
    await listening?.close();
    store?.close();
    await fs.rm(root, {recursive: true, force: true});
  }
}

async function main() {
  const server = await startServer();
  try {
    await run('基础项目 CLI 登记独立验收，报告回读结案后由原会话分离释放', () => scopedAcceptance(server));
    await run('终止基础项目验收 Run 时仍保护附着会话，分离后沿原命令释放', () => scopedAcceptance(server, {cancelled: true}));
    await run('只读验收：建树和会话派发后回读任务对话即结案，零推送零 PR', async () => {
      const world = { launches: 0, attaches: 0, baselines: 0, conclusionReads: 0, watches: [], delegations: 0 };
      const baseline = { sessionId: 'session-main', sequence: 4 };
      // 第三处读取起才出现结论：先由工作流读一次，观察段内再读两次。
      let reads = 0;
      const allowConclusion = Promise.withResolvers();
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
          await allowConclusion.promise;
          return watchForChange(() => conclusion(), prior ?? null, { intervalMs: 100, sliceMs: 500 });
        },
      };
      const taskQueue = 'xieshu-v2-issue-25-intake';
      const worker = await startWorker(server, taskQueue, nonDeliveryWorkflow, activities);
      const handle = await server.client.workflow.start('readOnlyAcceptance',
        { workflowId: 'issue-25-intake', taskQueue, args: [request] });
      try {
        await until(async () => (await handle.query('issueStatus')).phase === 'read-only-acceptance', '进入只读验收等待');
        assert.deepEqual(await handle.executeUpdate('delegateIssueWork',
          { args: [{ actor: { role: 'operator', session: 'session-main' }, delegation: { operationKey: 'delegation-1' } }] }),
          { status: 'blocked', reason: '只读验收不受理派工' });
        allowConclusion.resolve();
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
        await Worker.runReplayHistory({workflowBundle: await workflowBundleFor(nonDeliveryWorkflow)}, await handle.fetchHistory(), handle.workflowId);
        const invalid = await server.client.workflow.start('readOnlyAcceptance', {
          workflowId: 'invalid-read-only-intake', taskQueue, args: [{...request, acceptance: undefined}],
        });
        await assert.rejects(invalid.result(), error =>
          error.cause?.nonRetryable === true && /需要 acceptance: read-only/.test(error.cause.message));
        assert.equal(world.launches, 1, '无验收标记的请求在建树前失败');
      } finally {
        allowConclusion.resolve();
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
      const worker = await startWorker(server, taskQueue, nonDeliveryWorkflow, activities);
      const handle = await server.client.workflow.start('readOnlyAcceptance',
        { workflowId: 'issue-27-intake', taskQueue, args: [request] });
      try {
        const timer = await until(async () =>
          (await historyOf(handle)).events.find(event => event.timerStartedEventAttributes),
          '观察失败后登记 60 秒退避定时器');
        assert.equal(Number(timer.timerStartedEventAttributes.startToFireTimeout.seconds), 60);
        await handle.signal('recheckIssueWorktree');
        const result = await handle.result();
        assert.deepEqual(result, { phase: 'closed', acceptance: { status: 'read-back', sessionId: 'session-main',
          sequence: 9, eventId: 'event-9', at: '2026-11-29T00:00:00.000Z', operationKey: 'issue-27:conclusion' } });
        assert.equal(world.watches, 2, '失败的观察只重新发起一次');
        const history = await historyOf(handle);
        assert.equal(failuresOf(history, 'watchAcceptanceConclusion').length, 1, '失败的观察记入历史一次');
        assert.equal(history.events.filter(event => event.timerCanceledEventAttributes).length, 1, '复核信号立即取消等待中的退避定时器');
        await Worker.runReplayHistory({workflowBundle: await workflowBundleFor(nonDeliveryWorkflow)}, await handle.fetchHistory(), handle.workflowId);
      } finally {
        await worker.stop();
      }
    });

    await run('没有 SQLite 预留时，Temporal 的 V1 直绑交付仍阻止 V2 开工', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'retired-direct-delivery-'));
      const filename = path.join(directory, 'registry.sqlite');
      const store = openProjectStore(filename);
      const repository = 'example/retired-direct';
      const profile = {repository, baseBranch: 'main', workflow: 'check.yml', job: 'test', allowedPaths: ['README.md']};
      const issue = 42;
      const workflowId = issueTaskId(repository, issue);
      let original;
      try {
        store.put({profile, state: 'active', onboardPlan: 'retired-direct-fixture'});
        // The dev server can retain an execution without a Worker for the retired type.
        original = await server.client.workflow.start('autoSinglePr', {workflowId, taskQueue: 'retired-direct-fixture'});
        const binding = {workflowId, repository, issue, baseBranch: 'main', profileDigest: projectDigest(profile)};
        const options = {filename, address: server.address,
          readIssue: () => assert.fail('blocked registration must not read the Issue')};
        assert.equal((await original.describe()).status.name, 'RUNNING');
        await assert.rejects(registerIssueTask(server.client, binding, profile, options), error => {
          assert.match(error.message, /V1 交付引擎已退场/);
          assert.ok(error.message.includes(workflowId + ' / ' + original.firstExecutionRunId));
          return true;
        });
        assert.equal((await original.describe()).status.name, 'RUNNING');
        assert.deepEqual(store.operations(repository), []);
        await assert.rejects(server.client.workflow.getHandle(workflowId + '-intake').describe(),
          {name: 'WorkflowNotFoundError'});
      } finally {
        await original?.terminate();
        store.close();
        await fs.rm(directory, {recursive: true, force: true});
      }
    });

    await run('同一工单的 V2 交付与独立只读验收可并行，原 Run 拒绝切换业务', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'acceptance-delivery-'));
      const filename = path.join(directory, 'registry.sqlite');
      const store = openProjectStore(filename);
      const repository = 'example/coexist';
      const profile = {repository, baseBranch: 'main', workflow: 'check.yml', job: 'test', allowedPaths: ['README.md']};
      const issue = 26;
      const workflowId = issueTaskId(repository, issue);
      const binding = {workflowId, repository, issue, baseBranch: 'main', profileDigest: projectDigest(profile)};
      const options = {filename, address: server.address, health: async () => ({checks: []}),
        readIssue: async () => ({observed: {title: '同一工单的交付和验收'}})};
      const register = input => registerIssueTask(server.client, input, profile, options);
      const conclusion = Promise.withResolvers();
      const workers = [];
      const handles = [];
      try {
        store.put({profile, state: 'active', onboardPlan: 'coexist-fixture'});
        const delivery = await register(binding);
        handles.push(delivery.handle);
        assert.equal(delivery.workflowType, 'deliveryCoreV2');

        // An unscoped acceptance request has the same registration key as the delivery.
        await assert.rejects(register({...binding, acceptance: 'read-only'}), /工单已登记/);

        const scope = acceptanceSubject(repository, store.projectIdentity(repository).projectId, issue);
        const acceptance = await register({...binding, workflowId: scope.threadId, projectId: scope.projectId,
          containerId: scope.containerId, instanceId: scope.instanceId, profileDigest: acceptanceDigest(profile),
          acceptance: 'read-only', businessType: acceptanceDefinition.businessType});
        handles.push(acceptance.handle);
        assert.equal(acceptance.workflowType, 'readOnlyAcceptance');
        assert.notEqual(acceptance.runId, delivery.runId);
        assert.equal(store.operation(repository, delivery.handle.workflowId).type, 'issueTaskIntake');
        assert.equal(store.operation(repository, acceptance.handle.workflowId).type, 'issueTaskIntake');

        const task = {workflowId, sessionId: '00000000-0000-4000-8000-000000000011',
          branch: 'xieshu/issue-26', baseSha};
        let reads = 0;
        workers.push(await startWorker(server, delivery.taskQueue, deliveryWorkflow, {
          ...intakeMocks(task, {launches: 0}),
          bindDeliveryCore: async () => ({sessionId: task.sessionId}),
          publishTransitionEvent: async event => ({sequence: event.sequence}),
          watchDeliveryTarget: async () => { reads += 1; return null; },
        }));
        workers.push(await startWorker(server, acceptance.taskQueue, nonDeliveryWorkflow, {
          ...intakeMocks({...task, workflowId: scope.threadId}, {launches: 0, attaches: 0}),
          readAcceptanceBaseline: async () => ({sessionId: task.sessionId, sequence: 1}),
          readAcceptanceConclusion: () => conclusion.promise,
        }));
        await until(async () => (await acceptance.handle.query('issueStatus')).phase === 'read-only-acceptance',
          '独立验收等待报告');
        await until(() => reads > 0, '交付在同一工单等待候选');
        assert.equal((await delivery.handle.query('state')).phase, 'discovering-candidate');
        conclusion.resolve({sequence: 2, eventId: 'coexist-report'});
        assert.equal((await acceptance.handle.result()).acceptance.eventId, 'coexist-report');
        assert.equal((await delivery.handle.describe()).status.name, 'RUNNING');
        const history = await historyOf(delivery.handle);
        assert.ok(history.events.every(event => !event.startChildWorkflowExecutionInitiatedEventAttributes &&
          event.activityTaskScheduledEventAttributes?.activityType?.name !== 'dispatchGateOnce'));
      } finally {
        conclusion.resolve(null);
        await Promise.all(handles.map(handle => handle.terminate().catch(() => {})));
        await Promise.all(workers.map(worker => worker.stop()));
        store.close();
        await fs.rm(directory, {recursive: true, force: true});
      }
    });

    await run('#447 AC3: 共用 Activity 的只读验收与协调流程遇到写前 pending 不误入成功，只读验收保持原核对行为', async () => {
      const world = { launches: 0, recovers: 0, attaches: 0, baselineReads: 0 };
      const request = { workflowId: 'issue-28', repository: 'local/mock', issue: 28, issueTitle: '只读验收共享 Activity',
        baseBranch: 'main', profileDigest: 'd'.repeat(64), bindTaskConversation: true, acceptance: 'read-only' };
      const coordRequest = { workflowId: 'issue-29', repository: 'local/mock', issue: 29, issueTitle: '父单协调共享 Activity',
        baseBranch: 'main', profileDigest: 'd'.repeat(64), coordinationOnly: true };
      const taskQueue = 'xieshu-v2-issue-28-29-shared-intake';
      const activities = {
        async planIssueWorkspace(req) {
          return { operationId: 'op-shared-' + req.issue, repository: req.repository, issue: req.issue,
            workflowId: req.workflowId, baseRef: 'refs/remotes/origin/' + req.baseBranch };
        },
        async launchIssueWorkspace() {
          world.launches += 1;
          // Even if a shared launchIssueWorkspace returns preCreateReadUnavailable on pending,
          // readOnlyAcceptance must stay in reconciliation and never fall through to binding/success.
          return {
            status: 'pending',
            preCreateReadUnavailable: true,
            preCreateReadStage: 'orca-repo-list',
            reason: '工单启动待核对：transient repo list failure',
          };
        },
        async recoverIssueWorkspace() {
          world.recovers += 1;
          return { status: 'pending', reason: '原操作的工作树尚不能唯一确认' };
        },
        async attachIssueConversation() { world.attaches += 1; return undefined; },
        async readAcceptanceBaseline() { world.baselineReads += 1; return null; },
        async readAcceptanceConclusion() { return null; },
        async readIssueContinuation() { return { mode: 'active', plan: { steps: [] }, facts: {} }; },
        async watchIssueContinuation() { await delay(30_000); return false; },
      };
      const worker = await startWorker(server, taskQueue, nonDeliveryWorkflow, activities);
      const acceptHandle = await server.client.workflow.start('readOnlyAcceptance',
        { workflowId: 'issue-28-intake', taskQueue, args: [request] });
      const coordHandle = await server.client.workflow.start('issueCoordination',
        { workflowId: 'issue-29-intake', taskQueue, args: [coordRequest] });
      try {
        const acceptStatus = await until(async () => {
          const status = await acceptHandle.query('issueStatus');
          return status.phase === 'awaiting-worktree-reconciliation' && world.recovers >= 1 && status;
        }, '只读验收进入 awaiting-worktree-reconciliation');
        assert.equal(acceptStatus.phase, 'awaiting-worktree-reconciliation');
        assert.equal(world.launches, 1, '只读验收不得重复调用 launchIssueWorkspace');
        assert.equal(world.recovers, 1, '只读验收沿原路径调用 recoverIssueWorkspace');
        assert.equal(world.attaches, 0, '未绑定工作树前不得进入任务对话接入');
        assert.equal(world.baselineReads, 0, '未绑定工作树前不得进入验收基线回读');
        assert.equal((await acceptHandle.describe()).status.name, 'RUNNING');

        const coordStatus = await until(async () => {
          const status = await coordHandle.query('issueStatus');
          return status.phase === 'coordinating' && status;
        }, '父单协调保持 coordinating');
        assert.equal(coordStatus.phase, 'coordinating');
        assert.equal((await coordHandle.describe()).status.name, 'RUNNING');
        assert.equal(world.launches, 1, '父单协调不得调用 launchIssueWorkspace');
      } finally {
        await acceptHandle.terminate('ac3 cleanup').catch(() => {});
        await coordHandle.terminate('ac3 cleanup').catch(() => {});
        await worker.stop();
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
