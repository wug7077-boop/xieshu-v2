import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { projectCommunication } from '../src/domain/communication.mjs';
import { controllerWakeClient } from '../src/control/controller-wake-client.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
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
  const terminal = {handle: identity.ORCA_TERMINAL_HANDLE, connected: true, writable: true, orphaned: false,
    worktreeId: 'worktree', tabId: 'tab', leafId: 'leaf'};
  const run = async (_program, args, _cwd, {environment}) => {
    if (args[0] === 'terminal') {
      assert.deepEqual(args.slice(0, 4), ['terminal', 'show', '--terminal', identity.ORCA_TERMINAL_HANDLE]);
      return JSON.stringify({ok: true, result: {terminal}});
    }
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'send']);
    sent.push(Object.fromEntries(Object.keys(identity).map(key => [key, environment[key]])));
    return JSON.stringify({ok: true, result: {messageId: 'msg_sent'}});
  };
  const mail = {subject: '留言', body: '读取原事件'};
  const sender = issueContinuationOrca(run, {fromTerminal: true});
  assert.equal(await sender.senderAvailable(), true);
  for (const [field, bad] of [['handle','other'], ['connected',false], ['writable',false], ['orphaned',true]]) {
    const valid = terminal[field];
    terminal[field] = bad;
    assert.equal(await sender.senderAvailable(), false);
    terminal[field] = valid;
  }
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
