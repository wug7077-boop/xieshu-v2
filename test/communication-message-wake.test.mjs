import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { putSetting } from './fixtures/config-settings.mjs';
import { test } from 'node:test';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';

const session = '11111111-1111-4111-8111-111111111111';

// The slim gateway still delegates terminal checks and sends to this adapter.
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

const repository = 'example/f17';
const user = {role: 'user', entry: 'workbench'};
const workspaceIdentity = 'wt2:local:example';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-message-wake-'));
  const file = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(file);
  t.after(async () => { store.close(); await rm(dir, {recursive: true, force: true}); });
  store.put({profile: {repository}, state: 'active'});
  putSetting(store, 'interaction.operatorChannel', 'workbench');
  const service = communicationService(store);
  const {threadId} = await service.bind({repository, issue: 12, session});
  store.putCommunicationThread({...store.communicationThread(threadId),
    finalization: {decisionId: 'finalized', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00Z'}});
  return {threadId, file, store, service};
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
  time += 15_000;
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
    senderProbeIntervalMs: 15_000, collectWakeReports: service.collectWakeReports,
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

test('同一会话的异常工作区行保持待核对，合法唤醒独立投递且不混入迟到的坏行', async t => {
  const {store, threadId, file} = await fixture(t);
  const thread = store.communicationThread(threadId);
  const continuation = {intakeRunId: 'original', workspaceIdentity};
  store.putCommunicationThread({...thread, continuation});
  const lookups = [], sends = [], errors = [];
  const submit = (operationKey, identity) => gateway.submit(threadId, {
    operationKey, intakeRunId: 'original', itemIds: [operationKey], workspaceIdentity: identity,
  });
  const gateway = wakeGateway(store, file, {
    onError: error => errors.push(error.message),
    transport: {
      async senderTerminalHandle() { return 'term_service'; },
      async locate(repo, recipient, identity) {
        lookups.push([repo, recipient, identity]);
        submit('late-mismatch', 'wt2:local:old');
        return {state: 'idle', workspaceIdentity};
      },
      async send(recipient, mail) { sends.push({recipient, mail}); return {messageId: 'msg_valid'}; },
    },
  });
  submit('wrong-workspace', 'wt2:local:old');
  submit('blank-workspace', '  ');
  submit('valid-request', workspaceIdentity);
  await gateway.poll();
  assert.deepEqual(lookups, [[repository, session, workspaceIdentity]]);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].recipient, session);
  assert.match(sends[0].mail.body, /valid-request/);
  assert.doesNotMatch(sends[0].mail.body, /wrong-workspace|blank-workspace|late-mismatch/);
  assert.equal(gateway.get(threadId, 'valid-request').status, 'delivered');
  for (const key of ['wrong-workspace', 'blank-workspace', 'late-mismatch']) {
    assert.equal(gateway.get(threadId, key).status, 'deferred');
    assert.match(gateway.get(threadId, key).reason, /工作区/);
    assert.ok(errors.some(message => message.includes(threadId) && message.includes(key)));
    assert.equal(store.wakeOutbox(threadId, key).attempt, undefined);
  }
  // No trusted thread identity. Neither candidate may win by insertion order.
  store.putCommunicationThread({...thread, continuation: {intakeRunId: 'original'}});
  submit('new-identity', workspaceIdentity);
  await gateway.poll();
  assert.equal(lookups.length, 1);
  assert.equal(sends.length, 1);
  assert.equal(gateway.get(threadId, 'new-identity').status, 'deferred');
  assert.match(gateway.get(threadId, 'new-identity').reason, /工作区身份有冲突/);
  assert.ok(errors.some(message => message.includes('工作区') && message.includes('new-identity')));
});
