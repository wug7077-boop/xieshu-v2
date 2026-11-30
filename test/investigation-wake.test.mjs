import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { investigationWakes } from '../src/control/investigation-wake.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';

const repository = 'acme/demo';
const threadId = 'task-122';
const sessionId = '11111111-1111-4111-8111-111111111111';
const decisionId = 'approved-investigation-1';
const revision = 'a'.repeat(64);
const runId = 'run_original_1';

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-investigation-wake-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const filename = path.join(root, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile: {repository}, state: 'active'});
  await setFlowPluginEnabled('requirement-clarification', true, {filename, repository});
  store.putCommunicationThread({threadId, repository, issue: 12, task: null, sessionId,
    boundAt: '2026-11-28T00:00:00.000Z', readSequence: 2});
  store.putClarificationTopic({repository, topic: 'scope', epoch: 1, tree: {path: root, identity: {key: 'wt2:scope'}},
    activeDecisionId: decisionId});
  store.putInvestigationDecision({decisionId, revision, threadId,
    binding: {repository, topic: 'scope', runId, ...(overrides.scope && {scope: overrides.scope})}, source: {type: 'operator-workbench'},
    wake: {sessionId, operationKey: 'investigation-operation-1', workspaceIdentity: 'wt2:session', ...overrides.wake}});
  return {store, filename, root};
}

function createTransport(state) {
  return {
    async locate(repo, session, workspaceIdentity, options) {
      state.locates.push({repo, session, workspaceIdentity, options});
      return {state: state.sessionState, workspaceIdentity, transcript: state.transcript,
        ...(state.sessionState === 'busy' && {reason: '原主会话正在办理'})};
    },
    async send(session, mail) {
      state.sends.push({session, mail});
      if (state.sendError) throw Object.assign(new Error('response lost'), {receipt: {requestId: 'native-send-request-1'}});
      return {messageId: 'msg_wake_1', requestId: 'native-send-request-1'};
    },
    async receipt(session, mail, attempt, transcript) {
      state.receipts.push({session, mail, attempt, transcript});
      return state.recoveredReceipt ?? {};
    },
  };
}

function transportState(sessionState = 'busy') {
  return {sessionState, locates: [], sends: [], receipts: [], sendError: false, recoveredReceipt: null, transcript: {entries: []}};
}

test('a busy bound session is woken once after becoming idle, including concurrent controller polls', async t => {
  const {store, filename} = await fixture(t, {scope: {executionMode: 'host-permissions'}});
  const state = transportState('busy');
  const transport = createTransport(state);
  const controllerA = investigationWakes(store, filename, {transport});
  const first = await controllerA.poll();
  assert.equal(state.sends.length, 0);
  assert.match(store.investigationDecision(decisionId).wake.reason, /办理/);

  state.sessionState = 'idle';
  const secondStore = openProjectStore(filename);
  t.after(() => secondStore.close());
  const controllerB = investigationWakes(secondStore, filename, {transport});
  await Promise.all([controllerA.poll(), controllerB.poll()]);
  assert.equal(state.sends.length, 1);
  assert.equal(state.sends[0].session, sessionId);
  assert.deepEqual(state.locates.at(-1), {repo: repository, session: sessionId, workspaceIdentity: 'wt2:session', options: {history: false}});
  const {mail} = state.sends[0];
  assert.match(mail.subject, /investigation-operation-1/);
  assert.match(mail.body, new RegExp(repository.replace('/', '\\/')));
  assert.match(mail.body, new RegExp(threadId));
  assert.match(mail.body, new RegExp(decisionId));
  assert.match(mail.body, /使用宿主权限实跑/);
  assert.match(mail.body, new RegExp(revision));
  assert.match(mail.body, new RegExp(runId));
  assert.match(mail.body, new RegExp(path.join(path.dirname(filename), 'registry.sqlite').replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')));
  assert.match(mail.body, /'clarification' dispatch/);
  assert.equal(mail.body.includes('--from'), false);
  const pending = store.investigationDecision(decisionId);
  assert.equal(pending.wake.attempt.messageId, 'msg_wake_1');
  await controllerA.poll();
  assert.equal(state.sends.length, 1);
  assert.equal(first, undefined);
});

test('a lost wake receipt is read back with its original request and never resent after restart', async t => {
  const {store, filename} = await fixture(t);
  const state = transportState('idle');
  state.sendError = true;
  await investigationWakes(store, filename, {transport: createTransport(state)}).poll();
  assert.equal(state.sends.length, 1);
  const saved = store.investigationDecision(decisionId).wake.attempt;
  assert.equal(saved.requestId, 'native-send-request-1');

  const restartedTransport = createTransport(state);
  restartedTransport.receipt = async (session, mail, attempt, transcript) => {
    state.receipts.push({session, mail, attempt, transcript});
    return {messageId: 'msg_wake_1', observed: true};
  };
  const restarted = investigationWakes(store, filename, {transport: restartedTransport});
  await restarted.poll();
  assert.equal(state.sends.length, 1);
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].session, sessionId);
  assert.equal(state.receipts[0].mail.subject, saved.mail.subject);
  assert.equal(state.receipts[0].mail.body, saved.mail.body);
  assert.equal(state.receipts[0].attempt.requestId, 'native-send-request-1');
  assert.deepEqual(state.locates.at(-1).options, {history: true});
});

test('changed bindings, inactive repositories, and legacy dispatch intents do not wake a session', async t => {
  const {store, filename} = await fixture(t);
  const wrongBinding = {...store.investigationDecision(decisionId), threadId: 'other-thread'};
  store.putInvestigationDecision(wrongBinding);
  const state = transportState('idle');
  await investigationWakes(store, filename, {transport: createTransport(state)}).poll();
  assert.equal(state.sends.length, 0);
  assert.match(store.investigationDecision(decisionId).wake.reason, /绑定已变化/);

  store.putInvestigationDecision({...wrongBinding, threadId, wake: {...wrongBinding.wake, reason: null}});
  store.put({...store.get(repository), state: 'removed'});
  await investigationWakes(store, filename, {transport: createTransport(state)}).poll();
  assert.equal(state.sends.length, 0);
  assert.equal(state.locates.length, 0);

  store.put({...store.get(repository), state: 'active'});
  store.putInvestigationDecision({...store.investigationDecision(decisionId), wake: undefined, intent: {operationKey: 'old-operation'}});
  await investigationWakes(store, filename, {transport: createTransport(state)}).poll();
  assert.equal(state.sends.length, 0);
});
