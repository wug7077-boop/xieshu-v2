import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, session, workspaceIdentity } from './fixtures/wake.mjs';
import { settleWakeItems } from '../src/control/wake-outbox.mjs';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';

test('发送回执必须匹配收件会话和原文，冲突时只用原请求核对', async t => {
  const f = fixture(t);
  const mail = { subject: '待办', body: '请回读' };
  const message = { id: 'msg_1', to_handle: 'orca_session_id:' + session, ...mail };
  let result;
  const adapter = issueContinuationOrca(async () => JSON.stringify({ ok: true, result }), { fromTerminal: true });
  for (const diff of [{ to_handle: 'other' }, { subject: 'other' }, { body: 'other' }, { id: 'other' }]) {
    result = { message: { ...message, ...diff }, messageId: 'msg_1', mutation: { requestId: 'req_A' } };
    assert.equal((await adapter.send(session, mail)).messageId, undefined);
  }
  result = { outcome: { message }, mutation: { requestId: 'req_A' } };
  assert.equal((await adapter.send(session, mail)).messageId, 'msg_1');
  f.transport.send = adapter.send;
  f.transport.receipt = adapter.receipt;
  f.submit('A');
  await f.poll(0);
  assert.equal(f.get('A').status, 'uncertain');
  assert.equal(f.get('A').requestId, 'req_A');
  f.transport.receipt = async (id, sent, attempt) => {
    result = { state: 'completed', requestId: 'req_A', method: 'orchestration.send',
      receipt: { message: { ...message, ...sent, id: 'msg_confirmed' } } };
    return adapter.receipt(id, sent, attempt);
  };
  await f.poll(15000);
  assert.equal(f.get('A').messageId, 'msg_confirmed');
});

test('未预绑定工作区时拒绝空白或非字符串的 Orca 工作区标识', async () => {
  const place = { kind: 'chat', orcaSessionId: session, paneKey: 'p', hostId: 'local', worktreeId: 'wt', state: 'done' };
  for (const key of ['', '  ', 123, workspaceIdentity]) {
    const adapter = issueContinuationOrca(async (_, args) => {
      const result = args[0] === 'worktree'
        ? { worktree: { id: 'wt', projectId: 'github:org/wake', isArchived: false, identity: { executionHostId: 'local', key } } }
        : { ...place, places: [place] };
      return JSON.stringify({ ok: true, result });
    });
    const target = await adapter.locate('org/wake', session);
    assert.equal(target.state, key === workspaceIdentity ? 'idle' : 'unavailable');
  }
});

test('补发后按原待办时限重新计时，已认领项不再写进邮件', async t => {
  const f = fixture(t);
  f.submit('A', 1000, ['alpha', 'beta']);
  await f.poll(0);
  await f.poll(1000);
  settleWakeItems(f.store, f.threadId, ['alpha']);
  assert.deepEqual(f.retry('A', 'retry').itemIds, ['beta']);
  await f.poll(1001);
  assert.doesNotMatch(f.mails[1].body, /alpha/);
  assert.match(f.mails[1].body, /beta/);
  f.reopen();
  await f.poll(2000);
  assert.equal(f.get('retry').status, 'delivered');
  await f.poll(2001);
  assert.equal(f.get('retry').status, 'claim-overdue');
  assert.deepEqual(f.alerts().at(-1).pendingItemIds, ['beta']);
});

test('同批回执未明时一次补发多项，分别保留原到期时间和补发范围', async t => {
  const f = fixture(t);
  f.submit('A', 1000);
  f.submit('B', 2000);
  const send = f.transport.send;
  f.transport.send = async () => ({ requestId: 'req_original' });
  await f.poll(0);
  f.transport.send = send;
  assert.deepEqual(f.retry('A', 'retry').itemIds, ['A', 'B']);
  await f.poll(100);
  assert.equal(f.mails.length, 1);
  f.reopen();
  await f.poll(1100);
  assert.deepEqual(f.alerts().map(e => e.pendingItemIds), [['A']]);
  assert.deepEqual(f.retry('retry', 'again').itemIds, ['A']);
  await f.poll(1200);
  assert.equal(f.get('B').messageId, 'msg_1');
  await f.poll(2100);
  assert.deepEqual(f.alerts().at(-1).pendingItemIds, ['B']);
  assert.equal(f.get('B').status, 'claim-overdue');
});

test('一小时后仍沿原请求回读，默认到二十四小时才结束自动核对', async t => {
  const f = fixture(t);
  let sends = 0;
  f.transport.send = async () => ({ requestId: 'req_' + ++sends });
  f.transport.receipt = async (_, mail, attempt) => attempt.requestId === 'req_1' ? { messageId: 'msg_original' } : {};
  f.submit('A');
  await f.poll(0);
  await f.poll(3600000);
  assert.equal(f.get('A').messageId, 'msg_original');
  f.submit('B');
  await f.poll(3600000);
  await f.poll(3600000 + 86399999);
  assert.equal(f.get('B').status, 'uncertain');
  await f.poll(3600000 + 86400000);
  assert.equal(f.get('B').status, 'failed');
  assert.equal(sends, 2);
});

test('磁盘库重启后原批次最多再核对一次，多次重启也不再查或重发', async t => {
  const f = fixture(t);
  let sends = 0, reads = 0;
  f.transport.send = async () => ({ requestId: 'req_' + ++sends });
  f.transport.receipt = async () => { reads++; return {}; };
  f.submit('A');
  f.submit('B');
  await f.poll(0);
  f.reopen();
  await f.poll(10000);
  await f.poll(30000);
  f.reopen();
  await f.poll(80000);
  assert.equal(reads, 1);
  assert.equal(sends, 1);
  assert.equal(f.get('B').status, 'uncertain');
  assert.equal(f.get('B').requestId, 'req_1');
  await f.poll(86400000);
  assert.equal(f.get('A').status, 'failed');
});

test('终态交付通知持续不可达满一小时结清，重启保留计时，忙碌会话重新计时', async t => {
  const f = fixture(t);
  const intake = f.threadId + '-intake';
  f.store.putOperation('org/wake', { id: intake, type: 'issueTaskIntake', workflowId: intake, state: 'reserved', runId: 'original' });
  f.service.recordControllerObservation(f.threadId, {
    intakeRunId: 'original', operationKey: 'done', delivery: { state: 'ended', phase: 'cancelled' },
  }, { role: 'controller' });
  const event = f.service.view(f.threadId, { role: 'agent', session }).events.find(e => e.delivery);
  const key = 'event-' + event.eventId;
  let state = 'unavailable';
  f.transport.locate = async () => ({ state, workspaceIdentity });
  await f.poll(0);
  state = 'busy';
  await f.poll(1800000);
  state = 'unavailable';
  await f.poll(2000000);
  f.reopen();
  await f.poll(5599999);
  assert.equal(f.get(key).status, 'deferred');
  await f.poll(5600000);
  assert.equal(f.get(key).reason, 'terminal-session-unavailable');
  assert.equal(f.get(key).status, 'settled');
  assert.equal(f.mails.length, 0);
});

test('定位目标会话挂起满八秒撤回句柄，重新核验前不恢复', async t => {
  const f = fixture(t);
  f.submit('A');
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  f.transport.locate = () => { started.resolve(); return result.promise; };
  const poll = f.poll(0);
  await started.promise;
  f.time(7999);
  assert.equal(f.gateway.health().coordinatorHandle, 'term_service');
  f.time(8000);
  const health = f.gateway.health();
  result.resolve({ state: 'busy', workspaceIdentity });
  await poll;
  assert.deepEqual(health, { state: 'sender-unavailable' });
  assert.deepEqual(f.gateway.health(), { state: 'sender-unavailable' });
  await f.poll(8500);
  assert.equal(f.gateway.health().coordinatorHandle, 'term_service');
});

test('发送前核验失败时，新到待办不继承旧退避，原键重放不重置退避', async t => {
  const f = fixture(t);
  f.submit('A');
  let probes = 0;
  f.transport.senderTerminalHandle = async () => {
    if (++probes !== 2) return 'term_service';
    f.submit('B');
    return null;
  };
  await f.poll(0);
  await f.poll(3500);
  assert.equal(f.get('B').messageId, 'msg_1');
  assert.equal(f.get('A').messageId, 'msg_1');
  let busy = true;
  f.transport.locate = async () => {
    f.submit('C');
    return { state: busy ? 'busy' : 'idle', workspaceIdentity };
  };
  f.submit('C');
  await f.poll(4000);
  busy = false;
  await f.poll(7500);
  assert.equal(f.get('C').status, 'deferred');
  await f.poll(19000);
  assert.equal(f.get('C').messageId, 'msg_2');
});

test('慢投递期间读取健康状态不会让下一线程额外退避', async t => {
  const f = fixture(t);
  f.submit('A');
  const { threadId } = f.service.bind({ repository: 'org/wake', issue: 8, session: '22222222-2222-4222-8222-222222222222' });
  f.store.putCommunicationThread({ ...f.store.communicationThread(threadId), continuation: { intakeRunId: 'original', workspaceIdentity } });
  f.gateway.submit(threadId, { operationKey: 'B', intakeRunId: 'original', itemIds: ['B'] });
  let sends = 0;
  f.transport.send = async () => {
    if (++sends === 1) {
      f.time(25000);
      assert.deepEqual(f.gateway.health(), { state: 'sender-unavailable' });
    }
    return { messageId: 'msg_' + sends };
  };
  await f.poll(0);
  assert.equal(f.gateway.get(threadId, 'B').messageId, 'msg_2');
  assert.equal(f.get('A').messageId, 'msg_1');
  assert.equal(f.gateway.health().coordinatorHandle, 'term_service');
});

test('启动探测期间的新键在探测失败后也能下一轮立即发送', async t => {
  const f = fixture(t);
  f.submit('A');
  let initial = true;
  f.transport.senderTerminalHandle = async () => {
    if (!initial) return 'term_ready';
    initial = false;
    f.submit('B');
    return null;
  };
  await f.poll(0);
  await f.poll(3500);
  assert.equal(f.get('B').messageId, 'msg_1');
  assert.equal(f.mails.length, 1);
});

test('补发排队后又认领一项，实际邮件与后续告警只展示剩余项', async t => {
  const f = fixture(t);
  f.submit('A', 1000, ['alpha', 'beta']);
  await f.poll(0);
  await f.poll(1000);
  f.retry('A', 'retry');
  settleWakeItems(f.store, f.threadId, ['alpha']);
  await f.poll(1100);
  assert.doesNotMatch(f.mails[1].body, /alpha/);
  await f.poll(2100);
  assert.deepEqual(f.alerts().at(-1).pendingItemIds, ['beta']);
});

test('空闲时启动探测与首轮共用结果，满十五秒复查，发送前仍核验发件端', async t => {
  const f = fixture(t);
  let probes = 0;
  f.transport.senderTerminalHandle = async () => 'term_' + ++probes;
  await f.gateway.initializeSender();
  for (const at of [0, 3500, 7000, 10500, 14999]) await f.poll(at);
  assert.equal(probes, 1);
  assert.equal(f.gateway.health().coordinatorHandle, 'term_1');
  await f.poll(15000);
  assert.equal(probes, 2);
  f.submit('A');
  await f.poll(15001);
  assert.equal(f.get('A').status, 'delivered');
  assert.equal(f.gateway.health().coordinatorHandle, 'term_3');
  await f.poll(30000);
  assert.equal(probes, 3);
  await f.poll(30001);
  assert.equal(probes, 4);
});

test('工作区冲突保留可回读原因，只在首次发现时报告线程和操作键，修正绑定后可投递', async t => {
  const f = fixture(t);
  const operationKey = 'wrong-workspace';
  const other = 'wt2:private';
  f.gateway.submit(f.threadId, { operationKey, intakeRunId: 'original', workspaceIdentity: other, itemIds: ['item'] });
  await f.poll(0);
  const blocked = f.get(operationKey);
  assert.equal(blocked.status, 'deferred');
  assert.match(blocked.reason, /工作区/);
  assert.notEqual(blocked.reason, 'queued');
  assert.equal(f.errors.length, 1);
  const [error] = f.errors;
  assert.equal(error.code, 'wake-conflict');
  assert.ok(error.message.includes(f.threadId) && error.message.includes(operationKey));
  assert.ok(!error.message.includes(other) && !blocked.reason.includes(other));
  f.reopen();
  assert.equal(f.get(operationKey).reason, blocked.reason);
  await f.poll(3500);
  await f.poll(7000);
  assert.equal(f.errors.length, 1);
  assert.equal(f.mails.length, 0);
  const thread = f.store.communicationThread(f.threadId);
  f.store.putCommunicationThread({ ...thread, continuation: { ...thread.continuation, workspaceIdentity: other } });
  f.transport.locate = async () => ({ state: 'idle', workspaceIdentity: other });
  await f.poll(10500);
  assert.equal(f.get(operationKey).messageId, 'msg_1');
  assert.equal(f.get(operationKey).reason, null);
});
