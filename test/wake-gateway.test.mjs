import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';

function setup(t) {
  let dir;
  let store;
  return async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'xieshu-wake-slim-'));
    const file = path.join(dir, 'registry.sqlite');
    store = openProjectStore(file);
    t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
    const repository = 'example/slim';
    const intakeRunId = 'run-1';
    const workspaceIdentity = 'wt2:local:slim';
    const session = '11111111-1111-4111-8111-111111111111';
    store.put({ profile: { repository }, state: 'active' });
    const { threadId } = await communicationService(store).bind({ repository, issue: 7, session });
    store.putCommunicationThread({ ...store.communicationThread(threadId), continuation: { intakeRunId, workspaceIdentity } });
    return { store, file, repository, intakeRunId, workspaceIdentity, threadId };
  };
}

test('slim wake gateway probes sender, delivers when idle, reconciles lost receipt, and expires to failed for manual renudge', async t => {
  const { store, file, intakeRunId, workspaceIdentity, threadId } = await setup(t)();
  let clock = Date.parse('2026-12-16T00:00:00Z');
  let senderUp = false;
  let sessionState = 'busy';
  let sendCount = 0;
  let failSend = false;
  let receiptFound = null;

  const transport = {
    senderTerminalHandle: async () => (senderUp ? 'term-sender-1' : null),
    locate: async () => ({ state: sessionState, workspaceIdentity, transcript: [] }),
    send: async () => {
      sendCount++;
      if (failSend) throw Object.assign(new Error('network drop'), { receipt: { requestId: 'req-lost-1' } });
      return { messageId: 'msg-' + sendCount };
    },
    receipt: async () => receiptFound,
  };

  const gw = wakeGateway(store, file, {
    transport,
    now: () => clock,
    uncertainMaxAgeMs: 60_000,
    onError: () => {},
  });

  // 1. Sender unavailable -> stays deferred with backoff
  gw.submit(threadId, { intakeRunId, operationKey: 'w1', itemIds: ['child:1'] });
  await gw.poll();
  assert.equal(gw.health().state, 'sender-unavailable');
  assert.equal(gw.get(threadId, 'w1').status, 'deferred');
  assert.equal(sendCount, 0);

  // 2. Sender recovers, session busy -> session-busy, no send
  senderUp = true;
  clock += 20_000;
  await gw.poll();
  assert.equal(gw.health().state, 'session-busy');
  assert.equal(gw.health().coordinatorHandle, 'term-sender-1');
  assert.equal(sendCount, 0);

  // 3. Session becomes idle, send throws ambiguous error -> uncertain, never double-sent
  sessionState = 'idle';
  failSend = true;
  clock += 40_000;
  await gw.poll();
  assert.equal(sendCount, 1);
  assert.equal(gw.get(threadId, 'w1').status, 'uncertain');
  assert.equal(gw.get(threadId, 'w1').requestId, 'req-lost-1');

  // 4. Uncertain exceeds max age without receipt -> fails explicitly, renudge retries cleanly
  clock += 70_000;
  await gw.poll();
  assert.equal(gw.get(threadId, 'w1').status, 'failed');
  assert.equal(sendCount, 1);

  failSend = false;
  const retried = gw.renudge(threadId, { operationKey: 'w1-retry', wakeKey: 'w1' });
  assert.equal(retried.status, 'deferred');
  await gw.poll();
  assert.equal(sendCount, 2);
  assert.equal(gw.get(threadId, 'w1').status, 'delivered');
  assert.equal(gw.get(threadId, 'w1').messageId, 'msg-2');
});
