import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {orca} from '../src/agents/native-orca.mjs';
import {grantAccess, machineCredential} from '../src/control/communication-access.mjs';
import {recordDriveTerminal} from '../src/control/communication-drive.mjs';
import {communicationClient} from '../src/control/communication-http.mjs';
import {communicationService} from '../src/control/communication.mjs';
import {consumeDeliveryTransitions} from '../src/control/delivery-transition-consumer.mjs';
import {openProjectStore} from '../src/control/project-store.mjs';
import {wakeGateway} from '../src/control/wake-gateway.mjs';

const repository = 'example/wakes';
const session = '11111111-1111-4111-8111-111111111111';
const agent = {role: 'agent', session};
const user = {role: 'user', entry: 'workbench'};
const hour = 3_600_000;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-wake-convergence-'));
  const file = path.join(dir, 'registry.sqlite');
  let store = openProjectStore(file);
  t.after(async () => { store.close(); await rm(dir, {recursive: true, force: true}); });
  store.put({profile: {repository}, state: 'active'});
  putSetting(store, 'interaction.operatorChannel', 'workbench');
  const {threadId} = await communicationService(store).bind({repository, issue: 12, session});
  store.putCommunicationThread({...store.communicationThread(threadId),
    finalization: {decisionId: 'finalized', revision: 'a'.repeat(64)}});
  let time = Date.UTC(2026, 10, 28);
  const calls = {locate: [], sends: [], receipts: [], probes: 0};
  const target = {state: 'unavailable', workspaceIdentity: 'wt2:local:example'};
  const transport = {
    async senderTerminalHandle() { calls.probes++; return 'term_convergence'; },
    async locate(_repo, _session, _identity, options) { calls.locate.push(options.history); return target; },
    async send(_session, mail) { calls.sends.push(mail); return {messageId: 'msg_delivered'}; },
    async receipt(...args) { calls.receipts.push(args); return {}; },
  };
  return {file, threadId, calls, target, transport, now: () => time, advance(ms) { time += ms; },
    get store() { return store; },
    reopen() { store.close(); store = openProjectStore(file); },
    get service() { return communicationService(store); },
    gateway(options) {
      return wakeGateway(store, file, {transport, now: () => time, senderProbeIntervalMs: 15_000,
        recordWakeOverdue: communicationService(store).recordWakeOverdue, onError(error) { throw error; }, ...options});
    },
    bindIntake(options) {
      const id = threadId + '-intake';
      const runId = 'original-intake';
      store.putOperation(repository, {id, workflowId: id, type: 'issueTaskIntake', state: 'reserved', runId, ...options});
      store.putCommunicationThread({...store.communicationThread(threadId),
        continuation: {intakeRunId: runId, workspaceIdentity: target.workspaceIdentity}});
      return runId;
    },
    row(key) { return store.wakeOutbox(threadId, key); },
    append(type, payload, actor = {role: 'control'}) {
      const sequence = store.communicationLastSequence(threadId) + 1;
      const eventId = 'notice-' + sequence;
      store.appendCommunicationEvent({threadId, eventId, operationKey: eventId, sequence, type, actor, ...payload});
      return 'event-' + eventId;
    }};
}

function delegate(f, operationId, {kind = 'test', mode, status = 'assigned', ownerRun = 'owner-run', runId = operationId} = {}) {
  const assignee = {sessionId: '22222222-2222-4222-8222-222222222222', runId,
    taskId: 'task-' + operationId, dispatchId: 'dispatch-' + operationId, worktreeId: 'tree-' + operationId,
    sender: {handle: 'orca_session_id:22222222-2222-4222-8222-222222222222'}};
  f.store.putIssueDelegation({threadId: f.threadId, operationId, repository, issue: 12, status,
    owner: {mainSessionId: session, runId: ownerRun}, target: {id: assignee.worktreeId}, assignee,
    scope: {kind, baseSha: 'a'.repeat(40), ...(mode && {review: {mode}})}});
  return assignee;
}

function unresolvedInvestigation(f, claimedAt) {
  f.store.putInvestigationDecision({decisionId: 'investigation', revision: 'v1', threadId: f.threadId,
    binding: {repository, topic: 'scope'},
    intent: {operationKey: 'original-investigation', target: {identity: f.target.workspaceIdentity}},
    wake: {claimedAt: new Date(claimedAt).toISOString(), sessionId: session, operationKey: 'original-investigation'}});
}

test('unreachable terminal wakes converge across a restart and stop polling every 3.5s', async t => {
  const f = await fixture(t);
  const message = f.append('message.recorded', {message: {text: '旧待办'}}, user);
  const delivery = f.append('delivery.changed', {delivery: {state: 'ended', phase: 'failed'}});
  let gateway = f.gateway();
  const started = new Date(f.now()).toISOString();
  await gateway.poll();
  const before = f.calls.locate.length;
  const probes = f.calls.probes;
  for (let i = 0; i < 4; i++) {
    f.advance(3500);
    await gateway.poll();
  }
  assert.equal(f.calls.locate.length - before, 0, 'target lookups during the first four service ticks');
  assert.equal(f.calls.probes, probes);
  assert.equal(f.row(message).status, 'settled');
  assert.equal(f.row(delivery).status, 'deferred');
  assert.equal(f.row(delivery).terminalUnavailableSince, started);
  f.advance(hour - 4 * 3500 - 1);
  f.reopen();
  f.transport.senderTerminalHandle = async () => null;
  gateway = f.gateway();
  await gateway.poll();
  assert.equal(f.row(delivery).status, 'deferred');
  f.advance(1);
  await gateway.poll();
  assert.equal(f.row(delivery).status, 'settled');
  assert.equal(f.row(delivery).reason, 'terminal-session-unavailable');
  assert.deepEqual(f.calls.sends, []);
});

test('active worker mail without a new report stops polling every 3.5s', async t => {
  const f = await fixture(t);
  delegate(f, 'waiting-worker', {runId: 'worker-run'});
  const reads = [];
  const service = communicationService(f.store, {monotonicNow: f.now, async run(_program, args) {
    reads.push(args[3]);
    return JSON.stringify({ok: true, result: {messages: []}});
  }});
  const gateway = f.gateway({collectWakeReports: service.collectWakeReports});
  await gateway.poll();
  for (let i = 0; i < 4; i++) {
    f.advance(3500);
    await gateway.poll();
  }
  assert.deepEqual(reads, ['run:worker-run']);
  await service.collectWorkerReports(f.threadId, {}, agent);
  await gateway.poll();
  assert.deepEqual(reads, Array(3).fill('run:worker-run'));
});

test('active Runs back off independently through failures, new assignments, and stuck recovery', async t => {
  const f = await fixture(t);
  const worker = delegate(f, 'recovering');
  delegate(f, 'unreachable');
  const reads = [];
  let messages = [];
  const options = {monotonicNow: f.now, async run(_program, args) {
    reads.push(args[3]);
    if (args[3] === 'run:unreachable') throw Error('mailbox read failed');
    return JSON.stringify({ok: true, result: {messages}});
  }};
  const service = communicationService(f.store, options);
  function report(outcome) {
    return {id: 'mail-' + outcome, sequence: messages.length + 1, run_id: worker.runId, to_handle: 'run:' + worker.runId,
      from_handle: worker.sender.handle, type: 'worker_done', subject: '核对情况', body: '测试报告',
      payload: JSON.stringify({taskId: worker.taskId, dispatchId: worker.dispatchId, outcome})};
  }
  await service.collectWakeReports();
  assert.deepEqual(reads.splice(0).sort(), ['run:recovering', 'run:unreachable']);
  messages = [report('failed')];
  f.advance(15_000);
  await service.collectWakeReports();
  assert.deepEqual(reads.splice(0).sort(), ['run:recovering', 'run:unreachable']);
  assert.equal(f.store.communicationEvents(f.threadId).at(-1).report.state, 'stuck');
  messages.push(report('succeeded'));
  await service.collectWakeReports();
  assert.equal(f.store.communicationEvents(f.threadId).at(-1).report.state, 'done');
  assert.deepEqual(reads.splice(0), ['run:recovering']);

  delegate(f, 'new-assignment', {runId: 'unreachable'});
  await service.collectWakeReports();
  assert.deepEqual(reads.splice(0), ['run:unreachable']);
  for (const delay of [15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
    f.advance(delay - 1);
    await service.collectWakeReports();
    assert.deepEqual(reads, []);
    f.advance(1);
    await service.collectWakeReports();
    assert.deepEqual(reads.splice(0), ['run:unreachable']);
  }
  f.reopen();
  await communicationService(f.store, options).collectWakeReports();
  assert.deepEqual(reads, ['run:unreachable']);
});

test('historical terminal delivery drives both automatic filters and idle delivery', async t => {
  const f = await fixture(t);
  const intakeRunId = f.bindIntake();
  delegate(f, 'candidate', {kind: 'candidate'});
  delegate(f, 'older-full', {kind: 'review', mode: 'full'});
  delegate(f, 'focused', {kind: 'review', mode: 'focused'});
  delegate(f, 'other-owner', {kind: 'review', mode: 'full', ownerRun: 'different-run'});
  delegate(f, 'withdrawn-full', {kind: 'review', mode: 'full', status: 'withdrawn'});
  delegate(f, 'late-test');
  delegate(f, 'late-investigation', {kind: 'investigate'});
  const controller = {role: 'controller'};
  const observe = (operationKey, state, phase) => f.service.recordControllerObservation(f.threadId, {
    intakeRunId, operationKey, delivery: {runId: 'delivery-run', state, phase},
  }, controller);
  const ordinary = f.service.message(f.threadId, {operationKey: 'old-work', text: '旧待办'}, user);
  const notice = observe('terminal-observation', 'ended', 'TIMED_OUT');
  observe('late-active-observation', 'active', 'checking-ci');
  f.target.state = 'idle';
  const reads = [];
  const service = communicationService(f.store, {monotonicNow: f.now, async run(_program, args) {
    reads.push(args[3]);
    return JSON.stringify({ok: true, result: {messages: []}});
  }});
  await f.gateway({collectWakeReports: service.collectWakeReports}).poll();
  assert.deepEqual(reads.splice(0).sort(), ['run:focused', 'run:late-investigation', 'run:late-test', 'run:other-owner']);
  assert.equal(f.row('event-' + ordinary.eventId).status, 'settled');
  assert.equal(f.row('event-' + notice.eventId).status, 'delivered');
  assert.equal(service.view(f.threadId).driveState.phase, 'timed_out');
  await service.collectWorkerReports(f.threadId, {}, agent);
  assert.ok(reads.includes('run:older-full'));
  assert.ok(reads.includes('run:candidate'));
});

for (const [phase, expected] of [['FAILED', 'failed'], ['TIMED_OUT', 'timed_out']]) {
  test('V1 ended snapshot converges for Temporal ' + phase, async t => {
    const f = await fixture(t);
    const intakeRunId = f.bindIntake();
    f.store.putThreadDriveSnapshot(f.threadId, {intakeRunId, delivery: {state: 'ended', phase}});
    delegate(f, 'candidate', {kind: 'candidate'});
    const key = f.append('message.recorded', {message: {text: '旧待办'}}, user);
    const reads = [];
    const service = communicationService(f.store, {async run(_program, args) {
      reads.push(args[3]);
      return JSON.stringify({ok: true, result: {messages: []}});
    }});
    await f.gateway({collectWakeReports: service.collectWakeReports}).poll();
    assert.equal(service.drive(f.threadId, agent).driveState.phase, expected);
    assert.deepEqual(reads, []);
    assert.equal(f.row(key).status, 'settled');
  });
}

for (const phase of ['failed', 'timed_out']) {
  test('verified drive terminal persists ' + phase + ' and keeps the intake binding', async t => {
    const f = await fixture(t);
    const id = f.threadId + '-intake';
    const intakeRunId = 'bound-intake';
    f.store.putOperation(repository, {id, workflowId: id, type: 'issueTaskIntake', state: 'done'});
    const binding = {threadId: f.threadId, repository, issue: 12, intakeRunId};
    recordDriveTerminal(f.file, binding, {phase});
    recordDriveTerminal(f.file, {...binding, intakeRunId: 'stale-intake'}, {phase: 'closed'});
    assert.equal(f.store.operation(repository, id).runId, intakeRunId);
    assert.equal(f.store.threadDriveSnapshot(f.threadId).terminal, phase);
    const wake = f.append('message.recorded', {message: {text: '需要关注'}}, user);
    await f.gateway().poll();
    assert.equal(f.row(wake).status, 'settled');
    assert.deepEqual(f.calls.locate, []);
  });
}

test('reconciliation-required and a stale observation leave wakes deferred', async t => {
  const f = await fixture(t);
  const intakeRunId = f.bindIntake();
  const message = f.service.message(f.threadId, {operationKey: 'review-pending', text: '待核对'}, user);
  const wake = 'event-' + message.eventId;
  f.append('delivery.changed', {delivery: {state: 'ended', phase: 'failed'}, content: {intakeRunId: 'old-intake'}});
  const gateway = f.gateway();
  await gateway.poll();
  assert.equal(f.row(wake).status, 'deferred');
  f.append('delivery.changed', {delivery: {state: 'ended', phase: 'reconciliation-required'}, content: {intakeRunId}});
  assert.equal(f.service.view(f.threadId).driveState.state, 'RUNNABLE');
  for (const state of ['busy', 'unavailable']) {
    f.target.state = state;
    f.advance(hour);
    await gateway.poll();
    assert.equal(f.row(wake).status, 'deferred');
  }
  f.transport.senderTerminalHandle = async () => null;
  f.advance(hour);
  await gateway.poll();
  assert.equal(f.row(wake).status, 'deferred');
});

test('terminal notice forgets an outage when the bound session becomes busy', async t => {
  const f = await fixture(t);
  const wake = f.append('delivery.changed', {delivery: {state: 'ended', phase: 'closed'}});
  const gateway = f.gateway();
  await gateway.poll();
  assert.ok(f.row(wake).terminalUnavailableSince);
  f.advance(hour - 15_000);
  f.target.state = 'busy';
  await gateway.poll();
  assert.equal(f.row(wake).terminalUnavailableSince, undefined);
  f.advance(30_000);
  f.target.state = 'unavailable';
  await gateway.poll();
  assert.equal(f.row(wake).status, 'deferred');
  assert.equal(f.row(wake).terminalUnavailableSince, new Date(f.now()).toISOString());
  f.advance(60_000);
  f.target.state = 'idle';
  await gateway.poll();
  assert.equal(f.row(wake).status, 'delivered');
  assert.equal(f.row(wake).terminalUnavailableSince, undefined);
});

test('native sender errors preserve receipt payloads and only explicit proof permits another send', async t => {
  const native = (data, code = 'no_active_sender_terminal') => async () => {
    const stdout = JSON.stringify({ok: false, error: {code, message: 'send failed', data}});
    throw Object.assign(new Error('exit 1'), {stdout});
  };
  const extra = {mutation: 'unrecognized-receipt-field'};
  await assert.rejects(orca(native({receipt: extra, messageId: 'msg_accepted'}), ['orchestration', 'send']), {
    receipt: {...extra, messageId: 'msg_accepted'},
  });
  for (const [label, send, status] of [
    ['no active sender', native({}), 'deferred'],
    ['effects absent', native({effectsApplied: false, receipt: {}}, 'invalid_request'), 'deferred'],
    ['request not sent', native({requestSent: false}, 'invalid_request'), 'deferred'],
    ...['ENOENT', 'EACCES', 'ENOTDIR'].map(code => [code, async () => {
      throw Object.assign(Error(code), {code, syscall: 'spawn orca'});
    }, 'deferred']),
    ['ENOENT outside spawn', async () => { throw Object.assign(Error('ENOENT'), {code: 'ENOENT', syscall: 'open'}); }, 'uncertain'],
    ['conflicting operation ID', native({operationId: 'op_1', requestSent: false}), 'uncertain'],
    ['conflicting applied effect', native({effectsApplied: true, requestSent: false}), 'uncertain'],
    ['request receipt', native({receipt: {requestId: 'req_original'}, effectsApplied: false}), 'uncertain'],
    ['nonempty unknown receipt', native({receipt: extra, requestSent: false}), 'uncertain'],
    ['nested message receipt', native({requestSent: false, result: {receipt: {message: {id: 'msg_accepted'}}}}), 'delivered'],
    ['nested opaque receipt', native({requestSent: false, result: {receipt: extra}}), 'uncertain'],
    ['accepted message', native({receipt: {messageId: 'msg_accepted'}}), 'delivered'],
    ['unstructured refusal text', async () => { throw Error('no_active_sender_terminal'); }, 'uncertain'],
  ]) {
    await t.test(label, async t => {
      const f = await fixture(t);
      const key = f.append('message.recorded', {message: {text: '需要关注'}}, user);
      f.target.state = 'idle';
      let sends = 0;
      f.transport.send = async () => { sends++; return orca(send, ['orchestration', 'send']); };
      const gateway = f.gateway();
      await gateway.poll();
      assert.equal(f.row(key).status, status);
      assert.equal(Boolean(f.row(key).attempt), status !== 'deferred');
      await gateway.poll();
      assert.equal(sends, 1);
    });
  }
});

test('a legacy uncertain request backs off, stops at 24h, checks once after restart and permits operator retry', async t => {
  const f = await fixture(t);
  const row = {threadId: f.threadId, repository, issue: 12, sessionId: session, operationKey: 'approval-release-130-live-v1',
    kind: 'investigation.approved', itemIds: ['investigation:original:approved'], status: 'uncertain',
    attempt: {at: new Date(f.now()).toISOString(), requestId: 'req_original',
      mail: {subject: 'original', body: 'original'}, error: 'no_active_sender_terminal'}};
  f.store.putWakeOutbox(row);
  let gateway = f.gateway();
  await gateway.poll();
  for (const delay of [15_000, 30_000, 60_000]) {
    const reads = f.calls.receipts.length;
    f.advance(delay - 1);
    await gateway.poll();
    assert.equal(f.calls.receipts.length, reads);
    f.advance(1);
    await gateway.poll();
    assert.equal(f.calls.receipts.length, reads + 1);
  }
  assert.equal(f.calls.receipts[0][2].requestId, 'req_original');
  assert.deepEqual(f.calls.locate, Array(4).fill(true), 'history remained unavailable');
  f.advance(24 * hour - (15_000 + 30_000 + 60_000));
  await gateway.poll();
  assert.equal(f.calls.receipts.length, 4);
  assert.match(f.row(row.operationKey).reason, /已停止自动核对/);
  assert.deepEqual(f.row(row.operationKey).attempt, row.attempt);

  f.reopen();
  gateway = f.gateway();
  await gateway.poll();
  for (let i = 0; i < 4; i++) {
    f.advance(hour);
    await gateway.poll();
  }
  assert.equal(f.calls.receipts.length, 5);
  assert.equal(f.row(row.operationKey).status, 'uncertain');
  assert.deepEqual(f.calls.sends, []);

  f.append('message.recorded', {message: {text: '另一条待办'}}, user);
  await gateway.poll(); // Establish deferred backoff on this thread.
  assert.equal(f.calls.receipts.length, 5, 'new wakes do not restart expired automatic checks');
  f.target.state = 'idle';
  const retry = gateway.renudge(f.threadId, {operationKey: 'operator-retry', wakeKey: row.operationKey});
  assert.equal(retry.status, 'deferred');
  await gateway.poll();
  assert.equal(f.row('operator-retry').status, 'delivered');
  assert.equal(f.calls.sends.length, 1);
});

test('local consumption and overdue claims still run during deferred backoff', async t => {
  const f = await fixture(t);
  const gateway = f.gateway({claimTimeoutMs: 1_000});
  f.target.state = 'idle';
  const worker = f.append('worker.reported', {report: {delegationId: 'worker'}});
  await gateway.poll();
  f.target.state = 'busy';
  const read = f.service.message(f.threadId, {operationKey: 'read-before-next', text: '请阅读'}, user);
  const more = f.service.message(f.threadId, {operationKey: 'unread-next', text: '还未阅读'}, user);
  await gateway.poll();
  const reads = f.calls.locate.length;
  f.service.confirmRead(f.threadId, read.sequence, agent);
  f.advance(1_000);
  await gateway.poll();
  assert.equal(f.row('event-' + read.eventId).status, 'settled');
  assert.equal(f.row('event-' + more.eventId).status, 'deferred');
  assert.equal(f.row(worker).status, 'claim-overdue');
  assert.equal(f.calls.locate.length, reads);
});

test('submit and another process writing a delivery transition reset backoff by insertion', async t => {
  const f = await fixture(t);
  const intakeRunId = f.bindIntake();
  const gateway = f.gateway();
  const first = {operationKey: 'old', intakeRunId, itemIds: ['child:old']};
  const second = {operationKey: 'new', intakeRunId, itemIds: ['child:new']};
  gateway.submit(f.threadId, first);
  await gateway.poll();
  gateway.submit(f.threadId, first);
  await gateway.poll();
  assert.equal(f.calls.locate.length, 1);
  gateway.submit(f.threadId, second);
  await gateway.poll();
  assert.equal(f.calls.locate.length, 2);
  const other = openProjectStore(f.file);
  try {
    const workflowId = f.threadId + '-intake';
    other.putOperation(repository, {...other.operation(repository, workflowId), engineVersion: 'v2'});
    other.appendTransitionEvent({threadId: f.threadId, workflowId, repository, runId: intakeRunId,
      stream: f.threadId, epoch: intakeRunId, sequence: 1, engineVersion: 'v2', kind: 'gate.evaluated',
      payload: {state: {phase: 'checking-ci', verdict: 'block-for-human'}, continuation: {sessionId: session, mode: 'active',
        items: [{id: 'observe', ready: true}]}}});
    assert.equal(consumeDeliveryTransitions(other), 1);
  } finally { other.close(); }
  f.target.state = 'idle';
  await gateway.poll();
  assert.equal(f.calls.locate.length, 3);
  assert.equal(f.calls.sends.length, 1);
  assert.match(f.calls.sends[0].body, /child:old.*child:new.*observe/s);
});

test('wakes written during the scheduled sender probe are visited in the same poll', async t => {
  const f = await fixture(t);
  const start = f.now();
  const probing = Promise.withResolvers();
  const releaseProbe = Promise.withResolvers();
  const probe = f.transport.senderTerminalHandle;
  let pauseProbe = false;
  f.transport.senderTerminalHandle = async () => {
    if (pauseProbe) {
      pauseProbe = false;
      probing.resolve();
      await releaseProbe.promise;
    }
    return probe();
  };
  const gateway = f.gateway();
  const earlier = f.append('message.recorded', {message: {text: '旧待办'}}, user);
  await gateway.poll();
  f.advance(15_000);
  await gateway.poll();
  assert.equal(f.row(earlier).status, 'deferred');
  assert.deepEqual(f.calls.locate, [false, false]);

  f.advance(15_000);
  pauseProbe = true;
  const poll = gateway.poll();
  let posted;
  let newThread;
  let newThreadMessage;
  try {
    await Promise.race([probing.promise, poll.then(() => assert.fail('expected a scheduled health probe'))]);
    assert.equal(f.now() - start, 30_000);
    assert.deepEqual(f.calls.locate, [false, false], 'the original retry waits until 45s');
    const other = openProjectStore(f.file);
    try {
      const service = communicationService(other);
      posted = service.message(f.threadId, {operationKey: 'during-probe', text: '新待办'}, user);
      ({threadId: newThread} = await service.bind({repository, issue: 13, session: '33333333-3333-4333-8333-333333333333'}));
      other.putCommunicationThread({...other.communicationThread(newThread),
        finalization: {decisionId: 'new-thread', revision: 'b'.repeat(64)}});
      newThreadMessage = service.message(newThread, {operationKey: 'new-thread', text: '另一线程待办'}, user);
    } finally { other.close(); }
    f.target.state = 'idle';
  } finally {
    releaseProbe.resolve();
    await poll;
  }
  assert.equal(f.row('event-' + posted.eventId).status, 'delivered');
  assert.equal(f.row(earlier).status, 'delivered');
  assert.equal(f.store.wakeOutbox(newThread, 'event-' + newThreadMessage.eventId).status, 'delivered');
  assert.equal(f.calls.sends.length, 2);
});

test('a wake from another connection resets the next receipt batch in the same poll', async t => {
  const f = await fixture(t);
  const start = f.now();
  const reads = [];
  const checking = Promise.withResolvers();
  const firstReceipt = Promise.withResolvers();
  let nextPoll = false;
  for (const requestId of ['req_a', 'req_b']) {
    const key = f.append('message.recorded', {message: {text: requestId}}, user);
    f.store.putWakeOutbox({...f.row(key), status: 'uncertain',
      attempt: {at: new Date(start).toISOString(), requestId}});
  }
  f.transport.receipt = async (_session, _mail, {requestId}) => {
    if (!nextPoll && requestId === 'req_b') f.advance(6_000);
    reads.push([requestId, f.now() - start]);
    if (nextPoll && requestId === 'req_a') {
      checking.resolve();
      return firstReceipt.promise;
    }
    return {};
  };
  const gateway = f.gateway();
  await gateway.poll();
  assert.deepEqual(reads, [['req_a', 0], ['req_b', 6_000]]);
  nextPoll = true;
  f.advance(11_500);
  const poll = gateway.poll();
  try {
    await Promise.race([checking.promise, poll.then(() => assert.fail('the first receipt must already be pending'))]);
    const other = openProjectStore(f.file);
    try {
      communicationService(other).message(f.threadId, {operationKey: 'cross-process', text: '新待办'}, user);
    } finally { other.close(); }
  } finally {
    firstReceipt.resolve({});
    await poll;
  }
  assert.deepEqual(reads.slice(2), [['req_a', 17_500], ['req_b', 17_500]]);
  f.advance(3_500);
  await gateway.poll();
  assert.equal(reads.length, 4, 'the two checked batches now wait on their fresh backoff');
});

for (const duringSend of [false, true]) test('activeRows resets split-wake backoff ' +
    (duringSend ? 'after an unsent attempt' : 'before sending'), async t => {
  const f = await fixture(t);
  const intakeRunId = f.bindIntake();
  const service = f.service;
  const gateway = f.gateway();
  f.target.state = 'idle';
  const requestIds = [];
  const sequences = [];
  for (const key of ['first', 'second']) {
    const {request} = service.request(f.threadId, {operationKey: 'ask-' + key, kind: 'clarification', question: '范围？'}, agent);
    const answer = service.answer(f.threadId, request.requestId, {operationKey: 'answer-' + key, answer: {text: '确认'}}, user);
    requestIds.push(request.requestId);
    sequences.push(answer.sequence);
    await gateway.poll();
  }
  const covered = {operationKey: 'multi-source', intakeRunId, itemIds: requestIds.map(id => 'reply:' + id)};
  gateway.submit(f.threadId, covered);
  await gateway.poll();
  const originalSources = f.row(covered.operationKey).coveredBy;
  assert.equal(originalSources.length, 2);

  f.target.state = 'busy';
  const pending = f.append('message.recorded', {message: {text: '需唤醒'}}, user);
  await gateway.poll();
  assert.equal(f.row(pending).status, 'deferred');
  assert.equal(f.calls.sends.length, 2);
  let scannedSplit = false;
  if (duringSend) {
    const readInsertions = f.store.newWakeOutboxThreads.bind(f.store);
    f.store.newWakeOutboxThreads = after => {
      const insertions = readInsertions(after);
      scannedSplit ||= insertions.some(row => row.threadId === f.threadId);
      return insertions;
    };
    const send = f.transport.send;
    f.transport.send = async () => {
      f.transport.send = send;
      service.confirmRead(f.threadId, sequences[0], agent);
      throw Object.assign(Error('未发送'), {requestSent: false});
    };
    f.advance(15_000);
  } else service.confirmRead(f.threadId, sequences[0], agent);
  f.target.state = 'idle';
  await gateway.poll();
  const split = f.row(covered.operationKey).coveredBy.find(key => !originalSources.includes(key));
  assert.match(split, /^[a-f0-9-]{36}$/);
  if (duringSend) {
    assert.equal(scannedSplit, true);
    assert.equal(f.row(pending).status, 'deferred');
    await gateway.poll();
  }
  assert.equal(f.row(pending).status, 'delivered');
  assert.equal(f.calls.sends.length, 3);
});

test('merge consumes a delivered ordinary wake before its claim deadline', async t => {
  const f = await fixture(t);
  f.target.state = 'idle';
  const key = f.append('message.recorded', {message: {text: '合并前待办'}}, user);
  const gateway = f.gateway({claimTimeoutMs: 1_000});
  await gateway.poll();
  assert.equal(f.row(key).status, 'delivered');
  f.store.putCommunicationThread({...f.store.communicationThread(f.threadId), mergedDelivery: true});
  f.advance(1_000);
  await gateway.poll();
  assert.equal(f.row(key).status, 'settled');
  assert.deepEqual(f.store.communicationEvents(f.threadId).filter(event => event.type === 'claim-overdue'), []);
  assert.throws(() => gateway.renudge(f.threadId, {operationKey: 'retry-merged', wakeKey: key}),
    {status: 409, code: 'thread-released'});
});

test('a released thread cannot send or re-nudge its old ordinary wakes after rebinding', async t => {
  const f = await fixture(t);
  const gateway = f.gateway({claimTimeoutMs: 1_000});
  f.target.state = 'idle';
  const overdue = f.append('message.recorded', {message: {text: '已送达的旧待办'}}, user);
  await gateway.poll();
  f.advance(1_000);
  await gateway.poll();
  assert.equal(f.row(overdue).status, 'claim-overdue');
  const deferred = f.append('message.recorded', {message: {text: '未送达的旧待办'}}, user);
  assert.equal(f.row(deferred).status, 'deferred');

  f.bindIntake({state: 'done'});
  const next = f.service.bind({repository, issue: 13, session});
  assert.ok(f.store.communicationThread(f.threadId).releasedAt);
  assert.equal(f.store.communicationThreadBySession(session).threadId, next.threadId);
  const events = f.store.communicationEvents(f.threadId);
  const retry = {operationKey: 'retry-released', wakeKey: overdue};
  assert.throws(() => gateway.renudge(f.threadId, retry), {status: 409, code: 'thread-released'});
  assert.equal(f.row(retry.operationKey), null);
  assert.equal(f.row(overdue).status, 'claim-overdue');

  await gateway.poll();
  assert.equal(f.calls.sends.length, 1);
  assert.equal(f.row(deferred).status, 'settled');
  assert.deepEqual(f.store.communicationEvents(f.threadId), events);
});

test('an ordinary retry queued before terminal delivery settles without another send', async t => {
  for (const state of ['idle', 'unavailable']) {
    await t.test(state, async t => {
      const f = await fixture(t);
      const gateway = f.gateway({claimTimeoutMs: 1_000});
      f.target.state = 'idle';
      const worker = f.append('worker.reported', {report: {delegationId: 'worker'}});
      await gateway.poll();
      f.advance(1_000);
      await gateway.poll();
      assert.equal(f.row(worker).status, 'claim-overdue');
      const retry = gateway.renudge(f.threadId, {operationKey: 'retry-worker', wakeKey: worker});
      assert.equal(retry.status, 'deferred');
      f.target.state = state;
      const delivery = f.append('delivery.changed', {delivery: {state: 'ended', phase: 'failed'}});
      await gateway.poll();
      assert.equal(f.row(retry.operationKey).status, 'settled');
      assert.equal(f.row(retry.operationKey).reason, 'delivery-ended');
      assert.equal(f.row(worker).status, 'settled');
      assert.equal(f.row(delivery).status, state === 'idle' ? 'delivered' : 'deferred');
      assert.equal(f.calls.sends.length, state === 'idle' ? 2 : 1);
      if (state === 'idle') assert.ok(!f.calls.sends[1].body.includes(retry.itemIds[0]));
    });
  }
});

test('a mixed retry keeps only delivery notices after its thread ends', async t => {
  const f = await fixture(t);
  const gateway = f.gateway({claimTimeoutMs: 1_000});
  f.target.state = 'idle';
  const worker = f.append('worker.reported', {report: {delegationId: 'worker'}});
  const delivery = f.append('delivery.changed', {delivery: {state: 'active', phase: 'checking-ci'}});
  await gateway.poll();
  f.advance(1_000);
  await gateway.poll();
  const retry = gateway.renudge(f.threadId, {operationKey: 'retry-both', wakeKey: worker});
  assert.deepEqual(retry.itemIds, [...f.row(worker).itemIds, ...f.row(delivery).itemIds]);
  f.target.state = 'unavailable';
  f.append('delivery.changed', {delivery: {state: 'ended', phase: 'failed'}});
  await gateway.poll();
  assert.equal(f.row(worker).status, 'settled');
  assert.equal(f.row(retry.operationKey).terminalUnavailableSince, new Date(f.now()).toISOString());
  f.advance(15_000);
  f.target.state = 'idle';
  await gateway.poll();
  assert.equal(f.row(retry.operationKey).status, 'delivered');
  assert.equal(f.calls.sends.length, 2);
  assert.ok(f.calls.sends[1].body.includes(f.row(delivery).itemIds[0]));
  assert.ok(!f.calls.sends[1].body.includes(f.row(worker).itemIds[0]));
});

test('receipt lookup gets its own blocked health window after history lookup', async t => {
  const f = await fixture(t);
  f.target.state = 'idle';
  f.append('message.recorded', {message: {text: '回执待查'}}, user);
  f.transport.send = async () => ({requestId: 'req_original'});
  const gateway = f.gateway({senderHealthTtlMs: 25_000});
  await gateway.poll();
  const locating = f.transport.locate;
  f.transport.locate = async (...args) => {
    f.advance(4_500);
    return locating(...args);
  };
  let state;
  f.transport.receipt = async () => {
    f.advance(4_000);
    state = gateway.health();
    return {messageId: 'msg_recovered'};
  };
  await gateway.poll();
  assert.equal(state.coordinatorHandle, 'term_convergence');
});

test('legacy terminal lookup uses the delivery-event index in a long thread', async t => {
  const f = await fixture(t);
  const key = f.append('delivery.changed', {delivery: {state: 'ended', phase: 'failed'}});
  const db = new DatabaseSync(f.file, {readOnly: true});
  t.after(() => db.close());
  f.store.transaction(() => {
    for (let i = 0; i < 1000; i++) f.append('message.recorded', {message: {text: '历史'}}, agent);
  });
  const query = `SELECT data FROM communication_events
    WHERE thread_id=? AND json_extract(data, '$.type') = 'delivery.changed' AND (
      json_extract(data, '$.delivery.phase') IN ('merged','closed','cancelled')
      OR (json_extract(data, '$.delivery.state') = 'ended' AND json_extract(data, '$.delivery.phase')
        IN ('failed','FAILED','timed_out','TIMED_OUT','CANCELLED','TERMINATED')))
    ORDER BY sequence DESC LIMIT 1`;
  assert.match(db.prepare('EXPLAIN QUERY PLAN ' + query).get(f.threadId).detail, /USING INDEX communication_events_terminal_delivery/);
  assert.equal(f.store.latestTerminalDeliveryObservation(f.threadId).eventId, key.slice('event-'.length));
});

test('investigation reconciliation backs off on the original intent after the initial dispatch window', async t => {
  const f = await fixture(t);
  unresolvedInvestigation(f, f.now());
  let reads = 0;
  const gateway = f.gateway({async run(_program, args) {
    assert.deepEqual(args.slice(0, 2), ['repo', 'list']);
    reads++;
    return JSON.stringify({ok: true, result: {repos: []}});
  }});
  await gateway.poll();
  f.advance(29_999);
  await gateway.poll();
  assert.equal(reads, 0);
  f.advance(1);
  await gateway.poll();
  for (const delay of [15_000, 30_000, 60_000]) {
    const before = reads;
    f.advance(delay - 1);
    await gateway.poll();
    assert.equal(reads, before);
    f.advance(1);
    await gateway.poll();
    assert.equal(reads, before + 1);
  }
  assert.equal(reads, 4);
  const other = openProjectStore(f.file);
  try {
    other.appendCommunicationEvent({threadId: f.threadId, eventId: 'new-external-wake', operationKey: 'new-external-wake',
      sequence: other.communicationLastSequence(f.threadId) + 1, type: 'delivery.changed',
      actor: {role: 'control'}, delivery: {state: 'active', phase: 'checking-ci'}});
  } finally { other.close(); }
  await gateway.poll();
  assert.equal(reads, 5, 'inserting a wake on this thread resets the original intent in this poll');
  f.advance(14_999);
  await gateway.poll();
  assert.equal(reads, 5);
  f.advance(1);
  await gateway.poll();
  assert.equal(reads, 6);
  const decision = f.store.investigationDecision('investigation');
  assert.equal(decision.intent.operationKey, 'original-investigation');
  assert.equal(decision.delivery, undefined);
  assert.deepEqual(f.calls.sends, []);
});

test('communication serve exposes the verified sender while the first investigation read is blocked', {timeout: 15_000}, async t => {
  const f = await fixture(t);
  unresolvedInvestigation(f, Date.now() - 60_000);
  const home = path.dirname(f.file);
  const cli = path.join(home, 'orca-fixture.cjs');
  const entered = path.join(home, 'investigation-read');
  const release = path.join(home, 'investigation-release');
  const probing = path.join(home, 'sender-probe');
  const releaseProbe = path.join(home, 'sender-probe-release');
  const handle = 'term_service';
  await writeFile(cli, `#!${process.execPath}
const {existsSync, writeFileSync} = require('node:fs');
const [command, verb] = process.argv.slice(2);
if (command === 'terminal' && verb === 'show') {
  writeFileSync(${JSON.stringify(probing)}, '');
  const timer = setInterval(() => {
    if (!existsSync(${JSON.stringify(releaseProbe)})) return;
    clearInterval(timer);
    console.log(JSON.stringify({ok:true, result:{terminal:{handle:${JSON.stringify(handle)}, connected:true,
      writable:true, orphaned:false, worktreeId:'tree', tabId:'tab', leafId:'leaf'}}}));
  }, 10);
} else if (command === 'repo' && verb === 'list') {
  writeFileSync(${JSON.stringify(entered)}, '');
  const timer = setInterval(() => {
    if (!existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    console.log(JSON.stringify({ok:true, result:{repos:[]}}));
  }, 10);
} else {
  process.exitCode = 1;
}
`, {mode: 0o700});
  const env = {...process.env, XIESHU_PROJECT_STATE: f.file, XIESHU_COMMUNICATION_HOME: home,
    ORCA_CLI_COMMAND: cli, ORCA_TERMINAL_HANDLE: handle};
  const server = spawn(process.execPath, ['bin/project.mjs', 'communication', 'serve', '--port', '0'],
    {env, stdio: ['ignore', 'pipe', 'inherit']});
  const exited = once(server, 'exit');
  let announced = false;
  const ready = once(server.stdout, 'data', {signal: AbortSignal.timeout(7_500)}).then(([data]) => {
    announced = true;
    return JSON.parse(data);
  });
  try {
    const probeSignal = AbortSignal.timeout(4_000);
    while (!existsSync(probing)) await delay(10, undefined, {signal: probeSignal});
    assert.equal(announced, false, 'the server must not announce readiness during the initial sender probe');
    await writeFile(releaseProbe, '');
    const {url} = await ready;
    grantAccess(f.store, {role: 'operator', repository, api: url, env});
    const client = communicationClient(url, {token: machineCredential('operator', undefined, env).token});
    const first = await client.service();
    assert.equal(first.senderHealth.state, 'ready');
    assert.equal(first.senderHealth.coordinatorHandle, handle);
    const signal = AbortSignal.timeout(5_000);
    while (!existsSync(entered)) {
      const dispatch = f.store.communicationEvents(f.threadId).at(-1)?.investigationDispatch;
      assert.equal(dispatch, undefined, dispatch?.reason);
      await delay(10, undefined, {signal});
    }
    assert.deepEqual((await client.service()).senderHealth, first.senderHealth);
  } finally {
    await writeFile(releaseProbe, '');
    await writeFile(release, '');
    server.kill();
    await exited;
    await ready.catch(() => {});
  }
});
