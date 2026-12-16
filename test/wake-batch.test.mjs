import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';

const repository = 'org/wake';
const session = '11111111-1111-4111-8111-111111111111';
const intakeRunId = 'original';
const workspaceIdentity = 'wt2:original';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-batch-'));
  const file = path.join(dir, 'registry.sqlite');
  const errors = [], mails = [];
  const transport = {
    async senderTerminalHandle() { return 'term_service'; },
    async locate() { return { state: 'idle', workspaceIdentity }; },
    async send(_, mail) { mails.push(mail); return { messageId: 'msg_' + mails.length }; },
  };
  let store, service, gateway, clock = 0;
  function reopen() {
    store?.close();
    store = openProjectStore(file);
    service = communicationService(store);
    gateway = wakeGateway(store, file, {
      transport, now: () => clock, recordWakeOverdue: service.recordWakeOverdue,
      onError: error => errors.push(error),
    });
  }
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  reopen();
  store.put({ profile: { repository }, state: 'active' });
  const { threadId } = service.bind({ repository, issue: 7, session });
  store.putCommunicationThread({ ...store.communicationThread(threadId), continuation: { intakeRunId, workspaceIdentity } });
  return {
    threadId, transport, mails, errors, reopen,
    get service() { return service; },
    get store() { return store; },
    submit(key, claimTimeoutMs) {
      return gateway.submit(threadId, { operationKey: key, intakeRunId, itemIds: [key], claimTimeoutMs });
    },
    retry(wakeKey, operationKey) { return gateway.renudge(threadId, { wakeKey, operationKey }); },
    poll(at) { clock = at; return gateway.poll(); },
    get(key) { return gateway.get(threadId, key); },
    alerts() { return service.view(threadId, { role: 'agent', session }).events.filter(event => event.alert); },
  };
}

test('同一封邮件按认领时限分别告警，重启后继续投递新待办', async t => {
  const f = fixture(t);
  f.submit('slow', 2000);
  f.submit('fast', 1000);
  f.submit('also-fast', 1000);
  await f.poll(0);
  assert.equal(f.mails.length, 1);
  await f.poll(1000);
  assert.deepEqual(f.alerts().map(event => event.pendingItemIds), [['fast', 'also-fast']]);
  f.reopen();
  f.submit('next', 5000);
  await f.poll(2000);
  await f.poll(3000);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.alerts().map(event => event.pendingItemIds), [['fast', 'also-fast'], ['slow']]);
  assert.equal(f.get('next').messageId, 'msg_2');
});

for (const retryAt of [1000, 2000]) {
  test(`补发只替代所选告警的待办，另一组保留原回执，补发时刻 ${retryAt}ms`, async t => {
    const f = fixture(t);
    f.submit('A', 1000);
    f.submit('B', 2000);
    await f.poll(0);
    await f.poll(retryAt);
    const key = f.alerts().find(event => event.alert.itemIds.includes('A')).alert.wakeKey;
    assert.deepEqual(f.retry(key, 'retry-A').itemIds, ['A']);
    await f.poll(retryAt + 1);
    assert.equal(f.get('A').messageId, 'msg_2');
    assert.equal(f.get('B').messageId, 'msg_1');
    assert.equal(f.get('B').status, retryAt === 1000 ? 'delivered' : 'claim-overdue');
    f.reopen();
    await f.poll(2100);
    assert.equal(f.retry(key, 'retry-A').messageId, 'msg_2');
    assert.throws(() => f.retry(key, 'retry-again'), { code: 'wake-conflict' });
    const [a, b] = f.alerts();
    assert.equal(a.wakeStatus, 'superseded');
    assert.deepEqual(b.pendingItemIds, ['B']);
    assert.deepEqual(f.retry(b.alert.wakeKey, 'retry-B').itemIds, ['B']);
    await f.poll(2200);
    assert.equal(f.get('B').messageId, 'msg_3');
    assert.equal(f.get('A').messageId, 'msg_2');
    assert.deepEqual(f.errors, []);
  });
}

test('会话定位期间已答复的消息不会被迟到的忙碌结果重新激活', async t => {
  const f = fixture(t);
  const message = f.service.message(f.threadId, { operationKey: 'ask', text: '请确认' }, { role: 'user', entry: 'workbench' });
  const key = 'event-' + message.eventId;
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const locate = f.transport.locate;
  f.transport.locate = () => { started.resolve(); return result.promise; };
  const poll = f.poll(0);
  await started.promise;
  f.service.message(f.threadId, { operationKey: 'answer', text: '已确认', replyTo: message.sequence }, { role: 'agent', session });
  assert.equal(f.get(key).status, 'settled');
  result.resolve({ state: 'busy', workspaceIdentity });
  await poll;
  f.transport.locate = locate;
  await f.poll(15000);
  assert.equal(f.mails.length, 0);
  assert.equal(f.get(key).status, 'settled');
  assert.deepEqual(f.errors, []);
});

test('手动补发已接管原操作键时，迟到的核对回执不能替换补发回执', async t => {
  const f = fixture(t);
  const send = f.transport.send;
  f.transport.send = async () => ({ requestId: 'req_original' });
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  f.transport.receipt = () => { started.resolve(); return result.promise; };
  f.submit('A', 1000);
  await f.poll(0);
  assert.equal(f.get('A').status, 'uncertain');
  const poll = f.poll(15000);
  await started.promise;
  assert.equal(f.retry('A', 'retry-A').status, 'deferred');
  result.resolve({ messageId: 'msg_old' });
  await poll;
  assert.equal(f.get('A').status, 'deferred');
  f.transport.send = send;
  await f.poll(16000);
  f.reopen();
  assert.equal(f.get('A').messageId, 'msg_1');
  assert.equal(f.retry('A', 'retry-A').messageId, 'msg_1');
  assert.equal(f.mails.length, 1);
  assert.deepEqual(f.errors, []);
});

test('升级后旧版批次键已被较早到期的待办占用，后续告警仍能独立补发', async t => {
  const f = fixture(t);
  f.submit('slow', 2000);
  f.submit('fast', 1000);
  await f.poll(0);
  // Old releases used the first submitted key even when only the second row expired.
  const fast = f.store.wakeOutbox(f.threadId, 'fast');
  f.service.recordWakeOverdue(f.threadId, { operationKey: 'slow', deliveredAt: fast.deliveredAt, itemIds: ['fast'] });
  f.store.putWakeOutbox({ ...fast, status: 'claim-overdue' });
  f.reopen();
  f.submit('next', 10000);
  await f.poll(2000);
  assert.deepEqual(f.errors, []);
  assert.equal(f.get('next').messageId, 'msg_2');
  const [old, current] = f.alerts();
  assert.deepEqual(old.pendingItemIds, ['fast']);
  assert.deepEqual(current.pendingItemIds, ['slow']);
  assert.deepEqual(f.retry(old.alert.wakeKey, 'retry-fast').itemIds, ['fast']);
  f.reopen();
  assert.deepEqual(f.alerts().map(event => event.wakeStatus), ['superseded', 'claim-overdue']);
  assert.equal(f.get('slow').messageId, 'msg_1');
  assert.deepEqual(f.retry(current.alert.wakeKey, 'retry-slow').itemIds, ['slow']);
});

test('未到期的待办键不能借同封邮件的其他告警申请补发', async t => {
  const f = fixture(t);
  f.submit('A', 1000);
  f.submit('B', 2000);
  await f.poll(0);
  await f.poll(1000);
  assert.throws(() => f.retry('B', 'retry-B'), { code: 'wake-conflict' });
  assert.equal(f.get('B').messageId, 'msg_1');
  assert.deepEqual(f.retry('A', 'retry-A').itemIds, ['A']);
});

test('核对回执时只跳过已答复项，同批未处理项仍记录送达', async t => {
  const f = fixture(t);
  const message = f.service.message(f.threadId, { operationKey: 'ask', text: '请确认' }, { role: 'user', entry: 'workbench' });
  const key = 'event-' + message.eventId;
  f.submit('B', 1000);
  f.transport.send = async () => ({ requestId: 'req_original' });
  await f.poll(0);
  assert.equal(f.get(key).status, 'uncertain');
  assert.equal(f.get('B').status, 'uncertain');
  f.transport.receipt = async () => {
    f.service.message(f.threadId, { operationKey: 'answer', text: '已确认', replyTo: message.sequence }, { role: 'agent', session });
    return { messageId: 'msg_original' };
  };
  await f.poll(15000);
  assert.equal(f.get(key).status, 'settled');
  assert.equal(f.get('B').messageId, 'msg_original');
  assert.equal(f.get('B').status, 'delivered');
  assert.deepEqual(f.errors, []);
});
