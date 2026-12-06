// TEMPORAL_CLI=/path/to/temporal node test/integration/issue-continuation.mjs [evidence.json]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker';
import { communicationService } from '../../src/control/communication.mjs';
import { communicationClient, listenCommunication } from '../../src/control/communication-http.mjs';
import { grantAccess, machineCredential } from '../../src/control/communication-access.mjs';
import { runCommunicationHook } from '../../src/control/communication-hook.mjs';
import { approveIssue } from '../../src/control/issue-approval.mjs';
import { previewIssue } from '../../src/control/issue-admission.mjs';
import { issueContinuationActivities } from '../../src/control/issue-continuation-activities.mjs';
import { wakeGateway } from '../../src/control/wake-gateway.mjs';
import { issueContinuationClient } from '../../src/control/issue-continuation-client.mjs';
import { issueDelegationClient } from '../../src/control/issue-delegation-client.mjs';
import { planIssueWorktree } from '../../src/agents/issue-worktree.mjs';
import { registerIssueTask, resolveIssueWorktreePlan } from '../../src/control/run-issue-task.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { WORKBENCH_CONTROL } from '../../src/control/flow-plugins.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { parseGateManifest } from '../../src/domain/delivery-core.mjs';
import { projectDigest } from '../../src/domain/project.mjs';
import { createLiveDeliverySource } from '../../packages/experiment-records/src/live-deliveries.mjs';

const repository = 'example/continuation-trial';
const profile = { repository, baseBranch: 'main', workflow: 'check.yml', job: 'test', allowedPaths: ['README.md'] };
const baseSha = '1'.repeat(40);
const first = '2'.repeat(40);
const second = '3'.repeat(40);
const mergeSha = '4'.repeat(40);
const pr = 82;
const root = await mkdtemp(path.join(tmpdir(), 'xieshu-continuation-'));
const filename = path.join(root, 'registry.sqlite');
const credentialEnv = { XIESHU_COMMUNICATION_HOME: path.join(root, 'credentials') };
const workerRuns = new Set();
const sessions = new Map();
const sends = [];
const summary = {};
let connection, native, listening, store, server, records;
const reduceStatus = status => ({ mode: status.mode, registration: status.registration, wakes: status.wakes, items: status.items });

async function until(label, check, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await check(); }
    catch (error) { last = error; }
    if (last && !(last instanceof Error)) return last;
    await delay(150);
  }
  throw new Error('等待 ' + label + ' 超时', { cause: last instanceof Error ? last : undefined });
}

function startWorker(worker) {
  const run = { worker, stopped: worker.run() };
  workerRuns.add(run);
  return async () => {
    worker.shutdown();
    await run.stopped;
    workerRuns.delete(run);
  };
}

const orca = {
  async locate(_repository, sessionId, expectedIdentity) {
    const session = sessions.get(sessionId);
    if (!session || session.state === 'unavailable' || (expectedIdentity && expectedIdentity !== session.identity)) {
      return { state: 'unavailable', reason: '原 Orca 结构化会话不可达' };
    }
    return { state: session.state, workspaceIdentity: session.identity };
  },
};

const gatewayRows = new Map();
function fixtureGateway(session) {
  return {
    async submit({operationKey}) {
      if (!gatewayRows.has(operationKey)) {
        const receipt = {sessionId: session.id, messageId: 'msg_' + randomUUID()};
        sends.push(receipt);
        gatewayRows.set(operationKey, session.loseReceipt ? {status: 'uncertain'} : {status: 'delivered', ...receipt});
      }
      return gatewayRows.get(operationKey);
    },
    async get({operationKey}) { return gatewayRows.get(operationKey); },
  };
}

try {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const address = '127.0.0.1:' + port;
  server = spawn(process.env.TEMPORAL_CLI ?? 'temporal', ['server', 'start-dev', '--port', String(port), '--headless'], { stdio: 'ignore' });
  server.on('error', error => console.error(error.message));
  connection = await until('隔离 Temporal 启动', () => Connection.connect({ address, connectTimeout: '400ms' }));
  native = await NativeConnection.connect({ address });
  const client = new Client({ connection });
  const bundle = workflow => bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('../../src/engine/' + workflow, import.meta.url)) });
  const [intakeBundle, deliveryBundle, nonDeliveryBundle] = await Promise.all(
    ['issue-intake.ts', 'auto-workflow.ts', 'issue-non-delivery.ts'].map(bundle));
  store = openProjectStore(filename);
  store.put({ profile, state: 'active', onboardPlan: 'continuation-fixture', repositoryId: 81, workflowBlob: baseSha });
  store.putFlowPlugin({ id: WORKBENCH_CONTROL, scope: 'global', enabled: true });
  const communication = communicationService(store);
  // The startup-managed task uses the production controller HTTP client. Only the
  // dedicated gateway's native Orca transport is replaced in this scenario.
  let gatewaySession;
  const gateway = wakeGateway(store, filename, {api: () => listening.url,
    recordWakeOverdue: communication.recordWakeOverdue,
    transport: {
      senderAvailable: async () => true,
      locate: async (...args) => args[1] === gatewaySession ? orca.locate(...args) : {state: 'unavailable'},
      send: async (sessionId, mail) => {
        assert.equal(sessionId, gatewaySession);
        const receipt = {sessionId, messageId: 'msg_' + randomUUID()};
        sends.push({...receipt, subject: mail.subject});
        return receipt;
      },
    },
  });
  listening = await listenCommunication(communication, { port: 0, continuation: issueContinuationClient(store),
    delegations: issueDelegationClient(store), wakeGateway: gateway });
  const api = listening.url;
  function credential(role, session, threadId, issue) {
    grantAccess(store, { role, repository, session, threadId, issue, api, env: credentialEnv });
    const { token } = machineCredential(role, session, credentialEnv);
    return communicationClient(api, { token, session });
  }
  const operator = credential('operator');
  const user = credential('workbench');
  const userActor = { role: 'user', entry: 'workbench' };
  async function setup(issue, {coordinationOnly = false, automatic = false, starter, launchGate} = {}) {
    const id = issueTaskId(repository, issue);
    const session = starter ?? { id: randomUUID(), state: 'busy', identity: 'workspace-' + issue, mailVisible: true };
    sessions.set(session.id, session);
    if (!automatic) communication.bind({ repository, issue, session: session.id });
    const agent = automatic ? null : credential('agent', session.id, id, issue);
    const actor = { role: 'agent', session: session.id };
    const registration = await registerIssueTask(client, { workflowId: id, repository, issue, baseBranch: 'main',
      profileDigest: projectDigest(profile), ...(coordinationOnly && { coordinationOnly: true }) }, profile,
    { filename, address, engineVersion: 'v1', health: async () => ({ checks: [] }), readIssue: async () => ({ observed: { title: '隔离工单' } }),
      ...(automatic && {resolveContinuationStarter: async () => ({sessionId: session.id, workspaceIdentity: session.identity})}) });
    assert.equal((await registration.handle.describe()).type, coordinationOnly ? 'issueCoordination' : 'issueTaskIntake');
    assert.equal(store.operation(repository, id + '-intake').type, 'issueTaskIntake');
    if (automatic) {
      if (!starter) session.state = 'unavailable';
      gatewaySession = session.id;
      grantAccess(store, {role: 'controller', repository, threadId: id, issue, api, env: credentialEnv});
    }
    const input = { workflowId: id, repository, issue, baseBranch: 'main', branch: 'fake-' + issue,
      workspaceIdentity: 'fixture-delivery', sessionId: randomUUID(), baseSha };
    const continuation = issueContinuationActivities({ request: registration.request, runId: registration.runId,
      client, filename, address, orca, ...(!automatic && {wakeGateway: fixtureGateway(session)}), env: {...credentialEnv, XIESHU_COMMUNICATION_API: api} });
    const plans = [];
    async function planIssueWorkspace() {
      if (!automatic) return {operationId: id};
      const run = async (executable, args) => {
        if (executable === 'git' && args[0] === 'remote') return 'https://github.com/' + repository;
        if (executable === 'git' && args[0] === 'rev-parse') return baseSha;
        assert.deepEqual(args.slice(0, 2), ['repo', 'list']);
        return JSON.stringify({ok: true, result: {repos: [{id: 'src', kind: 'git', path: root,
          gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}}]}});
      };
      const plan = await resolveIssueWorktreePlan(registration.request, profile, undefined, {
        stateFile: filename, readTitle: async () => '隔离工单', pluginEnabled: async () => false,
        planWorktree: args => planIssueWorktree(args, {run}),
      });
      plans.push(plan);
      return plan;
    }
    let lostSetupReceipt = false;
    const instance = await Worker.create({ connection: native, taskQueue: registration.taskQueue,
      workflowBundle: coordinationOnly ? nonDeliveryBundle : intakeBundle,
      activities: {
        planIssueWorkspace,
        async launchIssueWorkspace() {
          await launchGate;
          return {status: 'bound', binding: {input, receipt: {}}};
        },
        ...continuation,
        async attachIssueConversation(binding) {
          assert.equal(binding.workflowId, id);
          if (!automatic) return;
          const attached = await continuation.attachIssueConversation(binding);
          if (!starter && !lostSetupReceipt) {
            lostSetupReceipt = true;
            assert.ok(attached.registration);
            session.state = 'unavailable';
            throw new Error('Lost the startup receipt after registration was saved');
          }
          return attached;
        },
      } });
    const stop = startWorker(instance);
    return { id, session, agent, actor, registration, plans, stop, deliverySessionId: input.sessionId };
  }
  // #141 起，工单的普通沟通在定稿回执经原会话确认后才交给工作台；这里按批准加确认的真实路径定稿。
  const finalize = async (task, issue) => {
    const request = async (repo, endpoint) => {
      assert.equal(repo, repository);
      assert.equal(endpoint, 'issues/' + issue);
      return {number: issue, state: 'open', title: '隔离工单', html_url: `https://github.com/${repository}/issues/${issue}`,
        body: '## 目标\n续办集成试验\n## 范围\n任务对话与续办待办\n## 验收条件\n- AC1: 定稿后在工作台答复'};
    };
    const {card} = await previewIssue(repository, issue, {request});
    return approveIssue(repository, issue, card.revision, 'finalize-' + issue, {filename, request, session: task.session.id});
  };
  const work = await setup(81);
  let candidate, check = 'pending', preReview = true;
  const writes = [];
  const review = sha => ({sha, selectedSha: sha, operationId: 'continuation-review', required: true, enabled: true,
    status: preReview ? 'awaiting-review' : 'completed', reason: preReview ? 'missing-conclusion' : null});
  // 空闲观察在 Activity 内进行；这里用短等待模拟，随后的一次性读取仍由下面的替身给出。
  const idle = async () => { await delay(150); return false; };
  const deliveryWorker = await Worker.create({ connection: native, taskQueue: 'xieshu-v2-' + work.id, workflowBundle: deliveryBundle,
    activities: {
      watchCandidate: idle, watchCandidateCheck: idle, watchIssueReview: idle, watchPrePublishReview: idle,
      readCandidate: async (_input, previous) => candidate && candidate !== previous ? {
        sha: candidate, reportId: 'report-' + candidate, ...(preReview && {review: review(candidate)}),
      } : null,
      readPrePublishReview: async (_input, sha) => ({head: candidate, review: review(sha)}),
      pushInitialCandidate: async (_input, sha) => ({ head: sha }),
      publishCandidate: async (_input, sha) => ({ pr, head: sha }),
      inspectCandidate: async (_input, _pr, sha) => ({ status: check, head: sha, checkUrl: 'https://example.test/ci/' + sha }),
      sendFeedback: async () => ({ messageId: 'msg_repair' }),
      readIssueReview: async () => null,
      mergeCandidate: async (input, number, sha) => { writes.push({ number, sha, decision: input.approval }); return { mergeSha }; },
    },
  });
  startWorker(deliveryWorker);
  const childRunId = await until('原交付子 Run', async () => (await work.registration.handle.query('issueStatus')).childRunId);
  const child = client.workflow.getHandle(work.id, childRunId);
  const enroll = (task, body) => operator.changeContinuation(task.id, 'register', body);
  const mode = (task, state) => operator.changeContinuation(task.id, 'mode', { mode: state });
  const state = task => operator.continuation(task.id);
  const waitFor = (task, label, predicate) => until(label, async () => {
    const current = await state(task);
    return predicate(current) ? current : null;
  });
  const regulate = {
    steps: [
      { id: 'accept', when: 'ci-passed', next: '独立验收该 PR 上的候选并返回结果' },
      { id: 'failed', when: 'ci-failed', next: '核对该候选的 CI 失败证据' },
    ],
  };
  assert.equal((await enroll(work, regulate)).status, 'registered');
  assert.equal((await enroll(work, regulate)).registration.intakeRunId, work.registration.runId);
  await assert.rejects(() => work.agent.changeContinuation(work.id, 'mode', { mode: 'closed' }), { status: 403 });
  const drive = async task => (await task.agent.events(task.id)).driveState;
  const stop = (task, options = {}) => runCommunicationHook({agent: 'codex', eventName: 'Stop',
    env: { ...credentialEnv, ORCA_AGENT_SESSION_ID: task.session.id }, payload: {session_id: 'isolated-native', ...options}});
  await until('任务对话等待交付 Worker', async () => (await drive(work)).phase === 'discovering-candidate');
  assert.equal((await drive(work)).state, 'WAITING_EXTERNAL');
  assert.deepEqual((await stop(work)).output, {});

  work.session.state = 'idle';
  candidate = first;
  const beforePublication = await until('待独立审查的原候选可回读', async () => {
    const view = await child.query('continuationEvidence');
    return view.phase === 'awaiting-review' && view;
  });
  assert.equal(beforePublication.sha, first);
  assert.equal(beforePublication.reportId, 'report-' + first);
  assert.equal(beforePublication.pr, null);
  await until('任务对话等待独立审查', async () => (await drive(work)).phase === 'awaiting-review');
  assert.equal((await drive(work)).reason, '等待独立审查');
  assert.deepEqual((await stop(work)).output, {});
  preReview = false;
  await waitFor(work, '原候选 CI 尚未结束',
    status => status.items.some(item => item.evidence.sha === first && item.reason?.includes('CI')));
  await until('任务对话等待 CI', async () => (await drive(work)).phase === 'checking-ci');
  assert.deepEqual((await stop(work)).output, {});
  assert.deepEqual(sends, []);
  assert.equal(writes.length, 0);

  const openRequest = (task, key, option) => task.agent.request(task.id, {
    operationKey: key, kind: 'choice', question: key, options: [option, '暂缓'],
  }, task.actor);
  const answer = (task, request, key, option) => user.answer(task.id, request.request.requestId,
    { operationKey: key, answer: { option } }, userActor);

  const settlement = async (task, item, { outcome = 'completed', text = '已核验原回执', expectClosure = false } = {}) => {
    const claims = await Promise.all([1, 2].map(() => task.agent.changeContinuation(task.id, 'claim', { id: item.id })));
    assert.deepEqual(claims.map(result => result.status).sort(), ['already-claimed', 'claimed']);
    const { operationKey, answerSequence } = claims[0].claim;
    assert.equal(operationKey, claims[1].claim.operationKey);
    assert.equal((await drive(task)).pending.find(pending => pending.itemId === item.id)?.claim?.operationKey, operationKey);
    if (answerSequence) await task.agent.confirmRead(task.id, answerSequence, task.actor);
    const body = { operationKey, text, ...(answerSequence && { replyTo: answerSequence }) };
    const business = await task.agent.message(task.id, body, task.actor);
    assert.equal((await task.agent.message(task.id, body, task.actor)).sequence, business.sequence);
    const finish = { id: item.id, operationKey, sequence: business.sequence, outcome };
    const settled = await task.agent.changeContinuation(task.id, 'result', finish);
    assert.equal(settled.status, 'settled');
    assert.equal((await drive(task)).pending.some(pending => pending.itemId === item.id), false);
    if (!expectClosure) assert.deepEqual(await task.agent.changeContinuation(task.id, 'result', finish), settled);
    return settled.result;
  };

  // Pause before a failing check, then replace the failed candidate under the original PR.
  await mode(work, 'paused');
  check = 'failed';
  await until('首候选进入返修', async () => (await child.query('state')).phase === 'awaiting-repair-candidate', 25_000);
  assert.equal((await state(work)).mode, 'paused');
  assert.equal(sends.length, 0);
  check = 'pending';
  candidate = second;
  await until('同一 PR 换版', async () => (await child.query('state')).sha === second);
  work.session.state = 'busy';
  await mode(work, 'active');
  await waitFor(work, '原候选换版保留原证据',
    status => status.items.some(item => item.evidence.sha === first && item.invalid));
  assert.equal((await work.agent.changeContinuation(work.id, 'claim', { id: 'delivery:failed:' + first })).status, 'blocked');

  const request = await openRequest(work, 'recheck-current', '核对原候选');
  // 定稿回执经原会话确认之前，工作台的新增留言和答复被拒；确认后入口才切到工作台。
  await assert.rejects(() => user.message(work.id, { operationKey: 'pre-finalize-note', text: '定稿前的工作台留言' }),
    { status: 409, code: 'channel-changed' });
  await assert.rejects(() => answer(work, request, 'pre-finalize-answer', '核对原候选'),
    { status: 409, code: 'channel-changed' });
  assert.equal((await finalize(work, 81)).conversation.entry, 'workbench');
  work.session.loseReceipt = true;
  work.session.mailVisible = false;
  work.session.state = 'unavailable';
  check = 'passed';
  const answered = await answer(work, request, 'operator-reply', '核对原候选');
  assert.equal((await answer(work, request, 'operator-reply', '核对原候选')).sequence, answered.sequence);
  const hook = await stop(work);
  assert.equal(hook.output.decision, 'block');
  assert.match(hook.output.reason, new RegExp(`communication ack.*--sequence ${answered.sequence}(?:\\D|$)`));
  assert.equal(hook.delivery.continuationManaged, true);
  assert.equal(hook.delivery.pending.some(event => event.sequence === answered.sequence), true);
  await waitFor(work, '回执及 CI 存在但原会话不可达', current =>
    current.session?.state === 'unavailable' && current.items.filter(item => item.ready).length === 2);
  assert.equal(sends.length, 0);
  work.session.state = 'idle';
  const uncertain = await waitFor(work, '原投递回执不明', current => current.wakes.at(-1)?.status === 'uncertain');
  const wakeId = uncertain.wakes[0].id;
  assert.equal(sends.length, 1);
  assert.equal(uncertain.wakes[0].itemIds.length, 2);
  assert.equal(writes.length, 0);

  // Replay the same Temporal Run on a fresh Worker before the native receipt becomes visible.
  await work.stop();
  const restart = await Worker.create({ connection: native, taskQueue: work.registration.taskQueue, workflowBundle: intakeBundle,
    activities: issueContinuationActivities({ request: work.registration.request, runId: work.registration.runId, client, filename, address, orca, wakeGateway: fixtureGateway(work.session) }),
  });
  startWorker(restart);
  const resumed = await waitFor(work, '恢复原登记 Run 和投递请求', current => current.wakes[0]?.id === wakeId);
  assert.equal(resumed.registration.intakeRunId, work.registration.runId);
  work.session.state = 'busy';
  const ready = uncertain.items.filter(item => item.ready);
  const candidateItem = ready.find(item => item.kind === 'delivery');
  const replyItem = ready.find(item => item.kind === 'reply');
  assert.equal(candidateItem.evidence.runId, childRunId);
  assert.equal(candidateItem.evidence.pr, pr);
  assert.equal(candidateItem.evidence.sha, second);
  assert.equal(replyItem.evidence.answer.sequence, answered.sequence);
  await settlement(work, candidateItem, { outcome: 'blocked', text: '候选验收在隔离复演中确认具体旧版本反例，保持待人工批准' });
  await settlement(work, replyItem);
  assert.match((await drive(work)).reason, /人工合并批准/);
  assert.deepEqual((await stop(work)).output, {});
  // Actual claim/result settles the notification even while its native receipt remains unknown.
  work.session.state = 'idle';
  const recovered = await waitFor(work, '原唤醒对账完成', current => current.wakes[0]?.status === 'settled');
  assert.equal(recovered.wakes[0].id, wakeId);
  assert.equal(recovered.wakes[0].messageId, undefined);
  assert.equal(sends.length, 1);
  summary.deliveryAndReply = reduceStatus(recovered);

  const manual = await openRequest(work, 'manual-first', '回读');
  work.session.state = 'busy';
  const manualAnswer = await answer(work, manual, 'manual-answer', '回读');
  await work.agent.confirmRead(work.id, manualAnswer.sequence, work.actor);
  await work.agent.message(work.id, { operationKey: 'manual-business', text: '手工回合内已完成',
    replyTo: manualAnswer.sequence }, work.actor);
  await waitFor(work, '人工结果自动对账', current => current.items.some(item => item.result?.operationKey === 'manual-business'));
  work.session.state = 'idle';
  assert.equal(sends.length, 1);

  const parents = [await setup(105, {coordinationOnly: true}), await setup(106, {coordinationOnly: true})];
  const parentPlan = { replies: false, steps: [
    { id: 'verify', when: 'child-terminal', childIssue: 81, childRunId, phase: 'merged', action: 'verify', next: '核实部署是否已达约定版本' },
    { id: 'next', when: 'child-terminal', childIssue: 81, childRunId, phase: 'merged', action: 'start-issue', targetIssue: 107, next: '等待开工决定' },
  ] };
  parents[0].session.state = 'idle';
  for (const parent of parents) assert.equal((await enroll(parent, parentPlan)).status, 'registered');
  records = createLiveDeliverySource({address});
  const [firstParent] = parents;
  await until('在线登记列出父单原 Run', async () => (await records.list()).some(row => row.workflowId === firstParent.id));
  const record = await records.read(firstParent.id);
  assert.equal(record.registration, true);
  assert.equal(record.phase, 'coordinating');
  assert.equal(record.queryStatus, 'confirmed');
  assert.equal(record.runId, firstParent.registration.runId);
  assert.equal((await records.event(firstParent.id, 1)).fields.workflowType, 'issueCoordination');
  await assert.rejects(firstParent.agent.delegate(firstParent.id, {
    key: 'parent-delegate', kind: 'test', objective: '核对父单派工拒绝',
  }), {code: 'delegation-not-ready', message: '原工单的受管工作树和会话尚未就绪'});
  await waitFor(parents[0], '先空闲的父单等待子 Run', current => current.items.find(item => item.id === 'child:verify')?.reason?.includes('结束'));
  const approval = { repository, pr, sha: second, decisionId: 'explicit-current-head' };
  await assert.rejects(() => child.executeUpdate('approve', { args: [{ ...approval, sha: first }] }));
  assert.equal(writes.length, 0);
  assert.deepEqual(await child.executeUpdate('approve', { args: [approval] }), { mergeSha });
  assert.deepEqual(writes, [{ number: pr, sha: second, decision: approval }]);
  await work.registration.handle.result();
  assert.equal((await state(work)).mode, 'closed');
  await assert.rejects(() => work.agent.changeContinuation(work.id, 'claim', { id: candidateItem.id }), { status: 409 });
  await waitFor(parents[1], '先结束的子 Run 由忙碌父单保留', current => current.items.some(item => item.id === 'child:verify' && item.ready));
  assert.equal(sends.filter(entry => entry.sessionId === parents[1].session.id).length, 0);
  parents[1].session.state = 'idle';
  summary.parents = [];
  for (const parent of parents) {
    const activated = await waitFor(parent, '同一父单主会话接续', current => current.wakes.at(-1)?.status === 'delivered');
    assert.equal(activated.items.find(item => item.id === 'child:verify').evidence.mergeSha, mergeSha);
    assert.match(activated.items.find(item => item.id === 'child:next').reason, /独立授权/);
    assert.equal((await parent.agent.changeContinuation(parent.id, 'claim', { id: 'child:next' })).status, 'blocked');
    parent.session.state = 'busy';
    const outcome = await settlement(parent, activated.items.find(item => item.id === 'child:verify'),
      { text: '已核对子 Run 的合并回执及部署阻塞' });
    await mode(parent, 'closed');
    const result = await parent.registration.handle.result();
    assert.equal(result.phase, 'closed');
    assert.equal(result.continuation.mode, 'closed');
    assert.deepEqual(result.continuation.items.find(item => item.id === 'child:verify').result, outcome);
    const history = await parent.registration.handle.fetchHistory();
    assert.ok(history.events.every(event => !event.startChildWorkflowExecutionInitiatedEventAttributes &&
      event.activityTaskScheduledEventAttributes?.activityType?.name !== 'planIssueWorkspace'));
    const ended = await records.read(parent.id, parent.registration.runId);
    assert.equal(ended.status, 'COMPLETED');
    assert.equal(ended.queryStatus, 'terminal');
    summary.parents.push(reduceStatus(result.continuation));
  }
  // A v2 child owns its original -intake Run. The coordinator must
  // observe its real terminal phase even when it differs from the planned merge.
  const v2Issue = 197;
  const v2Thread = issueTaskId(repository, v2Issue);
  const v2Id = v2Thread + '-intake';
  const v2Queue = 'xieshu-v2-' + v2Id;
  const v2Worker = await Worker.create({connection: native, taskQueue: v2Queue,
    workflowsPath: fileURLToPath(new URL('../../src/engine/delivery-core-v2.ts', import.meta.url)),
    activities: {publishTransitionEvent: event => ({sequence: event.sequence})}});
  const v2Stop = startWorker(v2Worker);
  const v2 = await client.workflow.start('deliveryCoreV2', {workflowId: v2Id, taskQueue: v2Queue, args: [{
    workflowId: v2Thread, repository, issue: v2Issue, baseBranch: 'main', engineVersion: 'v2',
    gateManifest: parseGateManifest([]), target: {repository, pr, branch: 'fake-v2', sha: second, baseSha, policyDigest: 'fixture'},
  }]});
  assert.equal((await v2.result()).phase, 'closed');
  await v2Stop();
  store.putOperation(repository, {id: v2Id, workflowId: v2Id, runId: v2.firstExecutionRunId, engineVersion: 'v2',
    type: 'issueTaskIntake', state: 'reserved', onboardPlan: 'continuation-fixture', address});
  const mixedParent = await setup(198, {coordinationOnly: true});
  assert.equal((await enroll(mixedParent, {replies: false, steps: [
    {id: 'v2-child', when: 'child-terminal', childIssue: v2Issue, childRunId: v2.firstExecutionRunId,
      phase: 'merged', action: 'verify', next: '核对子单的终态回执'},
  ]})).status, 'registered');
  const mixedState = await waitFor(mixedParent, 'parent verifies the exact v2 child terminal Run', current =>
    current.items.find(item => item.id === 'child:v2-child')?.invalid === true);
  assert.equal(mixedState.items[0].evidence.phase, 'closed');
  assert.equal(mixedState.items[0].evidence.runId, v2.firstExecutionRunId);
  await mode(mixedParent, 'closed');
  await mixedParent.registration.handle.result();

  // Freeze both real intake plans before either simulated Orca launch can return a session.
  const starter = {id: randomUUID(), state: 'busy', identity: 'shared-workspace'};
  const gate = Promise.withResolvers();
  const options = {automatic: true, starter, launchGate: gate.promise};
  const pair = [await setup(182, options), await setup(183, options)];
  try {
    await until('两张工单在接入前冻结简报', () => pair.every(task => task.plans.length));
    const ownerThread = store.communicationThreadBySession(starter.id);
    assert.ok(pair.some(task => task.id === ownerThread?.threadId));
    for (const task of pair) {
      const prompt = task.plans[0].prompt;
      if (task.id === ownerThread.threadId) assert.ok(prompt.includes('原主会话 ' + starter.id));
      else assert.match(prompt, /communication show/);
    }
  } finally { gate.resolve(); }
  summary.concurrentOwners = [];
  for (const task of pair) {
    await until('并发工单完成任务对话接入', async () => (await task.registration.handle.query('issueStatus')).childRunId);
    const relays = task.plans[0].prompt.includes('原主会话 ' + starter.id);
    const owner = relays ? starter.id : task.deliverySessionId;
    assert.equal(communication.binding(task.id).sessionId, owner);
    assert.equal(Boolean(machineCredential('agent', task.deliverySessionId, credentialEnv)), !relays);
    const token = machineCredential('agent', owner, credentialEnv).token;
    const authorized = communicationClient(api, {session: owner, token});
    assert.equal((await authorized.view(task.id)).thread.sessionId, owner);
    summary.concurrentOwners.push({thread: task.id, owner, relays});
  }
  // Deliver the report while the coordinator is busy and end the child at the first push gate.
  const rejected = await setup(82, {automatic: true});
  const attaching = await until('已固定的原主会话暂不可达', async () => {
    const current = await rejected.registration.handle.query('issueStatus');
    return current.phase === 'awaiting-task-conversation' ? current : null;
  });
  assert.match(attaching.reason, /原 Orca 结构化会话不可达/);
  assert.equal(attaching.childRunId, undefined);
  rejected.session.state = 'busy';
  await rejected.registration.handle.signal('recheckIssueWorktree');
  let reported = false;
  const rejectedWorker = await Worker.create({ connection: native, taskQueue: 'xieshu-v2-' + rejected.id,
    workflowBundle: deliveryBundle, activities: {
      watchCandidate: idle,
      readCandidate: async () => reported ? { sha: first, reportId: 'rejected-' + first } : null,
      pushInitialCandidate: async () => { throw new Error('base-diverged'); },
    } });
  startWorker(rejectedWorker);
  const rejectedChildId = await until('拒绝候选对应的原交付 Run', async () =>
    (await rejected.registration.handle.query('issueStatus')).childRunId);
  const rejectedChild = client.workflow.getHandle(rejected.id, rejectedChildId);
  assert.equal(communication.binding(rejected.id).sessionId, rejected.session.id);
  const agentCredential = machineCredential('agent', rejected.session.id, credentialEnv);
  assert.equal(machineCredential('agent', rejected.deliverySessionId, credentialEnv), null);
  rejected.agent = communicationClient(api, {token: agentCredential.token, session: rejected.session.id});
  assert.equal((await state(rejected)).registration.intakeRunId, rejected.registration.runId);
  assert.equal((await state(rejected)).registration.sessionId, rejected.session.id);
  assert.equal(rejected.session.state, 'unavailable');
  assert.equal(communication.view(rejected.id).events.length, 1);
  rejected.session.state = 'busy';
  await waitFor(rejected, '拒绝前仍在等待原候选', current =>
    current.session?.state === 'busy' && current.items.some(item => item.id.endsWith(':pending')));
  // Let the independent 4330 poller deliver the answer before resuming the
  // original Temporal Run. Both producers should observe the same native receipt.
  await mode(rejected, 'paused');
  await finalize(rejected, 82);
  const prompt = await openRequest(rejected, 'staggered-question', '继续');
  const staggeredAnswer = await answer(rejected, prompt, 'staggered-answer', '继续');
  rejected.session.state = 'idle';
  await gateway.poll();
  const sentToRejected = () => sends.filter(send => send.sessionId === rejected.session.id);
  assert.equal(sentToRejected().length, 1);
  await rejected.agent.confirmRead(rejected.id, staggeredAnswer.sequence, rejected.actor);
  await gateway.poll();
  await mode(rejected, 'active');
  const replyId = 'reply:' + prompt.request.requestId;
  const resumedReply = await until('原 Run 续办复用较早送达的答复通知', async () => {
    await gateway.poll();
    const current = await state(rejected);
    return current.wakes.some(wake => wake.itemIds.includes(replyId) && wake.status === 'delivered') && current;
  });
  assert.equal(sentToRejected().length, 1);
  assert.equal(resumedReply.wakes.at(-1).messageId, sentToRejected()[0].messageId);
  rejected.session.state = 'busy';
  await settlement(rejected, resumedReply.items.find(item => item.id === replyId));
  reported = true;
  const terminal = await rejectedChild.result({ followRuns: false });
  assert.equal(terminal.phase, 'reconciliation-required');
  assert.equal(terminal.sha, first);
  assert.equal(terminal.pr, null);

  const terminalItemId = 'delivery:verify-candidate:' + first;
  const draining = await waitFor(rejected, '终点候选进入原续办待办', current =>
    current.mode === 'closed' || current.items.some(item => item.id === terminalItemId && item.evidence.phase === terminal.phase));
  assert.equal(draining.mode, 'active', '原登记 Run 必须等终点候选办结后再关闭');
  assert.deepEqual(draining.wakes.map(wake => wake.status), ['settled']);
  assert.equal(draining.delivery.state, 'ended');
  const terminalItem = draining.items.find(item => item.id === terminalItemId);
  assert.equal(terminalItem.evidence.runId, rejectedChildId);
  assert.equal(terminalItem.evidence.reportId, 'rejected-' + first);
  assert.equal(terminalItem.evidence.pr, null);
  assert.equal(terminalItem.ready, true);
  assert.match(terminalItem.step.next, /只读核对/);

  rejected.session.state = 'idle';
  const awakened = await until('交付结束后经 4330 网关办理原唤醒', async () => {
    await gateway.poll();
    const current = await state(rejected);
    return current.wakes.some(item => item.itemIds.includes(terminalItemId) && item.status === 'delivered') && current;
  });
  assert.equal(gateway.get(rejected.id, awakened.wakes.at(-1).id).status, 'delivered');
  assert.deepEqual(awakened.wakes.at(-1).itemIds, [terminalItemId]);
  assert.equal(sentToRejected().length, 2);
  const acknowledged = await settlement(rejected, terminalItem, {
    outcome: 'blocked', text: '已在原 Run 核对 ' + first + '，推送前基线门禁拒绝，PR 未创建。', expectClosure: true,
  });
  const final = (await rejected.registration.handle.result({ followRuns: false })).continuation;
  assert.equal(final.mode, 'closed');
  assert.deepEqual(final.items.find(item => item.id === terminalItemId).result, acknowledged);
  assert.equal(final.wakes.length, 2);
  summary.rejectedCandidate = reduceStatus(final);

  summary.counts = { wakes: sends.length, mergeWrites: writes.length, unexpectedWrites: 0 };
  summary.mainAgentStop = {continuationManaged: hook.delivery.continuationManaged, sequence: answered.sequence,
    decision: hook.output.decision, intakeRunId: work.registration.runId, childRunId};
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ status: 'passed', ...summary.counts }));
} finally {
  for (const { worker } of workerRuns) worker.shutdown();
  await Promise.allSettled([...workerRuns].map(run => run.stopped));
  await records?.close();
  await listening?.close();
  store?.close();
  await native?.close();
  await connection?.close();
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
