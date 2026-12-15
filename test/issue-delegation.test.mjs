import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { command } from '../src/agents/native-orca.mjs';
import { readWorktreeWriter } from '../src/agents/writer-claims.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { issueCoordinatorSettings } from '../src/control/controller-wake-client.mjs';
import { issueDelegationClient } from '../src/control/issue-delegation-client.mjs';
import { advanceDeliveryCandidateReview, dispatchIssueDelegation, reconcileDeliveryCandidateReview } from '../src/control/issue-delegation.mjs';
import { dispatchOnce, ensureIntent, reconcileByOriginalKey } from '../src/control/separated-gate-executor.mjs';
import { projectGitHooks } from '../src/control/project-git-hooks.mjs';
import { setAgentProfile } from '../src/control/agent-profiles.mjs';
import { putSetting, setSetting } from './fixtures/config-settings.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { runStopGuardHook } from '../src/control/stop-guard-hook.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { communicationThreadId } from '../src/domain/communication.mjs';
import { issueCard } from '../src/domain/issue-card.mjs';
import { candidateCountFromMessage } from '../src/domain/issue-delegation.mjs';
import {
  DEFAULT_REVIEW_FINDING_SEVERITY,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_REPORT_SUBJECT,
  REVIEW_WORKSPACE_ROLE,
  isBlockingReviewFinding,
  partitionReviewFindings,
  reviewFindingSeverity,
  sameReviewConclusion,
} from '../src/domain/issue-review.mjs';
import { WORKER_REPORT_SUBJECT } from '../src/domain/issue-worker-report.mjs';
import { bindPathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';

const REPOSITORY = 'org/example';
const MAIN = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const CONTROLLER_CALLER = '00000000-0000-4000-8000-000000000003';
const COORDINATOR = 'term_service-4330';
const profile = {repository: REPOSITORY, baseBranch: 'main', workflow: 'checks.yml', job: 'checks',
  allowedPaths: ['src/main.mjs']};
const worker = {key: 'fixture-check', kind: 'test', objective: '核对主模块的回归用例', paths: ['src/main.mjs']};
const candidate = {key: 'implementation', round: 'r1', kind: 'candidate', objective: '完成本单实现'};
const acceptance = 'AC1 核对固定基线\nAC2 回报测试证据';

// 钩子开关固定在建树计划里：由原工单登记的 Activity 交给派工入口。
async function fixture(t, {enableHooks = false, background = false, openPathPolicy = false, monotonicNow} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-delegation-test-'));
  const git = (cwd, ...args) => command('git', args, cwd).then(value => value.trim());
  let listening, store;
  t.after(async () => {
    await listening?.close();
    store?.close();
    await rm(root, {recursive: true, force: true});
  });
  const repo = {id: 'fixture-repo', kind: 'git', path: root,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + REPOSITORY}};
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Fixture');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await git(root, 'remote', 'add', 'origin', 'https://github.com/' + REPOSITORY + '.git');
  await git(root, 'commit', '--allow-empty', '-m', 'base');
  const baseSha = await git(root, 'rev-parse', 'HEAD');
  const profileDigest = projectDigest(profile);
  const filename = path.join(root, 'registry.sqlite');
  store = openProjectStore(filename);
  const project = {profile, state: 'active', onboardPlan: 'fixture-enrollment'};
  store.put(project);
  const contexts = new Map();
  const trees = [];
  const createTree = async ({name, branch, issue, parent, base, comment}) => {
    const target = path.join(root, 'tree-' + name);
    await git(root, 'worktree', 'add', '-b', branch, target, base);
    const worktree = {repoId: repo.id, projectId: 'github:' + REPOSITORY, id: repo.id + '::' + target,
      path: target, branch: 'refs/heads/' + branch, identity: {key: 'wt2:' + name}, linkedIssue: issue,
      parentWorktreeId: parent, comment, head: base, displayName: name};
    trees.push(worktree);
    return worktree;
  };
  for (const [issue, session] of [[1, MAIN], [2, OTHER]]) {
    const {threadId} = communicationThreadId(REPOSITORY, {issue});
    const branch = 'xieshu/' + threadId;
    const tree = await createTree({name: threadId, branch, issue, base: baseSha});
    const policy = bindPathPolicy(REPOSITORY, threadId, {rules: [{id: 'project.secret', path: 'secret/'}], exceptions: []},
      openPathPolicy ? {mode: 'open'} : {mode: 'strict', paths: profile.allowedPaths});
    const intake = {workflowId: threadId, repository: REPOSITORY, issue, profileDigest, issueCard: {acceptance}};
    const binding = {workflowId: threadId, repository: REPOSITORY, issue, branch, sessionId: session, workspaceIdentity: tree.identity.key,
      baseSha, pathPolicyDigest: policy.digest};
    contexts.set(threadId + '-intake', {intake, binding, runId: 'temporal-intake-' + issue, enableHooks});
    store.putOperation(REPOSITORY, {id: threadId + '-intake', workflowId: threadId + '-intake',
      type: 'issueTaskIntake', state: 'reserved', profileDigest, onboardPlan: project.onboardPlan, managed: {pathPolicy: policy}});
    communicationService(store).bind({repository: REPOSITORY, issue, session});
    // 工单经 E 定稿确认后开工：事项已沿全局入口开放，工作台的用户写入发生在定稿之后。
    store.putCommunicationThread({...store.communicationThread(threadId),
      finalization: {decisionId: 'launch', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00.000Z'}});
  }

  const state = {starts: [], creates: [], createAttempts: 0, workerStartAttempts: 0, loseCreate: false, loseStart: false, holdReadback: false, holdB: false,
    failNextSessionList: 0, runLookups: [], runListReads: 0,
    terminal: false, mail: [], runs: [], runCurrent: [], inboxes: [], checkedTerminals: [], senderAvailable: true,
    advertisedHandle: COORDINATOR, coordinatorTerminal: {handle: COORDINATOR, connected: true, writable: true,
      orphaned: false, worktreeId: 'sender-tree', tabId: 'sender-tab', leafId: 'sender-leaf'}};
  const isB = start => start.brief.includes('本轮候选 B。');
  const reply = result => JSON.stringify({ok: true, result});
  const lookup = identity => trees.find(tree => 'identity:' + tree.identity.key === identity);
  function workFor(session) {
    return state.starts.find(start => 'orca_session_id:' + start.sessionId === session);
  }
  function dispatchFor(start) {
    return {id: start.dispatchId, run_id: start.runId, task_id: start.taskId, assignee_handle: start.assigneeHandle,
      ...(start.paneKey ? {assignee_pane_key: start.paneKey} : {assignee_orca_session_id: start.sessionId})};
  }
  const run = async (program, args, cwd) => {
    if (program === 'git') return command(program, args, cwd);
    const option = flag => args[args.indexOf(flag) + 1];
    switch (args.slice(0, 2).join(' ')) {
      case 'repo list': return reply({repos: [repo]});
      case 'worktree list': return reply({worktrees: trees});
      case 'worktree show': {
        const worktree = lookup(option('--worktree'));
        if (state.showWorktreeError && worktree?.parentWorktreeId) {
          if (state.showWorktreeError instanceof Error) throw state.showWorktreeError;
          return JSON.stringify({ok: false, error: state.showWorktreeError});
        }
        return reply({worktree});
      }
      case 'worktree set': {
        const worktree = lookup(option('--worktree'));
        if (state.setWorktreeError) {
          if (state.setWorktreeError instanceof Error) throw state.setWorktreeError;
          return JSON.stringify({ok: false, error: state.setWorktreeError});
        }
        worktree.displayName = option('--display-name');
        return reply({worktree});
      }
      case 'worktree create': {
        state.createAttempts++;
        await state.beforeCreate?.();
        if (state.createError instanceof Error) throw state.createError;
        if (state.createError) return JSON.stringify({ok: false, error: state.createError});
        const parent = lookup(option('--parent-worktree'));
        const worktree = await createTree({name: option('--name'), branch: option('--branch'), base: option('--base-branch'),
          issue: Number(option('--issue')), parent: parent.id, comment: option('--comment')});
        state.creates.push(worktree);
        if (state.loseCreate) throw new Error('建树已生效但回执丢失');
        return reply({worktree});
      }
      case 'agent list': {
        const target = lookup(option('--worktree'));
        if (state.failNextSessionList > 0) {
          state.failNextSessionList--;
          throw new Error('工作树会话列表暂不可读');
        }
        return reply({agents: state.starts.filter(start => start.worktreeId === target.id)
          .map(start => ({orcaSessionId: start.sessionId, worktreeId: start.worktreeId, agent: start.agent,
            ...(start.paneKey ? {kind: 'terminal', paneKey: start.paneKey} : {kind: 'chat'})}))});
      }
      case 'terminal show': {
        state.checkedTerminals.push(option('--terminal'));
        return reply({terminal: state.coordinatorTerminal});
      }
      case 'orchestration run-create': {
        assert.equal(option('--from'), state.coordinatorTerminal.handle);
        assert.ok(args.includes('--full'));
        const target = trees.find(item => item.path === cwd);
        const {threadId} = communicationThreadId(REPOSITORY, {issue: target.linkedIssue});
        const record = store.issueDelegations(threadId).find(item => item.target?.id === target.id);
        assert.equal(option('--objective'), `xieshu:${threadId}:${record.operationId}`);
        const {operation} = await readWorktreeWriter(cwd, {repository: REPOSITORY, workspaceIdentity: target.identity.key});
        assert.equal(operation.launchState, 'reserved');
        assert.deepEqual(record.pendingRun, {coordinator: option('--from'), objective: option('--objective')});
        if (state.runCreateError instanceof Error) throw state.runCreateError;
        if (state.runCreateError) return JSON.stringify({ok: false, error: state.runCreateError});
        if (state.failRunCreate) return JSON.stringify({ok: false, error: {code: 'no_active_sender_terminal',
          message: '协调 Run 暂不可创建', data: {effectsApplied: false}}});
        const runId = 'run_isolated_' + (state.runs.length + 1);
        state.runs.push({runId, coordinator: option('--from'), operationId: record.operationId, objective: option('--objective')});
        if (state.loseRunCreate instanceof Error) throw state.loseRunCreate;
        if (state.loseRunCreate) throw new Error('run-create 回执丢失');
        return reply({run: {id: runId, coordinator_handle: option('--from'), objective: option('--objective')},
          mutation: {requestId: 'create-' + runId, replayed: false}});
      }
      case 'orchestration run-list':
        assert.ok(args.includes('--full'));
        state.runListReads++;
        return reply({runs: state.hideRuns ? [] :
          state.runs.map(item => ({id: item.runId, coordinator_handle: state.hideRunCoordinator ? null : item.coordinator,
            objective: item.objective}))});
      case 'orchestration worker-start': {
        state.workerStartAttempts++;
        const worktree = lookup(option('--worktree'));
        const brief = await readFile(option('--spec-file'), 'utf8');
        const coordinator = option('--from');
        await state.beforeWorkerStart?.();
        if (state.workerRefusal instanceof Error) throw state.workerRefusal;
        if (state.workerRefusal) return JSON.stringify({ok: false, error: state.workerRefusal});
        const agent = option('--agent');
        const model = args.includes('--model') ? option('--model') : null;
        const effort = args.includes('--effort') ? option('--effort') : null;
        assert.equal(cwd, worktree.path);
        const expectedCaller = state.controllerCaller && brief.includes('拟交付版本来源：交付会话已交卷')
          ? state.controllerCaller : worktree.linkedIssue === 1 ? MAIN : OTHER;
        let runId = 'orca-run-' + coordinator;
        if (args.includes('--run')) {
          runId = option('--run');
          const seeded = state.runs.find(item => item.runId === runId);
          assert.equal(coordinator, seeded.coordinator);
          const {threadId} = communicationThreadId(REPOSITORY, {issue: worktree.linkedIssue});
          const record = store.issueDelegations(threadId).find(item => item.operationId === seeded.operationId);
          assert.deepEqual([record.coordinator, record.coordinatorRunId, record.target.id], [coordinator, runId, worktree.id]);
        } else {
          assert.equal(coordinator, 'orca_session_id:' + expectedCaller, 'Orca only accepts the actual controller caller');
        }
        const id = state.starts.length + 11;
        const start = {runId, taskId: 'task-' + id, dispatchId: 'dispatch-' + id,
          sessionId: '00000000-0000-4000-8000-' + String(id).padStart(12, '0'), worktreeId: worktree.id, brief, agent, model, effort,
          ...(state.terminal && {requestId: 'request-' + id, paneKey: 'tab-1:leaf-' + id, assigneeHandle: 'term-' + id})};
        state.starts.push(start);
        await state.afterStart?.(start);
        if (state.loseStart || (state.holdB && isB(start))) throw new Error('派工已生效但回执丢失');
        return reply({receipt: {runId: start.runId, taskId: start.taskId, dispatchId: start.dispatchId, requestId: start.requestId}});
      }
      case 'orchestration run-current':
        state.runCurrent.push(option('--from'));
        return reply({run: {id: 'orca-run-' + option('--from')}});
      case 'orchestration task-list':
        if (state.readRefusal) return JSON.stringify({ok: false, error: state.readRefusal});
        if (state.holdReadback) throw new Error('原 Task 暂不可读');
        return reply({runId: option('--run'), tasks: state.starts.filter(start => start.runId === option('--run') && !(state.holdB && isB(start)))
          .map(start => ({id: start.taskId, run_id: start.runId, dispatch_id: start.dispatchId, spec: start.brief}))});
      case 'orchestration dispatch-show':
        return reply({dispatch: dispatchFor(state.starts.find(start => start.taskId === option('--task')))});
      case 'orchestration inbox':
        state.inboxes.push(option('--terminal'));
        return reply({messages: state.mail.filter(item => 'run:' + item.run_id === option('--terminal'))});
      case 'orchestration request-show': {
        const start = state.starts.find(item => item.requestId === option('--request'));
        if (!start && state.runRequest) {
          assert.ok(args.includes('--full'));
          state.runLookups.push(option('--request'));
          if (state.runRequest instanceof Error) throw state.runRequest;
          return reply(state.runRequest);
        }
        return reply({requestId: start.requestId, method: 'orchestration.workerStart', state: 'completed',
          receipt: {runId: start.runId, taskId: start.taskId, dispatchId: start.dispatchId,
            stage: 'input_accepted', turnStart: 'observed',
            effects: [{kind: 'dispatch_input', state: 'accepted', id: start.assigneeHandle}]}});
      }
      case 'orchestration worker-show': {
        const start = state.starts.find(item => item.dispatchId === option('--dispatch'));
        return reply({dispatch: dispatchFor(start), projection: {runId: start.runId, taskId: start.taskId,
          dispatchId: start.dispatchId, workspace: {id: start.worktreeId}, evidence: {durable: true}}});
      }
      case 'agent show': {
        const start = workFor(args[2]);
        return reply({orcaSessionId: start.sessionId, places: [{worktreeId: start.worktreeId}]});
      }
      case 'agent read': {
        const start = workFor(args[2]);
        return reply({orcaSessionId: start.sessionId, kind: 'chat', agent: start.agent,
          entries: [{kind: 'message', role: 'user', text: 'Orca dispatch\n=== TASK ===\n' + start.brief}]});
      }
      default: throw new Error('意外的模拟 Orca 调用：' + args.join(' '));
    }
  };

  const delegations = issueDelegationClient(store, {
    // Reopen SQLite as the production Activity does. Native reads and writes use the fixture transport.
    async delegate(reservation, {actor, delegation}) {
      const activityStore = openProjectStore(filename);
      try {
        return await dispatchIssueDelegation(activityStore, contexts.get(reservation.id), actor, delegation, {run});
      } finally {
        activityStore.close();
      }
    },
  });
  const env = {XIESHU_COMMUNICATION_HOME: path.join(root, 'grants')};
  const id = communicationThreadId(REPOSITORY, {issue: 1}).threadId;
  const otherId = communicationThreadId(REPOSITORY, {issue: 2}).threadId;
  const service = communicationService(store, {run});
  const gateway = background ? wakeGateway(store, filename, {monotonicNow, transport: {
    senderTerminalHandle: async () => state.senderAvailable ? state.advertisedHandle : null,
  }}) : undefined;
  const listen = port => listenCommunication(service, {port, delegations, wakeGateway: gateway});
  listening = await listen(0);
  const url = listening.url;
  if (background) {
    for (const registration of contexts.values()) {
      const {issue, workflowId: threadId} = registration.intake;
      grantAccess(store, {role: 'controller', repository: REPOSITORY, issue, threadId, api: url, env});
      Object.assign(registration, issueCoordinatorSettings(threadId, env));
    }
    await gateway.poll();
  }
  async function setServiceOnline(online) {
    if (online) listening = await listen(Number(new URL(url).port));
    else { await listening.close(); listening = undefined; }
  }
  async function client(role, extra = {}) {
    const {file} = grantAccess(store, {role, repository: REPOSITORY, api: url, env, ...extra});
    const {token} = JSON.parse(await readFile(file, 'utf8'));
    return communicationClient(url, {token, session: extra.session});
  }
  const main = await client('agent', {session: MAIN, threadId: id, issue: 1});
  const other = await client('agent', {session: OTHER, threadId: otherId, issue: 2});
  const user = await client('workbench');
  const setDual = enabled => setSetting('candidates.dualCandidate', enabled, {filename, repository: REPOSITORY});
  return {store, state, main, other, user, id, otherId, root, git, baseSha, trees, project, client, filename, setDual, run,
    gateway, setServiceOnline, registration: contexts.get(id + '-intake'), otherRegistration: contexts.get(otherId + '-intake')};
}

const fails = (promise, code) => assert.rejects(promise, {code});

test('#309 unavailable 4330, unhealthy terminal and Run creation fail before the writer attempt', async t => {
  const f = await fixture(t, {background: true});
  const handoff = {sha: f.baseSha, reportId: 'delivery-report'};
  const operationKey = 'v2-review-dispatch';
  const advance = (registration = f.registration, key = operationKey) => advanceDeliveryCandidateReview(f.store,
    registration, handoff, {run: f.run, observe: async () => handoff, operationKey: key || undefined});
  const reconcile = () => reconcileDeliveryCandidateReview(f.store, f.registration, operationKey, {run: f.run});
  const reason = 'Orca 后台派工需要可用协调终端（4330 发件终端不可用或未配置 XIESHU_ORCA_COORDINATOR_HANDLE）';
  async function checkUnattempted(record) {
    assert.equal(record.coordinatorRunId, undefined);
    const {operation} = await readWorktreeWriter(record.target.path, {repository: REPOSITORY, workspaceIdentity: record.target.identity});
    assert.equal(operation.launchState, 'reserved');
    assert.deepEqual(f.state.starts, []);
  }
  async function checkUnavailable(expected = reason) {
    assert.deepEqual(await advance(), {status: 'read-unavailable', reason: expected});
    await checkUnattempted(f.store.issueDelegations(f.id)[0]);
    assert.deepEqual(await reconcile(), {status: 'unsent'});
  }

  await f.setServiceOnline(false);
  await checkUnavailable();
  await f.setServiceOnline(true);
  f.state.senderAvailable = false;
  await f.gateway.poll();
  await checkUnavailable();
  assert.deepEqual(await advance(f.otherRegistration, null), {status: 'pending-reconciliation', reason});
  const manual = await f.main.delegate(f.id, worker);
  assert.deepEqual([manual.status, manual.reason], ['pending-reconciliation', reason]);
  await checkUnattempted(f.store.issueDelegations(f.otherId)[0]);
  await checkUnattempted(f.store.issueDelegations(f.id).find(item => item.operationId === manual.operationId));

  f.state.senderAvailable = true;
  f.state.advertisedHandle = 'orca_session_id:' + MAIN;
  await f.gateway.poll();
  await checkUnavailable();
  assert.deepEqual(f.state.checkedTerminals, []);
  f.state.advertisedHandle = COORDINATOR;
  f.state.coordinatorTerminal.connected = false;
  await f.gateway.poll();
  await checkUnavailable();
  assert.deepEqual(f.state.checkedTerminals, [COORDINATOR]);
  f.state.coordinatorTerminal.connected = true;
  f.state.failRunCreate = true;
  await checkUnavailable('协调 Run 暂不可创建');
  assert.deepEqual(f.state.runs, []);

  f.state.failRunCreate = false;
  const assigned = await advance();
  assert.deepEqual(assigned, {status: 'assigned', operationId: f.store.issueDelegations(f.id)[0].operationId});
  assert.deepEqual(await reconcile(), {operationId: assigned.operationId});
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.starts.length, 1);
  assert.deepEqual(f.state.runCurrent, []);
});

test('#309 concurrent background reviews and manual delegation recover lost receipts from their own Runs', async t => {
  const f = await fixture(t, {background: true});
  const handoff = {sha: f.baseSha, reportId: 'delivery-report'};
  const review = (registration, operationKey) => advanceDeliveryCandidateReview(f.store, registration, handoff,
    {run: f.run, observe: async () => handoff, operationKey});
  const v2Key = 'v2-review-dispatch';
  const advance = [() => review(f.registration, v2Key), () => review(f.otherRegistration), () => f.main.delegate(f.id, worker)];
  f.state.loseStart = true;
  f.state.holdReadback = true;
  assert.deepEqual((await Promise.all(advance.map(next => next()))).map(item => item.status), Array(3).fill('pending-reconciliation'));
  const records = () => [...f.store.issueDelegations(f.id), ...f.store.issueDelegations(f.otherId)];
  const pending = records();
  assert.deepEqual(f.state.checkedTerminals, Array(3).fill(COORDINATOR));
  assert.equal(new Set(pending.map(item => item.coordinatorRunId)).size, 3);
  assert.ok(pending.every(item => item.coordinator === COORDINATOR && item.receipt === undefined));

  f.state.holdReadback = false;
  await restartCoordinator(f);
  const v2 = pending.find(item => item.deliveryGateKey === v2Key);
  assert.deepEqual(await reconcileDeliveryCandidateReview(f.store, f.registration, v2Key, {run: f.run}),
    {operationId: v2.operationId});
  assert.deepEqual((await Promise.all(advance.map(next => next()))).map(item => item.status), Array(3).fill('assigned'));
  assert.equal(f.state.starts.length, 3);
  assert.equal(f.state.runs.length, 3);
  assert.deepEqual(f.state.runCurrent, []);
  assert.deepEqual(f.state.checkedTerminals, Array(3).fill(COORDINATOR));
  for (const record of records()) {
    assert.equal(record.assignee.runId, record.coordinatorRunId);
    assert.equal(record.coordinatorRunId, pending.find(item => item.operationId === record.operationId).coordinatorRunId);
  }
  for (const delegation of (await f.main.delegations(f.id)).delegations) {
    assert.equal(Object.hasOwn(delegation, 'coordinator'), false);
  }

  for (const record of records().filter(item => item.scope.kind === 'review')) {
    const {runId, taskId, dispatchId, sessionId} = record.assignee;
    f.state.mail.push({id: 'review-mail-' + record.issue, sequence: record.issue, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + sessionId, type: 'worker_done', subject: REVIEW_REPORT_SUBJECT,
      payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      body: JSON.stringify({delegationId: record.operationId, sessionId, sha: handoff.sha,
        checks: [{criterion: 'AC1', result: '通过', evidence: '原候选测试通过'}], findings: []})});
  }
  f.state.inboxes.length = 0;
  assert.equal((await advance[0]()).status, 'assigned');
  assert.equal((await advance[1]()).status, 'assigned');
  const reviews = records().filter(item => item.scope.kind === 'review');
  assert.deepEqual(f.state.inboxes, reviews.map(item => 'run:' + item.coordinatorRunId));
  for (const record of reviews) {
    assert.equal(record.reviewReceipt.source.runId, record.coordinatorRunId);
    assert.equal(record.reviewReceipt.source.messageId, 'review-mail-' + record.issue);
  }
});

test('#309 an explicit terminal takes precedence and a reserved delegation keeps its pinned Run', async t => {
  const f = await fixture(t, {background: true});
  const handoff = {sha: f.baseSha, reportId: 'delivery-report'};
  const operationKey = 'v2-review-dispatch';
  const explicit = {...f.registration, orcaCoordinatorHandle: COORDINATOR, orcaCallerSessionId: CONTROLLER_CALLER,
    resolveCoordinatorHandle: async () => assert.fail('unused service resolver')};
  const advance = (registration, beforeReviewLaunch) => advanceDeliveryCandidateReview(f.store, registration, handoff,
    {run: f.run, observe: async () => handoff, operationKey, beforeReviewLaunch});
  const refusal = {status: 'read-unavailable', reason: 'authorization read temporarily unavailable'};
  const beforeReviewLaunch = async () => { throw Object.assign(new Error(refusal.reason), {reviewGateRefusal: refusal}); };
  assert.deepEqual(await advance(explicit, beforeReviewLaunch), refusal);
  const [pinned] = f.store.issueDelegations(f.id);
  assert.deepEqual([pinned.coordinator, pinned.coordinatorRunId], [COORDINATOR, f.state.runs[0].runId]);
  assert.equal(f.state.starts.length, 0);
  assert.deepEqual(await reconcileDeliveryCandidateReview(f.store, explicit, operationKey, {run: f.run}), {status: 'unsent'});

  const assigned = await advance({...explicit, orcaCoordinatorHandle: 'term_different'});
  assert.equal(assigned.status, 'assigned');
  assert.deepEqual(f.state.checkedTerminals, [COORDINATOR, COORDINATOR]);
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.starts[0].runId, pinned.coordinatorRunId);
});

function backgroundReview(f) {
  const handoff = {sha: f.baseSha, reportId: 'delivery-report'};
  const key = 'v2-review-dispatch';
  return {
    advance: (registration = f.registration, beforeReviewLaunch) => advanceDeliveryCandidateReview(f.store, registration, handoff,
      {run: f.run, observe: async () => handoff, operationKey: key, beforeReviewLaunch}),
    reconcile: () => reconcileDeliveryCandidateReview(f.store, f.registration, key, {run: f.run}),
    record: () => f.store.issueDelegations(f.id)[0],
  };
}

async function restartCoordinator(f) {
  f.state.advertisedHandle = 'term_restarted_4330';
  f.state.coordinatorTerminal.handle = f.state.advertisedHandle;
  await f.gateway.poll();
}

test('#309 a 4330 restart replaces a dead Run pin while the writer is still reserved', async t => {
  const f = await fixture(t, {background: true});
  const {advance, reconcile, record} = backgroundReview(f);
  const refusal = {status: 'read-unavailable', reason: '待重新检查候选'};
  assert.deepEqual(await advance(f.registration, async () => {
    throw Object.assign(new Error(refusal.reason), {reviewGateRefusal: refusal});
  }), refusal);
  const old = record();
  assert.equal(old.coordinator, COORDINATOR);
  assert.equal(old.coordinatorRunRequestId, 'create-' + old.coordinatorRunId);
  assert.deepEqual(await reconcile(), {status: 'unsent'});
  await restartCoordinator(f);
  assert.equal((await advance()).status, 'assigned');
  assert.equal(record().coordinator, f.state.advertisedHandle);
  assert.notEqual(record().coordinatorRunId, old.coordinatorRunId);
  assert.equal(record().coordinatorRunRequestId, 'create-' + record().coordinatorRunId);
  assert.deepEqual(f.state.starts.map(item => item.runId), [record().coordinatorRunId]);
});

for (const nativeCode of ['no_active_sender_terminal', 'session_caller_chat_not_declarable']) {
  test(`#309 ${nativeCode} refusal leaves an unsent writer for the next attempt`, async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    const registration = nativeCode === 'session_caller_chat_not_declarable'
      ? {...f.registration, orcaCallerSessionId: CONTROLLER_CALLER} : f.registration;
    f.state.workerRefusal = {code: nativeCode, message: '原生派工未生效', data: {effectsApplied: false}};
    assert.deepEqual(await advance(registration), {status: 'read-unavailable', reason: '原生派工未生效'});
    assert.deepEqual(await reconcile(), {status: 'unsent'});
    const rejected = record();
    const {operation} = await readWorktreeWriter(rejected.target.path,
      {repository: REPOSITORY, workspaceIdentity: rejected.target.identity});
    assert.equal(operation.launchState, 'reserved');
    assert.equal(rejected.receipt, undefined);
    await restartCoordinator(f);
    f.state.workerRefusal = undefined;
    assert.equal((await advance(registration)).status, 'assigned');
    assert.equal(record().coordinator, f.state.advertisedHandle);
    assert.deepEqual(f.state.starts.map(item => item.runId), [record().coordinatorRunId]);
  });
}

for (const [label, failure] of [
  ['explicit requestSent false', {code: 'transport_unavailable', message: 'Orca 请求未发送', data: {requestSent: false}}],
  ['local ENOENT', Object.assign(new Error('spawn orca-ide ENOENT'), {code: 'ENOENT', syscall: 'spawn orca-ide'})],
]) {
  test(`#309 ${label} permits retry of an unsent run-create`, async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    f.state.runCreateError = failure;
    assert.deepEqual(await advance(), {status: 'read-unavailable', reason: failure.message});
    assert.deepEqual(await reconcile(), {status: 'unsent'});
    assert.equal(record().pendingRun, undefined);
    assert.equal(f.state.runs.length, 0);
    assert.equal(f.state.starts.length, 0);

    f.state.runCreateError = undefined;
    assert.equal((await advance()).status, 'assigned');
    assert.equal(f.state.runs.length, 1);
    assert.equal(f.state.starts.length, 1);
    assert.equal(record().coordinatorRunId, f.state.starts[0].runId);
  });
}

test('#309 a refusal with request and turn identifiers preserves the attempted writer', async t => {
  const f = await fixture(t, {background: true});
  const {advance, reconcile, record} = backgroundReview(f);
  const receipt = {requestId: 'request_original', turnStart: 'turn_original'};
  f.state.workerRefusal = {code: 'no_active_sender_terminal', message: '派工回执待核对',
    data: {effectsApplied: false, receipt}};
  assert.equal((await advance()).status, 'pending-reconciliation');
  const original = record();
  assert.deepEqual(original.receipt, receipt);
  const {operation} = await readWorktreeWriter(original.target.path,
    {repository: REPOSITORY, workspaceIdentity: original.target.identity});
  assert.equal(operation.launchState, 'attempted');
  assert.equal(await reconcile(), null);

  f.state.workerRefusal = undefined;
  await restartCoordinator(f);
  assert.equal((await advance()).status, 'pending-reconciliation');
  assert.deepEqual(record().receipt, receipt);
  assert.equal(record().coordinatorRunId, original.coordinatorRunId);
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.starts.length, 0);
});

test('#309 a lost run-create reply is recovered without creating a second Run', async t => {
  const f = await fixture(t, {background: true});
  const {advance, reconcile, record} = backgroundReview(f);
  f.state.loseRunCreate = true;
  assert.equal((await advance()).status, 'read-unavailable');
  assert.deepEqual(await reconcile(), {status: 'unsent'});
  assert.equal(record().pendingRun.coordinator, COORDINATOR);
  assert.equal(f.state.runs.length, 1);
  f.state.hideRuns = true;
  assert.equal((await advance()).status, 'read-unavailable');
  assert.equal(f.state.runs.length, 1);
  f.state.hideRuns = false;
  f.state.hideRunCoordinator = true;
  assert.equal((await advance()).status, 'read-unavailable');
  assert.equal(f.state.starts.length, 0);
  f.state.hideRunCoordinator = false;
  assert.equal((await advance()).status, 'assigned');
  assert.equal(record().pendingRun, undefined);
  assert.equal(record().coordinatorRunId, f.state.runs[0].runId);
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.starts.length, 1);
});

// Orca 1.4.292 reports a dropped run-create response on stdout even with exit code 1.
const runRequestId = 'd00cd608-5692-453a-ab6d-864378423492';
function lostRunReply() {
  return Object.assign(new Error('Orca exited with code 1'), {stdout: JSON.stringify({id: 'local', ok: false,
    error: {code: 'runtime_unavailable', message: 'Orca closed the connection before responding.',
      data: {orchestrationRequestId: runRequestId,
        recovery: {orchestrationRequestId: runRequestId, disposition: 'outcome_unknown'}}}})});
}

function completedRunRequest({runId, coordinator, objective}) {
  return {requestId: runRequestId, method: 'orchestration.runCreate', state: 'completed',
    receipt: {run: {id: runId, coordinator_handle: coordinator, objective}, mutation: {requestId: runRequestId}}};
}

test('#389 A2 reopens the original run-create request when the Run list has lost its coordinator', async t => {
  const f = await fixture(t, {background: true});
  f.state.terminal = true;
  f.state.loseRunCreate = lostRunReply();
  const {advance, reconcile} = backgroundReview(f);
  assert.deepEqual(await advance(), {status: 'read-unavailable', reason: '原 Orca run-create 回执待核对'});
  assert.deepEqual(await reconcile(), {status: 'unsent'});
  const [created] = f.state.runs;
  f.state.hideRunCoordinator = true;
  f.state.runRequest = completedRunRequest(created);
  const reopened = openProjectStore(f.filename);
  t.after(() => reopened.close());
  const resumed = backgroundReview({...f, store: reopened});
  assert.deepEqual(resumed.record().pendingRun, {coordinator: COORDINATOR, objective: created.objective, requestId: runRequestId});
  assert.equal(resumed.record().receipt, undefined);
  assert.equal((await resumed.advance()).status, 'assigned');
  assert.deepEqual(f.state.runLookups, [runRequestId]);
  assert.equal(f.state.runListReads, 0);
  assert.equal(f.state.runs.length, 1);
  assert.deepEqual(f.state.starts.map(item => item.runId), [created.runId]);
  assert.equal(resumed.record().pendingRun, undefined);
  assert.equal(resumed.record().coordinatorRunRequestId, runRequestId);
  assert.equal(resumed.record().receipt.requestId, f.state.starts[0].requestId);
  assert.notEqual(resumed.record().receipt.requestId, runRequestId);
  assert.equal(Object.hasOwn((await f.main.delegations(f.id)).delegations[0], 'coordinatorRunRequestId'), false);
});

test('#389 A2 incomplete or contradictory run-create evidence cannot fall back to a matching Run list', async t => {
  const f = await fixture(t, {background: true});
  const {advance, record} = backgroundReview(f);
  f.state.loseRunCreate = lostRunReply();
  assert.equal((await advance()).status, 'read-unavailable');
  const pending = record().pendingRun;
  const original = completedRunRequest(f.state.runs[0]);
  const {receipt} = original;
  const withRun = fields => ({...original, receipt: {...receipt, run: {...receipt.run, ...fields}}});
  const unconfirmed = [
    new Error('运行服务暂不可读'),
    {requestId: runRequestId, state: 'absent'},
    {...original, state: 'pending'},
    {...original, method: 'orchestration.workerStart'},
    {...original, requestId: 'different'},
    {...original, receipt: undefined},
    withRun({id: 'bad id'}),
    withRun({coordinator_handle: null}),
    withRun({coordinator_handle: 'term_different'}),
    withRun({objective: receipt.run.objective + '-other'}),
    {...original, receipt: {...receipt, mutation: {requestId: 'different'}}},
    {...original, receipt: {...receipt, runId: 'run_different'}},
  ];
  for (const result of unconfirmed) {
    f.state.runRequest = result;
    assert.equal((await advance()).status, 'read-unavailable', JSON.stringify(result));
    assert.deepEqual(record().pendingRun, pending);
    assert.equal(record().coordinatorRunId, undefined);
    assert.equal(f.state.starts.length, 0);
  }
  f.state.runRequest = original;
  assert.equal((await advance()).status, 'assigned');
  assert.deepEqual(f.state.runLookups, Array(unconfirmed.length + 1).fill(runRequestId));
  assert.equal(f.state.runListReads, 0);
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.starts.length, 1);
});

test('#389 A2 a replacement terminal waits for proof of the previous Run before taking over a reserved writer', async t => {
  const f = await fixture(t, {background: true});
  const {advance, record} = backgroundReview(f);
  f.state.loseRunCreate = lostRunReply();
  assert.equal((await advance()).status, 'read-unavailable');
  const [created] = f.state.runs;
  await restartCoordinator(f);
  f.state.loseRunCreate = false;
  f.state.hideRunCoordinator = true;
  f.state.runRequest = {requestId: runRequestId, state: 'absent'};
  assert.equal((await advance()).status, 'read-unavailable');
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.starts.length, 0);
  f.state.runRequest = completedRunRequest(created);
  assert.equal((await advance()).status, 'assigned');
  assert.deepEqual(f.state.runLookups, [runRequestId, runRequestId]);
  assert.equal(f.state.runListReads, 0);
  assert.deepEqual(f.state.runs.map(item => item.coordinator), [COORDINATOR, f.state.advertisedHandle]);
  assert.deepEqual(f.state.starts.map(item => item.runId), [f.state.runs[1].runId]);
  assert.equal(record().coordinatorRunRequestId, 'create-' + f.state.runs[1].runId);
});

test('#309 a readback refusal preserves an attempted writer and its original Run', async t => {
  const f = await fixture(t, {background: true});
  const {advance, reconcile, record} = backgroundReview(f);
  f.state.readRefusal = {code: 'consumer_fenced', message: '原生回读被拒绝', data: {effectsApplied: false}};
  assert.equal((await advance()).status, 'pending-reconciliation');
  const original = record();
  const {operation} = await readWorktreeWriter(original.target.path,
    {repository: REPOSITORY, workspaceIdentity: original.target.identity});
  assert.equal(operation.launchState, 'attempted');
  assert.equal(await reconcile(), null);
  await restartCoordinator(f);
  f.state.readRefusal = undefined;
  assert.equal((await advance()).status, 'assigned');
  assert.equal(record().coordinator, original.coordinator);
  assert.equal(record().coordinatorRunId, original.coordinatorRunId);
  assert.equal(f.state.starts.length, 1);
  assert.equal(f.state.runs.length, 1);
});

test('#195 delivery and manual review use repository settings and reconcile the frozen dispatch', async t => {
  const f = await fixture(t);
  const previousAgent = process.env.XIESHU_ORCA_AGENT;
  process.env.XIESHU_ORCA_AGENT = 'codex';
  t.after(() => {
    if (previousAgent === undefined) delete process.env.XIESHU_ORCA_AGENT;
    else process.env.XIESHU_ORCA_AGENT = previousAgent;
  });
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'delivery handoff');
  const candidate = {sha: await f.git(parent.path, 'rev-parse', 'HEAD'), reportId: 'first'};
  f.state.controllerCaller = CONTROLLER_CALLER;
  const registration = {...f.registration, orcaCallerSessionId: CONTROLLER_CALLER};
  const advance = (reported = candidate, observed = candidate) => advanceDeliveryCandidateReview(f.store, registration, reported,
    {run: f.run, observe: async () => observed});
  const settings = {filename: f.filename, repository: REPOSITORY};
  await setAgentProfile({role: 'review', repository: settings.repository, agent: 'codex', model: 'review-code', effort: 'high'}, settings);

  assert.equal((await advance({...candidate, reportId: 'old'})).status, 'candidate-changed');
  assert.equal(f.state.creates.length, 0);
  f.state.loseStart = true;
  f.state.holdReadback = true;
  assert.equal((await advance()).status, 'pending-reconciliation');
  assert.equal(f.state.starts[0]?.runId, 'orca-run-orca_session_id:' + CONTROLLER_CALLER);
  const [reserved] = f.store.issueDelegations(f.id);
  assert.deepEqual([reserved.deliveryReview, reserved.agent, reserved.model, reserved.effort, reserved.coordinatorSessionId],
    [true, 'codex', 'review-code', 'high', CONTROLLER_CALLER]);
  await setAgentProfile({role: 'review', repository: settings.repository, agent: 'antigravity', model: 'review-ag'}, settings);
  f.state.loseStart = false;
  f.state.holdReadback = false;
  assert.equal((await advance()).status, 'assigned');
  assert.equal(f.store.issueDelegations(f.id)[0].operationId, reserved.operationId);
  assert.deepEqual(f.state.starts.map(start => [start.agent, start.model, start.effort]), [['codex', 'review-code', 'high']]);

  await setAgentProfile({role: 'worker', repository: REPOSITORY, agent: 'claude', model: 'worker-model', effort: 'medium'}, settings);
  await f.main.delegate(f.id, worker);
  const focused = await f.main.delegate(f.id, {key: 'focused-model', kind: 'review', sha: candidate.sha,
    objective: '核对局部差异', review: {mode: 'focused'}});
  assert.equal(focused.status, 'assigned');
  assert.deepEqual(f.state.starts.slice(1).map(start => [start.agent, start.model, start.effort]),
    [['claude', 'worker-model', 'medium'], ['antigravity', 'review-ag', null]]);

  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'next delivery handoff');
  const next = {sha: await f.git(parent.path, 'rev-parse', 'HEAD'), reportId: 'next'};
  const early = await f.main.delegate(f.id, {key: 'early-full-review', kind: 'review', sha: next.sha, objective: '提前核对完整差异'});
  assert.equal(early.status, 'assigned');
  assert.equal((await advance(next, next)).status, 'assigned');
  const pinned = f.store.issueDelegations(f.id).find(record => record.deliveryReview && record.scope.baseSha === next.sha);
  assert.equal(pinned.operationId, early.operationId);
  assert.equal(f.state.starts.length, 4);

  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'changed reviewer');
  const last = {sha: await f.git(parent.path, 'rev-parse', 'HEAD'), reportId: 'last'};
  const beforeChange = await f.main.delegate(f.id, {key: 'before-change', kind: 'review', sha: last.sha, objective: '提前核对新候选'});
  await setAgentProfile({role: 'review', repository: settings.repository, model: 'review-ag-next'}, settings);
  assert.equal((await advance(last, last)).status, 'assigned');
  const reviews = f.store.issueDelegations(f.id).filter(record => record.scope.baseSha === last.sha);
  assert.deepEqual(reviews.map(record => [record.agent, record.model, !!record.deliveryReview]), [
    ['antigravity', 'review-ag', false], ['antigravity', 'review-ag-next', true],
  ]);
  assert.equal(reviews[0].operationId, beforeChange.operationId);

  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'changed reasoning effort');
  const effortChange = {sha: await f.git(parent.path, 'rev-parse', 'HEAD'), reportId: 'effort'};
  const preReview = await f.main.delegate(f.id, {key: 'before-effort', kind: 'review', sha: effortChange.sha, objective: '提前核对候选'});
  await setAgentProfile({role: 'review', repository: settings.repository, effort: 'high'}, settings);
  assert.equal((await advance(effortChange, effortChange)).status, 'assigned');
  const newReview = f.store.issueDelegations(f.id).find(record => record.deliveryReview && record.scope.baseSha === effortChange.sha);
  assert.notEqual(newReview.operationId, preReview.operationId);
  assert.equal(newReview.effort, 'high');
});

test('v1 review reads the current profile after Git proof, both to adopt a pre-review and to reserve a new one', async t => {
  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  const settings = {filename: f.filename, repository: REPOSITORY};
  const frozen = {agent: 'codex', model: 'pre-reviewed', effort: 'high'};
  for (const reuse of [true, false]) {
    const mode = reuse ? 'reuse' : 'new';
    await f.git(parent.path, 'commit', '--allow-empty', '-m', mode);
    const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
    await setAgentProfile({role: 'review', repository: settings.repository, ...frozen}, settings);
    const proposed = await f.main.delegate(f.id, {
      key: 'pending-proof-' + mode, kind: 'review', sha, objective: '提前核对候选',
    });
    assert.equal(proposed.status, 'assigned');
    await setAgentProfile({role: 'review', repository: settings.repository, model: 'old-choice', effort: 'low'}, settings);
    const current = reuse ? frozen : {agent: 'codex', model: 'new-choice', effort: 'medium'};
    let checked = 0;
    const run = async (program, args, ...rest) => {
      if (program === 'git' && args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === sha) {
        checked++;
        await setAgentProfile({role: 'review', repository: settings.repository, ...current}, settings);
      }
      return f.run(program, args, ...rest);
    };
    const observed = {sha, reportId: mode};
    const launches = f.state.starts.length;
    const result = await advanceDeliveryCandidateReview(f.store, f.registration, observed,
      {run, observe: async () => observed});
    assert.equal(checked, 1);
    assert.equal(result.status, 'assigned');
    const pinned = f.store.issueDelegations(f.id).find(record => record.deliveryReview && record.scope.baseSha === sha);
    assert.equal(pinned.operationId === proposed.operationId, reuse);
    assert.deepEqual([pinned.agent, pinned.model, pinned.effort], [current.agent, current.model, current.effort]);
    assert.equal(f.state.starts.length, launches + Number(!reuse));
    assert.equal(f.state.starts.at(-1).effort, current.effort);
  }
});

test('delivery review aligns diffBaseSha to verified synced main (merge/rebase) and rejects unverified bases', async t => {
  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  // 模拟主线从 B0 前移到 B1（与候选改动无关）。
  await writeFile(path.join(f.root, 'upstream-only.txt'), 'upstream advance\n');
  await f.git(f.root, 'add', 'upstream-only.txt');
  await f.git(f.root, 'commit', '-m', 'upstream advance B1');
  const B1 = await f.git(f.root, 'rev-parse', 'HEAD');

  // 候选在原分支提交 H0 后合入 B1 得到 H1（merge 提交，与实测 #54 一致）。
  await writeFile(path.join(parent.path, 'example.mjs'), 'export const value = 42;\n');
  await f.git(parent.path, 'add', 'example.mjs');
  await f.git(parent.path, 'commit', '-m', 'candidate H0');
  await f.git(parent.path, 'merge', '--no-edit', B1);
  const H1 = await f.git(parent.path, 'rev-parse', 'HEAD');

  const registration = {...f.registration, orcaCallerSessionId: CONTROLLER_CALLER};
  f.state.controllerCaller = CONTROLLER_CALLER;
  const candidateH1 = {sha: H1, reportId: 'report-h1', diffBaseSha: B1};
  const assigned = await advanceDeliveryCandidateReview(f.store, registration, candidateH1,
    {run: f.run, observe: async () => ({sha: H1, reportId: 'report-h1'})});
  assert.equal(assigned.status, 'assigned');
  const reviewH1 = f.store.issueDelegations(f.id).find(record => record.deliveryReview && record.scope.baseSha === H1);
  assert.equal(reviewH1.scope.review.diffBaseSha, B1);
  assert.match(reviewH1.brief, new RegExp(`diff --no-ext-diff --no-textconv ${B1}\\.\\.\\.${H1}`));

  // 未经验证/不是 H2 祖先的 diffBaseSha（例如伪造 SHA 或平行提交）必须回落到原登记基准 B0。
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'candidate H2');
  const H2 = await f.git(parent.path, 'rev-parse', 'HEAD');
  const bogusBase = 'f'.repeat(40);
  const assignedH2 = await advanceDeliveryCandidateReview(f.store, registration, {sha: H2, reportId: 'report-h2', diffBaseSha: bogusBase},
    {run: f.run, observe: async () => ({sha: H2, reportId: 'report-h2'})});
  assert.equal(assignedH2.status, 'assigned');
  const reviewH2 = f.store.issueDelegations(f.id).find(record => record.deliveryReview && record.scope.baseSha === H2);
  assert.equal(reviewH2.scope.review.diffBaseSha, f.baseSha);
});

test('AC1/AC2: original Issue owns the delegation and lost tree or dispatch receipts never create parallel work', async t => {
  const f = await fixture(t);
  f.state.loseCreate = true;
  const created = await f.main.delegate(f.id, worker);
  assert.equal(created.status, 'pending-reconciliation');
  assert.equal(f.state.starts.length, 0);
  f.state.loseStart = true;
  f.state.holdReadback = true;
  const started = await f.main.delegate(f.id, worker);
  assert.equal(started.status, 'pending-reconciliation');
  assert.equal(started.operationId, created.operationId);
  assert.match(started.reason, /回执丢失/);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 1);

  f.state.holdReadback = false;
  const assigned = await f.main.delegate(f.id, {...worker, key: 'another-call-for-same-work'});
  assert.equal(assigned.operationId, started.operationId);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.repository, REPOSITORY);
  assert.equal(assigned.issue, 1);
  assert.equal(assigned.owner.mainSessionId, MAIN);
  assert.equal(assigned.owner.runId, 'temporal-intake-1');
  assert.equal(assigned.assignee.sessionId, f.state.starts[0].sessionId);
  assert.deepEqual(assigned.scope, {kind: 'test', objective: worker.objective, paths: worker.paths, baseSha: f.baseSha});
  assert.equal((await f.main.delegations(f.id)).delegations.length, 1);
  assert.equal((await f.other.delegations(f.otherId)).delegations.length, 0);
  // 建树回执丢失后找回的既有树：续办沿原校验不改名，只按 Orca 现值记为待补。
  const [recovered] = f.store.worktreeNames();
  assert.deepEqual([f.state.creates[0].displayName, recovered.state, recovered.reason, recovered.plannedName, recovered.operationKey],
    [f.id + '-' + assigned.operationId, 'pending', 'not-applied', '#1 Worker 测试', f.id + '-' + assigned.operationId]);
  await fails(f.other.delegations(f.id), 'scope-denied');
  await fails(f.other.delegate(f.id, worker), 'scope-denied');
  await fails(f.user.delegate(f.id, worker), 'scope-denied');
  await fails(f.main.delegate(f.id, {...worker, issue: 2}), 'unknown-field');
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 1);
});

test('调查和测试委托保留自由目标，并引用登记的工单卡供回报偏差', async t => {
  const f = await fixture(t);
  for (const kind of ['investigate', 'test']) {
    const request = {...worker, kind, key: kind, objective: '只核对输出格式'};
    const first = await f.main.delegate(f.id, request);
    const brief = f.state.starts.at(-1).brief;
    assert.ok(brief.includes('目标：' + request.objective));
    assert.ok(brief.includes('登记时固定的验收条件：\n> ' + acceptance.split('\n').join('\n> ')));
    assert.match(brief, /以工单卡验收条件为准。若与上方目标冲突，请在回报中明确指出偏差/);
    assert.equal((await f.main.delegate(f.id, {...request, key: kind + '-again'})).operationId, first.operationId);
  }
  assert.equal(f.state.starts.length, 2);
});

test('AC2/AC3: competing submissions share one operation and scope or target drift stays blocked', async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.main.delegate(f.id, worker), f.main.delegate(f.id, worker)]);
  assert.equal(results[0].operationId, results[1].operationId);
  assert.equal((await f.main.delegate(f.id, worker)).status, 'assigned');
  await fails(f.main.delegate(f.id, {...worker, objective: '同键换了目标'}), 'delegation-conflict');
  await fails(f.main.delegate(f.id, {...worker, key: 'widen', paths: ['src/foreign.mjs']}), 'delegation-outside-scope');
  f.store.put({...f.project, onboardPlan: 'a-different-enrollment'});
  await fails(f.main.delegate(f.id, {...worker, key: 'other-task'}), 'delegation-not-authorized');
  assert.equal(f.state.starts.length, 1);
  assert.equal(f.state.creates.length, 1);
  // AC1：新建的 Worker 树显示工单与本次委托的角色，并按原身份和操作键留下命名记录。
  const key = f.id + '-' + results[0].operationId;
  assert.deepEqual([f.state.creates[0].displayName, f.state.creates[0].comment], ['#1 Worker 测试', 'xieshu-issue-delegation ' + key]);
  const [named] = f.store.worktreeNames();
  assert.deepEqual([named.state, named.reason, named.plannedName, named.operationKey, named.role, named.issue, named.parentId, named.parentName, named.attempts],
    ['confirmed', 'orca-readback', '#1 Worker 测试', key, 'Worker 测试', 1, f.trees[0].identity.key, f.id, 1]);
});

test('#123 AC2: 停用命名开关后新建的 Worker 树保留初始名称，续办只按现值记录', async t => {
  const f = await fixture(t);
  await setSetting('orca.worktreeDisplayName', false, {filename: f.filename});
  const assigned = await f.main.delegate(f.id, worker);
  assert.equal(assigned.status, 'assigned');
  assert.equal(f.state.creates[0].displayName, f.id + '-' + assigned.operationId);
  assert.deepEqual(f.store.worktreeNames().map(({state, reason}) => [state, reason]), [['skipped', 'plugin-disabled']]);
  assert.equal((await f.main.delegate(f.id, worker)).status, 'assigned');
  assert.equal(f.state.creates[0].displayName, f.id + '-' + assigned.operationId);
  assert.deepEqual(f.store.worktreeNames().map(({state, reason}) => [state, reason]), [['skipped', 'plugin-disabled']]);
});

test('AC4/AC5: the current entry records the single choice, then a new double decision adds only B', async t => {
  const f = await fixture(t);
  const pending = await f.main.delegate(f.id, candidate);
  assert.equal(pending.status, 'awaiting-choice');
  assert.equal(pending.defaultCount, 1);
  assert.equal(pending.channel, 'parallel');
  assert.equal(pending.request.actor.session, MAIN);
  assert.deepEqual(pending.request.options, ['单候选（默认）', '双候选']);
  assert.equal((await f.main.delegate(f.id, candidate)).request.requestId, pending.request.requestId);
  assert.equal((await f.user.view(f.id)).requests[0].requestId, pending.request.requestId);
  assert.equal(f.state.starts.length, 0);

  putSetting(f.store, 'interaction.operatorChannel', 'main-agent');
  const nativeUser = {entry: 'main-agent'};
  const one = await f.main.answer(f.id, pending.request.requestId,
    {operationKey: 'one', answer: {option: '单候选（默认）'}}, nativeUser);
  await fails(f.user.answer(f.id, pending.request.requestId, {operationKey: 'late', answer: {option: '双候选'}}), 'request-not-open');
  const single = {...candidate, decision: {count: 1, sequence: one.sequence}};
  const a = await f.main.delegate(f.id, candidate);
  assert.equal(a.slot, 'A');
  assert.equal(a.status, 'assigned');
  assert.equal(a.decision.ref.eventId, one.eventId);
  assert.equal((await f.main.delegate(f.id, single)).operationId, a.operationId);
  await fails(f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: one.sequence}}), 'candidate-choice-conflict');
  await fails(f.main.delegate(f.id, {...candidate, decision: {count: 3, sequence: one.sequence}}), 'unsupported-candidate-count');
  assert.equal(f.state.starts.length, 1);

  const reply = await f.main.message(f.id, {operationKey: 'switch', text: '这一轮改为两个独立候选。'}, nativeUser);
  const dual = {...candidate, decision: {count: 2, sequence: reply.sequence, quote: '两个独立候选'}};
  const held = await f.main.delegate(f.id, dual);
  assert.equal(held.status, 'extension-unavailable');
  assert.equal(held.decision.ref.eventId, reply.eventId);
  assert.equal(f.state.starts.length, 1);
  assert.equal((await f.main.delegations(f.id)).rounds[0].decisions.at(-1).count, 2);

  await f.setDual(true);
  const doubled = await f.main.delegate(f.id, dual);
  assert.equal(doubled.status, 'dual-candidate');
  assert.equal(doubled.dualCandidate.decision.ref.eventId, reply.eventId);
  assert.equal(doubled.dualCandidate.baseSha, f.baseSha);
  assert.equal(doubled.dualCandidate.acceptance, acceptance);
  assert.equal(doubled.dualCandidate.candidates[0].operationId, a.operationId);
  assert.deepEqual(doubled.dualCandidate.candidates.map(item => [item.slot, item.status]), [['A', 'assigned'], ['B', 'assigned']]);
  assert.deepEqual((await f.main.delegate(f.id, dual)).dualCandidate, doubled.dualCandidate);
  assert.equal((await f.main.delegate(f.id, single)).status, 'choice-superseded');
  await fails(f.main.delegate(f.id, {...dual, round: 'r2', key: 'another-implementation'}), 'candidate-choice-reused');
  assert.equal(f.state.starts.length, 2);
  assert.ok(f.state.starts.every(item => item.brief.includes('> AC1 核对固定基线\n> AC2 回报测试证据')));
  assert.equal(f.state.creates.length, 2);
  // 候选 A/B 来自登记的委托槽位：新一轮只建 B，A 沿用原树与原显示名。
  assert.deepEqual(f.state.creates.map(tree => tree.displayName), ['#1 Worker 派工 · 候选 A', '#1 Worker 派工 · 候选 B']);
  assert.deepEqual(f.store.worktreeNames().map(({state, reason, slot, role}) => [state, reason, slot, role]),
    [['confirmed', 'orca-readback', 'A', 'Worker 派工 · 候选 A'], ['confirmed', 'orca-readback', 'B', 'Worker 派工 · 候选 B']]);
});

test('AC4: already confirmed double uses the original user event, with no Worker when the extension is absent', async t => {
  const f = await fixture(t);
  const prior = await f.user.message(f.id, {operationKey: 'prior-choice', text: '双候选'});
  const result = await f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: prior.sequence}});
  assert.equal(result.status, 'extension-unavailable');
  assert.equal(result.decision.ref.eventId, prior.eventId);
  assert.equal((await f.main.delegate(f.id, candidate)).decision.ref.eventId, prior.eventId);
  assert.deepEqual((await f.user.view(f.id)).requests, []);
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.starts.length, 0);
  const single = await f.user.message(f.id, {operationKey: 'single-instead', text: '本轮改做单候选'});
  const assigned = await f.main.delegate(f.id, {...candidate, decision: {count: 1, sequence: single.sequence}});
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.decision.ref.eventId, single.eventId);
  assert.equal(f.state.starts.length, 1);
});

test('authoritative delegation rechecks the selected container before B and resumes after B without the legacy archive', async t => {
  const f = await fixture(t);
  const {projectId} = f.store.projectIdentity(REPOSITORY);
  const containerId = 'single-pr-default';
  const patch = set => f.store.putContainerConfigOverride(projectId, containerId, {set},
    {expectedRevision: f.store.containerConfigOverride(projectId, containerId).revision});
  const phase = phase => f.store.putConfigMigration({migrationKey: 'container-config-v1', phase});
  phase('cutover-frozen');
  const db = new DatabaseSync(f.filename);
  t.after(() => db.close());
  db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
    INSERT INTO flow_plugins VALUES('dual-candidate', 'repository:${REPOSITORY}', '{"enabled":true}');`);
  f.store.putGlobalConfig({set: {'orca.worktreeDisplayName': false}}, {expectedRevision: 0});
  patch({'candidates.dualCandidate': true, 'review.dispatchEnabled': false});
  const reply = await f.user.message(f.id, {operationKey: 'authoritative-dual', text: '双候选'});
  const request = {...candidate, decision: {count: 2, sequence: reply.sequence}};
  f.state.afterStart = start => {
    if (start.brief.includes('本轮候选 A。')) patch({'candidates.dualCandidate': false});
  };
  assert.equal((await f.main.delegate(f.id, request)).status, 'extension-unavailable');
  f.state.afterStart = undefined;
  assert.equal(f.state.starts.length, 1);
  assert.equal((await f.main.delegate(f.id, request)).status, 'extension-unavailable');
  patch({'candidates.dualCandidate': true});
  const assigned = await f.main.delegate(f.id, request);
  assert.deepEqual(assigned.dualCandidate.candidates.map(item => item.status), ['assigned', 'assigned']);
  assert.equal(f.state.creates.every(tree => !tree.displayName.startsWith('#1 Worker')), true);
  patch({'candidates.dualCandidate': false});
  phase('retired');
  db.exec('DROP TABLE flow_plugins');
  assert.deepEqual((await f.main.delegate(f.id, request)).dualCandidate, assigned.dualCandidate);
  assert.equal(f.state.starts.length, 2);

  await setAgentProfile({role: 'review', repository: REPOSITORY, agent: 'codex', model: 'review-model', effort: 'high'},
    {filename: f.filename});
  const review = {key: 'authoritative-review', kind: 'review', sha: f.baseSha, objective: '核对候选'};
  const heldReview = await f.main.delegate(f.id, review);
  assert.equal(heldReview.status, 'review-disabled');
  patch({'review.dispatchEnabled': true});
  const assignedReview = await f.main.delegate(f.id, review);
  assert.equal(assignedReview.operationId, heldReview.operationId);
  assert.deepEqual([assignedReview.status, assignedReview.agent, assignedReview.model, assignedReview.effort],
    ['assigned', 'codex', 'review-model', 'high']);
});

test('authoritative B reservation without a native launch rechecks the switch on same-key retry', async t => {
  const f = await fixture(t);
  const {projectId} = f.store.projectIdentity(REPOSITORY);
  const patch = set => f.store.putContainerConfigOverride(projectId, 'single-pr-default', {set},
    {expectedRevision: f.store.containerConfigOverride(projectId, 'single-pr-default').revision});
  f.store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
  f.store.putGlobalConfig({set: {'orca.worktreeDisplayName': false}}, {expectedRevision: 0});
  patch({'candidates.dualCandidate': true});
  const choice = await f.user.message(f.id, {operationKey: 'reserve-b-before-launch', text: '双候选'});
  const request = {...candidate, decision: {count: 2, sequence: choice.sequence}};
  f.state.afterStart = start => {
    if (start.brief.includes('本轮候选 A。')) f.state.failNextSessionList = 1;
  };

  const first = await f.main.delegate(f.id, request);
  f.state.afterStart = undefined;
  assert.equal(first.status, 'dual-candidate');
  assert.deepEqual(first.dualCandidate.candidates.map(item => item.status), ['assigned', 'pending-reconciliation']);
  const reservedB = f.store.issueDelegations(f.id).find(item => item.slot === 'B');
  assert.ok(reservedB);
  assert.equal(reservedB.status, 'pending-reconciliation');
  const bClaim = await readWorktreeWriter(reservedB.target.path,
    {repository: REPOSITORY, workspaceIdentity: reservedB.target.identity});
  assert.equal(bClaim.operation.launchState, 'reserved');
  assert.equal(f.state.starts.length, 1, 'the first native worker dispatch is A only');

  patch({'candidates.dualCandidate': false});
  const retry = await f.main.delegate(f.id, request);
  assert.equal(retry.status, 'extension-unavailable');
  const unchangedClaim = await readWorktreeWriter(reservedB.target.path,
    {repository: REPOSITORY, workspaceIdentity: reservedB.target.identity});
  assert.equal(unchangedClaim.operation.launchState, 'reserved');
  assert.equal(f.state.starts.length, 1, 'disabled B must not cross the native launch boundary');

  patch({'candidates.dualCandidate': true});
  f.state.holdB = true;
  const lostReceipt = await f.main.delegate(f.id, request);
  assert.equal(lostReceipt.status, 'dual-candidate');
  assert.equal(lostReceipt.dualCandidate.candidates[1].status, 'pending-reconciliation');
  const attemptedClaim = await readWorktreeWriter(reservedB.target.path,
    {repository: REPOSITORY, workspaceIdentity: reservedB.target.identity});
  assert.equal(attemptedClaim.operation.launchState, 'attempted');
  assert.equal(f.state.starts.length, 2);

  patch({'candidates.dualCandidate': false});
  f.state.holdB = false;
  const resumed = await f.main.delegate(f.id, request);
  assert.equal(resumed.status, 'dual-candidate');
  assert.equal(resumed.dualCandidate.candidates[1].operationId, reservedB.operationId);
  assert.equal(resumed.dualCandidate.candidates[1].status, 'assigned');
  assert.equal(f.state.starts.length, 2);
});

test('#113: 冻结 A/B、停用续办、归集原回执并交回所选版本', async t => {
  const f = await fixture(t);
  f.store.putObserverConfig(f.id, {enabled: false});
  await f.setDual(true);
  const excess = await f.user.message(f.id, {operationKey: 'three', text: '做三个独立候选'});
  await fails(f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: excess.sequence}}), 'unsupported-candidate-count');
  assert.equal(f.state.starts.length, 0);

  const reply = await f.user.message(f.id, {operationKey: 'double', text: '双候选'});
  const command = {...candidate, decision: {count: 2, sequence: reply.sequence}};
  f.state.holdB = true;
  let duringDispatch;
  f.state.afterStart = async start => {
    if (start.brief.includes('本轮候选 A。')) {
      const {rounds: [round]} = await f.main.delegations(f.id);
      duringDispatch = round.dualCandidate;
    } else if (start.brief.includes('本轮候选 B。')) {
      await f.setDual(false);
    }
  };
  try {
    const started = await f.main.delegate(f.id, command);
    assert.equal(started.status, 'dual-candidate');
    assert.deepEqual(started.dualCandidate.candidates.map(item => item.status), ['assigned', 'pending-reconciliation']);
    assert.equal(duringDispatch.decision.ref.eventId, reply.eventId);
    assert.deepEqual(duringDispatch.candidates.map(item => item.status), ['reserved', 'not-dispatched']);
  } finally {
    f.state.afterStart = undefined;
  }
  const current = async () => (await f.main.delegations(f.id)).rounds.find(item => item.round === command.round).dualCandidate;
  const [a, missedB] = (await current()).candidates;
  assert.equal(await f.git(a.worktree.path, 'rev-parse', 'HEAD'), f.baseSha);
  assert.equal(await f.git(missedB.worktree.path, 'rev-parse', 'HEAD'), f.baseSha);
  assert.notEqual(a.worktree.id, missedB.worktree.id);
  const nextChoice = await f.user.message(f.id, {operationKey: 'second-round', text: '双候选'});
  assert.equal((await f.main.delegate(f.id, {...command, key: 'next-round', round: 'r2',
    decision: {count: 2, sequence: nextChoice.sequence}})).status, 'extension-unavailable');
  assert.deepEqual((await f.main.delegate(f.id, command)).dualCandidate, await current());
  assert.equal(f.state.starts.length, 2);
  f.state.holdB = false;
  const {dualCandidate: resumed} = await f.main.delegate(f.id, candidate);
  const b = resumed.candidates[1];
  assert.equal(b.operationId, missedB.operationId);
  assert.equal(b.worktree.id, missedB.worktree.id);
  assert.notEqual(b.assignee.sessionId, a.assignee.sessionId);
  await f.setDual(true);
  assert.deepEqual((await f.main.delegate(f.id, command)).dualCandidate, resumed);
  assert.equal(f.state.creates.length, 2);
  assert.equal(f.state.starts.length, 2);

  async function commitAt(tree, label) {
    await mkdir(path.join(tree, 'src'), {recursive: true});
    await writeFile(path.join(tree, 'src/main.mjs'), `export const value = '${label}';\n`);
    await f.git(tree, 'add', 'src/main.mjs');
    await f.git(tree, 'commit', '-m', label);
    return f.git(tree, 'rev-parse', 'HEAD');
  }
  function report(item, sequence, state, note, {sha, artifact} = {}) {
    const {runId, taskId, dispatchId, sessionId, sender} = item.assignee;
    const id = 'dual-report-' + sequence;
    f.state.mail.push({id, sequence, run_id: runId, to_handle: 'run:' + runId,
      from_handle: sender?.handle ?? 'orca_session_id:' + sessionId, subject: WORKER_REPORT_SUBJECT,
      type: state === 'done' ? 'worker_done' : 'status',
      payload: JSON.stringify({taskId, dispatchId, ...(state === 'done' && {outcome: 'succeeded'})}),
      body: JSON.stringify({key: id, delegationId: item.operationId,
        report: {sessionId, state, note, outputs: artifact ? [{kind: 'artifact', reference: artifact}] : []},
        ...(sha && {candidate: `XIESHU_CANDIDATE ${f.id} ${sha}`})})});
    return f.main.collectWorkerReports(f.id, {messageId: id});
  }
  const shaA = await commitAt(a.worktree.path, 'A');
  const shaB = await commitAt(b.worktree.path, 'B');
  await report(a, 2, 'done', 'AC1、AC2 通过', {sha: shaA, artifact: 'A-test.log'});
  await report(a, 1, 'checkpoint', '旧进展晚到');
  await report(b, 3, 'stuck', '待补 B 的测试');
  assert.equal((await f.main.collectWorkerReports(f.id, {messageId: 'dual-report-2'})).duplicates, 1);
  const evidence = (await current()).candidates;
  assert.deepEqual(evidence.map(item => [item.status, item.unfinished]), [['done', []], ['stuck', ['待补 B 的测试']]]);
  assert.deepEqual(evidence[0].evidence.map(item => item.state), ['checkpoint', 'done']);
  assert.equal(evidence[0].sha, shaA);
  assert.equal(evidence[0].outputs[0].reference, 'A-test.log');
  const pick = {kind: 'candidate-selection', key: 'pick-a', round: candidate.round, sha: shaA, source: 'A'};
  await fails(f.other.delegate(f.id, pick), 'scope-denied');
  await fails(f.main.delegate(f.id, {...pick, sha: shaB}), 'candidate-source-unconfirmed');
  const picked = await f.main.delegate(f.id, pick);
  assert.equal(picked.status, 'candidate-selected');
  assert.equal(picked.selected.sources[0].operationId, a.operationId);
  assert.equal(picked.selected.sha, shaA);
  assert.deepEqual((await current()).selected, picked.selected);
  assert.equal((await f.main.delegate(f.id, command)).dualCandidate.candidates[1].status, 'stuck');
  assert.equal(f.state.starts.length, 2);
  await report(b, 4, 'done', 'AC1、AC2 通过', {sha: shaB});
  const parent = f.trees.find(tree => tree.linkedIssue === 1 && !tree.parentWorktreeId);
  const shaC = await commitAt(parent.path, 'C');
  const integrate = {...pick, key: 'integrate', sha: shaC, source: 'C'};
  await fails(f.main.delegate(f.id, {...integrate, sha: shaB}), 'candidate-selection-outside-ref');
  const integrated = await f.main.delegate(f.id, integrate);
  assert.deepEqual(integrated.selected.sources.map(item => [item.slot, item.operationId, item.sha]),
    [['A', a.operationId, shaA], ['B', b.operationId, shaB]]);
  assert.deepEqual(await f.main.delegate(f.id, integrate), integrated);
  assert.equal((await f.main.delegate(f.id, pick)).status, 'selection-superseded');
  assert.deepEqual((await current()).selected, integrated.selected);
  assert.equal(f.state.starts.length, 2);
  const review = await f.main.delegate(f.id, {kind: 'review', key: 'review-selected', sha: integrated.selected.sha,
    objective: '核对共同验收目标', review: {source: '整合 A、B 为 C'}});
  assert.equal(review.status, 'assigned');
  assert.equal(review.scope.baseSha, shaC);
  assert.equal(review.scope.review.mode, 'full');
  assert.deepEqual((await f.main.delegations(f.id)).delegations.filter(item => item.scope.kind === 'review')
    .map(item => item.scope.baseSha), [shaC]);
});

test('AC6: ordinary work and a Reviewer use the same ownership, path authorization and reconciliation', async t => {
  const f = await fixture(t);
  const testWork = await f.main.delegate(f.id, worker);
  assert.equal(testWork.status, 'assigned');
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = {key: 'review', kind: 'review', objective: '检查指定候选的回归与验收证据', sha, paths: worker.paths};
  await fails(f.other.delegate(f.otherId, review), 'delegation-outside-ref');
  await fails(f.main.delegate(f.id, {...review, paths: ['other.mjs']}), 'delegation-outside-scope');
  f.state.loseStart = true;
  f.state.holdReadback = true;
  const pending = await f.main.delegate(f.id, review);
  assert.equal(pending.status, 'pending-reconciliation');
  f.state.holdReadback = false;
  const assigned = await f.main.delegate(f.id, review);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.operationId, pending.operationId);
  assert.deepEqual(assigned.owner, testWork.owner);
  assert.equal(assigned.scope.baseSha, sha);
  assert.equal(assigned.scope.kind, 'review');
  assert.notEqual(assigned.assignee.sessionId, testWork.assignee.sessionId);
  assert.equal(f.state.starts.length, 2);
});

test('#112 AC1–AC4: only the original main session receives the full review of selected A or integrated C', async t => {
  const f = await fixture(t);
  const choice = await f.user.message(f.id, {operationKey: 'choose-two', text: '双候选'});
  await f.setDual(true);
  const {dualCandidate: {candidates: [a, b]}} = await f.main.delegate(f.id,
    {...candidate, decision: {count: 2, sequence: choice.sequence}});
  await f.setDual(false);
  const parent = f.trees.find(tree => tree.linkedIssue === 1 && !tree.parentWorktreeId).path;
  const program = compare => [
    'export function average(total, count) {',
    `  if (count ${compare} 0) throw new RangeError('count');`,
    '  return total / count;',
    '}',
  ].join('\n') + '\n';
  async function version(tree, body, message) {
    await mkdir(path.join(tree, 'src'), {recursive: true});
    await writeFile(path.join(tree, 'src/main.mjs'), body);
    await f.git(tree, 'add', 'src/main.mjs');
    await f.git(tree, 'commit', '-m', message);
    return f.git(tree, 'rev-parse', 'HEAD');
  }
  const shaA = await version(a.worktree.path, program('<'), 'A');
  const shaB = await version(b.worktree.path, program('<='), 'B');
  const requestA = {key: 'review-a', kind: 'review', objective: 'AC1 校验 count 为零与负数的平均值', sha: shaA,
    review: {required: true, source: '比较后选定 A'}};
  const reviewA = await f.main.delegate(f.id, requestA);
  assert.equal(reviewA.status, 'assigned');
  assert.equal(reviewA.scope.baseSha, shaA);
  assert.equal(reviewA.scope.review.diffBaseSha, f.baseSha);
  assert.ok(![MAIN, a.assignee.sessionId, b.assignee.sessionId].includes(reviewA.assignee.sessionId));
  const brief = f.state.starts.find(start => start.sessionId === reviewA.assignee.sessionId).brief;
  assert.ok(brief.includes(f.baseSha + '...' + shaA));
  assert.match(brief, /反证/);
  assert.deepEqual(await runStopGuardHook({agent: 'codex', filename: f.filename, stdinText: JSON.stringify({
    cwd: reviewA.worktree.path, hook_event_name: 'Stop', session_id: reviewA.assignee.sessionId, last_assistant_message: '审查已提交',
  })}), {action: 'allow'});
  assert.deepEqual((await f.main.delegations(f.id)).review, {
    operationId: reviewA.operationId, sha: shaA, selectedSha: shaA, required: true, enabled: true,
    status: 'awaiting-review', reason: 'missing-conclusion',
  });
  assert.deepEqual((await f.main.delegations(f.id)).delegations.filter(item => item.scope.kind === 'review')
    .map(item => item.scope.baseSha), [shaA]);

  const diff = await f.git(parent, 'diff', f.baseSha + '...' + shaA);
  assert.match(diff, /^\+  return total \/ count;$/mu);
  async function readAverage(sha) {
    const contents = await f.git(parent, 'show', sha + ':src/main.mjs');
    return (await import('data:text/javascript,' + encodeURIComponent(contents))).average;
  }
  const average = await readAverage(shaA);
  assert.equal(average(10, 0), Infinity);
  assert.throws(() => average(10, -1), RangeError);
  const finding = {path: 'src/main.mjs', line: 3, side: 'candidate', trigger: 'average(10, 0)',
    impact: '返回 Infinity', evidence: '读取候选 src/main.mjs 并执行 average(10, 0)',
    counterevidence: '第 2 行保护只覆盖负数，count 为零仍进入除法'};
  const dismissed = {suspicion: '负数也进入除法', evidence: '第 2 行在 average(10, -1) 抛出 RangeError'};
  const checks = [{criterion: 'AC1', result: '零进入除法，负数被拦截', evidence: '按固定提交读回并运行最小示例'}];
  async function submit(record, body = {}, {from, subject = REVIEW_REPORT_SUBJECT} = {}) {
    const {runId, taskId, dispatchId, sessionId} = record.assignee;
    const sequence = f.state.mail.length + 1;
    const id = 'review-mail-' + sequence;
    f.state.mail.push({id, sequence, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + (from ?? sessionId), type: 'worker_done', subject,
      payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      body: JSON.stringify({delegationId: record.operationId, sessionId, sha: record.scope?.baseSha, checks, findings: [], ...body})});
    return f.main.collectWorkerReports(f.id, {messageId: id});
  }
  await fails(submit(reviewA, {}, {from: a.assignee.sessionId}), 'report-owner-mismatch');
  await fails(submit(a, {sha: shaA}), 'review-owner-mismatch');
  await fails(submit(reviewA, {delegationId: b.operationId}), 'review-owner-mismatch');
  await fails(submit(reviewA, {sessionId: MAIN}), 'review-owner-mismatch');
  await fails(submit(reviewA, {sha: shaB}), 'wrong-review-sha');
  await fails(submit(reviewA, {findings: [{...finding, counterevidence: ''}]}), 'invalid-review-text');
  await fails(submit(reviewA, {}, {subject: '普通交卷'}), 'review-conclusion-required');
  assert.equal((await f.main.delegations(f.id)).review.status, 'awaiting-review');
  assert.equal((await submit(reviewA, {findings: [finding], dismissed: [dismissed]})).received, 1);
  assert.equal((await submit(reviewA, {findings: [finding], dismissed: [dismissed]})).duplicates, 1);
  await fails(submit(reviewA), 'review-conclusion-conflict');
  const readA = await f.main.delegations(f.id);
  assert.equal(readA.review.status, 'completed');
  const originalReceipt = readA.delegations.find(item => item.operationId === reviewA.operationId).reviewReceipt;
  assert.equal(originalReceipt.conclusion.sha, shaA);
  assert.equal(originalReceipt.conclusion.delegationId, reviewA.operationId);
  assert.deepEqual(originalReceipt.conclusion.findings, [{...finding, severity: 'blocking'}]);
  assert.deepEqual(originalReceipt.conclusion.dismissed, [dismissed]);
  assert.equal(originalReceipt.source.dispatchId, reviewA.assignee.dispatchId);
  await fails(f.user.delegations(f.id), 'scope-denied');
  const reader = await f.client('reader', {threadId: f.id, issue: 1});
  await fails(reader.delegations(f.id), 'scope-denied');
  await fails(f.other.delegations(f.id), 'scope-denied');
  assert.deepEqual((await reader.workerReports(f.id)).reports, []);
  assert.ok(!(await f.user.view(f.id)).events.some(event => JSON.stringify(event).includes('Infinity')));

  const focus = await f.main.delegate(f.id, {key: 'compare-b', kind: 'review', objective: '核对 B 的 count 保护',
    sha: shaB, review: {mode: 'focused'}});
  const averageB = await readAverage(shaB);
  assert.throws(() => averageB(10, 0), RangeError);
  const guarded = [{criterion: 'AC1', result: '零和负数都被拦截', evidence: '固定差异第 2 行与实测 RangeError'}];
  assert.equal((await submit(focus, {checks: guarded})).received, 1);
  assert.equal((await f.main.delegations(f.id)).review.selectedSha, shaA);

  const shaC = await version(parent, program('<=') + '// Integrated result\n', 'C integrates A and B');
  const averageC = await readAverage(shaC);
  assert.throws(() => averageC(10, 0), RangeError);
  const reviewC = await f.main.delegate(f.id, {...requestA, key: 'review-c', sha: shaC, review: {source: '整合 A、B 得到 C'}});
  assert.equal(reviewC.status, 'assigned');
  const waiting = await f.main.delegations(f.id);
  assert.equal(waiting.review.selectedSha, shaC);
  assert.equal(waiting.review.required, true);
  assert.equal(waiting.review.status, 'awaiting-review');
  assert.deepEqual(waiting.delegations.filter(item => item.slot).map(item => item.slot).sort(), ['A', 'B']);
  assert.deepEqual(waiting.delegations.filter(item => item.scope.review?.mode === 'full').map(item => item.scope.baseSha), [shaA, shaC]);
  assert.equal((await f.main.delegate(f.id, requestA)).status, 'review-superseded');
  await fails(submit(reviewC, {sha: shaB}), 'wrong-review-sha');
  assert.equal((await submit(reviewC, {checks: guarded})).received, 1);
  const completed = await f.main.delegations(f.id);
  assert.equal(completed.review.status, 'completed');
  assert.equal(completed.review.selectedSha, shaC);
  assert.deepEqual(completed.delegations.find(item => item.operationId === reviewC.operationId).reviewReceipt.conclusion.findings, []);
  assert.deepEqual(completed.delegations.find(item => item.operationId === reviewA.operationId).reviewReceipt, originalReceipt);
  assert.equal(f.state.starts.length, 5);
});

test('#145 AC1–AC2: 简报写明字段上限，超限可按字段修正并由同一委托补交结论', async t => {
  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = await f.main.delegate(f.id, {key: 'review-145', kind: 'review', objective: '核对 #145 的审查交卷通道', sha});
  assert.equal(review.status, 'assigned');
  const brief = f.state.starts.find(start => start.sessionId === review.assignee.sessionId).brief;
  assert.match(brief, /criterion 不超过 300 字符/u);
  assert.match(brief, /其余文本字段各不超过 1000 字符/u);
  assert.match(brief, /checks 为 1 至 30 项/u);
  assert.match(brief, /status 邮件重投/u);

  const conclusion = {delegationId: review.operationId, sessionId: review.assignee.sessionId, sha,
    checks: [{criterion: 'AC1', result: '上限内的结论一次通过', evidence: '按固定提交回读'}], findings: [], dismissed: []};
  function mail(body, {type = 'worker_done', outcome = 'succeeded'} = {}) {
    const {runId, taskId, dispatchId, sessionId} = review.assignee;
    const sequence = f.state.mail.length + 1;
    const id = 'review-145-mail-' + sequence;
    f.state.mail.push({id, sequence, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + sessionId, type, subject: REVIEW_REPORT_SUBJECT,
      payload: JSON.stringify({taskId, dispatchId, ...(type === 'worker_done' && {outcome})}),
      body: JSON.stringify(body)});
    return id;
  }

  const oversized = mail({...conclusion, checks: [{criterion: 'AC1', result: '通过', evidence: '长'.repeat(1618)}]});
  await assert.rejects(f.main.collectWorkerReports(f.id, {messageId: oversized}),
    {code: 'invalid-review-text', field: '核对证据', limit: 1000, actual: 1618,
      message: /核对证据.*不超过 1000 字符.*当前 1618 字符/u});
  const bulk = await f.main.collectWorkerReports(f.id);
  assert.deepEqual(bulk.rejected, [{messageId: oversized, type: 'worker_done', code: 'invalid-review-text',
    error: '核对证据须为不超过 1000 字符的非空文本（当前 1618 字符）', field: '核对证据', limit: 1000, actual: 1618}]);
  assert.equal((await f.main.delegations(f.id)).review.status, 'awaiting-review');

  // 原派发结束后 worker_done 被上游拒发：同一委托用 status 邮件补交修正后的结论，不新建委托记录。
  const resubmit = mail(conclusion, {type: 'status'});
  assert.equal((await f.main.collectWorkerReports(f.id, {messageId: resubmit})).received, 1);
  const completed = await f.main.delegations(f.id);
  assert.equal(completed.review.status, 'completed');
  assert.equal(completed.review.selectedSha, sha);
  assert.equal(completed.delegations.filter(item => item.scope.kind === 'review').length, 1);
  const receipt = completed.delegations.find(item => item.operationId === review.operationId).reviewReceipt;
  assert.equal(receipt.conclusion.delegationId, review.operationId);
  assert.equal(receipt.conclusion.checks[0].evidence, '按固定提交回读');
  assert.equal(receipt.source.messageId, resubmit);
  await fails(f.main.delegate(f.id, {action: 'withdraw', delegationId: review.operationId}), 'review-conclusion-recorded');
});

test('#180 AC5: 审查简报要求核对活文档是否随代码同步，并把历史过程快照排除在外', async t => {
  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = await f.main.delegate(f.id, {key: 'review-180', kind: 'review', objective: '核对 #180 的活文档防漂移条款', sha});
  assert.equal(review.status, 'assigned');
  const brief = f.state.starts.find(start => start.sessionId === review.assignee.sessionId).brief;
  assert.match(brief, /改动涉及对外 CLI 用法、模块职责、插件边界或架构约束时，对照本次 diff 确认 `README\.md`、`docs\/how-to\/`、`docs\/reference\/` 等对应活文档已同步/u);
  assert.match(brief, /有漂移的记为具体 finding，path 与 line 锚定引入变化的改动行，impact 写明未同步的文档/u);
  assert.match(brief, /`\.scratch\/` 与 `docs\/history\/` 是历史过程快照，不要求回头修改，也不作为漂移上报/u);
});

test('审查简报要求核对活文档防膨胀与可机械判定约束下沉', async t => {
  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = await f.main.delegate(f.id, {key: 'review-anti-bloat', kind: 'review', objective: '核对活文档防膨胀审查条款', sha});
  assert.equal(review.status, 'assigned');
  const brief = f.state.starts.find(start => start.sessionId === review.assignee.sessionId).brief;
  assert.match(brief, /核对活文档防膨胀/u);
  assert.match(brief, /下沉为测试、架构检查或 Hook/u);
  assert.match(brief, /指向主落点的简短链接/u);
});

test('#145 AC3: 未完成的审查委托可撤回且重复撤回幂等，重新派发沿原请求去重', async t => {
  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const request = {key: 'review-withdraw', kind: 'review', objective: '核对可撤回的审查委托', sha};
  const first = await f.main.delegate(f.id, request);
  assert.equal(first.status, 'assigned');
  const withdrawn = await f.main.delegate(f.id, {action: 'withdraw', delegationId: first.operationId});
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(withdrawn.operationId, first.operationId);
  assert.ok(withdrawn.withdrawnAt);
  assert.equal((await f.main.delegate(f.id, {action: 'withdraw', delegationId: first.operationId})).status, 'withdrawn');
  const read = await f.main.delegations(f.id);
  assert.equal(read.delegations.find(item => item.operationId === first.operationId).status, 'withdrawn');
  // 撤回只结束该委托；交付仍按必审要求等待新的结论。
  assert.equal(read.review.status, 'awaiting-review');
  assert.equal(read.review.reason, 'missing-conclusion');
  await fails(f.main.delegate(f.id, {action: 'withdraw', delegationId: 'missing-delegation'}), 'delegation-not-found');
  await fails(f.other.delegate(f.id, {action: 'withdraw', delegationId: first.operationId}), 'scope-denied');
  // 已撤回的委托不再接收晚到的结论。
  const lateSequence = f.state.mail.length + 1;
  const lateId = 'review-withdraw-late-' + lateSequence;
  const {runId, taskId, dispatchId, sessionId} = first.assignee;
  f.state.mail.push({id: lateId, sequence: lateSequence, run_id: runId, to_handle: 'run:' + runId,
    from_handle: 'orca_session_id:' + sessionId, type: 'status', subject: REVIEW_REPORT_SUBJECT,
    payload: JSON.stringify({taskId, dispatchId}),
    body: JSON.stringify({delegationId: first.operationId, sessionId, sha,
      checks: [{criterion: 'AC1', result: '晚到结论', evidence: '撤回后重投'}], findings: [], dismissed: []})});
  await fails(f.main.collectWorkerReports(f.id, {messageId: lateId}), 'worker-report-not-found');

  const redelegated = await f.main.delegate(f.id, request);
  assert.equal(redelegated.status, 'assigned');
  assert.notEqual(redelegated.operationId, first.operationId);
  assert.equal(f.state.starts.length, 2);
  assert.equal((await f.main.delegate(f.id, request)).operationId, redelegated.operationId);
  assert.equal(f.state.starts.length, 2);

  const ordinary = await f.main.delegate(f.id, worker);
  await fails(f.main.delegate(f.id, {action: 'withdraw', delegationId: ordinary.operationId}),
    'delegation-action-unsupported');
});

test('AC6: a terminal Worker is confirmed by the original durable input and target session', async t => {
  const f = await fixture(t);
  f.state.terminal = true;
  f.state.holdReadback = true;
  const pending = await f.main.delegate(f.id, worker);
  assert.equal(pending.status, 'pending-reconciliation');
  assert.equal(pending.receipt.requestId, f.state.starts[0].requestId);
  f.state.holdReadback = false;
  const assigned = await f.main.delegate(f.id, worker);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.assignee.sessionId, f.state.starts[0].sessionId);
  assert.equal(assigned.assignee.worktreeId, assigned.worktree.id);
  assert.deepEqual(assigned.assignee.sender, {handle: f.state.starts[0].assigneeHandle, paneKey: f.state.starts[0].paneKey});
  assert.match(f.state.starts[0].brief, /协枢 Worker 报告/);
  assert.equal(f.state.starts.length, 1);
});

test('AC4/AC5: original message semantics reject negated, listed and excess quantities', async t => {
  const f = await fixture(t);
  const message = (operationKey, text) => f.user.message(f.id, {operationKey, text});
  const cited = (reply, count, quote) => ({...candidate, decision: {count, sequence: reply.sequence, quote}});

  const negative = await message('negative', '本轮不要双候选，只做单候选');
  assert.equal(candidateCountFromMessage('本轮不要双候选，只做单候选', '单候选'), 1);
  await fails(f.main.delegate(f.id, cited(negative, 2, '双候选')), 'candidate-choice-unconfirmed');
  const options = await message('options', '可选方案包括单候选、双候选');
  await fails(f.main.delegate(f.id, cited(options, 2, '双候选')), 'candidate-choice-unconfirmed');
  assert.equal(f.state.starts.length, 0);

  const serial = await message('serial', '按依赖串行以 Codex 单候选开工');
  const assigned = await f.main.delegate(f.id, cited(serial, 1, '单候选'));
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.decision.ref.eventId, serial.eventId);
  const notAnAmendment = await message('negative-amendment', '本轮不要双候选，只做单候选');
  await fails(f.main.delegate(f.id, cited(notAnAmendment, 2, '双候选')), 'candidate-choice-unconfirmed');
  const listAmendment = await message('listed-amendment', '在单候选和双候选之间还没有选');
  await fails(f.main.delegate(f.id, cited(listAmendment, 2, '双候选')), 'candidate-choice-unconfirmed');
  const tooMany = await message('three', '本轮请做三份独立候选');
  await fails(f.main.delegate(f.id, cited(tooMany, 3, '三份独立候选')), 'unsupported-candidate-count');
  await fails(f.main.delegate(f.id, cited(tooMany, 2, '三份独立候选')), 'unsupported-candidate-count');
  const reread = await f.main.delegations(f.id);
  assert.equal(reread.delegations.length, 1);
  assert.equal(reread.delegations[0].operationId, assigned.operationId);
  assert.deepEqual(reread.rounds[0].decisions.map(item => item.count), [1]);
  assert.deepEqual((await f.user.view(f.id)).requests, []);
  assert.equal(f.state.starts.length, 1);

  const next = {...candidate, round: 'r2', key: 'next'};
  const nextQuestion = await f.main.delegate(f.id, next);
  assert.equal(nextQuestion.status, 'awaiting-choice');
  assert.equal(f.state.starts.length, 1);
});

const fullApproval = '批准五张定稿，先 #110，按依赖串行以 Codex 单候选开工';
const quotedQuestion = '> 协枢按每张卡的具体版本登记开工。对 [这五张定稿卡](review.md)，你批准以下哪一项？PR 合并仍按各自的完整 SHA 单独办理。';
for (const [format, text] of [
  ['完整批准原句', fullApproval],
  ['引用前一问后明确答复', quotedQuestion + '\n\n' + fullApproval],
]) {
  test('AC4: ' + format + '经原会话入口沿用单候选，零重复提问', async t => {
    const f = await fixture(t);
    putSetting(f.store, 'interaction.operatorChannel', 'main-agent');
    const reply = await f.main.message(f.id, {operationKey: 'approval', text}, {entry: 'main-agent'});
    const input = {...candidate, decision: {count: 1, sequence: reply.sequence, quote: '单候选'}};
    const result = await f.main.delegate(f.id, input);
    assert.equal(result.status, 'assigned');
    assert.equal(result.decision.ref.eventId, reply.eventId);
    assert.equal((await f.main.delegate(f.id, input)).operationId, result.operationId);
    assert.deepEqual((await f.main.view(f.id)).requests, []);
    assert.equal(f.state.starts.length, 1);
  });
}

test('AC4/AC5: quoted, historical, hypothetical and listed quantities cannot authorize a current dispatch', async t => {
  const f = await fixture(t);
  const references = [
    '> 本轮请做双候选\n> 也可以选单候选。\n\n批准五张定稿，先 #110',
    '> 引用上轮的答复\n本轮请做双候选',
    '```\n本轮请做双候选\n```\n\n批准五张定稿',
    '上一轮选择双候选，本轮先完成定稿',
    '上次说过，做双候选',
    '我之前说过，做双候选',
    '如果模板允许，改成双候选',
    '假设要开工，改为双候选',
    '选项有两种，可以单候选，也可以双候选',
    '举例，做双候选',
    '这个是示例，做双候选',
  ];
  for (const [index, text] of references.entries()) {
    const reply = await f.user.message(f.id, {operationKey: 'unconfirmed-' + index, text});
    await fails(f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: reply.sequence, quote: '双候选'}}),
      'candidate-choice-unconfirmed');
  }
  assert.equal(f.state.starts.length, 0);
  assert.deepEqual((await f.main.delegations(f.id)).rounds, []);

  const explicit = await f.user.message(f.id, {operationKey: 'current-with-history',
    text: '> 本轮请做双候选\n\n上一轮试过双候选，本轮只做单候选'});
  const result = await f.main.delegate(f.id, {...candidate, decision: {count: 1, sequence: explicit.sequence}});
  assert.equal(result.status, 'assigned');
  assert.equal(f.state.starts.length, 1);
});

test('#124: 候选委托随 writer claim 登记任务绑定，源仓里的项目级钩子只拦候选树', async t => {
  const claims = async f => {
    const db = new DatabaseSync(path.join(f.root, '.git', 'xieshu-v2', 'writer-claims.sqlite'), {readOnly: true});
    try {
      return db.prepare(`SELECT o.slice_id AS sliceId, o.phase, o.workflow_id AS workflowId, b.role, b.base_sha AS baseSha,
        b.path_policy AS pathPolicy FROM writer_operations o LEFT JOIN writer_bindings b ON b.operation_id=o.operation_id
        ORDER BY o.rowid`).all().map(row => ({...row, pathPolicy: row.pathPolicy && JSON.parse(row.pathPolicy)}));
    } finally { db.close(); }
  };
  const f = await fixture(t, {enableHooks: true});
  await projectGitHooks('install', f.project, {run: f.run, filename: f.filename});
  await writeFile(path.join(f.root, '.git/xieshu-v2/git-hooks-fingerprint.json'), '{}');
  const testWork = await f.main.delegate(f.id, worker);
  assert.equal(testWork.status, 'assigned');
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = await f.main.delegate(f.id, {key: 'review', kind: 'review', objective: '检查指定候选的回归与验收证据', sha, paths: worker.paths});
  assert.equal(review.status, 'assigned');
  // 核对委托与审查树不受管：它们的 claim 不带任务绑定。
  assert.deepEqual((await claims(f)).map(row => row.role), [null, null]);
  const pending = await f.main.delegate(f.id, candidate);
  await f.user.answer(f.id, pending.request.requestId, {operationKey: 'one', answer: {option: '单候选（默认）'}});
  const a = await f.main.delegate(f.id, candidate);
  assert.equal(a.status, 'assigned');
  const rows = await claims(f);
  assert.deepEqual(rows.map(row => [row.sliceId, row.role]),
    [['issue-delegation', null], [REVIEW_WORKSPACE_ROLE, null], ['issue-delegation', 'delivery']]);
  // 绑定取自开工时固定的路径门禁，并按委托范围收紧为严格白名单。
  assert.deepEqual(rows.at(-1).pathPolicy, bindPathPolicy(REPOSITORY, f.id,
    {rules: [{id: 'project.secret', path: 'secret/'}], exceptions: []}, {mode: 'strict', paths: profile.allowedPaths}));
  assert.equal(rows.at(-1).baseSha, f.baseSha);
  assert.equal(rows.at(-1).workflowId, f.id);
  assert.equal(rows.at(-1).phase, 'confirmed');

  // 源仓装上项目级钩子后只有候选树被拦：范围外的文件提交被拒，审查树照常提交。
  await projectGitHooks('install', f.project, {run: f.run, filename: f.filename});
  for (const tree of [a.worktree, review.worktree]) {
    await mkdir(path.join(tree.path, 'docs'));
    await writeFile(path.join(tree.path, 'docs/notes.md'), 'notes\n');
    await f.git(tree.path, 'add', '--', 'docs/notes.md');
  }
  await assert.rejects(f.git(a.worktree.path, 'commit', '-m', 'outside the delegated scope'), /超出该任务的允许范围/);
  await f.git(review.worktree.path, 'commit', '-m', 'review tree is not managed');
});

test('candidate delegation from an open issue verifies the hook closure for its strict prefix pin', async t => {
  const f = await fixture(t, {enableHooks: true, openPathPolicy: true});
  const install = () => projectGitHooks('install', f.project, {run: f.run, filename: f.filename});
  const {hooksPath} = await install();
  await writeFile(path.join(hooksPath, 'src/agents/git-hook-check.mjs'), '// old hook closure\n');
  const request = {...candidate, paths: ['src/']};
  const choice = await f.main.delegate(f.id, request);
  await f.user.answer(f.id, choice.request.requestId, {operationKey: 'one', answer: {option: '单候选（默认）'}});
  const before = f.trees.length;
  await assert.rejects(f.main.delegate(f.id, request), {
    code: 'path-scope-hook-upgrade-required', message: /先运行 .*git-hooks install.*重装/,
  });
  assert.equal(f.trees.length, before);
  assert.equal(f.state.starts.length, 0);
  await install();
  const assigned = await f.main.delegate(f.id, request);
  assert.equal(assigned.status, 'assigned');
  const db = new DatabaseSync(path.join(f.root, '.git/xieshu-v2/writer-claims.sqlite'), {readOnly: true});
  try {
    const pin = JSON.parse(db.prepare('SELECT path_policy FROM writer_bindings').get().path_policy);
    assert.deepEqual([pin.mode, pin.allowlist], ['strict', ['src/']]);
  } finally { db.close(); }
});

test('TD-01a AC1/AC4: review severity contract, threat-model brief, legacy idempotency, and review.reported breakdown', async t => {
  assert.deepEqual(REVIEW_FINDING_SEVERITIES, ['blocking', 'advisory']);
  assert.equal(DEFAULT_REVIEW_FINDING_SEVERITY, 'blocking');
  assert.equal(reviewFindingSeverity({severity: 'advisory'}), 'advisory');
  assert.equal(reviewFindingSeverity({severity: 'blocking'}), 'blocking');
  assert.equal(reviewFindingSeverity({}), 'blocking');
  assert.equal(reviewFindingSeverity(null), 'blocking');
  assert.equal(isBlockingReviewFinding({severity: 'advisory'}), false);
  assert.equal(isBlockingReviewFinding({severity: 'blocking'}), true);
  assert.equal(isBlockingReviewFinding({}), true);

  const sampleBlocking = {path: 'src/main.mjs', line: 1, side: 'candidate', trigger: 't1', impact: 'i1', evidence: 'e1', counterevidence: 'c1'};
  const sampleAdvisory = {path: 'src/main.mjs', line: 2, side: 'candidate', severity: 'advisory', trigger: 't2', impact: 'i2', evidence: 'e2', counterevidence: 'c2'};
  const partitioned = partitionReviewFindings([sampleBlocking, sampleAdvisory]);
  assert.deepEqual(partitioned, {blocking: [sampleBlocking], advisory: [sampleAdvisory]});
  assert.deepEqual(partitionReviewFindings(null), {blocking: [], advisory: []});

  assert.equal(sameReviewConclusion(
    {delegationId: 'd1', findings: [sampleBlocking]},
    {delegationId: 'd1', findings: [{...sampleBlocking, severity: 'blocking'}]},
  ), true);
  assert.equal(sameReviewConclusion(
    {delegationId: 'd1', findings: [sampleBlocking]},
    {delegationId: 'd1', findings: [{...sampleBlocking, severity: 'advisory'}]},
  ), false);

  const f = await fixture(t);
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review severity target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = await f.main.delegate(f.id, {key: 'review-severity', kind: 'review', objective: '核对严重度分级与威胁模型', sha});
  assert.equal(review.status, 'assigned');
  const brief = f.state.starts.find(start => start.sessionId === review.assignee.sessionId).brief;
  assert.match(brief, /blocking.*真实运行路径可达的功能错误/u);
  assert.match(brief, /advisory.*内部受信任 SQLite 字段/u);
  assert.match(brief, /禁止为此强制要求叠加防御性代码/u);
  assert.match(brief, /severity: "blocking" \| "advisory"（省略默认 "blocking"）/u);

  const checks = [{criterion: 'AC1', result: '已核对', evidence: '固定提交回读'}];
  const sendReview = (record, findings) => {
    const {runId, taskId, dispatchId, sessionId} = record.assignee;
    const sequence = f.state.mail.length + 1;
    const id = 'review-severity-mail-' + sequence;
    f.state.mail.push({id, sequence, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + sessionId, type: 'worker_done', subject: REVIEW_REPORT_SUBJECT,
      payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      body: JSON.stringify({delegationId: record.operationId, sessionId, sha: record.scope.baseSha, checks, findings, dismissed: []})});
    return f.main.collectWorkerReports(f.id, {messageId: id});
  };

  for (const badSeverity of ['warning', '', null, 'BLOCKING', 42]) {
    await assert.rejects(sendReview(review, [{...sampleBlocking, severity: badSeverity}]), {
      status: 400,
      code: 'invalid-review-severity',
      message: '审查发现严重度须为 blocking 或 advisory',
    });
  }

  // Simulate legacy SQLite receipt saved without `severity` on its finding: redelivering the same conclusion
  // normalized with default `severity: 'blocking'` must be idempotent (duplicate: true), not 409.
  const stored = f.store.issueDelegations(f.id).find(item => item.operationId === review.operationId);
  f.store.putIssueDelegation({
    ...stored,
    reviewReceipt: {
      conclusion: {
        delegationId: review.operationId,
        sessionId: review.assignee.sessionId,
        sha,
        checks,
        findings: [sampleBlocking],
        dismissed: [],
      },
      source: {
        messageId: 'legacy-msg-1',
        runId: review.assignee.runId,
        taskId: review.assignee.taskId,
        dispatchId: review.assignee.dispatchId,
      },
      receivedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  assert.equal((await sendReview(review, [sampleBlocking])).duplicates, 1);
  assert.equal((await sendReview(review, [{...sampleBlocking, severity: 'blocking'}])).duplicates, 1);
  await assert.rejects(sendReview(review, [{...sampleBlocking, severity: 'advisory'}]), {
    status: 409,
    code: 'review-conclusion-conflict',
  });

  // Fresh review recording mixed findings persists normalized severities and review.reported breakdown counts.
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review mixed target');
  const mixedSha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const mixedReview = await f.main.delegate(f.id, {key: 'review-mixed', kind: 'review', objective: '核对混合严重度计数', sha: mixedSha});
  const mixedFindings = [
    sampleBlocking,
    {...sampleBlocking, line: 4, severity: 'blocking', impact: '显式阻塞'},
    sampleAdvisory,
  ];
  assert.equal((await sendReview(mixedReview, mixedFindings)).received, 1);
  assert.equal((await sendReview(mixedReview, mixedFindings)).duplicates, 1);
  const savedMixed = f.store.issueDelegations(f.id).find(item => item.operationId === mixedReview.operationId);
  assert.deepEqual(savedMixed.reviewReceipt.conclusion.findings.map(item => item.severity), ['blocking', 'blocking', 'advisory']);
  const reported = (await f.user.view(f.id)).events.find(event =>
    event.type === 'review.reported' && event.review.delegationId === mixedReview.operationId);
  assert.deepEqual(reported.review, {
    delegationId: mixedReview.operationId,
    sha: mixedSha,
    findings: 3,
    blockingFindings: 2,
    advisoryFindings: 1,
  });
});

test('TD-01a B2: legacy v1/v2 Runs dispatch strict-findings brief while v3 Runs dispatch blocking/advisory brief', async t => {
  const f = await fixture(t, {background: true});
  const parent = f.trees.find(tree => tree.linkedIssue === 1);

  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'legacy strict candidate');
  const legacySha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const legacyHandoff = {sha: legacySha, reportId: 'report-legacy-v2'};
  const legacyResult = await advanceDeliveryCandidateReview(f.store, f.registration, legacyHandoff, {
    run: f.run,
    observe: async () => legacyHandoff,
    operationKey: 'gate-review-dispatch-legacy',
    respectSeverity: false,
  });
  assert.equal(legacyResult.status, 'assigned');
  const legacyRecord = f.store.issueDelegations(f.id).find(item => item.operationId === legacyResult.operationId);
  assert.equal(legacyRecord.scope.review.respectSeverity, false);
  assert.match(legacyRecord.brief, /本单沿用历史门禁口径：任何写入 findings 的发现都会阻断发布并退回作者返修/u);
  assert.doesNotMatch(legacyRecord.brief, /advisory/i);
  assert.doesNotMatch(legacyRecord.brief, /severity/i);

  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'v3 severity candidate');
  const v3Sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const v3Handoff = {sha: v3Sha, reportId: 'report-v3'};
  const v3Result = await advanceDeliveryCandidateReview(f.store, f.registration, v3Handoff, {
    run: f.run,
    observe: async () => v3Handoff,
    operationKey: 'gate-review-dispatch-v3',
    respectSeverity: true,
  });
  assert.equal(v3Result.status, 'assigned');
  const v3Record = f.store.issueDelegations(f.id).find(item => item.operationId === v3Result.operationId);
  assert.equal(Object.hasOwn(v3Record.scope.review, 'respectSeverity'), false);
  assert.match(v3Record.brief, /blocking.*真实运行路径可达的功能错误/u);
  assert.match(v3Record.brief, /advisory.*但不阻断发布/u);
  assert.match(v3Record.brief, /severity: "blocking" \| "advisory"（省略默认 "blocking"）/u);
});

test('#392 AC2: independent review frozenBrief forwards issueCard scope/excluded and enforces non-expansion red line', async t => {
  // This fixture probes the sender once. Multiple real Git worktrees can outlast that probe on slow hosts.
  const f = await fixture(t, {background: true, monotonicNow: () => 0});
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  const fullCard = {
    scope: '仅修改 src/domain/issue-card.mjs 与 src/control/issue-delegation.mjs',
    excluded: '- 严禁修改 src/engine/\n- 不改数据库表结构',
    acceptance,
  };
  f.registration.intake.issueCard = fullCard;

  // Non-review delegation does not inject review-only scope/excluded sections.
  const testDelegation = await f.main.delegate(f.id, worker);
  assert.equal(testDelegation.status, 'assigned');
  const testBrief = f.store.issueDelegations(f.id).find(item => item.operationId === testDelegation.operationId).brief;
  assert.equal(testBrief.includes('登记时固定的工单范围：'), false);
  assert.equal(testBrief.includes('登记时固定的排除（非目标）：'), false);

  // Delivery review (v3) includes frozen scope, excluded, acceptance, and non-expansion blocking red-line rule.
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review with scope and excluded');
  const sha1 = await f.git(parent.path, 'rev-parse', 'HEAD');
  const handoff1 = {sha: sha1, reportId: 'report-392-1'};
  const assigned1 = await advanceDeliveryCandidateReview(f.store, f.registration, handoff1, {
    run: f.run,
    observe: async () => handoff1,
    operationKey: 'gate-review-392-full',
  });
  assert.equal(assigned1.status, 'assigned');
  const review1 = f.store.issueDelegations(f.id).find(item => item.operationId === assigned1.operationId);
  assert.ok(review1.brief.includes('登记时固定的工单范围：\n> ' + fullCard.scope));
  assert.ok(review1.brief.includes('登记时固定的排除（非目标）：\n> - 严禁修改 src/engine/\n> - 不改数据库表结构'));
  assert.ok(review1.brief.includes('登记时固定的验收条件：\n> AC1 核对固定基线\n> AC2 回报测试证据'));
  assert.match(review1.brief, /严守范围边界：以本单冻结的「范围 \/ 排除（非目标）」为红线.*不得对工单显式排除（非目标）的边界项提出要求扩面的 blocking finding/u);

  // Legacy strict-findings review keeps the red-line rule without introducing advisory/severity wording.
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'legacy review with scope and excluded');
  const shaLegacy = await f.git(parent.path, 'rev-parse', 'HEAD');
  const handoffLegacy = {sha: shaLegacy, reportId: 'report-392-legacy'};
  const assignedLegacy = await advanceDeliveryCandidateReview(f.store, f.registration, handoffLegacy, {
    run: f.run,
    observe: async () => handoffLegacy,
    operationKey: 'gate-review-392-legacy',
    respectSeverity: false,
  });
  assert.equal(assignedLegacy.status, 'assigned');
  const legacyReview = f.store.issueDelegations(f.id).find(item => item.operationId === assignedLegacy.operationId);
  assert.ok(legacyReview.brief.includes('登记时固定的工单范围：\n> ' + fullCard.scope));
  assert.ok(legacyReview.brief.includes('登记时固定的排除（非目标）：\n> - 严禁修改 src/engine/'));
  assert.match(legacyReview.brief, /严守范围边界：以本单冻结的「范围 \/ 排除（非目标）」为红线.*阻断 finding/u);
  assert.doesNotMatch(legacyReview.brief, /advisory/i);
  assert.doesNotMatch(legacyReview.brief, /severity/i);

  // Card without excluded still forwards scope and omits the excluded header cleanly.
  f.registration.intake.issueCard = {scope: fullCard.scope, acceptance};
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review scope only');
  const sha2 = await f.git(parent.path, 'rev-parse', 'HEAD');
  const scopeOnly = await f.main.delegate(f.id, {key: 'review-392-scope-only', kind: 'review', sha: sha2, objective: '仅核对范围透传'});
  assert.equal(scopeOnly.status, 'assigned');
  const review2 = f.store.issueDelegations(f.id).find(item => item.operationId === scopeOnly.operationId);
  assert.ok(review2.brief.includes('登记时固定的工单范围：\n> ' + fullCard.scope));
  assert.equal(review2.brief.includes('登记时固定的排除（非目标）：'), false);

  // Oversized scope/excluded sections are clipped safely without splitting UTF-16 surrogate pairs.
  const oversized = 'A'.repeat(5999) + '😀' + 'Z'.repeat(50);
  f.registration.intake.issueCard = {scope: oversized, excluded: oversized, acceptance};
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review oversized sections');
  const sha3 = await f.git(parent.path, 'rev-parse', 'HEAD');
  const clipped = await f.main.delegate(f.id, {key: 'review-392-clipped', kind: 'review', sha: sha3, objective: '核对超长截断'});
  assert.equal(clipped.status, 'assigned');
  const review3 = f.store.issueDelegations(f.id).find(item => item.operationId === clipped.operationId);
  assert.equal((review3.brief.match(/…（内容已截断，完整正文以登记工单为准）/g) ?? []).length, 2);
  assert.equal(review3.brief.includes('\uD83D\n'), false);
  assert.equal(review3.brief.includes('Z'.repeat(50)), false);

  // End-to-end: issueCard parsed from an Issue with fenced Out of Scope paths forwards them into review frozenBrief.
  const parsedWithFence = issueCard(REPOSITORY, 1, {
    title: 'Fenced out of scope',
    body: [
      '## 目标', '修复审查范围透传',
      '## 范围', fullCard.scope,
      '## 验收条件', '- AC1: 保留围栏排除路径',
      '## Out of Scope', '~~~text', 'src/engine/**', '~~~',
    ].join('\n'),
  });
  assert.equal(parsedWithFence.excluded, '~~~text\nsrc/engine/**\n~~~');
  f.registration.intake.issueCard = parsedWithFence;
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review fenced excluded');
  const sha4 = await f.git(parent.path, 'rev-parse', 'HEAD');
  const fencedReview = await f.main.delegate(f.id, {key: 'review-392-fenced', kind: 'review', sha: sha4, objective: '核对围栏排除路径透传'});
  assert.equal(fencedReview.status, 'assigned');
  const review4 = f.store.issueDelegations(f.id).find(item => item.operationId === fencedReview.operationId);
  assert.ok(review4.brief.includes('登记时固定的排除（非目标）：\n> ~~~text\n> src/engine/**\n> ~~~'));

  // End-to-end: ### 方案 nested inside ## 排除 stays in excluded (never hijacks solution) and reaches review frozenBrief.
  const parsedNestedSubheading = issueCard(REPOSITORY, 1, {
    title: 'Nested subheading under excluded',
    body: [
      '## 目标', '修复审查范围透传',
      '## 范围', fullCard.scope,
      '## 验收条件', '- AC1: 保留排除子标题',
      '## 排除', '### 方案', '迁移数据库',
    ].join('\n'),
  });
  assert.equal(Object.hasOwn(parsedNestedSubheading, 'solution'), false);
  assert.equal(parsedNestedSubheading.excluded, '### 方案\n迁移数据库');
  f.registration.intake.issueCard = parsedNestedSubheading;
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review nested excluded subheading');
  const sha5 = await f.git(parent.path, 'rev-parse', 'HEAD');
  const nestedSubReview = await f.main.delegate(f.id, {key: 'review-392-nested-sub', kind: 'review', sha: sha5, objective: '核对排除下子标题透传'});
  assert.equal(nestedSubReview.status, 'assigned');
  const review5 = f.store.issueDelegations(f.id).find(item => item.operationId === nestedSubReview.operationId);
  assert.ok(review5.brief.includes('登记时固定的排除（非目标）：\n> ### 方案\n> 迁移数据库'));
});

for (const [label, failure] of [
  ['requestSent=false', {code: 'transport_unavailable', message: '建树请求未发送', data: {requestSent: false}}],
  ['effectsApplied=false', {code: 'worktree_create_refused', message: '建树未生效', data: {effectsApplied: false}}],
  ['spawn ENOENT', Object.assign(new Error('spawn orca-ide ENOENT'), {code: 'ENOENT', syscall: 'spawn orca-ide'})],
]) {
  test(`#448 AC1/AC2: worktree create ${label} without receipt resets attempt, reports unsent and recovers`, async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    f.state.createError = failure;
    const first = await advance();
    assert.equal(first.status, 'read-unavailable');
    assert.equal(first.reason, failure.message);
    assert.equal(record().treeAttempted, undefined);
    assert.equal(record().treeAttemptId, undefined);
    assert.equal(record().target, undefined);
    assert.equal(f.state.createAttempts, 1);
    assert.equal(f.state.creates.length, 0);
    assert.equal(f.state.starts.length, 0);
    assert.deepEqual(await reconcile(), {status: 'unsent'});

    f.state.createError = undefined;
    const assigned = await advance();
    assert.deepEqual(assigned, {status: 'assigned', operationId: record().operationId});
    assert.equal(record().operationId, first.operationId);
    assert.deepEqual(await reconcile(), {operationId: assigned.operationId});
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.starts.length, 1);
    const {operation} = await readWorktreeWriter(record().target.path,
      {repository: REPOSITORY, workspaceIdentity: record().target.identity});
    assert.equal(operation.launchState, 'confirmed');
    assert.equal(operation.sessionId, record().assignee.sessionId);
    const publicRecord = (await f.main.delegations(f.id)).delegations[0];
    assert.equal(Object.hasOwn(publicRecord, 'treeAttemptId'), false);
    assert.equal(Object.hasOwn(publicRecord, 'treeAttempted'), false);
  });
}

for (const [label, failure] of [
  ['requestSent=false', {code: 'transport_unavailable', message: '派工请求未发送', data: {requestSent: false}}],
  ['effectsApplied=false', {code: 'worker_start_refused', message: '派工未生效', data: {effectsApplied: false}}],
  ['spawn ENOENT', Object.assign(new Error('spawn orca-ide ENOENT'), {code: 'ENOENT', syscall: 'spawn orca-ide'})],
]) {
  test(`#448 AC1/AC2: worker-start ${label} without receipt resets writer claim, reports unsent and recovers`, async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    f.state.workerRefusal = failure;
    const first = await advance();
    assert.deepEqual(first, {status: 'read-unavailable', reason: failure.message});
    const original = record();
    assert.equal(original.receipt, undefined);
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.starts.length, 0);
    assert.equal(f.state.workerStartAttempts, 1);
    const beforeRecovery = await readWorktreeWriter(original.target.path,
      {repository: REPOSITORY, workspaceIdentity: original.target.identity});
    assert.equal(beforeRecovery.operation.launchState, 'reserved');
    assert.deepEqual(await reconcile(), {status: 'unsent'});

    f.state.workerRefusal = undefined;
    const assigned = await advance();
    assert.deepEqual(assigned, {status: 'assigned', operationId: original.operationId});
    assert.deepEqual(await reconcile(), {operationId: original.operationId});
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.runs.length, 1);
    assert.equal(f.state.starts.length, 1);
    assert.equal(record().coordinatorRunId, original.coordinatorRunId);
    const afterRecovery = await readWorktreeWriter(original.target.path,
      {repository: REPOSITORY, workspaceIdentity: original.target.identity});
    assert.equal(afterRecovery.operation.launchState, 'confirmed');
    assert.equal(afterRecovery.operation.sessionId, record().assignee.sessionId);
  });
}

test('#448 AC1: manual chat-coordinator delegation recovers from worker-start requestSent=false without forcing terminal coordinator', async t => {
  const f = await fixture(t);
  f.state.workerRefusal = {code: 'transport_unavailable', message: '派工请求未发送', data: {requestSent: false}};
  const pending = await f.main.delegate(f.id, worker);
  assert.equal(pending.status, 'pending-reconciliation');
  const stored = f.store.issueDelegations(f.id)[0];
  assert.equal(stored.requireTerminalCoordinator, undefined);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 0);

  f.state.workerRefusal = undefined;
  const assigned = await f.main.delegate(f.id, worker);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.operationId, pending.operationId);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 1);
});

test('#448 AC2: contradictory evidence on worktree create or worker-start stays read-only pending and never resends', async t => {
  const contradictory = [
    ['requestId', {code: 'transport_unavailable', message: '带 requestId', data: {requestSent: false, requestId: 'req-contradict'}}],
    ['orchestrationRequestId', {code: 'transport_unavailable', message: '带 orchestrationRequestId', data: {effectsApplied: false, orchestrationRequestId: 'req-orch'}}],
    ['operationId', {code: 'worktree_refused', message: '带 operationId', data: {requestSent: false, operationId: 'op-contradict'}}],
    ['turnStart string', {code: 'worker_refused', message: '带 turnStart', data: {requestSent: false, turnStart: 'observed'}}],
    ['turnStart boolean', {code: 'worker_refused', message: '带布尔 turnStart', data: {effectsApplied: false, turnStart: true}}],
    ['effectsApplied true', {code: 'contradict', message: '副作用矛盾', data: {requestSent: false, effectsApplied: true}}],
    ['opaque receipt', {code: 'contradict', message: '非空回执', data: {requestSent: false, receipt: {opaque: 'v'}}}],
  ];
  for (const [label, error] of [...contradictory,
    ['worktree payload', {code: 'contradict', message: '带工作树回执', data: {requestSent: false, worktree: {id: 'r::/p'}}}],
  ]) {
    await t.test('worktree create ' + label, async t => {
      const f = await fixture(t, {background: true});
      const {advance, reconcile, record} = backgroundReview(f);
      f.state.createError = error;
      assert.equal((await advance()).status, 'pending-reconciliation');
      assert.equal(record().treeAttempted, true);
      assert.equal(await reconcile(), null);
      f.state.createError = undefined;
      assert.equal((await advance()).status, 'pending-reconciliation');
      assert.equal(f.state.createAttempts, 1);
      assert.equal(f.state.creates.length, 0);
      assert.equal(f.state.starts.length, 0);
    });
  }
  for (const [label, error] of contradictory) {
    await t.test('worker-start ' + label, async t => {
      const f = await fixture(t, {background: true});
      const {advance, reconcile, record} = backgroundReview(f);
      f.state.workerRefusal = error;
      assert.equal((await advance()).status, 'pending-reconciliation');
      const original = record();
      const writer = await readWorktreeWriter(original.target.path,
        {repository: REPOSITORY, workspaceIdentity: original.target.identity});
      assert.equal(writer.operation.launchState, 'attempted');
      if (error.data.operationId) assert.equal(writer.operation.nativeOperationId, error.data.operationId);
      assert.equal(await reconcile(), null);
      f.state.workerRefusal = undefined;
      assert.equal((await advance()).status, 'pending-reconciliation');
      assert.equal(f.state.workerStartAttempts, 1);
      assert.equal(f.state.starts.length, 0);
    });
  }
});

test('#448 AC2: post-create observation/naming refusal and lost create receipt never reset treeAttempted', async t => {
  await t.test('post-create worktree show requestSent=false preserves treeAttempted and reconciles existing tree', async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    f.state.showWorktreeError = {code: 'transport_unavailable', message: '回读工作树未发送', data: {requestSent: false}};
    assert.equal((await advance()).status, 'pending-reconciliation');
    assert.equal(record().treeAttempted, true);
    assert.equal(record().target, undefined);
    assert.equal(f.state.creates.length, 1);
    assert.equal(await reconcile(), null);

    f.state.showWorktreeError = undefined;
    assert.deepEqual(await reconcile(), {status: 'unsent'});
    const assigned = await advance();
    assert.equal(assigned.status, 'assigned');
    assert.equal(f.state.createAttempts, 1);
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.starts.length, 1);
  });

  await t.test('post-create worktree set effectsApplied=false never resets treeAttempted', async t => {
    const f = await fixture(t, {background: true});
    const {advance, record} = backgroundReview(f);
    f.state.setWorktreeError = {code: 'worktree_set_refused', message: '改名未生效', data: {effectsApplied: false}};
    assert.equal((await advance()).status, 'assigned');
    assert.equal(record().treeAttempted, true);
    assert.equal(f.state.createAttempts, 1);
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.starts.length, 1);
  });

  await t.test('lost worktree create receipt reconciles original tree without creating a second tree', async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    f.state.loseCreate = true;
    assert.equal((await advance()).status, 'pending-reconciliation');
    assert.equal(record().treeAttempted, true);
    assert.equal(f.state.creates.length, 1);
    f.state.loseCreate = false;
    assert.deepEqual(await reconcile(), {status: 'unsent'});
    assert.equal((await advance()).status, 'assigned');
    assert.equal(f.state.createAttempts, 1);
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.starts.length, 1);
  });
});

test('#448 AC3: concurrent reentry during unsent worktree create and worker-start preserves single external write', async t => {
  await t.test('concurrent worktree create unsent resets once and recovers cleanly', async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.state.beforeCreate = async () => {
      entered.resolve();
      await release.promise;
    };
    f.state.createError = {code: 'transport_unavailable', message: '并发建树未发送', data: {requestSent: false}};

    const first = advance();
    await entered.promise;
    const second = await advance();
    assert.equal(second.status, 'pending-reconciliation');
    assert.equal(f.state.createAttempts, 1);
    assert.equal(await reconcile(), null);

    release.resolve();
    const firstResult = await first;
    assert.equal(firstResult.status, 'read-unavailable');
    assert.equal(record().treeAttempted, undefined);
    assert.deepEqual(await reconcile(), {status: 'unsent'});

    f.state.beforeCreate = undefined;
    f.state.createError = undefined;
    const assigned = await advance();
    assert.equal(assigned.status, 'assigned');
    assert.equal(f.state.createAttempts, 2);
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.starts.length, 1);
  });

  await t.test('concurrent worker-start unsent resets writer claim once and dispatches once on recovery', async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.state.beforeWorkerStart = async () => {
      entered.resolve();
      await release.promise;
    };
    f.state.workerRefusal = {code: 'transport_unavailable', message: '并发派工未发送', data: {requestSent: false}};

    const first = advance();
    await entered.promise;
    const second = await advance();
    assert.equal(second.status, 'pending-reconciliation');
    assert.equal(f.state.workerStartAttempts, 1);
    assert.equal(await reconcile(), null);

    release.resolve();
    const firstResult = await first;
    assert.equal(firstResult.status, 'read-unavailable');
    const claimBefore = await readWorktreeWriter(record().target.path,
      {repository: REPOSITORY, workspaceIdentity: record().target.identity});
    assert.equal(claimBefore.operation.launchState, 'reserved');
    assert.deepEqual(await reconcile(), {status: 'unsent'});

    f.state.beforeWorkerStart = undefined;
    f.state.workerRefusal = undefined;
    const assigned = await advance();
    assert.equal(assigned.status, 'assigned');
    assert.equal(f.state.creates.length, 1);
    assert.equal(f.state.workerStartAttempts, 2);
    assert.equal(f.state.starts.length, 1);
    const claimAfter = await readWorktreeWriter(record().target.path,
      {repository: REPOSITORY, workspaceIdentity: record().target.identity});
    assert.equal(claimAfter.operation.launchState, 'confirmed');
  });
});

test('#448 AC3: restart after unsent worktree create or worker-start recovers from SQLite without duplicate writes', async t => {
  for (const stage of ['worktree-create', 'worker-start']) {
    await t.test('restart after ' + stage, async t => {
      const f = await fixture(t, {background: true});
      const firstSession = backgroundReview(f);
      const failure = {code: 'transport_unavailable', message: stage + ' 未发送', data: {requestSent: false}};
      if (stage === 'worktree-create') f.state.createError = failure;
      else f.state.workerRefusal = failure;

      assert.equal((await firstSession.advance()).status, 'read-unavailable');
      const originalId = firstSession.record().operationId;

      const reopened = openProjectStore(f.filename);
      t.after(() => reopened.close());
      const afterRestart = backgroundReview({...f, store: reopened});
      assert.deepEqual(await afterRestart.reconcile(), {status: 'unsent'});

      f.state.createError = undefined;
      f.state.workerRefusal = undefined;
      const assigned = await afterRestart.advance();
      assert.deepEqual(assigned, {status: 'assigned', operationId: originalId});
      assert.equal(f.state.creates.length, 1);
      assert.equal(f.state.starts.length, 1);
      const claim = await readWorktreeWriter(afterRestart.record().target.path,
        {repository: REPOSITORY, workspaceIdentity: afterRestart.record().target.identity});
      assert.equal(claim.operation.launchState, 'confirmed');
    });
  }
});

test('#448 AC3: withdrawn delegation blocks reset and stops further external writes', async t => {
  await t.test('withdrawn during worktree create unsent never revives or writes again', async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.state.beforeCreate = async () => {
      entered.resolve();
      await release.promise;
    };
    f.state.createError = {code: 'transport_unavailable', message: '建树未发送', data: {requestSent: false}};

    const pending = advance();
    await entered.promise;
    const withdrawn = await f.main.delegate(f.id, {action: 'withdraw', delegationId: record().operationId});
    assert.equal(withdrawn.status, 'withdrawn');
    release.resolve();

    const result = await pending;
    assert.equal(result.status, 'withdrawn');
    assert.equal(record().status, 'withdrawn');
    assert.equal(record().treeAttempted, true);
    assert.equal(await reconcile(), null);
    f.state.beforeCreate = undefined;
    f.state.createError = undefined;
    assert.equal((await advance()).status, 'withdrawn');
    assert.equal(f.state.createAttempts, 1);
    assert.equal(f.state.creates.length, 0);
    assert.equal(f.state.starts.length, 0);
  });

  await t.test('withdrawn during worker-start unsent refuses writer reset and makes zero further writes', async t => {
    const f = await fixture(t, {background: true});
    const {advance, reconcile, record} = backgroundReview(f);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.state.beforeWorkerStart = async () => {
      entered.resolve();
      await release.promise;
    };
    f.state.workerRefusal = {code: 'transport_unavailable', message: '派工未发送', data: {requestSent: false}};

    const pending = advance();
    await entered.promise;
    const withdrawn = await f.main.delegate(f.id, {action: 'withdraw', delegationId: record().operationId});
    assert.equal(withdrawn.status, 'withdrawn');
    release.resolve();

    const result = await pending;
    assert.equal(result.status, 'withdrawn');
    assert.equal(record().status, 'withdrawn');
    const claim = await readWorktreeWriter(record().target.path,
      {repository: REPOSITORY, workspaceIdentity: record().target.identity});
    assert.equal(claim.operation.launchState, 'attempted');
    assert.equal(await reconcile(), null);

    f.state.beforeWorkerStart = undefined;
    f.state.workerRefusal = undefined;
    assert.equal((await advance()).status, 'withdrawn');
    assert.equal(f.state.workerStartAttempts, 1);
    assert.equal(f.state.starts.length, 0);
  });
});

test('#448 AC3: post-dispatch readback refusal with requestSent=false preserves attempted claim and reconciles single dispatch', async t => {
  const f = await fixture(t, {background: true});
  const {advance, reconcile, record} = backgroundReview(f);
  f.state.readRefusal = {code: 'transport_unavailable', message: '派发后回读未发送', data: {requestSent: false}};
  assert.equal((await advance()).status, 'pending-reconciliation');
  const original = record();
  const claimPending = await readWorktreeWriter(original.target.path,
    {repository: REPOSITORY, workspaceIdentity: original.target.identity});
  assert.equal(claimPending.operation.launchState, 'attempted');
  assert.equal(f.state.starts.length, 1);
  assert.equal(await reconcile(), null);

  f.state.readRefusal = undefined;
  assert.deepEqual(await reconcile(), {operationId: original.operationId});
  assert.equal((await advance()).status, 'assigned');
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.workerStartAttempts, 1);
  assert.equal(f.state.starts.length, 1);
  const claimConfirmed = await readWorktreeWriter(original.target.path,
    {repository: REPOSITORY, workspaceIdentity: original.target.identity});
  assert.equal(claimConfirmed.operation.launchState, 'confirmed');
  assert.equal(claimConfirmed.operation.sessionId, f.state.starts[0].sessionId);
});

test('#448 AC1/AC2: separated review-dispatch gate retries unsent worktree create and worker-start on the same key without withdrawal', async t => {
  const f = await fixture(t, {background: true});
  const handoff = {sha: f.baseSha, reportId: 'gate-report'};
  const gate = {id: 'review-dispatch', kind: 'side-effect', timing: 'pre-publish', implementationVersion: 'v1', paramsDigest: 'p1'};
  const provider = {
    provider: 'review-dispatch',
    implementationVersion: 'v1',
    paramsDigest: 'p1',
    async dispatch(key) {
      const result = await advanceDeliveryCandidateReview(f.store, f.registration, handoff, {
        run: f.run, observe: async () => handoff, operationKey: key,
      });
      if (result.status === 'assigned') return {status: 'applied', receipt: {operationId: result.operationId}};
      if (result.status === 'read-unavailable') return {status: 'rejected', error: {verdict: 'read-unavailable', reason: result.reason}};
      return {status: 'pending'};
    },
    async reconcile(key) {
      const receipt = await reconcileDeliveryCandidateReview(f.store, f.registration, key, {run: f.run});
      if (receipt?.status === 'unsent') return {status: 'unsent', reason: 'review-substage-unsent'};
      return receipt ? {status: 'applied', receipt} : {status: 'pending'};
    },
  };
  const binding = {
    instanceId: f.id, gateId: gate.id, stage: 'pre-publish', provider: provider.provider,
    repository: REPOSITORY, pr: null, branch: f.registration.binding.branch,
    targetSha: f.baseSha, baseSha: f.baseSha, policyDigest: f.registration.binding.pathPolicyDigest, round: 1,
  };
  const context = {
    instanceId: f.id, stage: 'pre-publish', round: 1, gate,
    target: {repository: REPOSITORY, pr: null, branch: f.registration.binding.branch,
      sha: f.baseSha, baseSha: f.baseSha, policyDigest: f.registration.binding.pathPolicyDigest},
  };

  const firstIntent = ensureIntent(f.store, binding, {retryReadUnavailable: true});
  f.state.createError = {code: 'transport_unavailable', message: '建树未发送', data: {requestSent: false}};
  const createFailed = await dispatchOnce(f.store, firstIntent.operationKey, provider, context);
  assert.equal(createFailed.verdict, 'read-unavailable');
  assert.equal(createFailed.retryableRead, true);
  assert.deepEqual(await reconcileDeliveryCandidateReview(f.store, f.registration, firstIntent.operationKey, {run: f.run}), {status: 'unsent'});

  // Same key re-arms when retryReadUnavailable is set; now inject worker-start unsent and simulate crashed dispatch -> reconcile sees unsent.
  f.state.createError = undefined;
  f.state.workerRefusal = {code: 'transport_unavailable', message: '派工未发送', data: {requestSent: false}};
  const secondIntent = ensureIntent(f.store, binding, {retryReadUnavailable: true});
  assert.equal(secondIntent.operationKey, firstIntent.operationKey);
  const workerFailed = await dispatchOnce(f.store, secondIntent.operationKey, provider, context);
  assert.equal(workerFailed.verdict, 'read-unavailable');
  assert.equal(workerFailed.retryableRead, true);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 0);

  // Also prove reconcileByOriginalKey converts an uncertain dispatched intent whose substage reset to unsent into retryable read-unavailable.
  const thirdIntent = ensureIntent(f.store, binding, {retryReadUnavailable: true});
  f.store.transitionGateIntent(thirdIntent.operationKey, 'dispatched');
  const reconciled = await reconcileByOriginalKey(f.store, thirdIntent.operationKey, provider, context);
  assert.equal(reconciled.verdict, 'read-unavailable');
  assert.equal(reconciled.reason, 'review-substage-unsent');
  assert.equal(reconciled.retryableRead, true);

  f.state.workerRefusal = undefined;
  const finalIntent = ensureIntent(f.store, binding, {retryReadUnavailable: true});
  assert.equal(finalIntent.operationKey, firstIntent.operationKey);
  const confirmed = await dispatchOnce(f.store, finalIntent.operationKey, provider, context);
  assert.equal(confirmed.verdict, 'pass');
  assert.equal(confirmed.receipt.operationId, f.store.issueDelegations(f.id)[0].operationId);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 1);
});
