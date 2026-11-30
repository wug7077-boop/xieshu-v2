import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';
import { communicationMessageWakes } from '../src/control/communication-message-wake.mjs';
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
  const run = async (_program, args, _cwd, {environment}) => {
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'send']);
    sent.push(Object.fromEntries(Object.keys(identity).map(key => [key, environment[key]])));
    return JSON.stringify({ok: true, result: {messageId: 'msg_sent'}});
  };
  const mail = {subject: '留言', body: '读取原事件'};
  await issueContinuationOrca(run, {fromTerminal: true}).send(session, mail);
  await issueContinuationOrca(run).send(session, mail);
  const worker = Object.fromEntries(Object.keys(identity).map(key => [key, undefined]));
  assert.deepEqual(sent, [{...worker, ORCA_TERMINAL_HANDLE: identity.ORCA_TERMINAL_HANDLE}, worker]);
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
  assert.equal(f.store.pendingCommunicationMessageWakes().length, 1);
  const messages = [];
  let state = 'busy';
  const transport = {
    async locate(repo, owner) {
      assert.deepEqual([repo, owner], [repository, session]);
      return {state, workspaceIdentity};
    },
    async send(owner, mail) { messages.push({owner, mail}); return {messageId: 'msg_first'}; },
  };
  await communicationMessageWakes(f.store, f.file, {transport}).poll();
  assert.equal(messages.length, 0);
  state = 'idle';
  const options = {transport, api: "http://127.0.0.1:14430"};
  const a = communicationMessageWakes(f.store, f.file, options);
  const b = communicationMessageWakes(f.store, f.file, options);
  await Promise.all([a.poll(), b.poll()]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].owner, session);
  assert.match(messages[0].mail.body, /事件 #1/);
  assert.match(messages[0].mail.body, /127\.0\.0\.1:14430/);
  assert.match(messages[0].mail.body, / ack .* --sequence 1/);
  assert.doesNotMatch(messages[0].mail.body, /用户正文不得进入唤醒指令/);
  f.restart();
  await communicationMessageWakes(f.store, f.file, {transport}).poll();
  assert.equal(messages.length, 1);
  assert.equal(f.store.communicationMessageWake(first.eventId).attempt.messageId, 'msg_first');
});

test('an in-flight intake keeps answers on continuation and reconciles ordinary message receipts after restart', async t => {
  const f = await fixture(t);
  const intake = f.threadId + '-intake';
  f.store.putOperation(repository, {id: intake, workflowId: intake, type: 'issueTaskIntake', state: 'reserved'});
  const request = f.service.request(f.threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
  f.service.answer(f.threadId, request.request.requestId, {operationKey: 'answer', answer: {text: '已确认'}}, user);
  assert.equal(f.store.pendingCommunicationMessageWakes().length, 0);
  const facts = continuationCommunicationFacts(f.store, f.store.communicationThread(f.threadId),
    {sessionId: session, startSequence: 0, openRequestIds: []}, {steps: [], replies: true});
  assert.ok(facts.requests[0].answer);
  const note = f.service.message(f.threadId, {operationKey: 'note', text: '补充一条'}, user);
  let sends = 0;
  const transport = {
    async locate() { return {state: 'idle', workspaceIdentity}; },
    async send() {
      sends++;
      throw Object.assign(new Error('receipt lost'), {receipt: {requestId: 'original-request'}});
    },
    async receipt(_owner, mail, attempt) {
      assert.match(mail.subject, new RegExp(note.eventId));
      assert.equal(attempt.requestId, 'original-request');
      return {messageId: 'msg_original'};
    },
  };
  await communicationMessageWakes(f.store, f.file, {transport}).poll();
  f.restart();
  await communicationMessageWakes(f.store, f.file, {transport}).poll();
  assert.equal(sends, 1);
  assert.equal(f.store.communicationMessageWake(note.eventId).attempt.messageId, 'msg_original');
});

test('read or merged messages stop waiting without sending', async t => {
  const f = await fixture(t);
  const message = key => f.service.message(f.threadId, {operationKey: key, text: key}, user);
  const read = message('read');
  f.service.confirmRead(f.threadId, read.sequence, agent);
  const pending = message('before-merge');
  const transport = {
    async locate() { return {state: 'idle', workspaceIdentity}; },
    async send() { assert.fail('no native notification'); },
  };
  const wakes = communicationMessageWakes(f.store, f.file, {transport, refreshMergedDelivery(threadId) {
    f.store.putCommunicationThread({...f.store.communicationThread(threadId), mergedDelivery: {pr: 4}});
  }});
  await wakes.poll();
  await wakes.poll();
  assert.equal(f.store.communicationMessageWake(read.eventId).done, true);
  assert.equal(f.store.communicationMessageWake(pending.eventId).done, true);
});
