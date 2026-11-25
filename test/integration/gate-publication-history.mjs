// TEMPORAL_CLI=/path/to/temporal node test/integration/gate-publication-history.mjs <新的证据目录>
// 用真实的 Temporal 开发服务器核对发布证据的回读：合成 Workflow 调度与生产同名的活动，再经生产的读取器与健康探针回读。
// 只使用临时数据库、本机回环地址和临时 Git 夹具，不接触真实登记、远程仓库或现有交付 Run。
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ApplicationFailure } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { historyToJSON } from '@temporalio/common/proto-utils';
import { NativeConnection, Worker } from '@temporalio/worker';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { bindPathPolicy, parsePathPolicy } from '../../src/domain/path-policy.mjs';
import { projectDigest } from '../../src/domain/project.mjs';
import { readPublication } from '../../src/control/gate-publication-evidence.mjs';
import sensitivePath from '../../src/control/gate-providers/sensitive-path.mjs';
import { precommitGate } from '../../src/control/precommit-gate.mjs';
import { openFixture, precommitSmoke, smokeGit } from '../../src/control/precommit-smoke.mjs';

const cli = process.env.TEMPORAL_CLI;
const output = process.argv[2];
if (!cli || !output) throw new Error('用法: TEMPORAL_CLI=/path/to/temporal node test/integration/gate-publication-history.mjs <新的证据目录>');
await mkdir(output, {recursive: true});
const exec = promisify(execFile);
const run = async (program, args, cwd) => (await exec(program, args, {cwd})).stdout.replace(/\n$/, '');
const checks = [];
const check = (name, detail) => { checks.push({name, detail}); console.log('通过 ' + name + '：' + detail); };
const began = Date.now();

const repository = 'wug7077-boop/xieshu-v2-fixture';
const policy = bindPathPolicy(repository, issueTaskId(repository, 17),
  parsePathPolicy(repository, {rules: [{id: 'project.private', path: 'private/'}]}));
const taskId = policy.taskId;
const parentId = taskId + '-intake';
const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md']};
const identity = {key: 'wt2:local:publication-fixture'};
const tree = {identity, linkedIssue: 17, branch: 'refs/heads/xieshu/' + taskId};
const input = {repository, issue: 17, workflowId: taskId, baseBranch: profile.baseBranch, branch: tree.branch.slice(11),
  workspaceIdentity: identity.key, profileDigest: projectDigest(profile), pathPolicyDigest: policy.digest};
const violations = [{path: '.github/workflows/extra.yml', rule: 'platform.github-workflows'}];

const scratch = await mkdtemp(path.join(await realpath(tmpdir()), 'xieshu-gate-history-'));
const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const {port} = probe.address();
    probe.close(error => error ? reject(error) : resolve(port));
  });
  probe.once('error', reject);
});
const server = spawn(cli, ['server', 'start-dev', '--headless', '--ip', '127.0.0.1', '--port', String(port),
  '--db-filename', path.join(scratch, 'history.db')], {stdio: 'ignore'});
const stopped = new Promise(resolve => server.once('exit', resolve));
const connectionOptions = {address: '127.0.0.1:' + port, connectTimeout: '30s'};
let native;
let connection;
let worker;
let state = 'passed';
try {
  for (const deadline = Date.now() + 60_000;;) {
    if (server.exitCode !== null) throw new Error('Temporal 开发服务器提前退出，退出码 ' + server.exitCode);
    const ready = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (ready) break;
    if (Date.now() > deadline) throw new Error('等待 Temporal 开发服务器超时');
    await delay(200);
  }

  // 活动与生产同名：按输入抛出生产的失败类型并带上生产写的详情，或按首次发布的返回值正常结束。
  const taskQueue = 'gate-publication-history-' + port;
  native = await NativeConnection.connect(connectionOptions);
  worker = await Worker.create({connection: native, taskQueue,
    workflowsPath: fileURLToPath(new URL('./gate-publication-history.workflow.ts', import.meta.url)),
    activities: {pushInitialCandidate: async (input, sha) => {
      if (input.mode === 'blocked') {
        throw ApplicationFailure.nonRetryable('敏感路径发布门禁拒绝候选', 'SensitivePathsBlocked',
          {sha, baseSha: 'b'.repeat(40), version: policy.version, violations});
      }
      return {head: sha, observedPr: null};
    }}});
  worker.run().catch(() => {});
  connection = await Connection.connect(connectionOptions);
  const client = new Client({connection});
  const runToEnd = async (workflowType, workflowId, input) => {
    await (await client.workflow.start(workflowType, {workflowId, taskQueue, args: [input]})).result();
  };
  // 证据里保留两类运行的相关事件，去掉堆栈、身份与执行 ID。
  const save = (name, events) => writeFile(path.join(output, name), JSON.stringify(events
    .filter(event => ['workflowExecutionStartedEventAttributes', 'activityTaskScheduledEventAttributes',
      'activityTaskFailedEventAttributes', 'activityTaskCompletedEventAttributes'].some(key => event[key]))
    .map(({taskId, ...event}) => JSON.parse(JSON.stringify(event, (key, value) =>
      ['stackTrace', 'identity', 'originalExecutionRunId', 'firstExecutionRunId'].includes(key) ? undefined : value))), null, 1));
  const evidence = async (overrides) => {
    return readPublication({profile, tree, policy, address: connectionOptions.address, ...overrides});
  };
  const recorded = event => Date.parse(event.at) >= began;

  const trees = await precommitSmoke('init');
  try {
    const {target, expectedCommon} = await openFixture(trees.root);
    const options = {target, expectedCommon, policy};
    const context = {
      registration: {profile, onboardPlan: 'plan'},
      tree: {...tree, path: target},
      resource: {}, run, readOperation: () => ({type: 'issueTaskIntake', onboardPlan: 'plan', managed: {pathPolicy: policy}}),
      address: connectionOptions.address,
    };
    const health = async () => sensitivePath.health(context);
    const notStarted = '原工单登记 Run 尚不存在';
    // hook 未安装：确定状态不被尚不存在的 Run 覆盖。
    const uninstalled = await health();
    assert.equal(uninstalled.status, 'uninstalled');
    assert.equal(uninstalled.evidence.publication.detail, notStarted);
    check('hook 未安装时读不到 Run 也呈现未安装', uninstalled.detail);

    await precommitGate('enable', options, smokeGit);
    const enabled = await health();
    assert.equal(enabled.status, 'pending');
    assert.equal(enabled.evidence.publication.detail, notStarted);
    check('hook 已启用而原交付 Run 尚不存在时停在待验证', enabled.evidence.publication.detail);

    // 原登记启动唯一绑定的子 Run，先阻断再放行。
    const blockedSha = 'c'.repeat(40);
    const passedSha = 'd'.repeat(40);
    await runToEnd('issueTaskIntake', parentId, {...input, sha: blockedSha, repairedSha: passedSha, mode: 'blocked'});
    const original = await evidence();
    assert.equal(original.status, 'verified');
    assert.deepEqual(original.events.map(({outcome, sha}) => [outcome, sha]), [['blocked', blockedSha], ['passed', passedSha]]);
    assert.deepEqual(original.events[0].violations, violations);
    assert.equal(original.events[0].version, policy.version);
    assert.ok(original.events.every(recorded));
    const current = await health();
    assert.equal(current.status, 'pending');
    assert.deepEqual(current.stages, {commit: 'pending', publish: 'healthy'});
    const rawHistory = await client.workflow.getHandle(taskId, original.runId).fetchHistory();
    await save('history-original.json', JSON.parse(historyToJSON(rawHistory)).events);
    check('同一原交付 Run 保留早期拦截与最终放行，本地仍待验证', original.runId);

    // 同一 Workflow ID 的无关新 Run 不能覆盖原登记的子 Run。
    await runToEnd('autoSinglePr', taskId, {...input, sha: 'e'.repeat(40), mode: 'passed'});
    assert.deepEqual(await evidence(), original);
    check('同 ID 的新 Run 无法替代原登记绑定的 Run', original.runId);

    // Run 启动时固定的摘要与登记快照不同：不能作为当前版本的执行证据。
    const otherPolicy = bindPathPolicy(repository, taskId, parsePathPolicy(repository, {rules: []}));
    const other = await evidence({policy: otherPolicy});
    assert.equal(other.status, 'invalid');
    assert.deepEqual(other.events, []);
    assert.equal((await evidence({tree: {...tree, identity: {key: 'wt2:local:other'}}})).status, 'invalid');
    check('Run 固定的路径门禁摘要与登记快照不同时不计入证据', other.detail);

    // 发布证据不能代替安装状态：卸载后同一份历史不再构成已验证生效。
    await precommitGate('uninstall', options, smokeGit);
    const removed = await health();
    assert.equal(removed.status, 'uninstalled');
    assert.deepEqual(removed.stages, {commit: 'uninstalled', publish: 'healthy'});
    assert.equal(removed.evidence.publication.status, 'verified');
    check('卸载 hook 后保留发布证据，但不再构成已验证生效', removed.detail);

    // 连接不上 Temporal：hook 已启用却读不到历史，呈现未知。
    await precommitGate('enable', options, smokeGit);
    server.kill('SIGTERM');
    await stopped;
    const offline = await health();
    assert.equal(offline.status, 'unknown');
    assert.match(offline.evidence.publication.detail, /无法读取原 Temporal 发布证据/);
    check('连接不上 Temporal 时呈现未知', offline.evidence.publication.detail);
  } finally {
    await rm(trees.root, {recursive: true, force: true});
  }
} catch (error) {
  state = 'failed';
  checks.push({name: '脚本失败', detail: error.stack ?? String(error)});
  console.error('失败 ' + (error.stack ?? error));
} finally {
  try { await Promise.race([worker?.shutdown(), delay(5000)]); } catch {}
  try { await Promise.race([native?.close(), delay(5000)]); } catch {}
  try { await connection?.close(); } catch {}
  if (server.exitCode === null) server.kill('SIGTERM');
  await Promise.race([stopped, delay(5000)]);
  if (server.exitCode === null) server.kill('SIGKILL');
  await rm(scratch, {recursive: true, force: true});
  await writeFile(path.join(output, 'results.json'), JSON.stringify({generatedAt: new Date().toISOString(),
    temporal: (await exec(cli, ['--version']).catch(() => ({stdout: ''}))).stdout.trim(), state, checks}, null, 2));
  console.log('合计 ' + checks.filter(item => item.name !== '脚本失败').length + ' 项通过，结论 ' + state);
  process.exit(state === 'passed' ? 0 : 1);
}
