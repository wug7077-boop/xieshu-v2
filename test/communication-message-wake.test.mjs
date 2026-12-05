import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openPage } from './fixtures/communication-page.mjs';
import { DatabaseSync } from 'node:sqlite';
import { projectCommunication } from '../src/domain/communication.mjs';
import { continuationItems } from '../src/domain/issue-continuation.mjs';
import { issueContinuationClient } from '../src/control/issue-continuation-client.mjs';
import { communicationCommand } from '../src/control/communication-cli.mjs';
import { controllerWakeClient } from '../src/control/controller-wake-client.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { settleWakeItems } from '../src/control/wake-outbox.mjs';
import { communicationService, continuationCommunicationFacts } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'example/f17';
const session = '11111111-1111-4111-8111-111111111111';
const agent = {role: 'agent', session};
const user = {role: 'user', entry: 'workbench'};
const workspaceIdentity = 'wt2:local:example';

test('the communication service sends from its own Orca terminal without inheriting a chat identity', async t => {
  const identity = {
    ORCA_TERMINAL_HANDLE: 'term_service',
    ORCA_AGENT_SESSION_ID: session,
    ORCA_AGENT_SESSION_SPAWN_TOKEN: 'launcher-token',
    ORCA_STRUCTURED_SESSION: '1',
  };
  for (const [key, value] of Object.entries(identity)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const sent = [];
  let terminalReads = 0;
  const terminal = {handle: identity.ORCA_TERMINAL_HANDLE, connected: true, writable: true, orphaned: false,
    worktreeId: 'worktree', tabId: 'tab', leafId: 'leaf'};
  const run = async (_program, args, _cwd, {environment, timeout}) => {
    if (args[0] === 'terminal') {
      terminalReads++;
      assert.deepEqual(args.slice(0, 4), ['terminal', 'show', '--terminal', identity.ORCA_TERMINAL_HANDLE]);
      assert.equal(timeout, 5000);
      return JSON.stringify({ok: true, result: {terminal}});
    }
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'send']);
    sent.push(Object.fromEntries(Object.keys(identity).map(key => [key, environment[key]])));
    return JSON.stringify({ok: true, result: {messageId: 'msg_sent'}});
  };
  const mail = {subject: '留言', body: '读取原事件'};
  const sender = issueContinuationOrca(run, {fromTerminal: true});
  assert.equal(await sender.senderTerminalHandle(), identity.ORCA_TERMINAL_HANDLE);
  assert.equal(await sender.senderAvailable(), true);
  for (const [field, bad] of [['handle','other'], ['connected',false], ['writable',false], ['orphaned',true],
    ['worktreeId',undefined], ['tabId',undefined], ['leafId',undefined]]) {
    const valid = terminal[field];
    terminal[field] = bad;
    assert.equal(await sender.senderTerminalHandle(), null);
    assert.equal(await sender.senderAvailable(), false);
    terminal[field] = valid;
  }
  const verifiedReads = terminalReads;
  assert.equal(await issueContinuationOrca(run).senderTerminalHandle(), null);
  process.env.ORCA_TERMINAL_HANDLE = 'orca_session_id:' + session;
  assert.equal(await sender.senderTerminalHandle(), null);
  assert.equal(terminalReads, verifiedReads);
  process.env.ORCA_TERMINAL_HANDLE = identity.ORCA_TERMINAL_HANDLE;
  await sender.send(session, mail);
  assert.equal(issueContinuationOrca(run).send, undefined);
  const worker = Object.fromEntries(Object.keys(identity).map(key => [key, undefined]));
  assert.deepEqual(sent, [{...worker, ORCA_TERMINAL_HANDLE: identity.ORCA_TERMINAL_HANDLE}]);
});

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-message-wake-'));
  const file = path.join(dir, 'registry.sqlite');
  let store = openProjectStore(file);
  t.after(async () => { store.close(); await rm(dir, {recursive: true, force: true}); });
  store.put({profile: {repository}, state: 'active'});
  store.putFlowPlugin({id: 'workbench-control', scope: 'global', enabled: true});
  let service = communicationService(store);
  const {threadId} = await service.bind({repository, issue: 12, session});
  store.putCommunicationThread({...store.communicationThread(threadId),
    finalization: {decisionId: 'finalized', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00Z'}});
  return {
    threadId, file,
    get store() { return store; },
    get service() { return service; },
    restart() {
      store.close();
      store = openProjectStore(file);
      service = communicationService(store);
    },
  };
}

test('#309 blocked report collection clears sender health until the unified probe finishes', async t => {
  const f = await fixture(t);
  let handle = 'term_original';
  let collection;
  let checked;
  let probes = 0;
  const gateway = wakeGateway(f.store, f.file, {
    collectWakeReports() { checked?.resolve(); return collection?.promise; },
    transport: {
      async senderAvailable() { assert.fail('use the unified terminal probe'); },
      async senderTerminalHandle() { probes++; return handle; },
    },
  });
  assert.deepEqual(gateway.health(), {state: 'sender-unavailable'});
  await gateway.poll();
  assert.equal(gateway.health().coordinatorHandle, 'term_original');
  collection = Promise.withResolvers();
  checked = Promise.withResolvers();
  const poll = gateway.poll();
  await checked.promise;
  assert.equal(gateway.health().state, 'sender-unavailable');
  assert.equal(gateway.health().coordinatorHandle, undefined);
  handle = null;
  collection.resolve();
  await poll;
  assert.equal(gateway.health().state, 'sender-unavailable');
  assert.equal(gateway.health().coordinatorHandle, undefined);
  handle = 'term_replacement';
  await gateway.poll();
  assert.equal(gateway.health().state, 'ready');
  assert.equal(gateway.health().coordinatorHandle, handle);
  assert.equal(probes, 3);
});

test('#309 a mid-cycle terminal loss clears health and defers delivery until recovery', async t => {
  const f = await fixture(t);
  f.service.message(f.threadId, {operationKey: 'terminal-loss', text: '需要关注'}, user);
  let handle = 'term_original';
  let disconnect = true;
  const sends = [];
  const gateway = wakeGateway(f.store, f.file, {
    refreshMergedDelivery() { if (disconnect) handle = null; },
    transport: {
      async senderTerminalHandle() { return handle; },
      async locate() { return {state: 'idle', workspaceIdentity}; },
      async send() { sends.push(handle); return {messageId: 'msg_recovered'}; },
    },
  });
  await gateway.poll();
  assert.equal(gateway.health().state, 'sender-unavailable');
  assert.equal(gateway.health().coordinatorHandle, undefined);
  assert.deepEqual(sends, []);
  disconnect = false;
  handle = 'term_replacement';
  await gateway.poll();
  assert.equal(gateway.health().coordinatorHandle, handle);
  assert.deepEqual(sends, [handle]);
});

for (const state of ['busy', 'unavailable']) {
  test(`#309 slow ${state} lookup rechecks a disconnected sender before publishing health`, async t => {
    const f = await fixture(t);
    f.service.message(f.threadId, {operationKey: 'slow-locate', text: '需要关注'}, user);
    const locating = Promise.withResolvers();
    const located = Promise.withResolvers();
    let handle = 'term_original';
    let time = Date.UTC(2026, 11, 6);
    const gateway = wakeGateway(f.store, f.file, {
      now: () => time,
      transport: {
        async senderTerminalHandle() { return handle; },
        async locate() { locating.resolve(); return located.promise; },
        async send() { assert.fail('target is not idle'); },
      },
    });
    const poll = gateway.poll();
    await locating.promise;
    const before = gateway.health();
    assert.equal(before.coordinatorHandle, handle);
    handle = null;
    time += 30_000;
    located.resolve({state, workspaceIdentity});
    await poll;
    assert.deepEqual(gateway.health(), {state: 'sender-unavailable', checkedAt: new Date(time).toISOString()});
    assert.notEqual(before.checkedAt, gateway.health().checkedAt);
  });
}

test('a finalized workbench message wakes the bound idle session before intake and replays without a duplicate', async t => {
  const f = await fixture(t);
  const input = {operationKey: 'first-note', text: '用户正文不得进入唤醒指令'};
  const first = f.service.message(f.threadId, input, user);
  assert.deepEqual(f.service.message(f.threadId, input, user), {...first, duplicate: true});
  assert.equal(f.store.pendingWakeOutbox().length, 1);
  const messages = [];
  let state = 'busy';
  const transport = {
    async senderAvailable() { return true; },
    async locate(repo, owner) {
      assert.deepEqual([repo, owner], [repository, session]);
      return {state, workspaceIdentity};
    },
    async send(owner, mail) { messages.push({owner, mail}); return {messageId: 'msg_first'}; },
  };
  await wakeGateway(f.store, f.file, {transport}).poll();
  assert.equal(messages.length, 0);
  state = 'idle';
  const options = {transport, api: "http://127.0.0.1:14430"};
  const a = wakeGateway(f.store, f.file, options);
  const b = wakeGateway(f.store, f.file, options);
  await Promise.all([a.poll(), b.poll()]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].owner, session);
  assert.match(messages[0].mail.body, /事件 #1/);
  assert.match(messages[0].mail.body, /127\.0\.0\.1:14430/);
  assert.match(messages[0].mail.body, / ack .* --sequence 1/);
  assert.doesNotMatch(messages[0].mail.body, /用户正文不得进入唤醒指令/);
  f.restart();
  await wakeGateway(f.store, f.file, {transport}).poll();
  assert.equal(messages.length, 1);
  assert.equal(f.store.wakeOutbox(f.threadId, 'event-' + first.eventId).attempt.messageId, 'msg_first');
});

test('wake read and acknowledgment commands target the same named instance as the event', async t => {
  const f = await fixture(t);
  const {projectId} = f.store.projectIdentity(repository);
  const sessionId = '22222222-2222-4222-8222-222222222222';
  f.store.putContainer({projectId, containerId: 'review', businessType: 'read-only', name: 'review'});
  const thread = f.service.bind({repository, task: 'release', session: sessionId,
    projectId, containerId: 'review', instanceId: 'run-2'});
  f.service.message(thread.threadId, {operationKey: 'follow-up', text: '请确认验收结果'}, user);
  const mails = [];
  await wakeGateway(f.store, f.file, {transport: {
    senderAvailable: async () => true, locate: async () => ({state: 'idle', workspaceIdentity}),
    send: async (owner, mail) => { mails.push({owner, mail}); return {messageId: 'msg_review'}; },
  }}).poll();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].owner, sessionId);
  for (const verb of ['read', 'ack']) {
    const line = mails[0].mail.body.split('\n').find(line => line.includes(' ' + verb + ' '));
    assert.ok(line?.includes(`--task release --project-id '${projectId}' --container-id 'review' --instance-id 'run-2'`));
  }
});

test('an in-flight intake batches answers with messages and reconciles one receipt after restart', async t => {
  const f = await fixture(t);
  const intake = f.threadId + '-intake';
  f.store.putOperation(repository, {id: intake, workflowId: intake, type: 'issueTaskIntake', state: 'reserved'});
  const request = f.service.request(f.threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
  f.service.answer(f.threadId, request.request.requestId, {operationKey: 'answer', answer: {text: '已确认'}}, user);
  assert.equal(f.store.pendingWakeOutbox().length, 1);
  const facts = continuationCommunicationFacts(f.store, f.store.communicationThread(f.threadId),
    {sessionId: session, startSequence: 0, openRequestIds: []}, {steps: [], replies: true});
  assert.ok(facts.requests[0].answer);
  const note = f.service.message(f.threadId, {operationKey: 'note', text: '补充一条'}, user);
  let sends = 0;
  const transport = {
    async senderAvailable() { return true; },
    async locate() { return {state: 'idle', workspaceIdentity}; },
    async send() {
      sends++;
      throw Object.assign(new Error('receipt lost'), {receipt: {requestId: 'original-request'}});
    },
    async receipt(_owner, mail, attempt) {
      assert.match(mail.body, new RegExp('事件 #' + note.sequence));
      assert.equal(attempt.requestId, 'original-request');
      return {messageId: 'msg_original'};
    },
  };
  await wakeGateway(f.store, f.file, {transport}).poll();
  f.restart();
  await wakeGateway(f.store, f.file, {transport}).poll();
  assert.equal(sends, 1);
  assert.equal(f.store.wakeOutbox(f.threadId, 'event-' + note.eventId).attempt.messageId, 'msg_original');
});

for (const initialStatus of ['delivered', 'uncertain']) {
  test('staggered replies share the event receipt when ' + initialStatus, async t => {
    const {threadId, service, store, file} = await fixture(t);
    const intakeRunId = 'reply-run';
    const intake = threadId + '-intake';
    store.putOperation(repository, {id: intake, workflowId: intake, type: 'issueTaskIntake', state: 'reserved', runId: intakeRunId});
    store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId, workspaceIdentity}});
    const env = {XIESHU_COMMUNICATION_HOME: path.dirname(file)};
    const mails = [];
    let receipt;
    const gateway = wakeGateway(store, file, {onError(error) { throw error; }, transport: {
      senderAvailable: async () => true,
      locate: async () => ({state: 'idle', workspaceIdentity}),
      async send(_owner, mail) {
        mails.push(mail);
        if (initialStatus === 'uncertain' && mails.length === 1) return {requestId: 'native-reply'};
        return {messageId: 'msg_' + mails.length};
      },
      receipt: async () => receipt,
    }});
    const server = await listenCommunication(service, {wakeGateway: gateway, port: 0});
    t.after(() => server.close());
    grantAccess(store, {role: 'controller', api: server.url, env, repository, issue: 12, threadId});
    const controller = controllerWakeClient(threadId, env);
    const question = service.request(threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
    const id = question.request.requestId;
    service.answer(threadId, id, {operationKey: 'answer', answer: {text: '已确认'}}, user);
    await gateway.poll();
    assert.equal(mails.length, 1);
    const wake = {intakeRunId, operationKey: 'temporal-wake', itemIds: ['reply:' + id]};
    await controller.submit(wake);
    await gateway.poll();
    assert.equal(mails.length, 1);
    assert.equal((await controller.submit(wake)).status, initialStatus);
    receipt = {messageId: 'msg_1'};
    await gateway.poll();
    const query = {intakeRunId, operationKey: wake.operationKey};
    assert.equal((await controller.get(query)).messageId, 'msg_1');
    await controller.submit({...wake, operationKey: 'next-wake', itemIds: [...wake.itemIds, 'child:next']});
    await gateway.poll();
    assert.equal(mails.length, 2);
    assert.match(mails[1].body, /child:next/);
  });
}

async function checkReplyDeadline(t, submitBeforeAck) {
  const {store, file, threadId, service, gateway, mails, advance} = await timedWakes(t);
  const intakeRunId = 'answer-run';
  const intake = threadId + '-intake';
  store.putOperation(repository, {id: intake, workflowId: intake, type: 'issueTaskIntake', state: 'reserved', runId: intakeRunId});
  store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId, workspaceIdentity}});
  const server = await listenCommunication(service, {wakeGateway: gateway, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(file), ORCA_AGENT_SESSION_ID: session};
  const scope = {api: server.url, env, repository, issue: 12, threadId};
  grantAccess(store, {role: 'controller', ...scope});
  grantAccess(store, {role: 'agent', session, ...scope});
  const controller = controllerWakeClient(threadId, env);
  const question = service.request(threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
  const requestId = question.request.requestId;
  const answer = service.answer(threadId, requestId, {operationKey: 'answer', answer: {text: '已确认'}}, user);
  await gateway.poll();
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, new RegExp(' ack .* --sequence ' + answer.sequence));
  const itemIds = ['reply:' + requestId];
  const wake = {intakeRunId, operationKey: 'late-reply', itemIds, claimTimeoutMs: 1000};
  async function submitReply() {
    const plan = {steps: [], replies: true};
    const facts = continuationCommunicationFacts(store, store.communicationThread(threadId),
      {sessionId: session, startSequence: 0, openRequestIds: []}, plan);
    const readyIds = continuationItems(plan, facts).filter(item => item.ready).map(item => item.id);
    assert.deepEqual(readyIds, itemIds);
    await controller.submit({...wake, itemIds: readyIds});
  }
  if (submitBeforeAck) {
    await submitReply();
    await gateway.poll();
    assert.equal(mails.length, 1);
  }
  advance(900);
  await communicationCommand(['ack', repository, '--issue', '12', '--sequence', String(answer.sequence)], {env});
  await gateway.poll();
  assert.equal(store.wakeOutbox(threadId, 'event-' + answer.eventId).status, 'settled');
  if (!submitBeforeAck) await submitReply();
  await gateway.poll();
  assert.equal(mails.length, 1);
  assert.equal((await controller.submit(wake)).messageId, 'msg_1');
  advance(99);
  await gateway.poll();
  assert.deepEqual(service.view(threadId).events.filter(event => event.type === 'claim-overdue'), []);
  advance(1);
  await gateway.poll();
  assert.equal((await controller.submit(wake)).status, 'claim-overdue');
  assert.equal(mails.length, 1);
  const alerts = service.view(threadId).events.filter(event => event.type === 'claim-overdue');
  assert.deepEqual(alerts.map(event => event.alert.itemIds), [itemIds]);
  const operatorEnv = {XIESHU_COMMUNICATION_HOME: path.dirname(file)};
  operatorEnv.XIESHU_OPERATOR_CREDENTIAL = grantAccess(store, {role: 'operator', api: server.url, env: operatorEnv, repository}).file;
  const retry = await communicationCommand(['re-nudge', repository, '--issue', '12', '--wake-key', alerts[0].alert.wakeKey,
    '--operation-key', 'retry-late-reply'], {env: operatorEnv});
  assert.deepEqual(retry.itemIds, itemIds);
  await gateway.poll();
  assert.equal(mails.length, 2);
  assert.ok(mails[1].body.includes(itemIds[0]));
}

test('an acknowledged answer covers its late replies continuation and still permits an explicit re-nudge',
  t => checkReplyDeadline(t, false));

test('a replies continuation polled before ack retains the original delivery deadline',
  t => checkReplyDeadline(t, true));

async function coveredReplyAndChild(t) {
  const f = await timedWakes(t);
  const intakeRunId = 'mixed-run';
  f.store.putCommunicationThread({...f.store.communicationThread(f.threadId), continuation: {intakeRunId, workspaceIdentity}});
  const question = f.service.request(f.threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
  const requestId = question.request.requestId;
  const answer = f.service.answer(f.threadId, requestId, {operationKey: 'answer', answer: {text: '已确认'}}, user);
  const replyId = 'reply:' + requestId;
  const childId = 'child:b';
  f.gateway.submit(f.threadId, {intakeRunId, operationKey: 'child', itemIds: [childId]});
  await f.gateway.poll();
  const wake = {intakeRunId, operationKey: 'mixed', itemIds: [replyId, childId], claimTimeoutMs: 1000};
  f.gateway.submit(f.threadId, wake);
  await f.gateway.poll();
  assert.equal(f.mails.length, 1);
  settleWakeItems(f.store, f.threadId, [childId]);
  return {f, answer, replyId, childId};
}

test('a covered reply still expires independently after its sibling child is claimed', async t => {
  const {f, answer, replyId, childId} = await coveredReplyAndChild(t);
  f.service.confirmRead(f.threadId, answer.sequence, agent);
  await f.gateway.poll();
  f.advance(1000);
  await f.gateway.poll();
  assert.equal(f.mails.length, 1);
  assert.deepEqual(f.alerts().map(event => event.alert.itemIds), [[replyId]]);
  const retry = f.gateway.renudge(f.threadId, {operationKey: 'retry-mixed', wakeKey: f.alerts()[0].alert.wakeKey});
  assert.deepEqual(retry.itemIds, [replyId]);
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
  assert.ok(f.mails[1].body.includes(replyId));
  assert.ok(!f.mails[1].body.includes(childId));
});

test('replying to a covered answer before ack keeps its deadline from reopening', async t => {
  const {f, answer} = await coveredReplyAndChild(t);
  f.service.message(f.threadId, {operationKey: 'reply', replyTo: answer.sequence, text: '已处理'}, agent);
  f.service.confirmRead(f.threadId, answer.sequence, agent);
  f.advance(300_000);
  await f.gateway.poll();
  assert.equal(f.gateway.get(f.threadId, 'event-' + answer.eventId).status, 'settled');
  assert.deepEqual(f.store.pendingWakeOutbox(f.threadId), []);
  assert.deepEqual(f.alerts(), []);
  assert.equal(f.mails.length, 1);
});

test('an ack during answer delivery preserves the original attempt for receipt reconciliation', async t => {
  const {store, file, threadId, service} = await fixture(t);
  const intakeRunId = 'ack-during-send';
  store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId, workspaceIdentity}});
  const question = service.request(threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
  const id = question.request.requestId;
  const answer = service.answer(threadId, id, {operationKey: 'answer', answer: {text: '已确认'}}, user);
  let sends = 0;
  const transport = {
    senderAvailable: async () => true,
    locate: async () => ({state: 'idle', workspaceIdentity}),
    async send() {
      sends++;
      service.confirmRead(threadId, answer.sequence, agent);
      return {requestId: 'original-request'};
    },
    async receipt(_session, _mail, attempt) {
      assert.equal(attempt.requestId, 'original-request');
      return {messageId: 'msg_answer'};
    },
  };
  const options = {transport, onError(error) { throw error; }};
  await wakeGateway(store, file, options).poll();
  const gateway = wakeGateway(store, file, options);
  const wake = {operationKey: 'late-reply', intakeRunId, itemIds: ['reply:' + id]};
  gateway.submit(threadId, wake);
  await gateway.poll();
  assert.equal(sends, 1);
  assert.equal(gateway.get(threadId, wake.operationKey).messageId, 'msg_answer');
});

test('read or merged messages stop waiting without sending', async t => {
  const f = await fixture(t);
  const message = key => f.service.message(f.threadId, {operationKey: key, text: key}, user);
  const read = message('read');
  f.service.confirmRead(f.threadId, read.sequence, agent);
  const pending = message('before-merge');
  const transport = {
    async senderAvailable() { return true; },
    async locate() { return {state: 'idle', workspaceIdentity}; },
    async send() { assert.fail('no native notification'); },
  };
  const wakes = wakeGateway(f.store, f.file, {transport, refreshMergedDelivery(threadId) {
    f.store.putCommunicationThread({...f.store.communicationThread(threadId), mergedDelivery: {pr: 4}});
  }});
  await wakes.poll();
  await wakes.poll();
  assert.equal(f.store.wakeOutbox(f.threadId, 'event-' + read.eventId).status, 'settled');
  assert.equal(f.store.wakeOutbox(f.threadId, 'event-' + pending.eventId).status, 'settled');
});

test('one durable batch covers a scoped controller request and concurrent events, escalates once, and permits one operator re-nudge', async t => {
  const f = await fixture(t);
  const {threadId, service, store} = f;
  const intakeRunId = 'bound-intake';
  const intake = threadId + '-intake';
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.file)};
  store.putOperation(repository, {id: intake, workflowId: intake, type: 'issueTaskIntake', state: 'reserved', runId: intakeRunId});
  store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId, workspaceIdentity}});
  let available = false;
  let state = 'busy';
  let clock = Date.now();
  const mails = [];
  let release;
  const sending = Promise.withResolvers();
  const transport = {
    senderAvailable: async () => available,
    locate: async () => ({state, workspaceIdentity}),
    receipt: async () => ({}),
    async send(owner, mail) {
      mails.push(mail);
      if (mails.length === 1) {
        const inflight = Promise.withResolvers();
        release = inflight.resolve;
        sending.resolve();
        await inflight.promise;
      }
      return {messageId: 'msg_' + mails.length};
    },
  };
  const options = {transport, now: () => clock, recordWakeOverdue: service.recordWakeOverdue,
    onError(error) { throw error; }};
  const gateway = wakeGateway(store, f.file, options);
  const server = await listenCommunication(service, {wakeGateway: gateway, port: 0});
  t.after(() => server.close());
  grantAccess(store, {role: 'controller', api: server.url, env, repository, issue: 12, threadId});
  grantAccess(store, {role: 'operator', api: server.url, env, repository});
  const controller = controllerWakeClient(threadId, env);
  const operator = communicationClient(server.url, {token: machineCredential('operator', undefined, env).token});
  const request = {intakeRunId, operationKey: 'stable-operation', itemIds: ['child:verify']};
  assert.equal((await controller.submit(request)).status, 'deferred');
  const {eventId} = service.message(threadId, {operationKey: 'one', text: '用户问题'}, user);
  const question = service.request(threadId, {operationKey: 'ask', kind: 'clarification', question: '确认？'}, agent);
  service.answer(threadId, question.request.requestId, {operationKey: 'yes', answer: {text: '确认'}}, user);
  await controller.sync({intakeRunId, operationKey: 'candidate', delivery: {phase: 'checking-ci'}});
  const approvalId = 'demo-decision';
  await setFlowPluginEnabled('requirement-clarification', true, {filename: f.file, repository});
  store.putClarificationTopic({repository, topic: 'scope', activeDecisionId: approvalId});
  store.putInvestigationDecision({decisionId: approvalId, threadId, revision: 'v1',
    binding: {repository, topic: 'scope', runId: 'demo-investigation', scope: {}},
    wake: {operationKey: 'dispatch-key', sessionId: session, workspaceIdentity}});
  for (const [type, payload] of [
    ['investigation.approved', {investigationApproval: {decisionId: approvalId}}],
    ['worker.reported', {report: {delegationId: 'worker'}}],
    ['review.reported', {review: {delegationId: 'reviewer'}}],
  ]) store.appendCommunicationEvent({threadId, operationKey: type, eventId: type, type,
    actor: {role: 'control'}, sequence: store.communicationLastSequence(threadId) + 1, ...payload});

  await gateway.poll();
  const query = {operationKey: request.operationKey, intakeRunId};
  assert.equal((await operator.service()).senderHealth.state, 'sender-unavailable');
  assert.equal((await controller.get(query)).reason, 'sender-unavailable');
  assert.equal(store.pendingWakeOutbox(threadId).some(row => row.attempt), false);
  available = true;
  await gateway.poll();
  assert.equal((await operator.service()).senderHealth.state, 'session-busy');
  state = 'unavailable';
  await gateway.poll();
  assert.equal((await operator.service()).senderHealth.state, 'session-unavailable');
  state = 'idle';
  const firstPoll = gateway.poll();
  await sending.promise;
  const second = openProjectStore(f.file);
  try { await wakeGateway(second, f.file, options).poll(); } finally { second.close(); }
  release();
  await firstPoll;
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /dispatch-key|clarification' dispatch/);
  for (const prefix of ['user-message:', 'user-answer:', 'worker-report:', 'review:', 'delivery:', 'investigation:']) {
    assert.ok(mails[0].body.includes(prefix), prefix);
  }
  assert.equal((await controller.submit(request)).messageId, 'msg_1');
  assert.equal(store.wakeOutbox(threadId, 'event-' + eventId).attempt.messageId, 'msg_1');
  clock += 299_999;
  await gateway.poll();
  assert.equal((await controller.get(query)).status, 'delivered');
  clock += 1;
  await gateway.poll();
  await gateway.poll();
  assert.equal(mails.length, 1);
  const view = service.events(threadId);
  const alerts = view.events.filter(event => event.type === 'claim-overdue');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alert.itemIds.length, 8);
  assert.equal((await controller.get(query)).status, 'claim-overdue');
  assert.ok(projectCommunication(view.events).pending.at(-1).sequence < alerts[0].sequence);
  const next = {wakeKey: alerts[0].alert.wakeKey, operationKey: 'operator-re-nudge'};
  assert.deepEqual(await operator.renudge(threadId, next), await operator.renudge(threadId, next));
  await gateway.poll();
  assert.equal(mails.length, 2);
  clock += 300_000;
  await gateway.poll();
  const latest = service.message(threadId, {operationKey: 'new-message', text: '下一项'}, user);
  await gateway.poll();
  assert.equal(mails.length, 3);
  service.confirmRead(threadId, latest.sequence, agent);
  await gateway.poll();
  assert.equal(store.wakeOutbox(threadId, 'event-' + latest.eventId).status, 'settled');
  assert.equal(mails.length, 3);
});

async function timedWakes(t) {
  const f = await fixture(t);
  const mails = [];
  let clock = Date.now();
  const transport = {
    senderAvailable: async () => true,
    locate: async () => ({state: 'idle', workspaceIdentity}),
    async send(_session, mail) { mails.push(mail); return {messageId: 'msg_' + mails.length}; },
  };
  const gateway = wakeGateway(f.store, f.file, {transport, now: () => clock,
    recordWakeOverdue: f.service.recordWakeOverdue, onError(error) { throw error; }});
  return {...f, mails, gateway, advance(ms) { clock += ms; },
    note(key) { return f.service.message(f.threadId, {operationKey: key, text: key}, user); },
    alerts() { return f.service.view(f.threadId).events.filter(event => event.type === 'claim-overdue'); }};
}

async function agentCommand(t, f) {
  const server = await listenCommunication(f.service, {wakeGateway: f.gateway, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.file), ORCA_AGENT_SESSION_ID: session};
  grantAccess(f.store, {role: 'agent', api: server.url, env, repository, issue: 12, threadId: f.threadId, session});
  return (action, ...args) => communicationCommand([action, repository, '--issue', '12', ...args], {env});
}

function appendNotice(f, type, payload) {
  const event = {threadId: f.threadId, eventId: type, operationKey: type, type, actor: {role: 'control'},
    sequence: f.store.communicationLastSequence(f.threadId) + 1, ...payload};
  f.store.appendCommunicationEvent(event);
  return event;
}

test('ack of a newer batched message leaves the worker report overdue until receive-report', async t => {
  const f = await timedWakes(t);
  const command = await agentCommand(t, f);
  const report = appendNotice(f, 'worker.reported', {report: {delegationId: 'worker', state: 'done'}});
  const note = f.note('after-report');
  const status = event => f.gateway.get(f.threadId, 'event-' + event.eventId).status;
  await f.gateway.poll();
  assert.equal(f.mails.length, 1);
  assert.ok(f.mails[0].body.includes('worker-report:' + report.sequence));
  assert.match(f.mails[0].body, new RegExp(' ack .* --sequence ' + note.sequence));
  await command('ack', '--sequence', String(note.sequence));
  await f.gateway.poll();
  assert.equal(status(note), 'settled');
  assert.equal(status(report), 'delivered');
  f.advance(300_000);
  await f.gateway.poll();
  assert.deepEqual(f.alerts().map(event => event.alert.itemIds), [['worker-report:' + report.sequence]]);
  await command('receive-report', '--sequence', String(report.sequence), '--text', '已核收报告');
  assert.equal(status(report), 'settled');
});

for (const [type, payload] of [
  ['review.reported', {review: {delegationId: 'reviewer', sha: 'a'.repeat(40)}}],
  ['delivery.changed', {delivery: {phase: 'checking-ci'}}],
]) {
  test('an explicit reply consumes ' + type + ' without an ack', async t => {
    const f = await timedWakes(t);
    const command = await agentCommand(t, f);
    const notice = appendNotice(f, type, payload);
    const status = () => f.gateway.get(f.threadId, 'event-' + notice.eventId).status;
    await f.gateway.poll();
    await command('message', '--operation-key', 'unscoped', '--text', '进展更新');
    assert.equal(status(), 'delivered');
    await command('message', '--operation-key', 'reply', '--reply-to', String(notice.sequence), '--text', '已处理');
    assert.equal(status(), 'settled');
    assert.equal(f.store.communicationThread(f.threadId).readSequence, 0);
    f.advance(300_000);
    await f.gateway.poll();
    assert.deepEqual(f.alerts(), []);
  });
}

test('acknowledging the first overdue message leaves its batch alert and CLI retry available for the second', async t => {
  const f = await timedWakes(t);
  const a = f.note('first');
  const b = f.note('second');
  await f.gateway.poll();
  f.advance(300_000);
  await f.gateway.poll();
  const [alert] = f.alerts();
  assert.equal(alert.alert.wakeKey, 'event-' + a.eventId);
  f.service.confirmRead(f.threadId, a.sequence, agent);
  await f.gateway.poll();
  const [partial] = f.alerts();
  assert.equal(partial.wakeStatus, 'claim-overdue');
  assert.deepEqual(partial.pendingItemIds, ['user-message:' + b.sequence]);

  const server = await listenCommunication(f.service, {wakeGateway: f.gateway, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.file)};
  env.XIESHU_OPERATOR_CREDENTIAL = grantAccess(f.store, {role: 'operator', api: server.url, env, repository}).file;
  const args = ['re-nudge', repository, '--issue', '12', '--wake-key', partial.alert.wakeKey, '--operation-key', 'retry-b'];
  const retry = await communicationCommand(args, {env});
  assert.deepEqual(retry.itemIds, ['user-message:' + b.sequence]);
  assert.deepEqual(await communicationCommand(args, {env}), retry);
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
  assert.notEqual(f.mails[1].subject, f.mails[0].subject);
  assert.doesNotMatch(f.mails[1].body, /user-message:1/);
  assert.match(f.mails[1].body, /user-message:2/);
});

test('re-nudge after investigation claim rebuilds only the outstanding message and its acknowledgement', async t => {
  const f = await timedWakes(t);
  f.note('message');
  const decisionId = 'claimed-investigation';
  await setFlowPluginEnabled('requirement-clarification', true, {filename: f.file, repository});
  f.store.putClarificationTopic({repository, topic: 'scope', activeDecisionId: decisionId});
  const decision = {decisionId, threadId: f.threadId, revision: 'v1',
    binding: {repository, topic: 'scope', runId: 'run', scope: {}},
    wake: {operationKey: 'dispatch-key', sessionId: session, workspaceIdentity}};
  f.store.putInvestigationDecision(decision);
  await f.gateway.poll();
  assert.match(f.mails[0].body, /clarification' dispatch/);
  f.advance(300_000);
  await f.gateway.poll();
  f.store.putInvestigationDecision({...f.store.investigationDecision(decisionId), delivery: {dispatchId: 'claimed'}});
  const [alert] = f.alerts();
  const retry = f.gateway.renudge(f.threadId, {wakeKey: alert.alert.wakeKey, operationKey: 'retry-message'});
  assert.deepEqual(retry.itemIds, ['user-message:1']);
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
  assert.match(f.mails[1].body, /事件 #1 user-message:1/);
  assert.match(f.mails[1].body, / ack .* --sequence 1/);
  assert.doesNotMatch(f.mails[1].body, /claimed-investigation|clarification' dispatch/);
});

test('claiming one child on the original continuation keeps the other overdue children retryable', async t => {
  const f = await timedWakes(t);
  const intakeRunId = 'run';
  const workflowId = f.threadId + '-intake';
  f.store.putOperation(repository, {id: workflowId, workflowId, type: 'issueTaskIntake', state: 'reserved',
    address: 'temporal-fixture', runId: intakeRunId});
  const binding = {...f.store.communicationThread(f.threadId), continuation: {intakeRunId, workspaceIdentity}};
  f.store.putCommunicationThread(binding);
  const continuation = issueContinuationClient(f.store, {open: async (_reservation, _binding, action, {id}) => {
    assert.equal(action, 'claim');
    return {claim: {operationKey: 'claim-' + id}};
  }});
  const request = {intakeRunId, operationKey: 'children', itemIds: ['child:a', 'child:b', 'child:c']};
  f.gateway.submit(f.threadId, request);
  await f.gateway.poll();
  f.advance(300_000);
  await f.gateway.poll();
  await continuation(binding, 'claim', {id: 'child:a'}, agent);
  const answered = f.service.message(f.threadId, {operationKey: 'claim-child:a', text: 'A 已核验'}, agent);
  f.service.confirmRead(f.threadId, answered.sequence, agent);
  await f.gateway.poll();
  assert.deepEqual(f.alerts()[0].pendingItemIds, ['child:b', 'child:c']);
  assert.equal(f.gateway.get(f.threadId, 'children').status, 'claim-overdue');
  assert.deepEqual(f.gateway.submit(f.threadId, request).itemIds, request.itemIds);
  const retry = f.gateway.renudge(f.threadId, {operationKey: 'retry-children', wakeKey: 'children'});
  assert.deepEqual(retry.itemIds, ['child:b', 'child:c']);

  // The original operation is now superseded. A concurrent claim before
  // the next poll must still narrow the retry to just the remaining child.
  await continuation(binding, 'claim', {id: 'child:b'}, agent);
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
  assert.doesNotMatch(f.mails[1].body, /child:a|child:b/);
  assert.match(f.mails[1].body, /child:c/);
  assert.deepEqual(f.gateway.get(f.threadId, 'children').itemIds, request.itemIds);
  f.advance(300_000);
  await f.gateway.poll();
  assert.deepEqual(f.alerts().at(-1).alert.itemIds, ['child:c']);
  await continuation(binding, 'claim', {id: 'child:c'}, agent);
  await f.gateway.poll();
  assert.equal(f.gateway.get(f.threadId, 'children').status, 'settled');
  assert.equal(f.gateway.get(f.threadId, 'retry-children').status, 'settled');
});

test('members of one delivered batch expire at their individual claim deadlines', async t => {
  const f = await timedWakes(t);
  const intakeRunId = 'run';
  f.store.putCommunicationThread({...f.store.communicationThread(f.threadId), continuation: {intakeRunId, workspaceIdentity}});
  const short = {intakeRunId, operationKey: 'short', itemIds: ['child:short'], claimTimeoutMs: 1000};
  f.gateway.submit(f.threadId, short);
  const note = f.note('long');
  const longKey = 'event-' + note.eventId;
  await f.gateway.poll();
  assert.equal(f.mails.length, 1);
  f.advance(1000);
  await f.gateway.poll();
  assert.equal(f.gateway.get(f.threadId, short.operationKey).status, 'claim-overdue');
  assert.equal(f.gateway.get(f.threadId, longKey).status, 'delivered');
  assert.deepEqual(f.alerts().map(e => e.alert.itemIds), [['child:short']]);
  f.advance(299_000);
  await f.gateway.poll();
  assert.equal(f.gateway.get(f.threadId, longKey).status, 'claim-overdue');
  assert.deepEqual(f.alerts().map(e => e.alert.itemIds), [['child:short'], ['user-message:1']]);
  const retry = f.gateway.renudge(f.threadId, {wakeKey: longKey, operationKey: 'long-retry'});
  assert.deepEqual(retry.itemIds, ['user-message:1']);
  assert.equal(f.gateway.get(f.threadId, short.operationKey).status, 'claim-overdue');
});

test('an uncertain pre-upgrade message is imported and checked without touching the original attempt', async t => {
  const f = await fixture(t);
  const legacy = {threadId: f.threadId, eventId: 'old', sequence: 1, repository, issue: 12, sessionId: session,
    attempt: {requestId: 'native-key', at: new Date().toISOString(), mail: {subject: 'old', body: 'original'}}};
  f.store.putCommunicationMessageWake(legacy);
  let checks = 0;
  const transport = {senderAvailable: async () => false, locate: async () => ({state: 'unavailable'}),
    async receipt(_session, mail, attempt) {
      checks++;
      assert.deepEqual(mail, legacy.attempt.mail);
      assert.equal(attempt.requestId, 'native-key');
      return {messageId: 'msg_received'};
    }};
  const gateway = wakeGateway(f.store, f.file, {transport});
  await gateway.poll();
  await gateway.poll();
  assert.equal(f.store.wakeOutbox(f.threadId, 'event-old').status, 'delivered');
  assert.deepEqual(f.store.communicationMessageWake('old'), legacy);
  assert.equal(checks, 1);
});

test('read-only inspection of a pre-gateway registry leaves its schema intact', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-old-wake-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'old.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE communication_message_wakes(event_id TEXT PRIMARY KEY, done INTEGER, data TEXT)');
  old.prepare('INSERT INTO communication_message_wakes VALUES(?,?,?)').run('legacy', 0, '{"eventId":"legacy"}');
  old.close();
  const store = openProjectStore(file, {readOnly: true});
  try {
    assert.equal(store.wakeOutbox('task', 'legacy'), null);
    assert.deepEqual(store.pendingWakeOutbox(), []);
    assert.deepEqual(store.pendingCommunicationMessageWakes(), [{eventId: 'legacy'}]);
  } finally { store.close(); }
  const db = new DatabaseSync(file, {readOnly: true});
  try { assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='wake_outbox'").get(), undefined); }
  finally { db.close(); }
});

test('a claimed continuation result leaves the independent approved investigation retryable from the original alert', async t => {
  const f = await timedWakes(t);
  const intakeRunId = 'run';
  const workflowId = f.threadId + '-intake';
  f.store.putOperation(repository, {id: workflowId, workflowId, type: 'issueTaskIntake', state: 'reserved',
    address: 'temporal-fixture', runId: intakeRunId});
  const binding = {...f.store.communicationThread(f.threadId), continuation: {intakeRunId, workspaceIdentity}};
  f.store.putCommunicationThread(binding);
  f.gateway.submit(f.threadId, {intakeRunId, operationKey: 'wake-a', itemIds: ['child:a']});

  const decisionId = 'investigate-b';
  await setFlowPluginEnabled('requirement-clarification', true, {filename: f.file, repository});
  f.store.putClarificationTopic({repository, topic: 'scope', activeDecisionId: decisionId});
  f.store.putInvestigationDecision({decisionId, threadId: f.threadId, revision: 'v1',
    binding: {repository, topic: 'scope', runId: intakeRunId, scope: {}},
    wake: {operationKey: 'dispatch-b', sessionId: session, workspaceIdentity}});
  await f.gateway.poll();
  assert.equal(f.mails.length, 1);
  f.advance(300_000);
  await f.gateway.poll();
  const [alert] = f.alerts();
  const investigation = 'investigation:' + decisionId + ':approved';
  assert.deepEqual(alert.alert.itemIds, ['child:a', investigation]);

  const continuation = issueContinuationClient(f.store, {open: async () => ({claim: {operationKey: 'claim-a'}})});
  const {claim} = await continuation(binding, 'claim', {id: 'child:a'}, agent);
  f.service.message(f.threadId, {operationKey: claim.operationKey, text: 'A 已办结'}, agent);
  await f.gateway.poll();
  assert.equal(f.gateway.get(f.threadId, 'investigation-' + decisionId).status, 'claim-overdue');
  const view = f.service.view(f.threadId);
  const page = await openPage([
    [/^api\/service$/, () => ({body: {service: 'xieshu-communication', repositories: [repository], channel: 'workbench'}})],
    [/^api\/threads\?/, () => ({body: {threads: [view.thread]}})],
    [new RegExp('^api/threads/' + f.threadId + '$'), () => ({body: view})],
  ], {search: '?thread=' + f.threadId});
  const card = page.node('timeline').querySelector('.wake-overdue');
  assert.ok(card.textContent.includes(investigation));
  assert.doesNotMatch(card.textContent, /child:a/);
  assert.equal(card.querySelector('button').textContent, '手动重发一次');

  const server = await listenCommunication(f.service, {wakeGateway: f.gateway, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.file)};
  env.XIESHU_OPERATOR_CREDENTIAL = grantAccess(f.store, {role: 'operator', api: server.url, env, repository}).file;
  const retry = await communicationCommand(['re-nudge', repository, '--issue', '12', '--wake-key', alert.alert.wakeKey,
    '--operation-key', 'retry-investigation'], {env});
  assert.deepEqual(retry.itemIds, [investigation]);
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
  assert.match(f.mails[1].body, /investigate-b/);
  assert.doesNotMatch(f.mails[1].body, /child:a/);
});

test('an unreferenced reply consumes a lone notified message and leaves ambiguous prompts pending', async t => {
  const f = await timedWakes(t);
  const first = f.note('first');
  const second = f.note('second');
  await f.gateway.poll();
  const status = event => f.gateway.get(f.threadId, 'event-' + event.eventId).status;
  f.service.message(f.threadId, {operationKey: 'unscoped', text: '收到'}, agent);
  assert.deepEqual([status(first), status(second)], ['delivered', 'delivered']);
  f.service.message(f.threadId, {operationKey: 'reply-first', replyTo: first.sequence, text: '第一项已处理'}, agent);
  assert.deepEqual([status(first), status(second)], ['settled', 'delivered']);
  f.service.message(f.threadId, {operationKey: 'reply-last', text: '第二项已处理'}, agent);
  assert.equal(status(second), 'settled');
});
