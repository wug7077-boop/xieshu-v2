import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openPage } from './fixtures/communication-page.mjs';
import { DatabaseSync } from 'node:sqlite';
import { projectCommunication } from '../src/domain/communication.mjs';
import { continuationItems } from '../src/domain/issue-continuation.mjs';
import { REVIEW_REPORT_SUBJECT } from '../src/domain/issue-review.mjs';
import { issueContinuationClient } from '../src/control/issue-continuation-client.mjs';
import { communicationCommand } from '../src/control/communication-cli.mjs';
import { controllerWakeClient } from '../src/control/controller-wake-client.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { putSetting, setSetting } from './fixtures/config-settings.mjs';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { settleWakeItems } from '../src/control/wake-outbox.mjs';
import { communicationService, continuationCommunicationFacts } from '../src/control/communication.mjs';
import { consumeDeliveryTransitions } from '../src/control/delivery-transition-consumer.mjs';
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
  putSetting(store, 'interaction.operatorChannel', 'workbench');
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

async function senderHealthReader(t, f, gateway) {
  const server = await listenCommunication(f.service, {wakeGateway: gateway, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.file)};
  grantAccess(f.store, {role: 'operator', api: server.url, env, repository});
  const operator = communicationClient(server.url, {token: machineCredential('operator', undefined, env).token});
  return async () => (await operator.service()).senderHealth;
}

test('sender health stays ready while report collection and sender verification are briefly pending', async t => {
  const f = await fixture(t);
  const collecting = Promise.withResolvers();
  const collection = Promise.withResolvers();
  const probing = Promise.withResolvers();
  const probe = Promise.withResolvers();
  let delay = false;
  let time = Date.UTC(2026, 11, 6);
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time,
    collectWakeReports() {
      if (delay) { collecting.resolve(); return collection.promise; }
    },
    transport: {
      async senderAvailable() { assert.fail('use the unified terminal probe'); },
      async senderTerminalHandle() {
        if (!delay) return 'term_original';
        probing.resolve();
        return probe.promise;
      },
    },
  });
  const httpHealth = await senderHealthReader(t, f, gateway);
  assert.deepEqual(gateway.health(), {state: 'sender-unavailable'});
  await gateway.poll();
  const before = {state: 'ready', checkedAt: new Date(time).toISOString(), coordinatorHandle: 'term_original'};
  delay = true;
  const poll = gateway.poll();
  try {
    await collecting.promise;
    time += 700;
    assert.deepEqual(gateway.health(), before);
    assert.deepEqual(await httpHealth(), before);
    collection.resolve();
    await probing.promise;
    time += 600;
    assert.deepEqual(gateway.health(), before);
    assert.deepEqual(await httpHealth(), before);
  } finally {
    collection.resolve();
    probe.resolve('term_replacement');
    await poll;
  }
  const after = {state: 'ready', checkedAt: new Date(time).toISOString(), coordinatorHandle: 'term_replacement'};
  assert.deepEqual(gateway.health(), after);
  assert.deepEqual(await httpHealth(), after);
});

test('an overdue report lookup withdraws sender health until a fresh probe succeeds', async t => {
  const f = await fixture(t);
  const collecting = Promise.withResolvers();
  const collection = Promise.withResolvers();
  const probing = Promise.withResolvers();
  const probe = Promise.withResolvers();
  const errors = [];
  let delay = false;
  let handle = 'term_original';
  let time = Date.UTC(2026, 11, 6);
  let elapsed = 0;
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time, monotonicNow: () => elapsed,
    senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000, blockedLookupTtlMs: 8_000,
    onError(error) { errors.push(error); },
    collectWakeReports() {
      if (delay) { collecting.resolve(); return collection.promise; }
    },
    transport: {
      async senderTerminalHandle() {
        if (!delay) return handle;
        probing.resolve();
        return probe.promise;
      },
    },
  });
  const httpHealth = await senderHealthReader(t, f, gateway);
  const unavailable = {state: 'sender-unavailable'};
  await gateway.poll();
  delay = true;
  elapsed += 3_500;
  const poll = gateway.poll();
  const failure = new Error('收件读取超时');
  try {
    await collecting.promise;
    elapsed += 7_999;
    assert.equal(gateway.health().coordinatorHandle, handle);
    elapsed++;
    assert.deepEqual(gateway.health(), unavailable);
    assert.deepEqual(await httpHealth(), unavailable);
    elapsed--;
    time--;
    assert.deepEqual(gateway.health(), unavailable);
    collection.reject(failure);
    await Promise.race([probing.promise, poll.then(() => assert.fail('expired lookup must trigger a fresh probe'))]);
    assert.deepEqual(gateway.health(), unavailable);
    assert.deepEqual(await httpHealth(), unavailable);
  } finally {
    collection.resolve();
    probe.resolve(null);
    await poll;
  }
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(await httpHealth(), {...unavailable, checkedAt: new Date(time).toISOString()});
  delay = false;
  handle = 'term_replacement';
  time++;
  await gateway.poll();
  assert.deepEqual(await httpHealth(), {state: 'ready', checkedAt: new Date(time).toISOString(), coordinatorHandle: handle});
});

test('#309 a mid-cycle terminal loss clears health and defers delivery until recovery', async t => {
  const f = await fixture(t);
  f.service.message(f.threadId, {operationKey: 'terminal-loss', text: '需要关注'}, user);
  let clock = Date.now();
  let handle = 'term_original';
  let disconnect = true;
  const sends = [];
  const gateway = wakeGateway(f.store, f.file, {
    now: () => clock,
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
  clock += 15_000;
  await gateway.poll();
  assert.equal(gateway.health().coordinatorHandle, handle);
  assert.deepEqual(sends, [handle]);
});

test('native sender loss withdraws health when Orca rejected the send before issuing a request', async t => {
  const f = await fixture(t);
  const {eventId} = f.service.message(f.threadId, {operationKey: 'native-terminal-loss', text: '需要关注'}, user);
  const sending = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const gateway = wakeGateway(f.store, f.file, {
    senderProbeIntervalMs: 15_000,
    transport: {
      async senderTerminalHandle() { return 'term_original'; },
      async locate() { return {state: 'idle', workspaceIdentity}; },
      async send() { sending.resolve(); return receipt.promise; },
    },
  });
  const poll = gateway.poll();
  try {
    await sending.promise;
    assert.equal(gateway.health().coordinatorHandle, 'term_original');
  } finally {
    receipt.reject(Object.assign(new Error('Orca sender disconnected'), {nativeCode: 'no_active_sender_terminal'}));
    await poll;
  }
  assert.equal(gateway.health().state, 'sender-unavailable');
  assert.equal(gateway.health().coordinatorHandle, undefined);
  const wake = gateway.get(f.threadId, 'event-' + eventId);
  assert.equal(wake.status, 'deferred');
  assert.equal(wake.requestId, undefined);
});

for (const state of ['busy', 'unavailable']) {
  test(`#309 slow ${state} lookup rechecks a disconnected sender before publishing health`, async t => {
    const f = await fixture(t);
    f.service.message(f.threadId, {operationKey: 'slow-locate', text: '需要关注'}, user);
    const locating = Promise.withResolvers();
    const located = Promise.withResolvers();
    let handle = 'term_original';
    let time = Date.UTC(2026, 11, 6);
    let probes = 0;
    const gateway = wakeGateway(f.store, f.file, {
      now: () => time, senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000,
      transport: {
        async senderTerminalHandle() { probes++; return handle; },
        async locate() { locating.resolve(); return located.promise; },
        async send() { assert.fail('target is not idle'); },
      },
    });
    const httpHealth = await senderHealthReader(t, f, gateway);
    const poll = gateway.poll();
    try {
      await locating.promise;
      const before = {state: 'ready', checkedAt: new Date(time).toISOString(), coordinatorHandle: handle};
      assert.deepEqual(gateway.health(), before);
      assert.deepEqual(await httpHealth(), before);
      handle = null;
      time += 9_000;
      assert.deepEqual(gateway.health(), {state: 'sender-unavailable'});
      assert.deepEqual(await httpHealth(), {state: 'sender-unavailable'});
    } finally {
      located.resolve({state, workspaceIdentity});
      await poll;
    }
    assert.equal(probes, 2);
    assert.deepEqual(gateway.health(), {state: 'sender-unavailable', checkedAt: new Date(time).toISOString()});
  });
}

test('idle polls throttle verified senders and expire cached health by age', async t => {
  const f = await fixture(t);
  let time = 0;
  let handle = 'term_original';
  let probes = 0;
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time, senderProbeIntervalMs: 15_000,
    transport: {async senderTerminalHandle() { probes++; return handle; }},
  });
  await gateway.poll();
  const ready = gateway.health();
  for (time of [3_500, 7_000, 10_500, 14_999]) {
    await gateway.poll();
    assert.deepEqual(gateway.health(), ready);
  }
  assert.equal(probes, 1);
  time = 15_000;
  handle = null;
  await gateway.poll();
  assert.equal(probes, 2);
  assert.equal(gateway.health().state, 'sender-unavailable');
  time++;
  handle = 'term_replacement';
  await gateway.poll();
  assert.equal(probes, 3);
  assert.equal(gateway.health().coordinatorHandle, handle);
  time += 19_999;
  assert.equal(gateway.health().coordinatorHandle, handle);
  time++;
  assert.deepEqual(gateway.health(), {state: 'sender-unavailable'});
  time--;
  assert.deepEqual(gateway.health(), {state: 'sender-unavailable'});
  await gateway.poll();
  assert.equal(gateway.health().coordinatorHandle, handle);
});

test('sender health recovers during deferred delivery backoff without retrying the wake', async t => {
  const f = await fixture(t);
  let time = 0;
  let handle = null;
  let locations = 0;
  const probes = [];
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time, senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000,
    transport: {
      async senderTerminalHandle() { probes.push(time); return handle; },
      async locate() { locations++; return {state: 'idle', workspaceIdentity}; },
      async send() { return {messageId: 'msg_recovered'}; },
    },
    onError(error) { throw error; },
  });
  const httpHealth = await senderHealthReader(t, f, gateway);
  const event = f.service.message(f.threadId, {operationKey: 'pending-send', text: '等待投递'}, user);
  const key = 'event-' + event.eventId;
  await gateway.poll();
  assert.equal((await httpHealth()).state, 'sender-unavailable');
  assert.equal(gateway.get(f.threadId, key).status, 'deferred');

  handle = 'term_recovered';
  for (time of [3_500, 7_000, 10_500, 14_000]) {
    await gateway.poll();
    assert.deepEqual(await httpHealth(), {
      state: 'ready', coordinatorHandle: handle, checkedAt: new Date(3_500).toISOString(),
    });
    assert.equal(gateway.get(f.threadId, key).status, 'deferred');
  }
  assert.deepEqual(probes, [0, 3_500]);
  assert.equal(locations, 0);
  time = 15_000;
  await gateway.poll();
  assert.equal(gateway.get(f.threadId, key).messageId, 'msg_recovered');
  assert.equal(locations, 1);
});

test('a due sender probe preserves the HTTP handle during pending receipt checks', async t => {
  const f = await fixture(t);
  const checking = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  let time = 0;
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time, senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000,
    transport: {
      async senderTerminalHandle() { return 'term_original'; },
      async locate(_repository, _session, _identity, {history}) {
        if (history) time += 6_500;
        return {state: 'idle', workspaceIdentity};
      },
      async send() { return {requestId: 'req_pending'}; },
      async receipt() { checking.resolve(); return receipt.promise; },
    },
    onError(error) { throw error; },
  });
  const httpHealth = await senderHealthReader(t, f, gateway);
  f.service.message(f.threadId, {operationKey: 'need-receipt', text: '回执待查'}, user);
  await gateway.poll();
  assert.equal((await httpHealth()).checkedAt, new Date(0).toISOString());
  time = 17_500;
  const poll = gateway.poll();
  try {
    await Promise.race([checking.promise, poll.then(() => assert.fail('must check the original receipt'))]);
    assert.equal(time, 24_000);
    time = 26_000;
    assert.deepEqual(await httpHealth(), {
      state: 'ready', coordinatorHandle: 'term_original', checkedAt: new Date(17_500).toISOString(),
    });
  } finally {
    time = 28_000;
    receipt.resolve({messageId: 'msg_recovered'});
    await poll;
  }
});

test('a recovered sender appears in HTTP health before an old receipt lookup within the probe interval', async t => {
  const f = await fixture(t);
  const checking = Promise.withResolvers();
  const historyRead = Promise.withResolvers();
  let time = 0;
  let handle = null;
  let receipts = 0;
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time, senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000,
    transport: {
      async senderTerminalHandle() { return handle; },
      async locate(_repository, _session, _identity, {history}) {
        if (history && time > 0) {
          checking.resolve();
          await historyRead.promise;
        }
        return {state: 'unavailable'};
      },
      async receipt() { receipts++; return {}; },
    },
    onError(error) { throw error; },
  });
  const httpHealth = await senderHealthReader(t, f, gateway);
  const event = f.service.message(f.threadId, {operationKey: 'old-receipt', text: '原回执待查'}, user);
  const row = f.store.wakeOutbox(f.threadId, 'event-' + event.eventId);
  f.store.putWakeOutbox({...row, status: 'uncertain',
    attempt: {at: new Date(time).toISOString(), requestId: 'req_original'}});
  await gateway.poll();
  assert.equal(receipts, 1);
  assert.equal((await httpHealth()).state, 'sender-unavailable');

  time = 3_500;
  handle = 'term_recovered';
  f.service.message(f.threadId, {operationKey: 'reset-receipt', text: '新待办'}, user);
  const poll = gateway.poll();
  try {
    await Promise.race([checking.promise, poll.then(() => assert.fail('the original request must be checked again'))]);
    time = 4_000;
    assert.deepEqual(await httpHealth(), {
      state: 'ready', coordinatorHandle: handle, checkedAt: new Date(3_500).toISOString(),
    });
  } finally {
    historyRead.resolve();
    await poll;
  }
  assert.equal(receipts, 2);
});

test('newly collected wakes and non-ready target states bypass idle probe throttling', async t => {
  const f = await fixture(t);
  let time = 0;
  let collect;
  let state;
  const probes = [];
  const gateway = wakeGateway(f.store, f.file, {
    now: () => time, senderProbeIntervalMs: 15_000,
    collectWakeReports() { collect?.(); },
    transport: {
      async senderTerminalHandle() { probes.push(time); return 'term_original'; },
      async locate() {
        assert.equal(probes.at(-1), time, 'verify the sender before locating the target');
        return {state, workspaceIdentity};
      },
      async send() { assert.fail('target is not idle'); },
    },
    onError(error) { throw error; },
  });
  await gateway.poll();
  for (state of ['busy', 'unavailable']) {
    time++;
    let message;
    collect = () => { message = f.service.message(f.threadId, {operationKey: state, text: '需要关注'}, user); };
    await gateway.poll();
    assert.deepEqual(probes.slice(-2), [time, time]);
    assert.equal(gateway.health().state, 'session-' + state);
    settleWakeItems(f.store, f.threadId, ['user-message:' + message.sequence]);
    assert.deepEqual(f.store.pendingWakeOutbox(), []);
    collect = undefined;
    time++;
    await gateway.poll();
    assert.equal(probes.at(-1), time);
    assert.equal(gateway.health().state, 'ready');
  }
  assert.deepEqual(probes, [0, 1, 1, 2, 3, 3, 4]);
});

test('sender health timings validate interval and TTL boundaries', () => {
  assert.doesNotThrow(() => wakeGateway({}, undefined, {
    senderProbeIntervalMs: 0, senderHealthTtlMs: 1, blockedLookupTtlMs: 1,
  }));
  assert.doesNotThrow(() => wakeGateway({}, undefined, {senderProbeIntervalMs: 15_000.5}));
  assert.doesNotThrow(() => wakeGateway({}, undefined, {senderProbeIntervalMs: 15_000, senderHealthTtlMs: 15_001}));
  for (const ttl of [14_999, 15_000]) {
    assert.throws(() => wakeGateway({}, undefined, {
      senderProbeIntervalMs: 15_000, senderHealthTtlMs: ttl,
    }), RangeError);
  }
  for (const [option, invalid] of Object.entries({
    senderProbeIntervalMs: [-1, Infinity, NaN, '15000'],
    senderHealthTtlMs: [0, -1, Infinity, 1.5],
    blockedLookupTtlMs: [0, -1, Infinity, 1.5],
  })) {
    for (const value of invalid) {
      assert.throws(() => wakeGateway({}, undefined, {[option]: value}), new RegExp(option));
    }
  }
});

function reportAssignment(store, threadId, operationId, {status = 'assigned', review = false, kind = 'test'} = {}) {
  const {issue, repository, sessionId: mainSessionId} = store.communicationThread(threadId);
  const target = {id: 'worktree-' + operationId};
  const sessionId = randomUUID();
  const assignee = {sessionId, runId: 'run-' + operationId, taskId: 'task-' + operationId,
    dispatchId: 'dispatch-' + operationId, worktreeId: target.id, sender: {handle: 'orca_session_id:' + sessionId}};
  const scope = {kind: review ? 'review' : kind, baseSha: 'a'.repeat(40), ...(review && {review: {mode: 'scoped'}})};
  const record = {threadId, operationId, repository, issue, status, owner: {mainSessionId}, target, assignee, scope};
  store.putIssueDelegation(record);
  return record;
}

async function deliveryReviewFixture(t) {
  const {store, threadId} = await fixture(t);
  const runId = 'review-intake';
  const workflowId = threadId + '-intake';
  store.putOperation(repository, {id: workflowId, workflowId, runId, type: 'issueTaskIntake', state: 'reserved', engineVersion: 'v2'});
  store.putCommunicationThread({...store.communicationThread(threadId),
    continuation: {intakeRunId: runId, sessionId: session, workspaceIdentity}});
  const target = {repository, sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), reportId: randomUUID() + '#entry:5'};
  const review = reportAssignment(store, threadId, 'delivery-review', {review: true});
  review.owner.runId = runId;
  review.deliveryReview = true;
  review.scope.review = {mode: 'full', diffBaseSha: target.baseSha};
  store.putIssueDelegation(review);
  reportAssignment(store, threadId, 'other-worker');
  const {assignee, operationId} = review;
  const mailbox = 'run:' + assignee.runId;
  const reads = [];
  const messages = [];
  let clock = 0;
  const service = communicationService(store, {monotonicNow: () => clock, async run(_program, args) {
    reads.push(args[3]);
    return JSON.stringify({ok: true, result: {messages: args[3] === mailbox ? messages : []}});
  }});
  const poll = async ms => {
    clock += ms;
    await service.collectWakeReports();
    return reads.splice(0).sort();
  };
  const deliver = () => messages.push({id: 'review-mail', sequence: 1, run_id: assignee.runId, to_handle: mailbox,
    from_handle: assignee.sender.handle, type: 'worker_done', subject: REVIEW_REPORT_SUBJECT,
    payload: JSON.stringify({taskId: assignee.taskId, dispatchId: assignee.dispatchId, outcome: 'succeeded'}),
    body: JSON.stringify({delegationId: operationId, sessionId: assignee.sessionId, sha: target.sha, findings: [],
      checks: [{criterion: 'AC1', result: '通过', evidence: '报告'}]})});
  let sequence = 0;
  const transition = (kind, state) => store.appendTransitionEvent({
    stream: threadId, epoch: runId, workflowId, threadId, runId, repository, engineVersion: 'v2', sequence: ++sequence,
    kind, payload: {state: {target, ...state}, continuation: {mode: 'active', items: [], sessionId: session}},
  });
  const gate = extra => transition('gate.evaluated', {phase: 'awaiting-review', stage: 'pre-publish',
    gateId: 'candidate-review', verdict: 'pass', ...extra});
  const publish = (candidate = target) => {
    const published = {...candidate, pr: 17};
    transition('candidate.published', {target: published, phase: 'checking-ci', verdict: 'wait'});
    transition('delivery.awaiting-approval', {target: published, phase: 'awaiting-approval', verdict: 'wait'});
  };
  for (const delay of [0, 15_000, 30_000, 60_000, 120_000, 240_000]) {
    assert.deepEqual(await poll(delay), [mailbox, 'run:run-other-worker']);
  }
  return {store, threadId, runId, target, mailbox, deliver, gate, publish, poll,
    events: () => service.view(threadId).events, wakes: () => store.pendingWakeOutbox(threadId).map(row => row.kind)};
}

test('an observed review pass resets only the matching inbox backoff before CI and approval', async t => {
  const f = await deliveryReviewFixture(t);
  f.deliver();
  f.gate({verdict: 'wait'});
  f.gate({target: {...f.target, baseSha: 'e'.repeat(40)}});
  f.gate({target: {...f.target, sha: 'c'.repeat(40)}});
  f.gate({stage: 'pre-merge', gateId: 'merge-review'});
  assert.equal(consumeDeliveryTransitions(f.store), 4);
  assert.deepEqual(await f.poll(3_500), []);
  f.gate();
  assert.equal(consumeDeliveryTransitions(f.store), 1);
  assert.deepEqual(await f.poll(3_500), [f.mailbox]);
  f.publish();
  assert.equal(consumeDeliveryTransitions(f.store), 2);
  assert.deepEqual(await f.poll(3_500), []);
  assert.deepEqual(f.events().map(e => e.delivery?.phase ?? e.type), ['review.reported', 'checking-ci', 'awaiting-approval']);
  assert.equal(f.events()[0].review.delegationId, 'delivery-review');
  assert.ok(f.events().every(e => !e.delivery?.reviewGatePassedAt));
  assert.deepEqual(f.wakes(), ['review.reported', 'delivery.changed']);
});

test('backlogged CI and approval retain the verified gate time while review mail is unavailable', async t => {
  const f = await deliveryReviewFixture(t);
  f.gate();
  f.publish();
  const passedAt = f.store.transitionEvents(f.threadId, f.runId)[0].recordedAt;
  assert.equal(consumeDeliveryTransitions(f.store), 3);
  assert.deepEqual(f.events().map(e => [e.delivery.phase, e.delivery.reviewGatePassedAt]),
    [['checking-ci', passedAt], ['awaiting-approval', passedAt]]);
  assert.deepEqual(f.wakes(), ['delivery.changed']);
  assert.deepEqual(await f.poll(3_500), [f.mailbox]);
  f.deliver();
  assert.deepEqual(await f.poll(14_999), []);
  assert.deepEqual(await f.poll(1), [f.mailbox]);
  assert.equal(consumeDeliveryTransitions(f.store), 0);
  assert.deepEqual(f.events().map(e => e.delivery?.phase ?? e.type), ['checking-ci', 'awaiting-approval', 'review.reported']);
  assert.deepEqual(f.wakes(), ['delivery.changed', 'review.reported']);
});

test('a review pass never follows a changed candidate report into CI or approval', async t => {
  const f = await deliveryReviewFixture(t);
  f.gate();
  f.publish({...f.target, reportId: randomUUID() + '#entry:6'});
  assert.equal(consumeDeliveryTransitions(f.store), 3);
  assert.ok(f.events().every(e => !e.delivery.reviewGatePassedAt));
  assert.deepEqual(await f.poll(3_500), []);
});

test('automatic report collection skips ended candidates but archives late test and review mail', async t => {
  const f = await fixture(t);
  const {store} = f;
  const removedRepo = 'example/removed';
  store.put({profile: {repository: removedRepo}, state: 'active'});
  const inboxes = [];
  const mail = new Map();
  let clock = 0;
  const service = communicationService(store, {monotonicNow: () => clock, async run(_program, args) {
    assert.deepEqual(args.slice(0, 3), ['orchestration', 'inbox', '--terminal']);
    inboxes.push(args[3]);
    const message = mail.get(args[3]);
    return JSON.stringify({ok: true, result: {messages: message ? [message] : []}});
  }});
  function assign(threadId, name, {review, kind} = {}) {
    const {assignee, scope} = reportAssignment(store, threadId, name, {review, kind});
    const {sessionId, runId, taskId, dispatchId, sender} = assignee;
    const mailbox = 'run:' + runId;
    mail.set(mailbox, {id: 'mail-' + name, sequence: mail.size + 1, run_id: runId, to_handle: mailbox,
      from_handle: sender.handle, type: 'worker_done', payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      subject: review ? REVIEW_REPORT_SUBJECT : '完成核对', body: review ? JSON.stringify({
        delegationId: name, sessionId, sha: scope.baseSha, findings: [],
        checks: [{criterion: 'AC1', result: '通过', evidence: '报告'}],
      }) : kind === 'candidate' ? '已完成核对\nXIESHU_CANDIDATE ' + threadId + ' ' + 'b'.repeat(40) : '已完成核对'});
  }
  assign(f.threadId, 'worker');
  assign(f.threadId, 'review', {review: true});
  appendNotice(f, 'worker.reported', {report: {delegationId: 'worker', state: 'stuck'}});
  const currentRun = 'current-intake';
  const cases = [
    {name: 'merged-thread', merged: true},
    {name: 'terminal', drive: {terminal: 'cancelled'}},
    ...['merged', 'cancelled', 'closed'].map(phase => ({name: phase, drive: {delivery: {phase}}})),
    {name: 'legacy-delivery', drive: {terminal: 'closed'}, reservation: {}, noContinuation: true},
    {name: 'legacy-no-run', drive: {terminal: 'closed'}, reservation: {}, noContinuation: true, noRun: true},
    {name: 'older-continuation', drive: {intakeRunId: 'old-intake', terminal: 'closed'}, active: true, candidate: true},
    {name: 'older-reservation', drive: {terminal: 'closed'}, reservation: {}, reservationRun: 'different', active: true, candidate: true},
    {name: 'coordination', drive: {terminal: 'closed'}, reservation: {coordinationOnly: true}, active: true, candidate: true},
    {name: 'investigation', drive: {terminal: 'closed'}, noContinuation: true, active: true},
    {name: 'missing-intake', drive: {terminal: 'closed'}, noReservation: true, active: true, candidate: true},
    {name: 'removed', repo: removedRepo},
  ];
  const threads = [];
  for (const [index, {name, repo = repository, drive, merged, reservation = {}, noContinuation, noRun,
    reservationRun = currentRun, noReservation, active, candidate}] of cases.entries()) {
    const session = randomUUID();
    const {threadId} = service.bind({repository: repo, issue: 20 + index, session});
    threads.push({threadId, session});
    const thread = store.communicationThread(threadId);
    store.putCommunicationThread({...thread, ...(!noContinuation && {continuation: {intakeRunId: currentRun}}),
      ...(merged && {mergedDelivery: {pr: 1, sha: 'a'.repeat(40), mergeSha: 'b'.repeat(40)}})});
    if (drive) store.putThreadDriveSnapshot(threadId, {intakeRunId: currentRun, ...drive});
    if (name !== 'investigation' && !noReservation) {
      const id = threadId + '-intake';
      store.putOperation(repo, {id, workflowId: id, type: 'issueTaskIntake', state: 'done',
        ...(!noRun && {runId: reservationRun}), intakeRequest: reservation});
    }
    assign(threadId, name, {kind: !active || candidate ? 'candidate' : 'investigate'});
  }
  const merged = threads[0].threadId;
  const cancelled = threads[1].threadId;
  assign(merged, 'merged-review', {review: true});
  assign(cancelled, 'cancelled-test');
  assign(cancelled, 'late-investigation', {kind: 'investigate'});
  const lateMail = mail.get('run:run-late-investigation');
  mail.delete('run:run-late-investigation');
  store.put({...store.get(removedRepo), state: 'removed'});

  await service.collectWakeReports();
  assert.deepEqual(inboxes.sort(), [
    'run:run-review', 'run:run-worker', 'run:run-merged-review', 'run:run-cancelled-test', 'run:run-late-investigation',
    ...cases.filter(item => item.active).map(item => 'run:run-' + item.name),
  ].sort());
  assert.equal(store.communicationEvents(f.threadId).find(event => event.review)?.review.delegationId, 'review');
  assert.equal(store.communicationEvents(f.threadId).find(event => event.report?.state === 'done')?.report.delegationId, 'worker');
  assert.equal(store.issueDelegations(merged).find(item => item.operationId === 'merged-review').reviewReceipt.source.messageId,
    'mail-merged-review');
  const testReport = store.communicationEvents(cancelled).find(event => event.report?.delegationId === 'cancelled-test');
  assert.equal(testReport.report.state, 'done');
  assert.equal(store.wakeOutbox(cancelled, 'event-' + testReport.eventId).status, 'deferred');
  inboxes.length = 0;
  // The new report and the smaller outstanding set both reset the schedule.
  await service.collectWakeReports();
  assert.deepEqual(inboxes.splice(0), ['run:run-late-investigation']);
  for (clock of [3_500, 7_000, 14_999]) await service.collectWakeReports();
  assert.deepEqual(inboxes, []);

  clock = 15_000;
  await service.collectWakeReports();
  assert.deepEqual(inboxes.splice(0), ['run:run-late-investigation']);
  mail.set('run:run-late-investigation', lateMail);
  clock = 74_999;
  await service.collectWakeReports();
  assert.deepEqual(inboxes, []);
  clock++;
  await service.collectWakeReports();
  assert.deepEqual(inboxes.splice(0), ['run:run-late-investigation']);
  assert.equal(store.communicationEvents(cancelled).find(event => event.report?.delegationId === 'late-investigation').report.state, 'done');

  const {threadId, session} = threads[0];
  const result = await service.collectWorkerReports(threadId, {messageId: 'mail-merged-thread'}, {role: 'agent', session});
  assert.equal(result.received, 1);
  assert.deepEqual(inboxes.sort(), ['run:run-merged-review', 'run:run-merged-thread']);
});

test('ended report collection caps its backoff and resets when the assignments change', async t => {
  const f = await fixture(t);
  f.store.putCommunicationThread({...f.store.communicationThread(f.threadId), mergedDelivery: true});
  reportAssignment(f.store, f.threadId, 'old-test');
  let clock = 0;
  const reads = [];
  const service = communicationService(f.store, {monotonicNow: () => clock, async run(_program, args) {
    reads.push(args[3]);
    return JSON.stringify({ok: true, result: {messages: []}});
  }});
  await service.collectWakeReports();
  assert.deepEqual(reads.splice(0), ['run:run-old-test']);
  for (const delay of [15_000, 60_000, 300_000, 1_800_000, 1_800_000]) {
    clock += delay - 1;
    await service.collectWakeReports();
    assert.deepEqual(reads, []);
    clock++;
    await service.collectWakeReports();
    assert.deepEqual(reads.splice(0), ['run:run-old-test']);
  }
  await service.collectWorkerReports(f.threadId, {}, agent);
  assert.deepEqual(reads.splice(0), ['run:run-old-test']);
  reportAssignment(f.store, f.threadId, 'new-investigation', {kind: 'investigate'});
  await service.collectWakeReports();
  assert.deepEqual(reads.sort(), ['run:run-new-investigation', 'run:run-old-test']);
});

for (const separateConnection of [false, true]) {
  test(`ended report backoff resets after manual receipt (${separateConnection ? 'separate connection' : 'same service'})`, async t => {
    const {store, file, threadId} = await fixture(t);
    store.putCommunicationThread({...store.communicationThread(threadId),
      mergedDelivery: {pr: 1, sha: 'a'.repeat(40), mergeSha: 'b'.repeat(40)}});
    const {operationId, assignee} = reportAssignment(store, threadId, 'recovering-test');
    const {runId, taskId, dispatchId, sender} = assignee;
    const mailbox = 'run:' + runId;
    let clock = 0;
    let reads = 0;
    const messages = [];
    const options = {monotonicNow: () => clock, async run(_program, args) {
      assert.equal(args[3], mailbox);
      reads++;
      return JSON.stringify({ok: true, result: {messages}});
    }};
    const auto = communicationService(store, options);
    const otherStore = separateConnection ? openProjectStore(file) : store;
    if (separateConnection) t.after(() => otherStore.close());
    const manual = separateConnection ? communicationService(otherStore, options) : auto;
    function send(id, outcome) {
      messages.push({id, sequence: messages.length + 1, run_id: runId, to_handle: mailbox,
        from_handle: sender.handle, type: 'worker_done', subject: '核对情况', body: '测试报告 ' + id,
        payload: JSON.stringify({taskId, dispatchId, outcome})});
    }
    await auto.collectWakeReports();
    for (const delay of [15_000, 60_000, 300_000]) {
      clock += delay;
      await auto.collectWakeReports();
    }
    assert.equal(reads, 4);
    send('stuck-mail', 'failed');
    clock += 3_500;
    assert.equal((await manual.collectWorkerReports(threadId, {messageId: 'stuck-mail'}, agent)).received, 1);
    assert.equal(store.issueDelegations(threadId)[0].status, 'assigned');
    assert.equal(store.communicationEvents(threadId).at(-1).report.state, 'stuck');
    send('done-mail', 'succeeded');
    clock += 3_500;
    await auto.collectWakeReports();
    assert.equal(reads, 6);
    const {report} = store.communicationEvents(threadId).at(-1);
    assert.equal(report.delegationId, operationId);
    assert.equal(report.state, 'done');
  });
}

test('automatic report collection skips thread and delegation reads when no assignment needs mail', async t => {
  const f = await fixture(t);
  const {store, threadId} = f;
  reportAssignment(store, threadId, 'withdrawn', {status: 'withdrawn'});
  reportAssignment(store, threadId, 'completed-worker');
  appendNotice(f, 'worker.reported', {report: {delegationId: 'completed-worker', state: 'done'}});
  const completedReview = reportAssignment(store, threadId, 'completed-review', {review: true});
  store.putIssueDelegation({...completedReview, reviewReceipt: {source: {messageId: 'received-review'}}});
  const reads = ['projects', 'communicationThreads', 'communicationThread', 'issueDelegations']
    .map(method => t.mock.method(store, method));
  await f.service.collectWakeReports();
  assert.deepEqual(reads.map(read => read.mock.callCount()), [0, 0, 0, 0]);
});

test('sender health stays ready across twelve progressing inbox reads', async t => {
  const f = await fixture(t);
  let clock = 0;
  let gateway;
  const handles = [];
  const assignments = [];
  let probes = 0;
  const service = communicationService(f.store, {async run() {
    clock += 700;
    handles.push(gateway.health().coordinatorHandle);
    return JSON.stringify({ok: true, result: {messages: []}});
  }});
  gateway = wakeGateway(f.store, f.file, {now: () => clock, monotonicNow: () => clock,
    senderProbeIntervalMs: 15_000, senderHealthTtlMs: 25_000, collectWakeReports: service.collectWakeReports,
    transport: {async senderTerminalHandle() { probes++; return 'term_original'; }},
    onError(error) { throw error; },
  });
  await gateway.poll();
  clock = 2_800;
  for (let issue = 20; issue < 32; issue++) {
    const {threadId} = service.bind({repository, issue, session: randomUUID()});
    assignments.push(reportAssignment(f.store, threadId, 'worker-' + issue));
  }
  await gateway.poll();
  assert.equal(clock, 11_200);
  assert.deepEqual(handles, Array(12).fill('term_original'));
  assert.equal(probes, 1);
  assert.equal(gateway.health().state, 'ready');
  handles.length = 0;
  for (const assignment of assignments) {
    f.store.putIssueDelegation({...assignment, status: 'withdrawn'});
    reportAssignment(f.store, assignment.threadId, 'new-' + assignment.operationId);
  }
  clock = 20_000;
  await gateway.poll();
  assert.deepEqual(handles, [...Array(7).fill('term_original'), ...Array(5).fill(undefined)]);
  assert.equal(probes, 2);
  assert.equal(gateway.health().state, 'ready');
});

test('a wake added during receipt reconciliation is sent in that poll', async t => {
  const f = await fixture(t);
  const first = f.service.message(f.threadId, {operationKey: 'original-send', text: '先办理'}, user);
  const calls = [];
  let second;
  const gateway = wakeGateway(f.store, f.file, {now: () => 0, senderProbeIntervalMs: 15_000,
    transport: {
      async senderTerminalHandle() { calls.push('probe'); return 'term_original'; },
      async locate(_repo, _session, _identity, {history}) {
        calls.push(history ? 'history' : 'locate');
        return {state: 'idle', workspaceIdentity};
      },
      async receipt(_session, _mail, attempt) {
        assert.equal(attempt.requestId, 'original-request');
        second = f.service.message(f.threadId, {operationKey: 'concurrent-send', text: '随后办理'}, user);
        return {messageId: 'msg_original'};
      },
      async send() {
        calls.push('send');
        if (!second) throw Object.assign(new Error('回执丢失'), {receipt: {requestId: 'original-request'}});
        return {messageId: 'msg_concurrent'};
      },
    }, onError(error) { throw error; },
  });
  await gateway.poll();
  assert.equal(gateway.get(f.threadId, 'event-' + first.eventId).status, 'uncertain');
  calls.length = 0;
  await gateway.poll();
  assert.deepEqual(calls, ['history', 'probe', 'locate', 'probe', 'send']);
  assert.equal(gateway.get(f.threadId, 'event-' + first.eventId).messageId, 'msg_original');
  assert.equal(gateway.get(f.threadId, 'event-' + second.eventId).messageId, 'msg_concurrent');
});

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
    let clock = Date.now();
    const gateway = wakeGateway(store, file, {now: () => clock, onError(error) { throw error; }, transport: {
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
    clock += 15_000;
    await gateway.poll();
    const query = {intakeRunId, operationKey: wake.operationKey};
    assert.equal((await controller.get(query)).messageId, 'msg_1');
    await controller.submit({...wake, operationKey: 'next-wake', itemIds: [...wake.itemIds, 'child:next']});
    await gateway.poll();
    assert.equal(mails.length, 2);
    assert.match(mails[1].body, /child:next/);
  });
}

async function checkReplyDeadline(t, submitBeforeAck, backedOff = false) {
  const {store, file, threadId, service, gateway, mails, advance, target, note, targetReads} = await timedWakes(t);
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
  let readsBeforeAck;
  if (backedOff) {
    target.state = 'busy';
    const lateMessage = note('unrelated-message');
    await gateway.poll();
    assert.match(gateway.get(threadId, 'event-' + lateMessage.eventId).reason, /^session-busy/);
    readsBeforeAck = targetReads();
  }
  advance(900);
  await communicationCommand(['ack', repository, '--issue', '12', '--sequence', String(answer.sequence)], {env});
  await gateway.poll();
  assert.equal(store.wakeOutbox(threadId, 'event-' + answer.eventId).status, 'settled');
  if (!submitBeforeAck) await submitReply();
  await gateway.poll();
  assert.equal(mails.length, 1);
  if (!backedOff) assert.equal((await controller.submit(wake)).messageId, 'msg_1');
  advance(99);
  await gateway.poll();
  assert.deepEqual(service.view(threadId).events.filter(event => event.type === 'claim-overdue'), []);
  advance(1);
  await gateway.poll();
  const overdue = await controller.submit(wake);
  assert.equal(overdue.status, 'claim-overdue');
  assert.equal(overdue.messageId, 'msg_1');
  if (backedOff) assert.equal(targetReads(), readsBeforeAck);
  assert.equal(mails.length, 1);
  const alerts = service.view(threadId).events.filter(event => event.type === 'claim-overdue');
  assert.deepEqual(alerts.map(event => event.alert.itemIds), [itemIds]);
  const operatorEnv = {XIESHU_COMMUNICATION_HOME: path.dirname(file)};
  operatorEnv.XIESHU_OPERATOR_CREDENTIAL = grantAccess(store, {role: 'operator', api: server.url, env: operatorEnv, repository}).file;
  const retry = await communicationCommand(['re-nudge', repository, '--issue', '12', '--wake-key', alerts[0].alert.wakeKey,
    '--operation-key', 'retry-late-reply'], {env: operatorEnv});
  assert.deepEqual(retry.itemIds, itemIds);
  target.state = 'idle';
  await gateway.poll();
  assert.equal(mails.length, 2);
  assert.ok(mails[1].body.includes(itemIds[0]));
}

test('an acknowledged answer covers its late replies continuation and still permits an explicit re-nudge',
  t => checkReplyDeadline(t, false));

test('a replies continuation polled before ack retains the original delivery deadline',
  t => checkReplyDeadline(t, true));

test('a reopened single-source reply expires on its original deadline during deferred backoff',
  t => checkReplyDeadline(t, true, true));

test('a reply first covered as its answer expires retains an independent alert after ack', async t => {
  const f = await timedWakes(t, {claimTimeoutMs: 1_000});
  const intakeRunId = 'reply-at-deadline';
  f.store.putCommunicationThread({...f.store.communicationThread(f.threadId), continuation: {intakeRunId, workspaceIdentity}});
  const question = f.service.request(f.threadId, {operationKey: 'ask', kind: 'clarification', question: '范围？'}, agent);
  const requestId = question.request.requestId;
  const answer = f.service.answer(f.threadId, requestId, {operationKey: 'answer', answer: {text: '已确认'}}, user);
  const answerKey = 'event-' + answer.eventId;
  await f.gateway.poll();
  const deliveredAt = f.gateway.get(f.threadId, answerKey).deliveredAt;
  f.advance(1_000);
  const wake = {intakeRunId, operationKey: 'late-reply', itemIds: ['reply:' + requestId]};
  f.gateway.submit(f.threadId, wake);
  await f.gateway.poll();
  assert.equal(f.store.wakeOutbox(f.threadId, wake.operationKey).status, 'superseded');
  assert.deepEqual(f.alerts().map(event => event.alert.wakeKey), [answerKey]);

  f.service.confirmRead(f.threadId, answer.sequence, agent);
  await f.gateway.poll();
  assert.equal(f.gateway.get(f.threadId, answerKey).status, 'settled');
  const overdue = f.gateway.get(f.threadId, wake.operationKey);
  assert.equal(overdue.status, 'claim-overdue');
  assert.equal(overdue.deliveredAt, deliveredAt);
  assert.equal(overdue.messageId, 'msg_1');
  assert.deepEqual(f.alerts().map(event => event.alert.wakeKey), [answerKey, wake.operationKey]);
  assert.equal(f.mails.length, 1);
  const retry = f.gateway.renudge(f.threadId, {operationKey: 'retry-reply', wakeKey: wake.operationKey});
  assert.deepEqual(retry.itemIds, wake.itemIds);
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
});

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
  await setSetting('clarification.enabled', true, {filename: f.file, repository});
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
  clock += 15_000;
  await gateway.poll();
  assert.equal((await operator.service()).senderHealth.state, 'session-busy');
  state = 'unavailable';
  clock += 30_000;
  await gateway.poll();
  assert.equal((await operator.service()).senderHealth.state, 'session-unavailable');
  state = 'idle';
  clock += 60_000;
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

async function timedWakes(t, options = {}) {
  const f = await fixture(t);
  const mails = [];
  let clock = Date.now();
  let reads = 0;
  const target = {state: 'idle', workspaceIdentity};
  const transport = {
    senderAvailable: async () => true,
    locate: async () => { reads++; return target; },
    async send(_session, mail) { mails.push(mail); return {messageId: 'msg_' + mails.length}; },
  };
  const gateway = wakeGateway(f.store, f.file, {transport, now: () => clock,
    recordWakeOverdue: f.service.recordWakeOverdue, onError(error) { throw error; }, ...options});
  return {...f, mails, gateway, target, targetReads: () => reads, advance(ms) { clock += ms; },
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

for (const {name, executor, registered = true, wakes = false} of [
  {name: 'independent coordinator', executor: '22222222-2222-4222-8222-222222222222', wakes: true},
  {name: 'delivery executor', executor: session},
  {name: 'delivery executor without continuation', executor: session, registered: false},
  {name: 'unconfirmed executor'},
]) {
  test(`V2 delivery milestones notify only an independent coordinator (${name})`, async t => {
    const sent = [];
    const f = await timedWakes(t, {transport: {
      senderAvailable: async () => true,
      locate: async () => ({state: 'idle', workspaceIdentity}),
      send: async (owner, mail) => { sent.push({owner, mail}); return {messageId: 'msg_' + sent.length}; },
    }});
    const command = await agentCommand(t, f);
    const {store, threadId} = f;
    const runId = 'original-v2-run';
    const workflowId = threadId + '-intake';
    store.putOperation(repository, {id: workflowId, workflowId, runId, type: 'issueTaskIntake', state: 'reserved', engineVersion: 'v2'});
    if (registered) {
      const thread = store.communicationThread(threadId);
      store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: session, workspaceIdentity}});
    }
    const sha = 'a'.repeat(40);
    const mergeSha = 'b'.repeat(40);
    const target = {pr: 17, sha, reportId: executor ? `${executor}#entry:1:${sha}` : 'opaque-orca-message-id'};
    let sequence = 0;
    const transition = (phase, extra = {}) => store.appendTransitionEvent({
      stream: threadId, epoch: runId, workflowId, threadId, runId, repository, engineVersion: 'v2',
      sequence: ++sequence, kind: 'delivery.' + phase,
      payload: {state: {phase, target, ...extra}, continuation: {
        mode: phase === 'merged' ? 'closed' : registered ? 'active' : 'unregistered',
        items: [], ...(registered && {sessionId: session}),
      }},
    });
    const milestones = () => f.service.view(threadId).events.filter(event => event.type === 'delivery.changed');
    const checkWake = async (event, count) => {
      assert.deepEqual(store.pendingWakeOutbox(threadId).map(row => [row.kind, row.sequence, row.sessionId]),
        wakes ? [['delivery.changed', event.sequence, session]] : []);
      await f.gateway.poll();
      await f.gateway.poll();
      assert.equal(sent.length, wakes ? count : 0);
      if (wakes) {
        assert.equal(sent.at(-1).owner, session);
        assert.match(sent.at(-1).mail.body, new RegExp(`事件 #${event.sequence} delivery:${event.sequence}`));
        if (['merged', 'cancelled', 'closed', 'failed'].includes(event.delivery.phase)) {
          assert.equal(store.communicationThreadBySession(session), null);
          assert.match(sent.at(-1).mail.body, new RegExp(`show.*ack --sequence ${event.sequence}`));
          assert.equal((await command('show')).events.at(-1).eventId, event.eventId);
        } else {
          assert.equal((await command('read')).pending.at(-1).eventId, event.eventId);
        }
        await command('ack', '--sequence', String(event.sequence));
        await f.gateway.poll();
        assert.deepEqual(store.pendingWakeOutbox(threadId), []);
      }
    };

    transition('launching');
    transition('evaluating-gates');
    transition('checking-ci');
    transition('awaiting-approval');
    transition('checking-ci');
    transition('awaiting-approval');
    assert.equal(consumeDeliveryTransitions(store), 6);
    assert.equal(consumeDeliveryTransitions(store), 0);
    assert.deepEqual(milestones().map(event => event.delivery), [
      {state: 'active', phase: 'evaluating-gates', sha},
      {state: 'active', phase: 'checking-ci', pr: 17, sha},
      {state: 'active', phase: 'awaiting-approval', pr: 17, sha},
    ]);
    assert.deepEqual(milestones().map(event => event.timelineOnly), [true, true, wakes ? undefined : true]);
    const [, , approval] = milestones();
    assert.deepEqual(f.service.view(threadId).driveState.pending.map(item => item.id),
      wakes ? ['delivery:' + approval.sequence] : []);
    if (!wakes) assert.deepEqual((await command('read')).pending, []);
    await checkWake(approval, 1);
    const waiting = f.service.view(threadId).driveState;
    assert.equal(waiting.state, 'WAITING_HUMAN');
    if (registered) assert.deepEqual(waiting.waiting, {kind: 'merge-approval', pr: 17, sha});
    assert.deepEqual(waiting.pending, []);

    transition('awaiting-repair-candidate');
    transition('awaiting-base-sync');
    transition('checking-ci');
    transition('awaiting-review-risk-decision', {verdict: 'block-for-human', reason: 'review-round-limit-reached',
      reviewCircuitBreaker: {roundCount: 2, maxRounds: 2, sha, totalFindings: 3, acceptedDecision: undefined}});
    assert.equal(consumeDeliveryTransitions(store), 4);
    assert.equal(consumeDeliveryTransitions(store), 0);
    const [, , , repair, baseSync, riskDecision] = milestones();
    assert.deepEqual([repair, baseSync].map(event => [event.delivery, event.timelineOnly]), [
      [{state: 'active', phase: 'awaiting-repair-candidate', sha}, true],
      [{state: 'active', phase: 'awaiting-base-sync', sha}, true],
    ]);
    assert.deepEqual(riskDecision.delivery, {state: 'active', phase: 'awaiting-review-risk-decision', sha,
      pr: 17, reviewCircuitBreaker: {roundCount: 2, maxRounds: 2, sha, totalFindings: 3, acceptedDecision: null}});
    assert.equal(riskDecision.timelineOnly, wakes ? undefined : true);
    await checkWake(riskDecision, wakes ? 2 : 0);
    const riskWaiting = f.service.view(threadId).driveState;
    assert.equal(riskWaiting.state, 'WAITING_HUMAN');
    if (registered) assert.deepEqual(riskWaiting.waiting, {kind: 'review-risk-decision', sha});
    assert.deepEqual(riskWaiting.pending, []);

    transition('rechecking-for-merge');
    transition('merged', {mergeSha});
    transition('merged', {mergeSha});
    assert.equal(consumeDeliveryTransitions(store), 3);
    assert.equal(consumeDeliveryTransitions(store), 0);
    assert.equal(milestones().length, 7);
    const [, , , , , , merged] = milestones();
    assert.deepEqual(merged.delivery, {state: 'ended', phase: 'merged', pr: 17, sha, mergeSha});
    await checkWake(merged, wakes ? 3 : 0);
    const terminal = f.service.view(threadId).driveState;
    assert.equal(terminal.state, 'TERMINAL');
    assert.deepEqual(terminal.pending, []);
  });
}

for (const {name, executor, registered = true, wakes = false} of [
  {name: 'independent coordinator', executor: '22222222-2222-4222-8222-222222222222', wakes: true},
  {name: 'delivery executor', executor: session},
  {name: 'no report id'},
]) {
  test(`V2 non-merge terminal milestones wake only an independent coordinator (${name})`, async t => {
    const sent = [];
    const f = await timedWakes(t, {transport: {
      senderAvailable: async () => true,
      locate: async () => ({state: 'idle', workspaceIdentity}),
      send: async (owner, mail) => { sent.push({owner, mail}); return {messageId: 'msg_' + sent.length}; },
    }});
    const command = await agentCommand(t, f);
    const {store, threadId} = f;
    const runId = 'original-v2-run';
    const workflowId = threadId + '-intake';
    store.putOperation(repository, {id: workflowId, workflowId, runId, type: 'issueTaskIntake', state: 'reserved', engineVersion: 'v2'});
    if (registered) {
      const thread = store.communicationThread(threadId);
      store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: session, workspaceIdentity}});
    }
    const sha = 'a'.repeat(40);
    const target = executor ? {pr: 17, sha, reportId: `${executor}#entry:1:${sha}`} : undefined;
    let sequence = 0;
    const transition = phase => store.appendTransitionEvent({
      stream: threadId, epoch: runId, workflowId, threadId, runId, repository, engineVersion: 'v2',
      sequence: ++sequence, kind: 'delivery.' + phase,
      payload: {state: {phase, ...(target && {target})}, continuation: {
        mode: registered ? 'active' : 'unregistered', items: [], ...(registered && {sessionId: session})}},
    });
    const milestones = () => f.service.view(threadId).events.filter(event => event.type === 'delivery.changed');
    const labels = {cancelled: '交付已取消', closed: '交付已结项', failed: '交付执行失败'};
    for (const [index, phase] of ['cancelled', 'closed', 'failed'].entries()) {
      transition(phase);
      assert.equal(consumeDeliveryTransitions(store), 1);
      assert.equal(consumeDeliveryTransitions(store), 0);
      const milestone = milestones().find(event => event.delivery.phase === phase);
      assert.deepEqual(milestone.delivery, {state: 'ended', phase, ...(executor && {pr: 17, sha})});
      assert.equal(milestone.timelineOnly, wakes ? undefined : true);
      assert.deepEqual(store.pendingWakeOutbox(threadId).map(row => [row.kind, row.sequence, row.sessionId]),
        wakes ? [['delivery.changed', milestone.sequence, session]] : []);
      await f.gateway.poll();
      await f.gateway.poll();
      assert.equal(sent.length, wakes ? index + 1 : 0);
      if (wakes) {
        assert.equal(sent.at(-1).owner, session);
        assert.match(sent.at(-1).mail.body,
          new RegExp(`${labels[phase]}.*show.*ack --sequence ${milestone.sequence}`, 's'));
        assert.equal((await command('show')).events.at(-1).eventId, milestone.eventId);
        await command('ack', '--sequence', String(milestone.sequence));
        await f.gateway.poll();
        assert.deepEqual(store.pendingWakeOutbox(threadId), []);
      } else {
        assert.deepEqual(f.service.view(threadId).driveState.pending, []);
      }
      const terminal = f.service.view(threadId).driveState;
      assert.equal(terminal.state, 'TERMINAL');
      assert.deepEqual(terminal.pending, []);
    }
  });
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
  await setSetting('clarification.enabled', true, {filename: f.file, repository});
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
  await setSetting('clarification.enabled', true, {filename: f.file, repository});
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

test('non-reply verify-merge continuation wake omits redundant read, embeds direct continuation-verify, and triggers onWakeQueued', async t => {
  const f = await timedWakes(t);
  const intakeRunId = 'parent-run-fast';
  const workflowId = f.threadId + '-intake';
  f.store.putOperation(repository, {id: workflowId, workflowId, type: 'issueTaskIntake', state: 'reserved',
    address: 'temporal-fixture', runId: intakeRunId});
  f.store.putCommunicationThread({...f.store.communicationThread(f.threadId),
    continuation: {intakeRunId, sessionId: session, workspaceIdentity}});
  f.store.putThreadDriveSnapshot(f.threadId, {intakeRunId, observedAt: Date.now(),
    tracking: {mode: 'active', items: []}, ready: [{id: 'child:verify', verifyMerge: true, next: '核对合入'}]});

  let queued = 0;
  const server = await listenCommunication(f.service, {wakeGateway: f.gateway, onWakeQueued: () => { queued++; }, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.file)};
  const grant = grantAccess(f.store, {role: 'controller', repository, threadId: f.threadId, issue: 12, api: server.url, env});
  const {token} = JSON.parse(await readFile(grant.file, 'utf8'));
  const res = await fetch(`${server.url}/v1/threads/${f.threadId}/wakes`, {
    method: 'POST',
    headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
    body: JSON.stringify({intakeRunId, operationKey: 'wake-verify-1', itemIds: ['child:verify']}),
  });
  assert.equal(res.status, 200);
  assert.equal(queued, 1);

  await f.gateway.poll();
  assert.equal(f.mails.length, 1);
  assert.doesNotMatch(f.mails[0].body, /communication read /);
  assert.match(f.mails[0].body, /communication continuation /);
  assert.match(f.mails[0].body, /communication continuation-verify .*--item 'child:verify'/);

  // A reply continuation wake still includes communication read.
  f.gateway.submit(f.threadId, {intakeRunId, operationKey: 'wake-reply-1', itemIds: ['reply:req-1']});
  await f.gateway.poll();
  assert.equal(f.mails.length, 2);
  assert.match(f.mails[1].body, /communication read /);
});
