import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { channelBindings } from '../src/adapters/channels/config.mjs';
import { createCommunicationClient } from '../src/adapters/channels/client.mjs';
import { createImConnectorServer } from '../src/adapters/channels/connector.mjs';
import { createInboundHandler } from '../src/adapters/channels/inbound.mjs';
import { createChangeConsumer, createOutboxDispatcher } from '../src/adapters/channels/outbox.mjs';
import { sha256 } from '../src/adapters/channels/protocol.mjs';
import { inboxOperationKey, openChannelStore } from '../src/adapters/channels/store.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { createCommunicationServer } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationError } from '../src/domain/communication.mjs';

const repo = 'acme/demo';
const otherRepo = 'acme/other';
const token = 'b'.repeat(64);
const channel = 'chat';
const tenant = 'alpha';
const secret = 'test-only-signing-alpha';
const otherSecret = 'test-only-signing-beta';
const externalTargetId = 'room';
const externalUserId = 'writer';

function config(threadId, sibling = 'sibling') {
  return {channels: [{
    source: channel, tenant, hmacSecret: secret,
    targets: {
      [externalTargetId]: {repository: repo, threadId, allowedActions: ['read', 'comment']},
      readonly: {repository: repo, threadId, allowedActions: ['read']},
    },
    principals: {
      [externalUserId]: {principalId: 'person-one', role: 'comment'},
      reader: {principalId: 'person-two', role: 'readonly'},
      restricted: {principalId: 'person-three', role: 'comment', allowedTargets: ['readonly']},
    },
  }, {
    source: channel, tenant: 'beta', hmacSecret: otherSecret, maxSkewSeconds: 20,
    targets: {sibling: {repository: repo, threadId: sibling, allowedActions: ['read', 'comment']}},
    principals: {[externalUserId]: {principalId: 'person-four', role: 'comment'}},
  }]};
}

function notificationConfig(threadId, sibling) {
  const settings = config(threadId, sibling);
  delete settings.channels[0].targets.readonly;
  delete settings.channels[0].principals.restricted;
  return settings;
}

async function directory(t) {
  const result = await mkdtemp(path.join(tmpdir(), 'im-connector-'));
  t.after(() => rm(result, {recursive: true, force: true}));
  return result;
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function close(server) {
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

async function until(predicate, description) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  assert.fail('Timed out waiting for ' + description);
}

function webhook(url, fields = {}, {timestamp = Math.floor(Date.now() / 1000), nonce = 'nonce-1',
  key = secret, headers = {}, rawBody} = {}) {
  const body = rawBody ?? JSON.stringify({
    tenant, externalTargetId, externalUserId, externalMessageId: 'message-1', action: 'comment', text: 'plain comment', ...fields,
  });
  const signature = createHmac('sha256', key).update(timestamp + '.' + nonce + '.').update(body).digest('hex');
  return fetch(url + '/webhook/' + channel, {method: 'POST', body, headers: {'content-type': 'application/json',
    'x-xieshu-timestamp': String(timestamp), 'x-xieshu-nonce': nonce, 'x-xieshu-signature': 'sha256=' + signature, ...headers}});
}

async function boundaryAssertions(url) {
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    [{}, {key: 'wrong secret'}, 401, 'invalid-signature'],
    [{}, {headers: {'x-xieshu-signature': 'sha256=abc'}}, 401, 'invalid-signature'],
    [{}, {nonce: ''}, 401, 'invalid-signature'],
    [{}, {timestamp: now - 301}, 401, 'timestamp-out-of-window'],
    [{}, {timestamp: now + 360}, 401, 'timestamp-out-of-window'],
    [{tenant: 'beta', externalTargetId: 'sibling'}, {key: otherSecret, timestamp: now - 21}, 401, 'timestamp-out-of-window'],
    [{tenant: 'beta', externalTargetId: 'sibling'}, {}, 401, 'invalid-signature'],
    [{tenant: 'unbound'}, {}, 403, 'tenant-scope-denied'],
    [{tenant: 'beta'}, {key: otherSecret}, 403, 'tenant-scope-denied'],
    [{externalTargetId: 'sibling'}, {}, 403, 'tenant-scope-denied'],
    [{externalUserId: 'unknown'}, {}, 403, 'tenant-scope-denied'],
    [{externalUserId: 'restricted'}, {}, 403, 'tenant-scope-denied'],
    [{threadId: 'arbitrary', repository: otherRepo}, {}, 403, 'tenant-scope-denied'],
    [{externalUserId: 'reader'}, {}, 403, 'action-forbidden'],
    [{externalTargetId: 'readonly'}, {}, 403, 'action-forbidden'],
    ...['approve', 'merge', 'answer', 'investigation-approval', 'pause', 'flow-plugin', 'continuation', 'delegate']
      .map(action => [{action}, {}, 403, 'action-forbidden']),
  ];
  for (const [fields, options, status, code] of cases) {
    const response = await webhook(url, fields, options);
    assert.equal(response.status, status, JSON.stringify(fields));
    assert.equal((await response.json()).code, code);
  }
}

test('webhooks verify the raw bytes and keep forbidden actions outside the communication client', async t => {
  const threadId = 'first-thread';
  const calls = [];
  const client = {
    listThreads(query) { calls.push(query); return {threads: [{repository: repo, threadId}]}; },
    credential: {fingerprint: sha256(token), principal: 'a'.repeat(24)},
    threadEvents(id) { calls.push(id); return {threadId: id, events: []}; },
    async postComment(threadId, command) {
      calls.push({threadId, ...command});
      await delay(20);
      return {eventId: 'original', threadId, operationKey: command.operationKey, type: 'message.recorded',
        actor: {role: 'source', principal: this.credential.principal},
        message: {text: command.text, replyTo: command.replyTo, references: []}};
    },
    streamChanges: async () => {},
  };
  const store = openChannelStore(':memory:');
  const connector = createImConnectorServer({config: config(threadId), store, client, maxBodyBytes: 1024});
  t.after(async () => { await connector.stop(); store.close(); });
  const {url} = await connector.start({port: 0});
  await boundaryAssertions(url);
  const invalid = [
    [await webhook(url, {}, {rawBody: '{'}), 400],
    [await webhook(url, {text: 'x'.repeat(1024)}), 413],
    [await webhook(url, {}, {headers: {'content-type': 'text/plain'}}), 415],
  ];
  for (const [response, status] of invalid) {
    assert.equal(response.status, status);
    await response.json();
  }
  assert.deepEqual(calls, []);

  const rawBody = JSON.stringify({tenant, externalTargetId, externalUserId, externalMessageId: 'message-1',
    action: 'comment', text: '留言🙂', replyTo: 1}, null, 2);
  const responses = await Promise.all([
    webhook(url, {}, {rawBody}), webhook(url, {}, {rawBody, nonce: 'redelivery'}),
  ]);
  const sent = {threadId, operationKey: inboxOperationKey(channel, tenant, 'message-1', sha256(token)), text: '留言🙂', replyTo: 1};
  for (const response of responses) {
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.eventId, 'original');
    assert.equal(receipt.operationKey, sent.operationKey);
    assert.deepEqual(receipt.message, {text: sent.text, replyTo: 1, references: []});
  }
  assert.deepEqual(calls, [{repository: repo}, sent]);
  const mismatch = await webhook(url, {}, {rawBody: rawBody.replace('留言', '另一个留言')});
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).code, 'inbox-payload-conflict');
  const read = await webhook(url, {action: 'read', externalUserId: 'reader', externalTargetId: 'readonly'});
  assert.deepEqual(await read.json(), {threadId, events: []});
  assert.deepEqual(calls.slice(2), [{repository: repo}, threadId]);
});

test('communication client connects directly, bounds requests, rejects redirects and parses split SSE frames', async t => {
  const received = [];
  const change = {changeSeq: 9, data: '留言🙂'};
  const snapshot = {watermark: 10, snapshot: {threads: [], events: []}};
  const server = createServer(async (req, res) => {
    received.push({path: req.url, method: req.method, authorization: req.headers.authorization,
      lastEventId: req.headers['last-event-id']});
    if (req.url === '/v1/events') {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.write(': heartbeat\r');
      const encoded = Buffer.from('\n\r\nid: 9\r\nevent: change\r\ndata: {"changeSeq":9,\r\ndata: "data":"留言🙂"}\r\n\r\n');
      const split = encoded.indexOf(Buffer.from('🙂')) + 2;
      res.write(encoded.subarray(0, split));
      await delay(10);
      res.write(encoded.subarray(split));
      res.end('id: 10\revent: snapshot\rdata: ' + JSON.stringify(snapshot) + '\r\r');
    } else if (req.url === '/v1/service') {
      res.writeHead(302, {location: '/forbidden'});
      res.end();
    } else if (req.url.endsWith('/timeout')) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.write('{');
    } else {
      res.end('{}');
    }
  });
  const api = await listen(server);
  t.after(() => close(server));
  for (const invalid of ['http://localhost:4330', 'https://127.0.0.1:4330', 'http://127.1:4330', 'http://127.0.0.1:4330/v1',
    'http://127.0.0.1:4330@evil.test', 'http://192.0.2.1:4330', 'http://[::ffff:127.0.0.1]:4330']) {
    assert.throws(() => createCommunicationClient({api: invalid, token}), /loopback/);
  }
  assert.throws(() => createCommunicationClient({api, token: 'bad'}), /source token/);
  assert.doesNotThrow(() => createCommunicationClient({api: 'http://[::1]:4330', token}));
  const client = createCommunicationClient({api, token});
  assert.deepEqual(Object.keys(client).sort(), ['credential', 'listThreads', 'postComment', 'service', 'streamChanges', 'threadEvents', 'viewThread']);
  assert.throws(() => client.viewThread('..'), /thread ID/);
  await assert.rejects(client.service(), {code: 'communication-redirect'});
  await client.listThreads({repository: repo}, {body: {attempt: 'write'}});
  const frames = [];
  await client.streamChanges({lastEventId: 8, onEvent: event => frames.push(event), onSnapshot: frame => frames.push(frame)});
  assert.deepEqual(frames, [change, snapshot]);
  const deadline = createCommunicationClient({api, token, timeoutMs: 60});
  await assert.rejects(deadline.viewThread('timeout'), {name: 'TimeoutError'});

  let proxyCalls = 0;
  const proxy = createServer((_req, res) => { proxyCalls++; res.writeHead(502).end(); });
  proxy.on('connect', (_req, socket) => { proxyCalls++; socket.end('HTTP/1.1 502 Proxy\r\n\r\n'); });
  const proxyUrl = await listen(proxy);
  t.after(() => close(proxy));
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {createCommunicationClient} from './src/adapters/channels/client.mjs';
    const client = createCommunicationClient({api: process.argv[1], token: process.argv[2]});
    await client.viewThread('direct');
  `, api, token], {env: {...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl, NO_PROXY: '', no_proxy: ''}, stdio: 'ignore'});
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.equal(proxyCalls, 0);
  assert.deepEqual(received.map(request => request.path),
    ['/v1/service', '/v1/threads?repository=acme%2Fdemo', '/v1/events', '/v1/threads/timeout', '/v1/threads/direct']);
  assert.ok(received.every(request => request.authorization === 'Bearer ' + token && request.method === 'GET'));
  assert.equal(received.find(request => request.path === '/v1/events').lastEventId, '8');
});

test('SSE does not count local snapshot and event handling against receive idle time', async t => {
  const store = openChannelStore(':memory:');
  t.after(() => store.close());
  const threadId = 'first-thread';
  const consumer = createChangeConsumer(store, {source: channel, tenant, targets: new Map([
    [externalTargetId, {repository: repo, threadId}],
  ])});
  const events = Array.from({length: 401}, (_, index) => ({
    threadId, eventId: 'snapshot-' + index, type: 'message.recorded', sequence: index + 1,
  }));
  const frame = (type, id, data) => 'id: ' + id + '\nevent: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
  let feed;
  const server = createServer((_req, res) => {
    feed = res;
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(frame('snapshot', 500, {watermark: 500, snapshot: {threads: [{repository: repo, threadId}], events}}));
  });
  const api = await listen(server);
  t.after(() => close(server));
  const idleMs = 300;
  const client = createCommunicationClient({api, token, streamIdleMs: idleMs});
  let receivedChange = false;
  await client.streamChanges({
    async onSnapshot(snapshot, {signal}) {
      await delay(idleMs + 100, undefined, {signal});
      await consumer.onSnapshot(snapshot, {signal});
      assert.equal(store.cursor(channel, tenant).snapshotWatermark, 500);
      feed.write(frame('change', 501, {changeSeq: 501}));
    },
    async onEvent(event, {signal}) {
      await delay(idleMs + 100, undefined, {signal});
      assert.equal(event.changeSeq, 501);
      receivedChange = true;
      feed.end();
    },
  });
  assert.equal(receivedChange, true);
  assert.equal(store.claimPending(Date.now(), Date.now() + 1000)?.change_seq, 500);
});

function item(eventKey, changeSeq, overrides = {}) {
  return {target: externalTargetId, eventKey, renderVersion: 'v1', changeSeq, repository: repo,
    threadId: 'first-thread', payload: {type: 'message.recorded', eventId: eventKey}, ...overrides};
}

function allRows(sql, table) {
  return sql.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
}

test('cursor and intents commit together, including replay, conflict and snapshot watermark', async t => {
  const filename = path.join(await directory(t), 'channel-connector.sqlite');
  const store = openChannelStore(filename);
  const inspector = new DatabaseSync(filename);
  t.after(() => { inspector.close(); store.close(); });
  assert.equal(inspector.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  inspector.exec(`
    CREATE TRIGGER require_foreign_keys BEFORE INSERT ON channel_outbox
    WHEN (SELECT foreign_keys FROM pragma_foreign_keys)=0 BEGIN SELECT RAISE(ABORT, 'foreign_keys required'); END;
  `);
  const record = (lastChangeSeq, outboxItems, snapshotWatermark) =>
    store.recordConsumedEvents(channel, tenant, {lastChangeSeq, snapshotWatermark, outboxItems});
  record(10, [item('one', 10)]);
  await assert.rejects(record(12, [item('two', 11), item('one', 12, {payload: {changed: true}})], 12),
    {status: 409, code: 'outbox-payload-conflict'});
  assert.deepEqual({...store.cursor(channel, tenant)}, {lastChangeSeq: 10, snapshotWatermark: 0});
  assert.deepEqual(allRows(inspector, 'channel_outbox').map(row => row.event_key), ['one']);
  await record(12, [item('one', 12), item('two', 12), item('one', 12, {renderVersion: 'v2'})], 12);
  record(10, [item('one', 10)]);
  assert.deepEqual({...store.cursor(channel, tenant)}, {lastChangeSeq: 12, snapshotWatermark: 12});
  const rows = allRows(inspector, 'channel_outbox');
  assert.deepEqual(rows.map(row => row.change_seq), [10, 12, 12]);
  assert.equal(new Set(rows.map(row => row.operation_key)).size, 3);
});

test('read nonce expiry retains the inclusive signed window and prunes old entries', t => {
  const store = openChannelStore(':memory:');
  t.after(() => store.close());
  assert.equal(store.consumeReadNonce('chat', 'alpha', 'nonce', 100, 99), true);
  assert.equal(store.consumeReadNonce('chat', 'alpha', 'nonce', 120, 100), false);
  assert.equal(store.consumeReadNonce('chat', 'beta', 'nonce', 120, 100), true);
  assert.equal(store.consumeReadNonce('other', 'alpha', 'nonce', 120, 100), true);
  assert.equal(store.consumeReadNonce('chat', 'alpha', 'nonce', 120, 101), true);
});

test('a multi-batch snapshot stays hidden across interruption and publishes with its watermark', async t => {
  const filename = path.join(await directory(t), 'channel-connector.sqlite');
  let store = openChannelStore(filename);
  const sql = new DatabaseSync(filename);
  t.after(() => { sql.close(); store.close(); });
  const intents = Array.from({length: 401}, (_, index) => item('snapshot-' + index, 50));
  const record = outboxItems => store.recordConsumedEvents(channel, tenant, {
    lastChangeSeq: 50, snapshotWatermark: 50, outboxItems,
  });
  sql.exec(`CREATE TRIGGER interrupt_publication BEFORE INSERT ON channel_snapshot_publications
    BEGIN SELECT RAISE(ABORT, 'simulated crash before publication'); END;`);
  await assert.rejects(record(intents), /simulated crash before publication/);
  assert.equal(allRows(sql, 'channel_outbox').length, 401);
  assert.deepEqual({...store.cursor(channel, tenant)}, {lastChangeSeq: 0, snapshotWatermark: 0});
  assert.equal(store.claimPending(Date.now(), Date.now() + 1000), undefined);
  store.close();
  store = openChannelStore(filename);
  sql.exec('DROP TRIGGER interrupt_publication');
  await record(intents.slice(1));
  assert.deepEqual({...store.cursor(channel, tenant)}, {lastChangeSeq: 50, snapshotWatermark: 50});
  const visible = sql.prepare(`SELECT event_key FROM channel_outbox
    JOIN channel_snapshot_publications ON snapshot_id=id ORDER BY event_key`).all();
  assert.deepEqual(visible.map(row => row.event_key), intents.slice(1).map(intent => intent.eventKey).sort());
  assert.ok(store.claimPending(Date.now(), Date.now() + 1000));
});

test('snapshot rendering and staging yield before publishing the watermark', async t => {
  const filename = path.join(await directory(t), 'channel-connector.sqlite');
  const store = openChannelStore(filename);
  const sql = new DatabaseSync(filename);
  t.after(() => { sql.close(); store.close(); });
  const threadId = 'first-thread';
  const consumer = createChangeConsumer(store, {source: channel, tenant, targets: new Map([
    [externalTargetId, {repository: repo, threadId}],
  ])});
  const count = () => sql.prepare('SELECT count(*) AS count FROM channel_outbox').get().count;
  const snapshot = {threads: [{threadId, repository: repo}],
    events: Array.from({length: 401}, (_, index) => ({threadId, eventId: 'event-' + index,
      type: 'message.recorded', sequence: index + 1}))};
  const duringStaging = immediate().then(() => ({
    count: count(), cursor: store.cursor(channel, tenant).lastChangeSeq,
    next: store.claimPending(Date.now(), Date.now() + 1000),
  }));
  const [observed] = await Promise.all([duringStaging, consumer.onSnapshot({watermark: 500, snapshot})]);
  assert.deepEqual(observed, {count: 200, cursor: 0, next: undefined});
  assert.equal(count(), 401);
  assert.equal(store.cursor(channel, tenant).snapshotWatermark, 500);

  const superseded = consumer.onSnapshot({watermark: 501, snapshot});
  const rejected = assert.rejects(superseded, {status: 409, code: 'snapshot-superseded'});
  await consumer.onSnapshot({watermark: 502, snapshot});
  await rejected;
  assert.equal(store.cursor(channel, tenant).snapshotWatermark, 502);
});

test('outbox handles timeout, rejection, restart and bounded reconciliation without resending', async t => {
  const filename = path.join(await directory(t), 'channel-connector.sqlite');
  let store = openChannelStore(filename);
  const sql = new DatabaseSync(filename);
  t.after(() => { store.close(); sql.close(); });
  const entries = ['lost', 'missing', 'late-404', 'rejected', 'attempts', 'interrupted', 'no-key'];
  store.recordConsumedEvents(channel, tenant, {lastChangeSeq: 1, outboxItems: entries.map(key => item(key, 1))});
  const entriesByKey = new Map(allRows(sql, 'channel_outbox').map(row => [row.operation_key, row.event_key]));
  const interrupted = [...entriesByKey].find(([, key]) => key === 'interrupted')[0];
  sql.prepare("UPDATE channel_outbox SET status='dispatching',lease_until=? WHERE operation_key=?")
    .run(Date.now() - 1, interrupted);
  store.close();
  store = openChannelStore(filename);

  const sent = [];
  const checked = [];
  const receipts = new Map([[interrupted, 'before-restart']]);
  const provider = {
    async send(key, payload, {signal}) {
      sent.push(key);
      // Prove that a second write connection can take the connector's write lock during provider I/O.
      sql.exec('BEGIN IMMEDIATE; COMMIT');
      if (payload.eventId === 'rejected') return {status: 'rejected', error: {code: 'invalid-target'}};
      if (payload.eventId === 'no-key') return {status: 'delivered'};
      if (payload.eventId === 'lost') {
        receipts.set(key, 'original-provider-key');
        await delay(5000, undefined, {signal});
      }
      throw new Error('provider reply lost');
    },
    async reconcile(key) {
      checked.push(key);
      sql.exec('BEGIN IMMEDIATE; COMMIT');
      if (receipts.has(key)) return {status: 'delivered', providerMessageKey: receipts.get(key)};
      if (entriesByKey.get(key) === 'late-404' && checked.filter(attempt => attempt === key).length === 2) {
        return {status: 'delivered', providerMessageKey: 'late-original-key'};
      }
      if (entriesByKey.get(key) === 'attempts') throw new Error('lookup temporarily unavailable');
      return {status: entriesByKey.get(key) === 'no-key' ? 'unreconcilable' : 'not-found'};
    },
  };
  const dispatcher = createOutboxDispatcher({store, provider, isBound: () => true, providerTimeoutMs: 30,
    retryDelayMs: 250, maxReconcileAttempts: 2});
  const rows = () => Object.fromEntries(allRows(sql, 'channel_outbox').map(row => [row.event_key, row]));
  await Promise.all([dispatcher.flush(), dispatcher.flush()]);
  assert.equal(rows().lost.status, 'uncertain');
  assert.equal(rows().interrupted.provider_message_key, 'before-restart');
  assert.equal(rows().rejected.status, 'rejected');
  assert.deepEqual(JSON.parse(rows().rejected.error_json), {code: 'invalid-target'});
  await dispatcher.flush();
  assert.equal(rows().lost.provider_message_key, 'original-provider-key');
  assert.ok(rows().lost.delivered_at);
  assert.equal(rows().missing.status, 'uncertain');
  assert.equal(rows()['late-404'].status, 'uncertain');
  assert.equal(rows()['no-key'].status, 'manual-required');
  await delay(260);
  await dispatcher.flush();
  const final = rows();
  assert.equal(final.missing.status, 'manual-required');
  assert.equal(final['late-404'].provider_message_key, 'late-original-key');
  assert.equal(final['late-404'].reconcile_attempts, 2);
  assert.equal(final.attempts.status, 'manual-required');
  assert.equal(final.attempts.reconcile_attempts, 2);
  assert.deepEqual(sent.map(key => entriesByKey.get(key)).sort(), entries.filter(key => key !== 'interrupted').sort());
  assert.equal(checked.filter(key => key === final.lost.operation_key).length, 1);
  const now = '2026-12-05T01:02:03.000Z';
  assert.equal(store.recordReadReceipt(final.lost.operation_key, now), true);
  assert.deepEqual({...rows().lost}, {...final.lost, read_at: now});
  assert.equal(store.recordReadReceipt(final.missing.operation_key, now), false);
});

async function live4330(t, {repoWide = false} = {}) {
  const root = await directory(t);
  const registry = path.join(root, 'control', 'registry.sqlite');
  const store = openProjectStore(registry);
  const sql = new DatabaseSync(registry);
  const service = communicationService(store, {storePath: registry});
  for (const repository of [repo, otherRepo]) store.put({state: 'active', profile: {repository}});
  putSetting(store, 'interaction.operatorChannel', 'workbench');
  const bind = (repository, task, suffix) => service.bind({repository, task,
    session: '10000000-0000-4000-8000-00000000000' + suffix}).threadId;
  const primary = bind(repo, 'primary', 1);
  const sibling = bind(repo, 'sibling', 2);
  const foreign = bind(otherRepo, 'foreign', 3);
  const forbidden = () => assert.fail('Source reached a privileged control handler');
  const server = createCommunicationServer(service, {
    pollIntervalMs: 5, heartbeatIntervalMs: 50, continuation: forbidden, workbenchCommands: forbidden,
    delegations: {read: forbidden, dispatch: forbidden}, wakeGateway: {renudge: forbidden},
  });
  const requests = [];
  const feeds = new Set();
  server.prependListener('request', (req, res) => {
    requests.push({url: req.url, method: req.method, auth: req.headers.authorization, lastEventId: req.headers['last-event-id']});
    if (req.url === '/v1/events') {
      feeds.add(res);
      res.once('close', () => feeds.delete(res));
    }
  });
  const api = await listen(server);
  t.after(async () => { await close(server); store.close(); sql.close(); });
  const credential = async (role, threadId, home = 'credentials') => {
    const env = {XIESHU_COMMUNICATION_HOME: path.join(root, 'control', home)};
    const {file} = grantAccess(store, {role, repository: repo, threadId, api, env});
    return JSON.parse(await readFile(file, 'utf8')).token;
  };
  const source = await credential('source', repoWide ? undefined : primary);
  const principal = token => store.communicationGrant(sha256(token)).id;
  const workbench = await credential('workbench', primary);
  const raw = (method, route, body, auth = source) => fetch(api + route, {method,
    headers: {authorization: 'Bearer ' + auth, ...(body !== undefined && {'content-type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body)});
  const post = (id, operationKey, text = operationKey, auth) => raw('POST', '/v1/threads/' + id + '/messages', {operationKey, text}, auth);
  return {root, store, sql, service, requests, feeds, api, source, workbench, primary, sibling, foreign, raw, post, credential, principal,
    client: createCommunicationClient({api, token: source, sourcePrincipal: principal(source)}),
    seq: () => sql.prepare("SELECT seq FROM sqlite_sequence WHERE name='change_stream'").get().seq,
    localMessage: (id, operationKey) => service.message(id, {operationKey, text: operationKey}, {role: 'source', principal: 'fixture'}),
  };
}

test('real 4330 source grant denies privileged routes and coordinates concurrent plain comments', {timeout: 10_000}, async t => {
  const f = await live4330(t);
  const filename = path.join(f.root, 'im', 'channel-connector.sqlite');
  const store = openChannelStore(filename);
  const sql = new DatabaseSync(filename);
  const connector = createImConnectorServer({config: config(f.primary, f.sibling), store, client: f.client});
  t.after(async () => { await connector.stop(); store.close(); sql.close(); });
  const {url} = await connector.start({port: 0});
  assert.deepEqual(await (await fetch(url + '/health')).json(), {status: 'ok'});
  const serviceInfo = await f.client.service();
  assert.deepEqual(serviceInfo.repositories, [repo]);
  assert.equal(serviceInfo.store, undefined);
  assert.equal((await f.client.viewThread(f.primary)).thread.threadId, f.primary);

  const before = f.requests.filter(request => request.url !== '/v1/events').length;
  await boundaryAssertions(url);
  assert.equal(f.requests.filter(request => request.url !== '/v1/events').length, before);
  const beyondGrant = await webhook(url, {tenant: 'beta', externalTargetId: 'sibling'}, {key: otherSecret});
  assert.equal(beyondGrant.status, 403);
  assert.equal((await beyondGrant.json()).code, 'tenant-scope-denied');

  const thread = '/v1/threads/' + f.primary;
  for (const [method, route, body] of [
    ['POST', '/v1/threads', {}],
    ['POST', '/v1/issue-drafts', {}],
    ['PUT', thread + '/input-requests/request-1/answer', {}],
    ['POST', thread + '/investigation-approvals', {}],
    ['POST', thread + '/pause', {}],
    ['PUT', thread + '/read-position', {sequence: 1}],
    ['POST', thread + '/delegations', {}],
    ['GET', thread + '/delegations'],
    ['POST', thread + '/re-nudge', {}],
    ['POST', thread + '/wakes', {}],
    ['GET', thread + '/continuation'],
    ...['register', 'mode', 'claim', 'result'].map(verb => ['POST', thread + '/continuation/' + verb, {}]),
    ['POST', '/v1/config/project', {repository: repo, expectedRevision: 0, operationKey: 'forbidden-config', set: {'clarification.enabled': true}}],
    ['POST', '/v1/projects/pause', {}],
    ['POST', thread + '/messages?drive=1', {operationKey: 'forbidden', text: 'drive'}],
    ['GET', '/v1/threads?repository=' + otherRepo],
    ['GET', '/v1/threads/' + f.foreign],
    ['GET', '/v1/threads/' + f.sibling + '/events'],
    ['POST', '/v1/threads/' + f.sibling + '/messages', {}],
    ['GET', '/v1/events?threadId=' + f.sibling],
    ['GET', '/v1/events?repository=' + otherRepo],
  ]) {
    const response = await f.raw(method, route, body);
    assert.equal(response.status, 403, method + ' ' + route);
    assert.equal((await response.json()).code, 'scope-denied');
  }

  const [im, duplicate, workbench, workbenchRetry] = await Promise.all([
    webhook(url), webhook(url, {}, {nonce: 'concurrent-replay'}),
    f.post(f.primary, 'workbench-key', 'comment from 4328', f.workbench),
    f.post(f.primary, 'workbench-key', 'comment from 4328', f.workbench),
  ]);
  for (const response of [im, duplicate, workbench, workbenchRetry]) assert.equal(response.status, 200);
  const imReceipt = await im.json();
  assert.deepEqual(await duplicate.json(), imReceipt);
  const workbenchReceipt = await workbench.json();
  assert.equal((await workbenchRetry.json()).eventId, workbenchReceipt.eventId);
  assert.notEqual(imReceipt.sequence, workbenchReceipt.sequence);
  assert.equal(f.requests.filter(request => request.url === thread + '/messages' && request.auth === 'Bearer ' + f.source).length, 1);

  const inboxConflict = await webhook(url, {text: 'other payload'});
  assert.equal(inboxConflict.status, 409);
  assert.equal((await inboxConflict.json()).code, 'inbox-payload-conflict');
  for (const conflict of [await f.post(f.primary, imReceipt.operationKey, 'other payload'),
    await f.post(f.primary, 'workbench-key', 'other payload', f.workbench)]) {
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'idempotency-payload-mismatch');
  }
  const upstreamConflict = await f.post(f.primary, inboxOperationKey(channel, tenant, 'occupied', sha256(f.source)), 'original key owner');
  assert.equal(upstreamConflict.status, 200);
  const occupied = await upstreamConflict.json();
  for (let retry = 0; retry < 2; retry++) {
    const response = await webhook(url, {externalMessageId: 'occupied'});
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'idempotency-payload-mismatch');
  }
  assert.equal(sql.prepare("SELECT status FROM channel_inbox WHERE external_message_id='occupied'").get().status, 'rejected');

  const message = f.service.message;
  const attemptedKeys = [];
  f.service.message = (...args) => {
    const receipt = message(...args);
    attemptedKeys.push(receipt.operationKey);
    if (attemptedKeys.length === 1) throw communicationError(503, 'fixture-reply-lost', 'Commit succeeded before the reply was lost');
    return receipt;
  };
  const lostFields = {externalMessageId: 'lost', text: 'recover once on the original key'};
  const lost = await webhook(url, lostFields);
  assert.equal(lost.status, 503);
  const key = (await lost.json()).operationKey;
  assert.equal(sql.prepare("SELECT status FROM channel_inbox WHERE external_message_id='lost'").get().status, 'uncertain');
  const threadReads = () => f.requests.filter(request => request.url === thread + '/events?after=0').length;
  const beforeRecovery = threadReads();
  const recovered = await webhook(url, lostFields, {nonce: 'retry'});
  assert.equal(recovered.status, 200);
  const recoveredReceipt = await recovered.json();
  assert.equal(recoveredReceipt.duplicate, true);
  const cached = await webhook(url, lostFields, {nonce: 'retry-again'});
  assert.deepEqual(await cached.json(), recoveredReceipt);
  assert.deepEqual(attemptedKeys, [key]);
  assert.equal(threadReads(), beforeRecovery + 1);
  const readFields = {action: 'read', externalUserId: 'reader'};
  const signed = {timestamp: Math.floor(Date.now() / 1000), nonce: 'read-once'};
  const read = await webhook(url, readFields, signed);
  assert.equal(read.status, 200);
  const history = await read.json();
  const beforeReplay = f.requests.length;
  const replay = await webhook(url, readFields, signed);
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).code, 'nonce-replayed');
  assert.equal(f.requests.length, beforeReplay);
  assert.equal(history.threadId, f.primary);
  assert.equal(history.readSequence, 0);
  assert.deepEqual(history.events.map(event => event.eventId).sort(),
    [imReceipt.eventId, workbenchReceipt.eventId, occupied.eventId, recoveredReceipt.eventId].sort());
});

test('dedicated operator credential homes give each connector a different thread scope', async t => {
  const f = await live4330(t);
  const tokenA = await f.credential('source', f.primary, 'connector-a');
  const tokenB = await f.credential('source', f.sibling, 'connector-b');
  assert.notEqual(tokenA, tokenB);
  for (const [token, allowed, denied] of [[tokenA, f.primary, f.sibling], [tokenB, f.sibling, f.primary]]) {
    const own = await f.raw('GET', '/v1/threads/' + allowed + '/events', undefined, token);
    assert.equal(own.status, 200);
    await own.json();
    const other = await f.raw('GET', '/v1/threads/' + denied + '/events', undefined, token);
    assert.equal(other.status, 403);
    assert.equal((await other.json()).code, 'scope-denied');
  }
});

test('overlapping source grants isolate operation keys and uncertain readback', {timeout: 10_000}, async t => {
  const f = await live4330(t);
  const tokenB = await f.credential('source', f.primary, 'overlapping-connector-b');
  const principalB = f.principal(tokenB);
  const storeA = openChannelStore(':memory:');
  const storeB = openChannelStore(':memory:');
  const settings = config(f.primary, f.sibling);
  const a = createImConnectorServer({config: settings, store: storeA, client: f.client});
  const b = createImConnectorServer({config: settings, store: storeB, client: createCommunicationClient({
    api: f.api, token: tokenB, sourcePrincipal: principalB,
  })});
  t.after(async () => { await Promise.all([a.stop(), b.stop()]); storeA.close(); storeB.close(); });
  const [endpointA, endpointB] = await Promise.all([a.start({port: 0}), b.start({port: 0})]);
  const appliedA = await webhook(endpointA.url);
  assert.equal(appliedA.status, 200);
  const receiptA = await appliedA.json();
  const operationKeyB = inboxOperationKey(channel, tenant, 'message-1', sha256(tokenB));
  assert.notEqual(receiptA.operationKey, operationKeyB);

  // 4330 allows distinct source principals to use the same operation key. Even an exact foreign event proves nothing.
  const impostor = await f.post(f.primary, operationKeyB, receiptA.message.text, f.source);
  assert.equal(impostor.status, 200);
  assert.deepEqual((await impostor.json()).actor, receiptA.actor);

  let commitOriginal;
  const message = f.service.message;
  f.service.message = (...args) => {
    const [threadId, input, actor] = args;
    if (threadId === f.primary && input.operationKey === operationKeyB && actor.principal === principalB) {
      assert.equal(commitOriginal, undefined);
      commitOriginal = () => message(...args);
      throw communicationError(503, 'fixture-reply-lost', 'Reply lost while the original POST is still outstanding');
    }
    return message(...args);
  };
  const initial = await webhook(endpointB.url);
  assert.equal(initial.status, 503);
  assert.equal((await initial.json()).operationKey, operationKeyB);
  const foreignReadback = await webhook(endpointB.url, {}, {nonce: 'foreign-readback'});
  assert.equal(foreignReadback.status, 503);
  assert.equal((await foreignReadback.json()).operationKey, operationKeyB);
  const own = await commitOriginal();
  const recovered = await webhook(endpointB.url, {}, {nonce: 'original-readback'});
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), {...own, duplicate: true});
  const postsB = f.requests.filter(req => req.method === 'POST' &&
    req.url === '/v1/threads/' + f.primary + '/messages' && req.auth === 'Bearer ' + tokenB);
  assert.equal(postsB.length, 1);
});

test('legacy uncertain inbox rows never adopt a rotated source credential', async t => {
  const f = await live4330(t);
  const rotated = await f.credential('source', f.primary, 'rotated-source');
  const filename = path.join(f.root, 'im', 'channel-connector.sqlite');
  const store = openChannelStore(filename);
  const sql = new DatabaseSync(filename);
  const client = createCommunicationClient({api: f.api, token: rotated, sourcePrincipal: f.principal(rotated)});
  const connector = createImConnectorServer({config: config(f.primary, f.sibling), store, client});
  t.after(async () => { await connector.stop(); sql.close(); store.close(); });

  const externalMessageId = 'legacy-uncertain';
  const text = 'legacy comment';
  const rawBody = JSON.stringify({tenant, externalTargetId, externalUserId, externalMessageId, action: 'comment', text});
  const legacyKey = 'im:' + sha256(JSON.stringify([channel, tenant, externalMessageId]));
  sql.prepare(`INSERT INTO channel_inbox (source,tenant,external_message_id,operation_key,payload_digest,
    action,repository,thread_id,status,received_at,updated_at) VALUES (?,?,?,?,?,'comment',?,?,'uncertain',?,?)`)
    .run(channel, tenant, externalMessageId, legacyKey, sha256(rawBody), repo, f.primary, 'before-upgrade', 'before-upgrade');

  // A matching event under the new grant cannot prove ownership of the legacy operation.
  const rotatedReceipt = await f.post(f.primary, legacyKey, text, rotated);
  assert.equal(rotatedReceipt.status, 200);
  const evidence = await rotatedReceipt.json();
  assert.equal(evidence.actor.principal, f.principal(rotated));

  const {url} = await connector.start({port: 0});
  const before = f.requests.filter(req => req.url !== '/v1/events').length;
  const response = await webhook(url, {}, {rawBody});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).operationKey, legacyKey);
  assert.equal(f.requests.filter(req => req.url !== '/v1/events').length, before);
  const row = sql.prepare('SELECT status, credential_fingerprint, response_json FROM channel_inbox WHERE operation_key=?')
    .get(legacyKey);
  assert.deepEqual({...row}, {status: 'uncertain', credential_fingerprint: null, response_json: null});
});

test('one inbox claim owns the POST across connectors sharing a SQLite file', {timeout: 10_000}, async t => {
  const f = await live4330(t);
  const filename = path.join(f.root, 'im', 'channel-connector.sqlite');
  const first = openChannelStore(filename);
  const second = openChannelStore(filename);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const client = {...f.client, async postComment(...args) {
    entered.resolve();
    await release.promise;
    return f.client.postComment(...args);
  }};
  const settings = config(f.primary, f.sibling);
  const a = createImConnectorServer({config: settings, store: first, client});
  const b = createImConnectorServer({config: settings, store: second, client: f.client});
  t.after(async () => { release.resolve(); await Promise.all([a.stop(), b.stop()]); first.close(); second.close(); });
  const [primary, peer] = await Promise.all([a.start({port: 0}), b.start({port: 0})]);
  const original = webhook(primary.url);
  await entered.promise;
  const competing = await webhook(peer.url);
  assert.equal(competing.status, 503);
  await competing.json();
  release.resolve();
  const applied = await original;
  assert.equal(applied.status, 200);
  const cached = await webhook(peer.url);
  assert.deepEqual(await cached.json(), await applied.json());
  const posts = () => f.requests.filter(req => req.method === 'POST' && req.url === '/v1/threads/' + f.primary + '/messages');
  assert.equal(posts().length, 1);

  // Simulate a process that died after claiming but before 4330 recorded anything.
  const externalMessageId = 'expired-claim';
  const options = {rawBody: JSON.stringify({tenant, externalTargetId, externalUserId, externalMessageId,
    action: 'comment', text: 'plain comment'})};
  const row = first.reserveInbox({source: channel, tenant, externalMessageId,
    payloadDigest: sha256(options.rawBody), action: 'comment', repository: repo, threadId: f.primary,
    credentialFingerprint: sha256(f.source)});
  const at = Date.now() - 60_000;
  assert.equal(first.claimInbox(row.operationKey, at, at + 30_000).claimed, true);
  const missing = await webhook(peer.url, {}, options);
  assert.equal(missing.status, 503);
  await missing.json();
  assert.equal(posts().length, 1);
});

test('real SSE resumes and backfills snapshots, while platform wake, claim, approval and read state stay independent',
  {timeout: 15_000}, async t => {
    const f = await live4330(t, {repoWide: true});
    const filename = path.join(f.root, 'im', 'channel-connector.sqlite');
    const store = openChannelStore(filename);
    const sql = new DatabaseSync(filename);
    const rows = () => allRows(sql, 'channel_outbox');
    const byEvent = event => rows().find(row => row.event_key === event.eventId);
    f.store.putWakeOutbox({threadId: f.primary, operationKey: 'orca-wake', status: 'delivered', itemIds: ['original-orca-item']});
    f.store.putIssueApprovalDecision({repository: repo, issue: 7, decisionId: 'frozen-approval'}, null);
    f.store.putInvestigationDecision({decisionId: 'frozen-investigation', approved: true});
    f.store.reserveContinuationCommand({threadId: f.primary, runId: 'original-run', action: 'claim', operationKey: 'orca-claim'},
      'original-update-id', {itemId: 'original-orca-item'});
    const platformState = () => ({
      readSequence: f.store.communicationThread(f.primary).readSequence,
      tables: ['wake_outbox', 'issue_approvals', 'issue_approval_decisions', 'investigation_decisions',
        'continuation_commands', 'continuation_command_payloads'].map(table => allRows(f.sql, table)),
    });
    const before = platformState();
    assert.ok(before.tables.every(table => table.length === 1));
    const sent = [];
    const checked = [];
    const delivered = new Map();
    let releaseReconcile;
    const reconcileGate = new Promise(resolve => { releaseReconcile = resolve; });
    const provider = {
      send(key, payload) {
        sent.push({key, payload});
        sql.exec('BEGIN IMMEDIATE; COMMIT');
        if (payload.sequence === 1) {
          delivered.set(key, 'original-card');
          throw Error('lost after provider accepted card');
        }
        if (payload.sequence === 2) throw Error('provider outcome unavailable');
        return {status: 'delivered', providerMessageKey: 'card-' + payload.sequence};
      },
      async reconcile(key) {
        checked.push(key);
        sql.exec('BEGIN IMMEDIATE; COMMIT');
        await reconcileGate;
        return delivered.has(key) ? {status: 'delivered', providerMessageKey: delivered.get(key)} : {status: 'not-found'};
      },
    };
    const settings = notificationConfig(f.primary, f.foreign);
    settings.channels[1].targets.sibling.repository = otherRepo;
    const connector = createImConnectorServer({config: settings, store, client: f.client, provider,
      reconnectDelayMs: 15, flushIntervalMs: 15});
    t.after(async () => { releaseReconcile(); await connector.stop(); store.close(); sql.close(); });
    await connector.start({port: 0});
    const first = await f.client.postComment(f.primary, {operationKey: 'first', text: 'internal text must never be rendered'});
    await until(() => byEvent(first)?.status === 'uncertain', 'uncertain receipt from real SSE');
    const firstChange = f.seq();
    assert.equal(store.cursor(channel, tenant).lastChangeSeq, firstChange);
    assert.equal(byEvent(first).change_seq, firstChange);
    releaseReconcile();
    await until(() => byEvent(first)?.status === 'delivered', 'original card receipt');
    assert.equal(byEvent(first).provider_message_key, 'original-card');
    assert.ok(byEvent(first).delivered_at);
    const readAt = '2026-12-05T01:02:03.000Z';
    const unreadRow = byEvent(first);
    assert.equal(store.recordReadReceipt(unreadRow.operation_key, readAt), true);
    assert.deepEqual({...byEvent(first)}, {...unreadRow, read_at: readAt});
    assert.deepEqual(platformState(), before);
    assert.doesNotMatch(JSON.stringify(sent), /internal text|sessionId|action/);

    const requestsBeforeReconnect = f.requests.length;
    for (const res of f.feeds) res.destroy();
    await until(() => f.requests.slice(requestsBeforeReconnect)
      .some(request => request.url === '/v1/events' && request.lastEventId === String(firstChange)), 'Last-Event-ID reconnect');
    await connector.stop();
    await until(() => f.feeds.size === 0, 'all upstream SSE connections closed');

    const backfill = f.localMessage(f.primary, 'while-offline');
    const unbound = f.localMessage(f.sibling, 'visible-to-token-but-unbound');
    const foreign = f.localMessage(f.foreign, 'other-repo');
    assert.equal((await f.client.threadEvents(f.sibling)).events[0].eventId, unbound.eventId);
    f.store.pruneChanges(0);
    const watermark = f.seq();
    await connector.start({port: 0});
    await until(() => store.cursor(channel, tenant).snapshotWatermark === watermark, 'atomic snapshot watermark');
    assert.equal(store.cursor(channel, tenant).lastChangeSeq, watermark);
    assert.equal(byEvent(backfill).change_seq, watermark);
    assert.equal(byEvent(unbound), undefined);
    assert.equal(byEvent(foreign), undefined);
    await until(() => byEvent(backfill)?.status === 'manual-required', 'unreconcilable snapshot intent');
    assert.equal(JSON.parse(byEvent(backfill).error_json).code, 'not-found');
    const later = await f.client.postComment(f.primary, {operationKey: 'later', text: 'after the watermark'});
    await until(() => byEvent(later)?.status === 'delivered', 'live notification after snapshot');
    assert.ok(byEvent(later).change_seq > watermark);
    assert.equal(byEvent(first).change_seq, firstChange);
    assert.deepEqual(sent.map(call => call.key), [byEvent(first), byEvent(backfill), byEvent(later)].map(row => row.operation_key));
    assert.deepEqual(checked, [byEvent(first), byEvent(backfill), byEvent(backfill), byEvent(backfill)]
      .map(row => row.operation_key));
    assert.deepEqual(platformState(), before);
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'channel_%'").get().n, 0);
    await connector.stop();
    const live = await f.post(f.primary, 'after-stop', 'platform still writable', f.workbench);
    assert.equal(live.status, 200);
    const workbenchReceipt = await live.json();
    assert.equal((await f.client.threadEvents(f.primary)).events.at(-1).message.text, 'platform still writable');
    const after = platformState();
    assert.equal(after.tables[0].pop().operation_key, 'event-' + workbenchReceipt.eventId);
    assert.deepEqual(after, before);
  });

test('standalone process uses its own source token, database and provider bridge, then stops independently',
  {timeout: 15_000}, async t => {
    const f = await live4330(t);
    const home = path.join(f.root, 'connector');
    await mkdir(home, {mode: 0o700});
    const sent = [];
    const reconciled = [];
    const gateway = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/messages') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        sent.push(JSON.parse(Buffer.concat(chunks)));
        res.destroy();
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/messages/')) {
        reconciled.push(decodeURIComponent(req.url.slice('/messages/'.length)));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({status: 'delivered', providerMessageKey: 'bridge-original'}));
        return;
      }
      res.writeHead(404).end();
    });
    const providerUrl = await listen(gateway);
    t.after(() => close(gateway));
    const filename = path.join(home, 'config.json');
    await writeFile(path.join(home, 'source.token'), f.source + '\n', {mode: 0o600});
    await writeFile(filename, JSON.stringify({...notificationConfig(f.primary, f.sibling), api: f.api,
      sourceTokenFile: 'source.token', sourcePrincipal: f.principal(f.source), provider: {url: providerUrl}}), {mode: 0o600});

    const entry = path.resolve('bin/im-connector.mjs');
    const permissions = ['--permission', '--allow-fs-read=' + entry,
      '--allow-fs-read=' + path.resolve('src/adapters/channels'), '--allow-fs-read=' + home, '--allow-fs-write=' + home];
    const child = spawn(process.execPath, [...permissions, entry, '--config', filename, '--port', '0'], {
      env: {...process.env, XIESHU_COMMUNICATION_HOME: path.join(home, 'unused-credentials'),
        XIESHU_PROJECT_STATE: path.join(home, 'unused-registry.sqlite')},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    let diagnostics = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
    t.after(async () => { child.kill('SIGKILL'); await exited; });
    const lines = createInterface({input: child.stdout});
    t.after(() => lines.close());
    const [line] = await Promise.race([once(lines, 'line'), exited.then(([code]) => {
      throw Error('Connector exited before listening with code ' + code + '\n' + diagnostics);
    })]);
    const {url} = JSON.parse(line);
    assert.notEqual(child.pid, process.pid);
    const response = await webhook(url, {text: 'received in child process'});
    assert.equal(response.status, 200);
    const {eventId} = await response.json();
    const sql = new DatabaseSync(path.join(home, 'channel-connector.sqlite'), {readOnly: true, timeout: 1000});
    t.after(() => sql.close());
    const receipt = await until(() => allRows(sql, 'channel_outbox').find(row => row.status === 'delivered'), 'child provider receipt');
    assert.equal(receipt.event_key, eventId);
    assert.equal(receipt.provider_message_key, 'bridge-original');
    assert.equal(sent.length, 1);
    assert.deepEqual(reconciled, [sent[0].operationKey]);
    assert.equal(receipt.operation_key, sent[0].operationKey);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null], diagnostics);
    await assert.rejects(fetch(url + '/health'));
    assert.equal((await f.client.service()).service, 'xieshu-communication');
    assert.equal((await f.post(f.primary, 'post-child-stop', '4330 still responds', f.workbench)).status, 200);
    assert.equal((await f.client.threadEvents(f.primary)).events.at(-1).message.text, '4330 still responds');
  });

  test('withinBinding exhausting the claim lease transitions to uncertain with zero writes and never resends on retry', async t => {
    const channel = 'chat';
    const tenant = 'alpha';
    const secret = 'lease-edge-secret';
    const externalTargetId = 'room';
    const externalUserId = 'writer';
    const threadId = 'first-thread';
    const fingerprint = sha256('lease-edge-token');
    const principal = 'a'.repeat(24);
    const started = 1_800_000_000_000;
    const leaseMs = 30_000;
    const cfg = { channels: [{
      source: channel, tenant, hmacSecret: secret,
      targets: { [externalTargetId]: { repository: repo, threadId, allowedActions: ['read', 'comment'] } },
      principals: { [externalUserId]: { principalId: 'person-one', role: 'comment' } },
    }] };
    const clock = { at: started, afterList: started + leaseMs };
    const posts = [];
    const client = {
      credential: { fingerprint, principal },
      async listThreads() {
        clock.at = clock.afterList;
        return { threads: [{ repository: repo, threadId }] };
      },
      async threadEvents(id) { return { threadId: id, events: [] }; },
      async postComment(id, command) {
        posts.push(command);
        return { eventId: 'event-' + posts.length, threadId: id, operationKey: command.operationKey,
          type: 'message.recorded', actor: { role: 'source', principal },
          message: { text: command.text, replyTo: command.replyTo ?? null, references: [] } };
      },
      streamChanges: async () => {},
    };
    const store = openChannelStore(':memory:');
    t.after(() => store.close());
    const handle = createInboundHandler({ channels: channelBindings(cfg), store, client, now: () => clock.at });
    const rawBody = JSON.stringify({ tenant, externalTargetId, externalUserId,
      externalMessageId: 'lease-edge-1', action: 'comment', text: 'plain comment' });
    const operationKey = inboxOperationKey(channel, tenant, 'lease-edge-1', fingerprint);
    const deliver = nonce => {
      const timestamp = String(Math.floor(started / 1000));
      const signature = 'sha256=' + createHmac('sha256', secret).update(timestamp + '.' + nonce + '.').update(rawBody).digest('hex');
      return handle({ source: channel, headers: { 'x-xieshu-timestamp': timestamp, 'x-xieshu-nonce': nonce,
        'x-xieshu-signature': signature }, rawBody: Buffer.from(rawBody) });
    };

    const first = await deliver('nonce-1');
    assert.equal(first.status, 503);
    assert.equal(first.body.code, 'communication-unavailable');
    assert.equal(first.body.operationKey, operationKey);
    assert.equal(posts.length, 0);
    assert.equal(store.claimInbox(operationKey, started, started + 1000).status, 'uncertain');

    const retry = await deliver('nonce-2');
    assert.equal(retry.status, 503);
    assert.equal(retry.body.operationKey, operationKey);
    assert.equal(posts.length, 0);
    assert.equal(store.claimInbox(operationKey, started, started + 1000).status, 'uncertain');
  });
