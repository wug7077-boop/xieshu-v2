// TEMPORAL_CLI=/path/to/temporal node test/integration/issue-continuation.mjs [evidence.json]
import { putSetting } from '../fixtures/config-settings.mjs';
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
import { verifyChildMerge } from '../../src/control/child-merge-verification.mjs';
import { wakeGateway } from '../../src/control/wake-gateway.mjs';
import { issueContinuationClient } from '../../src/control/issue-continuation-client.mjs';
import { issueDelegationClient } from '../../src/control/issue-delegation-client.mjs';
import { registerIssueTask } from '../../src/control/run-issue-task.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { inspectOperations } from '../../src/control/project-health.mjs';
import { deliveryCoreActivities } from '../../src/control/delivery-core-activities.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { parseGateManifest } from '../../src/domain/delivery-core.mjs';
import { projectDigest } from '../../src/domain/project.mjs';
import { createLiveDeliverySource } from '../../packages/experiment-records/src/live-deliveries.mjs';

const repository = 'example/continuation-trial';
const profile = { repository, baseBranch: 'main', workflow: 'check.yml', job: 'test', allowedPaths: ['README.md'] };
const baseSha = '1'.repeat(40);
const candidate = '3'.repeat(40);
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
  const [deliveryBundle, nonDeliveryBundle] = await Promise.all(
    ['delivery-core-v2.ts', 'issue-non-delivery.ts'].map(bundle));
  store = openProjectStore(filename);
  store.put({ profile, state: 'active', onboardPlan: 'continuation-fixture', repositoryId: 81, workflowBlob: baseSha });
  putSetting(store, 'interaction.operatorChannel', 'workbench');
  const communication = communicationService(store);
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
  async function parent(issue, {useControllerGateway = false} = {}) {
    const id = issueTaskId(repository, issue);
    const session = {id: randomUUID(), state: 'busy', identity: 'workspace-' + issue};
    sessions.set(session.id, session);
    communication.bind({repository, issue, session: session.id});
    const agent = credential('agent', session.id, id, issue);
    const actor = {role: 'agent', session: session.id};
    const registration = await registerIssueTask(client, {workflowId: id, repository, issue, baseBranch: 'main',
      profileDigest: projectDigest(profile), coordinationOnly: true}, profile,
    {filename, address, health: async () => ({checks: []}), readIssue: async () => ({observed: {title: '隔离工单'}})});
    assert.equal((await registration.handle.describe()).type, 'issueCoordination');
    assert.equal(store.operation(repository, id + '-intake').type, 'issueTaskIntake');
    if (useControllerGateway) {
      gatewaySession = session.id;
      grantAccess(store, {role: 'controller', repository, threadId: id, issue, api, env: credentialEnv});
    }
    const activities = issueContinuationActivities({request: registration.request, runId: registration.runId, client, filename,
      address, orca, ...(!useControllerGateway && {wakeGateway: fixtureGateway(session)}),
      env: {...credentialEnv, XIESHU_COMMUNICATION_API: api}});
    const start = async () => startWorker(await Worker.create({connection: native, taskQueue: registration.taskQueue,
      workflowBundle: nonDeliveryBundle, activities}));
    return {id, session, agent, actor, registration, start, stop: await start()};
  }

  async function delivery(issue, {merge = false} = {}) {
    const threadId = issueTaskId(repository, issue);
    const workflowId = threadId + '-intake';
    const taskQueue = 'xieshu-v2-' + workflowId;
    const target = {repository, pr: null, branch: 'xieshu/' + threadId, sha: candidate, baseSha,
      reportId: 'fixture-' + issue, policyDigest: 'fixture'};
    const gates = [
      {timing: 'pre-publish', id: 'publish-candidate', kind: 'side-effect', implementationVersion: 'v1', paramsDigest: 'fixture'},
      {timing: 'pre-merge', id: 'merge-candidate', kind: 'side-effect', implementationVersion: 'v1', paramsDigest: 'fixture'},
    ];
    const manifest = parseGateManifest(merge ? gates : []);
    const handle = await client.workflow.start('deliveryCoreV2', {workflowId, taskQueue, args: [{
      workflowId: threadId, repository, issue, baseBranch: 'main', profileDigest: projectDigest(profile),
      engineVersion: 'v2', gateManifest: manifest,
      ...(!merge && {target}),
    }]});
    const runId = handle.firstExecutionRunId;
    store.putOperation(repository, {id: workflowId, workflowId, runId, repository, profileDigest: projectDigest(profile),
      engineVersion: 'v2', type: 'issueTaskIntake', state: 'reserved', onboardPlan: 'continuation-fixture', address,
      intakeRequest: {repository, profileDigest: projectDigest(profile), workflowId: threadId, issue, engineVersion: 'v2'}});
    const writes = [];
    const providers = gates.map(gate => ({...gate, provider: gate.id,
      dispatch(_key, context) {
        writes.push({gate: gate.id, sha: context.target.sha, approval: context.approval});
        return {status: 'applied', receipt: gate.id === 'publish-candidate' ? {pr, head: candidate} : {mergeSha}};
      },
      reconcile() { assert.fail('fixture effects return a receipt on their first dispatch'); },
    }));
    const activities = deliveryCoreActivities({filename, workflowId, runId, threadId, repository, manifest,
      providers: merge ? providers : []});
    const worker = await Worker.create({connection: native, taskQueue, workflowBundle: deliveryBundle, activities: {
      ...activities,
      planIssueWorkspace: () => ({operationId: threadId}),
      launchIssueWorkspace: () => ({status: 'bound', binding: {input: {branch: target.branch, baseSha}, receipt: {}}}),
      bindDeliveryCore: () => ({}),
      async watchDeliveryTarget(_task, prior) {
        if (!prior) return target;
        await delay(150);
        return null;
      },
    }});
    return {handle, runId, writes, stop: startWorker(worker)};
  }
  // #141 起，工单的普通沟通在定稿回执经原会话确认后才交给工作台；这里按批准加确认的真实路径定稿。
  const finalize = async (task, issue) => {
    const request = async (repo, endpoint) => {
      assert.equal(repo, repository);
      assert.equal(endpoint, 'issues/' + issue);
      return {number: issue, state: 'open', title: '隔离工单', html_url: `https://github.com/${repository}/issues/${issue}`,
        body: '## 目标\n续办集成试验\n## 范围\n任务对话与续办待办\n## 验收条件\n- AC1: 定稿前在工作台答复，定稿后回读原答复'};
    };
    const {card} = await previewIssue(repository, issue, {request});
    return approveIssue(repository, issue, card.revision, 'finalize-' + issue, {filename, request, session: task.session.id});
  };
  const enroll = (task, body) => operator.changeContinuation(task.id, 'register', body);
  const mode = (task, state) => operator.changeContinuation(task.id, 'mode', { mode: state });
  const state = task => operator.continuation(task.id);
  const waitFor = (task, label, predicate) => until(label, async () => {
    const current = await state(task);
    return predicate(current) ? current : null;
  });
  const drive = async task => (await task.agent.events(task.id)).driveState;
  const stop = task => runCommunicationHook({agent: 'codex', eventName: 'Stop',
    env: {...credentialEnv, ORCA_AGENT_SESSION_ID: task.session.id}, payload: {session_id: 'isolated-native'}});

  const openRequest = (task, key, option) => task.agent.request(task.id, {
    operationKey: key, kind: 'choice', question: key, options: [option, '暂缓'],
  }, task.actor);
  const answer = (task, request, key, option) => user.answer(task.id, request.request.requestId,
    { operationKey: key, answer: { option } }, userActor);

  const settlement = async (task, item) => {
    const claims = await Promise.all([1, 2].map(() => task.agent.changeContinuation(task.id, 'claim', { id: item.id })));
    assert.deepEqual(claims.map(result => result.status).sort(), ['already-claimed', 'claimed']);
    const { operationKey, answerSequence } = claims[0].claim;
    assert.equal(operationKey, claims[1].claim.operationKey);
    assert.equal((await drive(task)).pending.find(pending => pending.itemId === item.id)?.claim?.operationKey, operationKey);
    if (answerSequence) await task.agent.confirmRead(task.id, answerSequence, task.actor);
    const body = { operationKey, text: '已核验原回执', ...(answerSequence && { replyTo: answerSequence }) };
    const business = await task.agent.message(task.id, body, task.actor);
    assert.equal((await task.agent.message(task.id, body, task.actor)).sequence, business.sequence);
    const finish = { id: item.id, operationKey, sequence: business.sequence, outcome: 'completed' };
    const settled = await task.agent.changeContinuation(task.id, 'result', finish);
    assert.equal(settled.status, 'settled');
    assert.equal((await drive(task)).pending.some(pending => pending.itemId === item.id), false);
    assert.deepEqual(await task.agent.changeContinuation(task.id, 'result', finish), settled);
    return settled.result;
  };

  const child = await delivery(81, {merge: true});
  const childRunId = child.runId;
  assert.equal((await child.handle.describe()).type, 'deliveryCoreV2');
  await until('子单等待合并批准', async () => (await child.handle.query('state')).phase === 'awaiting-approval');
  const parents = [await parent(105), await parent(106)];
  const [firstParent, busyParent] = parents;
  const plan = {steps: [
    {id: 'verify', when: 'child-terminal', childIssue: 81, childRunId, phase: 'merged',
      action: 'verify', next: '核实部署是否已达约定版本'},
    {id: 'next', when: 'child-terminal', childIssue: 81, childRunId, phase: 'merged',
      action: 'start-issue', targetIssue: 107, next: '等待开工决定'},
  ]};
  const mergePlan = {steps: [
    {...plan.steps[0], action: 'verify-merge', next: '核对子单的托管端合并回执'}, plan.steps[1],
  ]};
  firstParent.session.state = 'idle';
  for (const task of parents) {
    const registered = await enroll(task, {...(task === firstParent ? plan : mergePlan), replies: task === firstParent});
    assert.equal(registered.status, 'registered');
    assert.equal(registered.registration.intakeRunId, task.registration.runId);
  }
  records = createLiveDeliverySource({address});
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
  await assert.rejects(firstParent.agent.changeContinuation(firstParent.id, 'mode', {mode: 'closed'}), {status: 403});
  await waitFor(firstParent, '先空闲的父单等待子 Run',
    current => current.items.find(item => item.id === 'child:verify')?.reason?.includes('结束'));
  assert.deepEqual(sends, []);

  // Group the terminal child receipt and the user's answer into the same uncertain wake.
  await mode(firstParent, 'paused');
  firstParent.session.state = 'unavailable';
  firstParent.session.loseReceipt = true;
  const prompt = await openRequest(firstParent, 'recheck-current', '核对子单回执');
  const note = await user.message(firstParent.id, {operationKey: 'pre-finalize-note', text: '定稿前的工作台留言'});
  assert.equal(note.actor.entry, 'workbench');
  const answered = await answer(firstParent, prompt, 'operator-reply', '核对子单回执');
  assert.equal((await finalize(firstParent, 105)).conversation.entry, 'parallel');
  await assert.rejects(answer(firstParent, prompt, 'late-answer', '核对子单回执'), {status: 409, code: 'request-not-open'});
  assert.equal((await answer(firstParent, prompt, 'operator-reply', '核对子单回执')).sequence, answered.sequence);
  const hook = await stop(firstParent);
  assert.equal(hook.output.decision, 'block');
  assert.match(hook.output.reason, new RegExp(`communication ack.*--sequence ${answered.sequence}(?:\\D|$)`));
  assert.equal(hook.delivery.continuationManaged, true);

  const approval = {repository, pr, sha: candidate, decisionId: 'explicit-current-head'};
  await assert.rejects(child.handle.executeUpdate('approve', {args: [{...approval, sha: '2'.repeat(40)}]}));
  assert.equal(child.writes.length, 1);
  assert.deepEqual(await child.handle.executeUpdate('approve', {args: [approval]}),
    {status: 'accepted', pr, sha: candidate});
  const delivered = await child.handle.result();
  assert.equal(delivered.phase, 'merged');
  assert.equal(delivered.mergeSha, mergeSha);
  assert.deepEqual(child.writes.at(-1), {gate: 'merge-candidate', sha: candidate, approval});
  await child.stop();

  // AC2 order 1: doctor archives the completed ordinary V2 child BEFORE parent verification.
  const childIntakeId = issueTaskId(repository, 81) + '-intake';
  const [archivedChild] = await inspectOperations([store.operation(repository, childIntakeId)]);
  assert.equal(archivedChild.state, 'done');
  assert.equal(archivedChild.runId, childRunId);
  store.putOperation(repository, archivedChild);
  assert.deepEqual(await inspectOperations([store.operation(repository, childIntakeId)]), []);
  // Archived V2 child remains read-only readable on its bound Run, and cannot resume writes.
  const childThreadId = issueTaskId(repository, 81);
  const childSession = randomUUID();
  communication.bind({repository, issue: 81, session: childSession});
  store.putCommunicationThread({...store.communicationThread(childThreadId),
    continuation: {intakeRunId: childRunId, sessionId: childSession}});
  const childAgent = credential('agent', childSession, childThreadId, 81);
  assert.equal((await operator.continuation(childThreadId)).mode, 'closed');
  await assert.rejects(childAgent.changeContinuation(childThreadId, 'claim', {id: 'child:verify'}), {status: 409});

  await waitFor(busyParent, '先结束的子 Run 由忙碌父单保留',
    current => current.items.some(item => item.id === 'child:verify' && item.ready));
  await mode(firstParent, 'active');
  await waitFor(firstParent, '已取得子单回执与用户答复，原会话暂不可达',
    current => current.session?.state === 'unavailable' && current.items.filter(item => item.ready).length === 2);
  assert.deepEqual(sends, []);
  firstParent.session.state = 'idle';
  const uncertain = await waitFor(firstParent, '原投递回执不明', current => current.wakes.at(-1)?.status === 'uncertain');
  const [wake] = uncertain.wakes;
  const ready = uncertain.items.filter(item => item.ready);
  const verification = ready.find(item => item.id === 'child:verify');
  const reply = ready.find(item => item.kind === 'reply');
  assert.equal(verification.evidence.runId, childRunId);
  assert.equal(verification.evidence.mergeSha, mergeSha);
  assert.equal(reply.evidence.answer.sequence, answered.sequence);
  assert.equal(wake.itemIds.length, 2);
  assert.equal(sends.length, 1);

  await firstParent.stop();
  await firstParent.start();
  const resumed = await waitFor(firstParent, '恢复原协调 Run 和投递请求', current => current.wakes[0]?.id === wake.id);
  assert.equal(resumed.registration.intakeRunId, firstParent.registration.runId);
  firstParent.session.state = 'busy';
  await assert.rejects(verifyChildMerge({client: firstParent.agent, actor: firstParent.actor,
    threadId: firstParent.id, repository, id: verification.id}), /只可核对/);
  const firstOutcome = await settlement(firstParent, verification);
  assert.equal((await state(firstParent)).wakes[0].status, 'uncertain');
  await settlement(firstParent, reply);
  const settled = await waitFor(firstParent, '原唤醒对账完成', current => current.wakes[0]?.status === 'settled');
  assert.equal(settled.wakes[0].id, wake.id);
  assert.equal(settled.wakes[0].messageId, undefined);
  assert.equal(sends.length, 1);
  assert.deepEqual((await stop(firstParent)).output, {});
  summary.deliveryAndReply = reduceStatus(settled);

  const manual = await openRequest(firstParent, 'manual-first', '回读');
  const manualAnswer = await answer(firstParent, manual, 'manual-answer', '回读');
  await firstParent.agent.confirmRead(firstParent.id, manualAnswer.sequence, firstParent.actor);
  await firstParent.agent.message(firstParent.id, {operationKey: 'manual-business', text: '手工回合内已完成',
    replyTo: manualAnswer.sequence}, firstParent.actor);
  await waitFor(firstParent, '人工结果自动对账',
    current => current.items.some(item => item.result?.operationKey === 'manual-business'));
  assert.equal(sends.length, 1);

  busyParent.session.state = 'idle';
  const activated = await waitFor(busyParent, '忙碌父单空闲后接续', current => current.wakes.at(-1)?.status === 'delivered');
  const verifyId = 'child:verify';
  const {evidence} = activated.items.find(item => item.id === verifyId);
  assert.equal(evidence.mergeSha, mergeSha);
  assert.equal(evidence.baseBranch, profile.baseBranch);
  busyParent.session.state = 'busy';
  const instructions = (await stop(busyParent)).output.reason;
  assert.match(instructions, /communication continuation-verify .*--item 'child:verify'/);
  assert.doesNotMatch(instructions, /continuation-verify .*child:next/);
  assert.doesNotMatch(instructions, /continuation-claim .*child:verify/);
  const childWorkflow = issueTaskId(repository, 81);
  const verify = hostedMergeSha => verifyChildMerge({
    client: busyParent.agent, actor: busyParent.actor, threadId: busyParent.id, repository, id: verifyId,
    request: async (repo, endpoint, ...args) => {
      assert.deepEqual([repo, endpoint, ...args], [repository, 'pulls/' + pr]);
      return {number: pr, html_url: `https://github.com/${repository}/pull/${pr}`,
        state: 'closed', merged: true, merged_at: '2026-11-21T06:00:00Z', merge_commit_sha: hostedMergeSha,
        head: {repo: {full_name: repository}, ref: 'xieshu/' + childWorkflow, sha: candidate},
        base: {repo: {full_name: repository}, ref: profile.baseBranch, sha: baseSha},
        body: `<!-- xieshu-v2-pilot ${childWorkflow} -->\n\nCloses #81`};
    },
  });
  const messages = async () => (await busyParent.agent.events(busyParent.id)).events
    .filter(event => event.type === 'message.recorded' && event.actor.role === 'agent');
  await assert.rejects(verify('5'.repeat(40)), /合并回执/);
  const claimed = (await state(busyParent)).items.find(item => item.id === verifyId);
  assert.equal(claimed.result, undefined);
  assert.deepEqual(await messages(), []);
  const claimKey = claimed.claim.operationKey;
  assert.notEqual(claimKey, activated.wakes.at(-1).id);
  assert.equal((await drive(busyParent)).pending.find(item => item.itemId === verifyId)?.claim?.operationKey, claimKey);

  const verified = await verify(mergeSha);
  assert.equal(verified.status, 'settled');
  const busyOutcome = verified.result;
  assert.equal(busyOutcome.outcome, 'completed');
  assert.equal(busyOutcome.operationKey, claimKey);
  for (const value of [childRunId, candidate, mergeSha]) assert.ok(verified.summary.includes(value));
  assert.equal((await drive(busyParent)).pending.some(item => item.itemId === verifyId), false);
  const repeated = await verify(mergeSha);
  assert.equal(repeated.status, 'settled');
  assert.deepEqual(repeated.result, busyOutcome);
  const receipts = await messages();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].operationKey, claimKey);
  assert.equal(receipts[0].sequence, busyOutcome.sequence);
  assert.equal(receipts[0].message.text, verified.summary);
  summary.parents = [];
  for (const [task, outcome] of [[firstParent, firstOutcome], [busyParent, busyOutcome]]) {
    const current = await state(task);
    assert.match(current.items.find(item => item.id === 'child:next').reason, /独立授权/);
    assert.equal((await task.agent.changeContinuation(task.id, 'claim', {id: 'child:next'})).status, 'blocked');
    await mode(task, 'closed');
    const result = await task.registration.handle.result();
    assert.equal(result.phase, 'closed');
    assert.equal(result.continuation.mode, 'closed');
    assert.deepEqual(result.continuation.items.find(item => item.id === 'child:verify').result, outcome);
    const history = await task.registration.handle.fetchHistory();
    assert.ok(history.events.every(event => !event.startChildWorkflowExecutionInitiatedEventAttributes &&
      event.activityTaskScheduledEventAttributes?.activityType?.name !== 'planIssueWorkspace'));
    if (task === firstParent) {
      await Worker.runReplayHistory({workflowBundle: nonDeliveryBundle}, history, task.registration.handle.workflowId);
    }
    const ended = await records.read(task.id, task.registration.runId);
    assert.equal(ended.status, 'COMPLETED');
    assert.equal(ended.queryStatus, 'terminal');
    if (task === busyParent) {
      const [archived] = await inspectOperations([store.operation(repository, task.id + '-intake')]);
      assert.equal(archived.state, 'done');
      store.putOperation(repository, archived);
      assert.deepEqual((await state(task)).items, result.continuation.items);
      assert.deepEqual((await verify(mergeSha)).result, outcome);
      await assert.rejects(task.agent.changeContinuation(task.id, 'claim', {id: verifyId}), {status: 409});
      await assert.rejects(mode(task, 'active'), {status: 409});
      assert.equal((await messages()).length, 1);
    }
    summary.parents.push(reduceStatus(result.continuation));
  }

  // A terminal phase different from the plan cannot authorize the next step.
  const otherChild = await delivery(197);
  assert.equal((await otherChild.handle.result()).phase, 'closed');
  await otherChild.stop();
  const mixedParent = await parent(198, {useControllerGateway: true});
  assert.equal((await enroll(mixedParent, {steps: [
    {id: 'v2-child', when: 'child-terminal', childIssue: 197, childRunId: otherChild.runId,
      phase: 'merged', action: 'verify', next: '核对子单的终态回执'},
  ]})).status, 'registered');
  const mixedState = await waitFor(mixedParent, '父单核对不匹配的 V2 子单终态', current =>
    current.items.find(item => item.id === 'child:v2-child')?.invalid === true);
  assert.equal(mixedState.items[0].evidence.phase, 'closed');
  assert.equal(mixedState.items[0].evidence.runId, otherChild.runId);
  // AC2 order 2: doctor archives the completed ordinary V2 child AFTER parent verification.
  const otherChildIntakeId = issueTaskId(repository, 197) + '-intake';
  const [archivedOtherChild] = await inspectOperations([store.operation(repository, otherChildIntakeId)]);
  assert.equal(archivedOtherChild.state, 'done');
  assert.equal(archivedOtherChild.runId, otherChild.runId);
  store.putOperation(repository, archivedOtherChild);
  assert.deepEqual(await inspectOperations([store.operation(repository, otherChildIntakeId)]), []);

  // 4330 can deliver the answer while the parent is paused. Resuming the original
  // Run must recover that same receipt, including after the agent confirms reading.
  await mode(mixedParent, 'paused');
  await finalize(mixedParent, 198);
  const question = await openRequest(mixedParent, 'staggered-question', '继续');
  const staggered = await answer(mixedParent, question, 'staggered-answer', '继续');
  mixedParent.session.state = 'idle';
  await gateway.poll();
  const sent = () => sends.filter(row => row.sessionId === mixedParent.session.id);
  assert.equal(sent().length, 1);
  await mixedParent.agent.confirmRead(mixedParent.id, staggered.sequence, mixedParent.actor);
  await gateway.poll();
  await mode(mixedParent, 'active');
  const replyId = 'reply:' + question.request.requestId;
  const reused = await until('原协调 Run 接回较早送达的网关回执', async () => {
    await gateway.poll();
    const current = await state(mixedParent);
    return current.wakes.some(item => item.itemIds.includes(replyId) && item.status === 'delivered') && current;
  });
  assert.equal(sent().length, 1);
  const receipt = reused.wakes.at(-1);
  assert.equal(receipt.messageId, sent()[0].messageId);
  assert.equal(gateway.get(mixedParent.id, receipt.id).status, 'delivered');
  mixedParent.session.state = 'busy';
  await settlement(mixedParent, reused.items.find(item => item.id === replyId));
  await mode(mixedParent, 'closed');
  summary.gateway = reduceStatus((await mixedParent.registration.handle.result()).continuation);

  summary.counts = {wakes: sends.length, mergeWrites: child.writes.filter(write => write.gate === 'merge-candidate').length};
  summary.mainAgentStop = {continuationManaged: hook.delivery.continuationManaged, sequence: answered.sequence,
    decision: hook.output.decision, intakeRunId: firstParent.registration.runId, childRunId};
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
