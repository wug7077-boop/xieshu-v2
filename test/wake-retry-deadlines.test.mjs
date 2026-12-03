import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {grantAccess} from '../src/control/communication-access.mjs';
import {communicationCommand} from '../src/control/communication-cli.mjs';
import {listenCommunication} from '../src/control/communication-http.mjs';
import {communicationService} from '../src/control/communication.mjs';
import {openProjectStore} from '../src/control/project-store.mjs';
import {wakeGateway} from '../src/control/wake-gateway.mjs';

async function verifyRetry(t, {legacy = false} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-wake-retry-'));
  const file = path.join(dir, 'registry.sqlite');
  let store = openProjectStore(file);
  t.after(async () => { store.close(); await rm(dir, {recursive: true, force: true}); });

  const repository = 'example/retry';
  const intakeRunId = 'original-run';
  const workspaceIdentity = 'wt2:local:retry';
  store.put({profile: {repository}, state: 'active'});
  const {threadId} = await communicationService(store).bind({repository, issue: 12,
    session: '11111111-1111-4111-8111-111111111111'});
  store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId, workspaceIdentity}});

  let clock = Date.now();
  const mails = [];
  const transport = {
    senderAvailable: async () => true,
    locate: async () => ({state: 'idle', workspaceIdentity}),
    async send(_session, mail) { mails.push(mail); return {messageId: 'mail-' + mails.length}; },
  };
  const start = () => wakeGateway(store, file, {now: () => clock, transport,
    recordWakeOverdue: communicationService(store).recordWakeOverdue, onError(error) { throw error; }});
  let gateway = start();
  const alerts = () => communicationService(store).view(threadId).events.filter(event => event.type === 'claim-overdue');
  const status = key => gateway.get(threadId, key).status;

  gateway.submit(threadId, {intakeRunId, operationKey: 'short', itemIds: ['child:a'], claimTimeoutMs: 1000});
  gateway.submit(threadId, {intakeRunId, operationKey: 'long', itemIds: ['child:b'], claimTimeoutMs: 300_000});
  await gateway.poll();
  assert.equal(mails.length, 1);
  if (legacy) {
    // The earlier gateway stored a single delivered retry with the short
    // deadline even when the original sources had different deadlines.
    const [short, long] = store.pendingWakeOutbox(threadId);
    for (const source of [short, long]) store.putWakeOutbox({...source, status: 'superseded', reason: 'old-retry'});
    store.putWakeOutbox({...short, kind: 're-nudge', originalKey: 'short', operationKey: 'old-retry',
      batchKey: 'old-retry', itemIds: ['child:a', 'child:b'], sources: ['short', 'long']});
  }
  store.close();
  clock += 301_000;
  store = openProjectStore(file);
  gateway = start();
  await gateway.poll();
  assert.deepEqual(alerts().map(e => e.pendingItemIds), [['child:a', 'child:b']]);

  const server = await listenCommunication(communicationService(store), {wakeGateway: gateway, port: 0});
  t.after(() => server.close());
  const env = {XIESHU_COMMUNICATION_HOME: dir};
  env.XIESHU_OPERATOR_CREDENTIAL = grantAccess(store, {role: 'operator', api: server.url, env, repository}).file;
  const wakeKey = alerts()[0].alert.wakeKey;
  const retry = operationKey => communicationCommand(['re-nudge', repository, '--issue', '12',
    '--wake-key', wakeKey, '--operation-key', operationKey], {env});
  const queued = await retry('manual-retry');
  assert.deepEqual(queued.itemIds, ['child:a', 'child:b']);
  assert.deepEqual(await retry('manual-retry'), queued);
  await assert.rejects(retry('second-key'), /仅可补发/);
  await gateway.poll();
  assert.equal(mails.length, 2);
  assert.match(mails[1].body, /child:a/);
  assert.match(mails[1].body, /child:b/);
  assert.equal(new Set(store.pendingWakeOutbox(threadId).map(row => row.batchKey)).size, 1);

  clock += 1000;
  await gateway.poll();
  assert.equal(status('short'), 'claim-overdue');
  assert.equal(status('long'), 'delivered');
  assert.deepEqual(alerts().at(-1).pendingItemIds, ['child:a']);
  clock += 298_999;
  await gateway.poll();
  assert.equal(status('long'), 'delivered');
  clock += 1;
  await gateway.poll();
  assert.equal(status('long'), 'claim-overdue');
  assert.deepEqual(alerts().map(e => e.alert.itemIds), [['child:a', 'child:b'], ['child:a'], ['child:b']]);
  gateway = start();
  gateway.renudge(threadId, {operationKey: 'manual-retry', wakeKey});
  await gateway.poll();
  assert.equal(mails.length, 2);
}

test('a joint overdue alert retries once and preserves each member deadline after service downtime', verifyRetry);
test('retrying a persisted pre-upgrade mixed-deadline retry restores the original source deadlines',
  t => verifyRetry(t, {legacy: true}));
