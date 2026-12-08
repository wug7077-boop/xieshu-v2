// TEMPORAL_CLI=/path/to/temporal node test/integration/slice-collection.mjs <new-evidence-directory>
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { Client, Connection } from '@temporalio/client';
import { git } from './publication-fixture.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';

const output = path.resolve(process.argv[2] ?? 'slice-collection-evidence');
await mkdir(output);
const control = fileURLToPath(new URL('../../', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-slice-trial-'));
const repository = 'example/slices-trial';
const issue = process.env.XIESHU_ISSUE_SLICE_TRIAL === '1' ? 17 : undefined;
const checksAdmission = issue !== undefined && process.env.XIESHU_ISSUE_ADMISSION_TRIAL === '1';
// 源仓安装项目级 Git 钩子后，切片派工登记 claim 时写入任务绑定，越界提交由源仓里的钩子阻断。
const hooksTrial = process.env.XIESHU_PROJECT_HOOKS_TRIAL === '1';
const planCommit = '1'.repeat(40);
const planBlob = '2'.repeat(40);
const planUrl = 'https://github.com/' + repository + '/blob/' + planCommit + '/docs/plan.md';
const issueText = {title: 'Deliver both independent fixtures', body: checksAdmission ?
  '## 目标\nDeliver A and B\n## 范围\nA.mjs and B.mjs\n## 验收条件\n- AC1: A returns 1\n- AC2: B returns 2\n## 方案文档\n[设计](' + planUrl + ')' :
  'Accept A.mjs and B.mjs.'};
const key = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 24);
const workflowId = issue === undefined ? 'parallel-slices-trial' : 'issue-' + issue + '-' + key + '-intake';
const profile = path.join(root, 'project.json');
const plan = path.join(root, 'plan.json');
const transportFile = path.join(root, 'transport.jsonl');
const shim = path.join(root, 'orca.mjs');
const processes = new Set();
const cli = [];
const exec = promisify(execFile);
let connection;
let passed = false;
const json = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + '\n');
const evidence = (file, data) => json(path.join(output, file), data);

async function start(program, args, env, step) {
  const log = path.join(output, step + '.log');
  const fd = openSync(log, 'a');
  try {
    const child = spawn(program, args, {cwd: control, env, detached: true, stdio: ['ignore', fd, fd]});
    child.done = once(child, 'close').then(([exitCode, signal]) => ({exitCode, signal}));
    processes.add(child);
    await once(child, 'spawn');
    return {child, log};
  } finally {
    closeSync(fd);
  }
}

async function terminate(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  const result = await child.done;
  processes.delete(child);
  return result;
}

async function cleanup() {
  await Promise.allSettled([...processes].map(terminate));
}

process.once('SIGTERM', () => cleanup().finally(() => process.exit(143)));
process.once('SIGINT', () => cleanup().finally(() => process.exit(130)));

async function waitFor(label, action, held, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (held?.child.exitCode !== null && held?.child.exitCode !== undefined) {
      throw Error('CLI exited while waiting for ' + label + '. See ' + held.log);
    }
    const value = await action();
    if (value) return value;
    await delay(100);
  }
  throw Error('Timed out waiting for ' + label);
}

async function ledger() {
  return (await readFile(transportFile, 'utf8')).trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function executions(client) {
  const rows = [];
  for await (const row of client.workflow.list()) rows.push({workflowId: row.workflowId, runId: row.runId, type: row.type});
  return rows;
}

async function setup() {
  const source = path.join(root, 'base');
  await Promise.all([mkdir(source), mkdir(path.join(root, 'sessions'))]);
  await git(source, 'init', '-b', 'main');
  await git(source, 'config', 'user.name', 'Slice trial');
  await git(source, 'config', 'user.email', 'trial@example.invalid');
  await git(source, 'commit', '--allow-empty', '-m', 'S13 start');
  const head = await git(source, 'rev-parse', 'HEAD');
  await git(source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  await git(source, 'update-ref', 'refs/remotes/origin/main', head);
  const repo = {id: 'slices-trial', kind: 'git', path: source, projectId: 'github:' + repository,
    gitRemoteIdentity: {canonicalKey: 'github.com/' + repository, remoteName: 'origin'}};
  const trees = [];
  const slices = [];
  for (const [index, id] of ['A', 'B'].entries()) {
    const workspaceIdentity = 'wt2:local:afce73c4-6786-4d8e-995d-' + String(index + 1).padStart(12, '0');
    const dir = path.join(root, 'slice-' + id);
    const branch = 'trial/slice-' + id;
    const brief = 'S13: work only in slice ' + id;
    await git(source, 'worktree', 'add', '-b', branch, dir, 'main');
    trees.push({id: repo.id + '::' + dir, repoId: repo.id, projectId: repo.projectId, path: dir, brief, sliceId: id,
      branch: 'refs/heads/' + branch, baseRef: 'refs/remotes/origin/main', identity: {key: workspaceIdentity, executionHostId: 'local'}});
    slices.push({id, workspaceIdentity, baseSha: head, allowedPaths: [id + '.mjs'], brief,
      ...(checksAdmission && {acceptanceIds: ['AC' + (index + 1)]})});
  }
  await Promise.all([
    json(profile, {repository, baseBranch: 'main', workflow: 'test.yml', job: 'test', allowedPaths: ['A.mjs', 'B.mjs'],
      ...(checksAdmission && {issueAdmission: 'required'})}),
    json(plan, {slices}),
    json(path.join(root, 'native.json'), {repo, trees, workflowId, issue}),
    copyFile(new URL('./slice-collection-transport.mjs', import.meta.url), shim),
    writeFile(transportFile, ''),
  ]);
  await chmod(shim, 0o755);
  if (issue !== undefined) {
    await mkdir(path.join(root, 'issue-bin'));
    await copyFile(shim, path.join(root, 'issue-bin', 'gh'));
    await chmod(path.join(root, 'issue-bin', 'gh'), 0o755);
    await json(path.join(root, 'issue.json'), issueText);
  }
  return {slices, trees};
}

async function temporalAddress() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  await start(process.env.TEMPORAL_CLI ?? 'temporal',
    ['server', 'start-dev', '--headless', '--port', String(port)], process.env, 'temporal');
  return '127.0.0.1:' + port;
}

async function submit(tree, launch, id, token, sha) {
  const target = path.join(root, 'sessions', launch.sessionId + '.json');
  const draft = path.join(root, 'session-update.json');
  const original = JSON.parse(await readFile(target, 'utf8'));
  await json(draft, {...original, state: 'done',
    report: {id, text: 'Candidate prepared.\nXIESHU_CANDIDATE ' + token + ' ' + sha}});
  await appendFile(transportFile, JSON.stringify({action: 'fixture-report', sliceId: tree.sliceId, workspaceIdentity: tree.identity.key,
    sessionId: launch.sessionId, reportId: id, token, sha}) + '\n');
  await rename(draft, target);
}

async function commit(tree, name) {
  await writeFile(path.join(tree.path, name), 'export const slice = ' + JSON.stringify(tree.sliceId) + ';\n');
  await git(tree.path, 'add', '--', name);
  const message = 'S13 candidate ' + tree.sliceId + ' ' + name;
  const outside = name !== tree.sliceId + '.mjs';
  // 源仓装了项目级钩子时，越界提交先被 pre-commit 阻断；绕过后仍由候选读取按路径范围拒绝。
  if (hooksTrial && outside) await assert.rejects(git(tree.path, 'commit', '-m', message), /提交已阻断/);
  await git(tree.path, 'commit', ...(hooksTrial && outside ? ['--no-verify'] : []), '-m', message);
  return git(tree.path, 'rev-parse', 'HEAD');
}

function decode(field) {
  return (field?.payloads ?? []).map(payload => payload.data?.length
    ? JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8')) : undefined);
}
const idOf = event => String(event.eventId);
function activityResults(history) {
  const schedules = new Map();
  const rows = [];
  for (const event of history.events) {
    const scheduled = event.activityTaskScheduledEventAttributes;
    const completed = event.activityTaskCompletedEventAttributes;
    if (scheduled) schedules.set(idOf(event), {name: scheduled.activityType.name, input: decode(scheduled.input)});
    if (completed) rows.push({eventId: idOf(event), ...schedules.get(String(completed.scheduledEventId)), result: decode(completed.result)[0]});
  }
  return rows;
}

async function run() {
  const {slices, trees} = await setup();
  const controllerCommit = process.env.XIESHU_EXPERIMENT_REVISION ?? await git(control, 'rev-parse', 'HEAD');
  assert.match(controllerCommit, /^[a-f0-9]{40}$/);
  // Browser QA may supply its own isolated loopback dev server so the finished history stays readable.
  const qaAddress = process.env.XIESHU_S13_QA_TEMPORAL_ADDRESS;
  if (qaAddress) assert.match(qaAddress, /^127\.0\.0\.1:[1-9]\d{0,4}$/);
  const address = qaAddress ?? await temporalAddress();
  connection = await Connection.connect({address, connectTimeout: '25s'});
  const client = new Client({connection});
  if (qaAddress) assert.deepEqual(await executions(client), [], 'Browser QA must use an empty Temporal dev server');
  // 试验自带登记库：既有树的绑定经真实 CLI 路径落库，也不会写到操作员的登记库。
  const registry = path.join(root, 'registry.sqlite');
  openProjectStore(registry).close();
  const env = {...process.env, TEMPORAL_ADDRESS: address, ORCA_CLI_COMMAND: shim, SLICE_TRIAL_DIR: root,
    ...(issue !== undefined && {PATH: path.join(root, 'issue-bin') + path.delimiter + process.env.PATH}),
    XIESHU_PROJECT_STATE: registry,
    XIESHU_STATE_DIR: path.join(root, 'state'), GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'};
  if (hooksTrial) {
    // 源仓先安装项目级 Git 钩子。产品按会话的 ORCA_CLI_COMMAND 解析源仓：
    // 这里的 Orca 调用一律改走夹具替身的绝对路径，不接触真实 Orca 与真实源仓。
    const { projectGitHooks } = await import('../../src/control/project-git-hooks.mjs');
    const run = async (program, args, cwd) => (await exec(program === 'git' ? 'git' : shim, args, {cwd, env})).stdout;
    const registration = {state: 'active', profile: {repository}};
    const filename = path.join(root, 'hooks-registry.sqlite');
    const store = openProjectStore(filename);
    try { store.put(registration); } finally { store.close(); }
    const installed = await projectGitHooks('install', registration, {filename, run});
    assert.equal(installed.status, 'pass');
    assert.ok(installed.hooksPath.startsWith(root + path.sep), '钩子须装在试验的临时源仓里：' + installed.hooksPath);
  }
  const intake = issue === undefined ? ['--slices', workflowId] : ['--issue', String(issue), '--slices'];
  async function invoke(step, input = plan, task = [...intake, input, profile]) {
    const row = {step, worker: step};
    cli.push(row);
    const process = await start('npm', ['run', '--silent', 'task', '--', ...task],
      {...env, SLICE_TRIAL_WORKER: step}, step);
    const complete = async () => {
      Object.assign(row, await process.child.done);
      const start = (await readFile(process.log, 'utf8')).split('\n')
        .find(line => line.startsWith('{"workflowId":'));
      if (start) {
        const execution = JSON.parse(start);
        row.workflowId = execution.workflowId;
        row.runId = execution.runId;
      }
      return row;
    };
    return {...process, complete, row};
  }
  if (checksAdmission) {
    const issueFile = path.join(root, 'issue.json');
    await json(issueFile, {...issueText, body: issueText.body.replace(planCommit, 'main')});
    const drifting = await invoke('moving-plan-link');
    assert.notEqual((await drifting.complete()).exitCode, 0);
    assert.match(await readFile(drifting.log, 'utf8'), /GitHub 文件永久链接/);
    assert.equal((await ledger()).filter(row => row.action === 'plan-read').length, 0);
    await json(issueFile, issueText);
    const unreadable = await invoke('plan-unreadable');
    assert.notEqual((await unreadable.complete()).exitCode, 0);
    assert.match(await readFile(unreadable.log, 'utf8'), /无法读取独立方案/);
    await json(path.join(root, 'design.json'), {type: 'file', encoding: 'base64', sha: planBlob,
      content: Buffer.from('Use independent commits for A and B.').toString('base64')});
    const badPlan = path.join(root, 'bad-acceptance-ids.json');
    await json(badPlan, {slices: [slices[0], {...slices[1], acceptanceIds: ['AC3']}]});
    const unmapped = await invoke('unmapped-acceptance', badPlan);
    assert.notEqual((await unmapped.complete()).exitCode, 0);
    assert.match(await readFile(unmapped.log, 'utf8'), /切片 B 必须引用父工单中存在的验收项编号/);
    assert.deepEqual(await executions(client), []);
    assert.equal((await ledger()).filter(row => row.action === 'launch').length, 0);
  }
  const first = await invoke('first');
  const active = await waitFor('the valid launch request or the baseline refusal', async () => {
    if (first.child.exitCode !== null) return 'exited';
    const running = (await executions(client)).find(row => row.workflowId === workflowId);
    return running || (await ledger()).some(row => row.action === 'launch') && 'launch';
  });
  const common = {controllerCommit, repository, workflowId, ...(issue !== undefined && {issue})};
  async function measureOptionalPublication(report, history) {
    const [publicationOutput, mode, failureMode] = process.argv.slice(3);
    if (!publicationOutput || issue !== undefined && report.status === 'unsupported') return;
    const { measureSlicePrDelivery } = await import('./slice-pr-delivery-fixture.mjs');
    await measureSlicePrDelivery({output: publicationOutput, mode, failCi: failureMode === '--fail-ci', root, profile, trees, env, client,
      sourcePlan: slices, sourceReport: report, sourceHistory: history, start, terminate, waitFor, executions, ledger, submit});
  }
  if (active === 'exited') {
    const row = await first.complete();
    assert.notEqual(row.exitCode, 0);
    const log = await readFile(first.log, 'utf8');
    const refusal = issue === undefined
      ? log.match(/Error: 用法：npm run task -- <任务 ID> <Orca 回执> \[项目清单\] \[工单号\]/)
      : log.match(/Error: 用法：npm run task -- --issue <编号> \[项目清单\]/);
    assert.ok(refusal, 'Valid S13 plan unexpectedly rejected. See ' + first.log);
    row.observedError = refusal[0];
    assert.deepEqual(await ledger(), []);
    assert.deepEqual(await executions(client), []);
    const zero = {A: 0, B: 0};
    const report = {...common, status: 'unsupported',
      reason: issue === undefined ? '原 task 命令要求已有 Orca 回执' : '原 CLI 的工单入口只接受单 PR 任务',
      exitCode: row.exitCode,
      executions: [], launchCounts: {beforeRestart: zero, afterRestart: zero}};
    await measureOptionalPublication(report, null);
    return report;
  }

  const description = await client.workflow.getHandle(workflowId).describe();
  assert.equal(description.type, 'parallelSliceCollection');
  const runId = description.runId;
  const handle = client.workflow.getHandle(workflowId, runId);
  const query = async () => {
    try { return await handle.query('sliceCollectionStatus'); }
    catch (error) {
      if (error.name === 'QueryNotRegisteredError' || error.name === 'QueryRejectedError' ||
          error.name === 'WorkflowNotFoundError') return null;
      throw error;
    }
  };
  const slicesIn = state => {
    assert.equal(state.workflowId, workflowId);
    assert.equal(state.repository, repository);
    assert.deepEqual(state.slices.map(slice => slice.id).sort(), ['A', 'B']);
    return Object.fromEntries(state.slices.map(slice => [slice.id, slice]));
  };
  const waiting = await waitFor('both recorded dispatches', async () => {
    const state = await query();
    return state?.slices.every(slice => slice.phase === 'awaiting-candidate') && slicesIn(state);
  }, first);
  if (issue !== undefined) {
    const conflict = await invoke('single-mode-refused', plan, ['--issue', String(issue), profile]);
    assert.notEqual((await conflict.complete()).exitCode, 0);
    assert.match(await readFile(conflict.log, 'utf8'), /工单已登记/);
    const overlapping = path.join(root, 'overlapping-plan.json');
    await json(overlapping, {slices: [slices[0], {...slices[1], allowedPaths: slices[0].allowedPaths}]});
    const refused = await invoke('overlap-refused', overlapping);
    assert.notEqual((await refused.complete()).exitCode, 0);
    assert.match(await readFile(refused.log, 'utf8'), /互不重叠的允许路径/);
    await json(path.join(root, 'issue.json'), {...issueText, body: 'Edited after dispatch.'});
    if (checksAdmission) await rm(path.join(root, 'design.json'));
  }
  assert.notEqual(waiting.A.operationId, waiting.B.operationId);
  assert.notEqual(waiting.A.binding.sessionId, waiting.B.binding.sessionId);
  const launches = async () => Object.fromEntries((await ledger()).filter(row => row.action === 'launch').map(row => [row.sliceId, row]));
  const counts = async () => {
    const rows = (await ledger()).filter(row => row.action === 'launch');
    assert.ok(rows.every(row => ['A', 'B'].includes(row.sliceId)));
    return Object.fromEntries(['A', 'B'].map(id => [id, rows.filter(row => row.sliceId === id).length]));
  };
  const original = await launches();
  for (const slice of slices) {
    const {binding, baseSha} = waiting[slice.id];
    assert.equal(baseSha, slice.baseSha);
    assert.equal(binding.workspaceIdentity, slice.workspaceIdentity);
    assert.equal(binding.sessionId, original[slice.id].sessionId);
    assert.equal(original[slice.id].worker, 'first');
    assert.ok(Number.isSafeInteger(binding.writerEventId) && binding.writerEventId > 0);
  }
  const [treeA, treeB] = trees;
  if (hooksTrial) {
    // 两棵切片树的 claim 带任务绑定：切片角色、建树基准与按各自允许路径固定的严格白名单。
    // 工作树私有配置与私有目录保持原状，钩子、令牌与路径策略只存在于源仓公共目录。
    const common = await git(treeA.path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const claims = new DatabaseSync(path.join(common, 'xieshu-v2', 'writer-claims.sqlite'), {readOnly: true});
    try {
      const bound = claims.prepare(`SELECT o.slice_id AS sliceId, b.role, b.base_sha AS baseSha, b.path_policy AS pathPolicy
        FROM writer_operations o JOIN writer_bindings b ON b.operation_id=o.operation_id
        WHERE o.phase IN ('reserved','attempted','confirmed') ORDER BY o.slice_id`).all();
      assert.deepEqual(bound.map(({sliceId, role, baseSha}) => [sliceId, role, baseSha]),
        slices.map(slice => [slice.id, 'slice', slice.baseSha]));
      for (const row of bound) {
        const policy = JSON.parse(row.pathPolicy);
        assert.deepEqual([policy.taskId, policy.mode, policy.allowlist], [workflowId + '/' + row.sliceId, 'strict', [row.sliceId + '.mjs']]);
      }
    } finally { claims.close(); }
    for (const tree of trees) {
      const gitDir = await git(tree.path, 'rev-parse', '--absolute-git-dir');
      await assert.rejects(readFile(path.join(gitDir, 'config.worktree')), {code: 'ENOENT'});
      await assert.rejects(readFile(path.join(gitDir, 'xieshu-precommit', 'path-policy.json')), {code: 'ENOENT'});
    }
    // 等首轮候选读取结束再提交：越界提交要多跑一次被阻断的 commit，不能让读取跨越 HEAD 变化。
    await waitFor('the first candidate reads', async () => {
      const rows = await ledger();
      return ['A', 'B'].every(id => rows.some(row => row.action === 'read' && row.sliceId === id));
    }, first);
  }
  const crossSliceSha = await commit(treeA, 'B.mjs');
  await submit(treeA, original.A, 'scope-a', workflowId + '/A', crossSliceSha);
  const rejectedCrossSlice = await waitFor('A rejected for changing a path authorized only for B', async () =>
    activityResults(await handle.fetchHistory()).find(row => row.name === 'readSliceCandidate' &&
      row.input[0]?.id === 'A' && row.result?.reason === 'candidate-outside-allowed-paths' &&
      row.result.reportId === 'scope-a'), first);
  await git(treeA.path, 'reset', '--hard', slices[0].baseSha);
  const aSha = await commit(treeA, 'A.mjs');
  await submit(treeA, original.A, 'report-a', workflowId + '/A', aSha);
  await waitFor('A accepted while B is waiting', async () => {
    const state = await query();
    if (!state) return null;
    assert.equal(state.phase, 'collecting-candidates');
    const {A, B} = slicesIn(state);
    assert.equal(B.phase, 'awaiting-candidate');
    return A.candidate?.sha === aSha && A.candidate.reportId === 'report-a';
  }, first);
  const badSha = await commit(treeB, 'outside.mjs');
  await submit(treeB, original.B, 'other-slice-b', workflowId + '/A', badSha);
  const beforeRestart = await waitFor('B rejected for A’s candidate token', async () => {
    const state = await query();
    return state?.slices.find(slice => slice.id === 'B')?.lastRejection?.reason === 'report-for-other-slice' && state;
  }, first);
  assert.equal(beforeRestart.phase, 'collecting-candidates');
  const launchCounts = {beforeRestart: await counts()};
  assert.deepEqual(launchCounts.beforeRestart, {A: 1, B: 1});

  const eventsBefore = (await handle.fetchHistory()).events;
  const lastBeforeStop = Number(idOf(eventsBefore.at(-1)));
  await terminate(first.child);
  const stopped = await first.complete();
  assert.equal(stopped.exitCode, null);
  assert.equal(stopped.signal, 'SIGKILL');
  assert.equal(stopped.workflowId, workflowId);
  assert.equal(stopped.runId, runId);

  const changedPlan = path.join(root, 'changed-plan.json');
  await json(changedPlan, {slices: slices.map(slice => slice.id === 'B' ? {...slice, brief: 'Changed after registration'} : slice)});
  const changed = await invoke('changed-plan', changedPlan);
  await waitFor('a refusal of the altered plan', () => changed.child.exitCode !== null);
  const changedResult = await changed.complete();
  assert.notEqual(changedResult.exitCode, 0);
  const changedLog = await readFile(changed.log, 'utf8');
  assert.match(changedLog, /原父任务的计划、项目或工作树绑定不同/);
  changed.row.observedError = '原父任务的计划、项目或工作树绑定不同';

  const resumed = await invoke('restarted');
  const resumedRead = async () => (await ledger()).some(row => row.action === 'read' && row.worker === resumed.row.worker &&
    row.sliceId === 'B' && row.reportId === 'other-slice-b' && row.sessionId === original.B.sessionId);
  const afterRestart = await waitFor('a restarted Worker rejecting the repeated B report in the original Run', async () => {
    if (!await resumedRead()) return null;
    const history = await handle.fetchHistory();
    const duplicate = activityResults(history).find(row => row.name === 'readSliceCandidate' &&
      row.input[0]?.id === 'B' && Number(row.eventId) > lastBeforeStop &&
      row.result?.reason === 'duplicate-report' && row.result.reportId === 'other-slice-b');
    if (!duplicate) return null;
    assert.ok(duplicate.input[2].includes('other-slice-b'));
    const state = await query();
    return state?.phase === 'collecting-candidates' && state;
  }, resumed);
  assert.deepEqual(slicesIn(afterRestart).A, slicesIn(beforeRestart).A);
  assert.deepEqual(slicesIn(afterRestart).B.binding, slicesIn(beforeRestart).B.binding);
  assert.equal(slicesIn(afterRestart).B.candidate, undefined);
  assert.equal((await client.workflow.getHandle(workflowId).describe()).runId, runId);

  await submit(treeB, original.B, 'scope-b', workflowId + '/B', badSha);
  const rejectedScope = await waitFor('B rejected for changing a path outside its allowlist', async () => {
    const results = activityResults(await handle.fetchHistory());
    return results.find(row => row.name === 'readSliceCandidate' && row.input[0]?.id === 'B' &&
      row.result?.reason === 'candidate-outside-allowed-paths' && row.result.reportId === 'scope-b');
  }, resumed);
  // Replay the original report ID and contents after a different report became the latest rejection.
  await submit(treeB, original.B, 'other-slice-b', workflowId + '/A', badSha);
  const repeated = await waitFor('B rejected for a non-consecutive duplicate report', async () => {
    const results = activityResults(await handle.fetchHistory());
    return results.find(row => row.name === 'readSliceCandidate' && row.input[0]?.id === 'B' &&
      Number(row.eventId) > Number(rejectedScope.eventId) &&
      row.result?.reason === 'duplicate-report' && row.result.reportId === 'other-slice-b');
  }, resumed);
  assert.ok(['other-slice-b', 'scope-b'].every(id => repeated.input[2].includes(id)));
  assert.deepEqual(slicesIn(await query()).B.lastRejection,
    {reason: 'candidate-outside-allowed-paths', reportId: 'scope-b'});

  // Restore the disposable fixture tree before creating the valid candidate, leaving an actual clean Git commit.
  await git(treeB.path, 'reset', '--hard', slices[1].baseSha);
  const bSha = await commit(treeB, 'B.mjs');
  assert.notEqual(aSha, bSha);
  await submit(treeB, original.B, 'report-b', workflowId + '/B', bSha);

  const result = await handle.result({followRuns: false});
  assert.equal(result.phase, 'ready-for-integration');
  const {A, B} = slicesIn(result);
  assert.equal(A.phase, 'accepted');
  assert.equal(B.phase, 'accepted');
  assert.equal(A.candidate.sha, aSha);
  assert.equal(A.candidate.reportId, 'report-a');
  if (A.candidate.allowedPaths) assert.deepEqual(A.candidate.allowedPaths, ['A.mjs']);
  assert.equal(B.candidate.sha, bSha);
  assert.equal(B.candidate.reportId, 'report-b');
  if (B.candidate.allowedPaths) assert.deepEqual(B.candidate.allowedPaths, ['B.mjs']);
  const resumedResult = await resumed.complete();
  assert.equal(resumedResult.exitCode, 0);
  assert.equal(resumedResult.signal, null);
  assert.equal(resumedResult.workflowId, workflowId);
  assert.equal(resumedResult.runId, runId);
  launchCounts.afterRestart = await counts();
  assert.deepEqual(launchCounts.afterRestart, {A: 1, B: 1});
  const workflows = await executions(client);
  assert.deepEqual(workflows, [{workflowId, runId, type: 'parallelSliceCollection'}]);
  const trace = await ledger();
  assert.equal(trace.filter(row => row.action === 'unexpected').length, 0);
  assert.equal(trace.filter(row => row.action === 'read' && row.sliceId === 'A' && row.worker === 'restarted').length, 0);

  const history = await handle.fetchHistory();
  if (issue !== undefined) {
    const [registered] = decode(history.events[0].workflowExecutionStartedEventAttributes.input);
    assert.equal(registered.issue, issue);
    assert.equal(registered.issueRevision, createHash('sha256').update(JSON.stringify(issueText)).digest('hex'));
    assert.equal(result.issue, issue);
    assert.equal(trace.filter(row => row.action === 'issue-read').length, checksAdmission ? 4 : 1);
    if (checksAdmission) {
      assert.deepEqual(registered.issueCard.document, {commit: planCommit, path: 'docs/plan.md', url: planUrl, blob: planBlob});
      assert.equal(registered.issueCard.revision, registered.issueRevision);
      assert.deepEqual(registered.issueAcceptance, {A: ['AC1'], B: ['AC2']});
      const prompts = {};
      for (const [id, criterion, other] of [['A', 'A returns 1', 'B returns 2'], ['B', 'B returns 2', 'A returns 1']]) {
        const {prompt} = JSON.parse(await readFile(path.join(root, 'sessions', original[id].sessionId + '.json'), 'utf8'));
        assert.ok(prompt.includes(planUrl) && prompt.includes(registered.issueRevision));
        assert.ok(prompt.includes(criterion) && !prompt.includes(other));
        prompts[id] = prompt;
      }
      assert.equal(trace.filter(row => row.action === 'plan-read').length, 3);
      const {createLiveDeliverySource} = await import('../../packages/experiment-records/src/live-deliveries.mjs');
      const view = createLiveDeliverySource({address});
      try {
        const event = await view.event(workflowId, '1', runId);
        assert.equal(event.fields.issueRevision, registered.issueRevision);
        assert.equal(event.fields.planCommit, planCommit);
        assert.equal(event.fields.planPath, 'docs/plan.md');
        await evidence('workbench-event-1.json', event);
      } finally { await view.close(); }
      await evidence('slice-briefs.json', prompts);
      await evidence('issue-card.json', {card: registered.issueCard, acceptance: registered.issueAcceptance});
    }
  }
  const completed = history.events.at(-1);
  const completion = completed.workflowExecutionCompletedEventAttributes;
  assert.ok(completion);
  assert.deepEqual(decode(completion.result)[0], result);
  const rows = activityResults(history);
  const point = (slice, predicate) => {
    const row = rows.find(row => row.name === 'readSliceCandidate' && row.input[0]?.id === slice && predicate(row));
    assert.ok(row, 'Missing Temporal evidence for slice ' + slice);
    return row.eventId;
  };
  const points = {
    started: idOf(history.events[0]),
    rejectedScopeA: rejectedCrossSlice.eventId,
    acceptedA: point('A', row => row.result?.status === 'accepted'),
    rejectedB: point('B', row => row.result?.reason === 'report-for-other-slice'),
    duplicateB: point('B', row => row.result?.reason === 'duplicate-report' && Number(row.eventId) > lastBeforeStop),
    rejectedScopeB: rejectedScope.eventId,
    nonConsecutiveDuplicateB: repeated.eventId,
    acceptedB: point('B', row => row.result?.status === 'accepted'),
    completed: idOf(completed),
  };
  const order = Object.values(points).map(Number);
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  await evidence('history.json', history);
  // 既有树用于切片时只记绑定、不改显示名：两棵切片树各有一条经真实 CLI 路径写入的绑定。
  // 这份夹具也用于没有绑定记录的旧修订：有读取接口时才断言。
  const namingStore = openProjectStore(registry, {readOnly: true});
  if (namingStore.worktreeBindings) {
    assert.deepEqual(namingStore.worktreeBindings(repository).map(({identity, kind, label}) => [identity, kind, label]).toSorted(),
      slices.map((slice, index) => [trees[index].identity.key, 'slice', `切片 ${slice.id} · ${workflowId}`]).toSorted());
  }
  const report = {...common, status: 'passed', runId, beforeRestart, afterRestart, result, points, launchCounts, executions: workflows,
    ...(hooksTrial && {projectGitHooks: 'installed'})};
  await measureOptionalPublication(report, history);
  return report;
}

try {
  const report = await run();
  await Promise.all([evidence('report.json', report), evidence('cli.json', cli), ledger().then(rows => evidence('transport.json', rows))]);
  console.log(JSON.stringify({status: report.status, workflowId: report.workflowId, runId: report.runId, points: report.points}));
  passed = true;
} finally {
  await connection?.close();
  await cleanup();
  if (passed) await rm(root, {recursive: true, force: true});
  else await appendFile(path.join(output, 'failure.txt'), 'Trial worktrees and transport ledger: ' + root + '\n');
}
