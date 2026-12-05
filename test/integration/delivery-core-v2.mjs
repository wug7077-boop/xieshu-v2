// TEMPORAL_CLI=/path/to/temporal node test/integration/delivery-core-v2.mjs [--record <fixture-directory>]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker';
import { grantAccess } from '../../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../../src/control/communication-http.mjs';
import { communicationService } from '../../src/control/communication.mjs';
import { deliveryCoreActivities } from '../../src/control/delivery-core-activities.mjs';
import { consumeDeliveryTransitions, DELIVERY_TRANSITION_CONSUMER } from '../../src/control/delivery-transition-consumer.mjs';
import { issueContinuationClient } from '../../src/control/issue-continuation-client.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { parseGateManifest } from '../../src/domain/delivery-core.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';

const repository = 'example/delivery-core';
const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: ['sum.mjs']};
const sessionId = '11111111-1111-4111-8111-111111111117';
const target = {repository, pr: null, branch: 'delivery/fixture', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyDigest: 'policy-1'};
const gate = (id, kind = 'readonly', version = 'v1') =>
  ({id, timing: 'candidate', kind, implementationVersion: version, paramsDigest: 'fixture-' + version});
const evidence = (context, verdict = 'pass') =>
  ({...context.target, verdict, evidenceId: context.gate.id + '-' + context.gate.implementationVersion});
const applied = receipt => ({status: 'applied', receipt});
const root = await mkdtemp(path.join(tmpdir(), 'xieshu-v2-core-'));
const filename = path.join(root, 'registry.sqlite');
const fixtureDir = process.argv[2] === '--record' ? process.argv[3] : undefined;
const store = openProjectStore(filename);
store.put({profile, state: 'active', onboardPlan: 'fixture-onboard'});

async function openPort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const {port} = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}
async function until(label, probe) {
  const untilAt = Date.now() + 35_000;
  while (Date.now() < untilAt) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}
async function saveFixture(name, value) {
  if (fixtureDir) await writeFile(path.join(fixtureDir, 'delivery-core-v2-' + name + '.json'), JSON.stringify(value, null, 1) + '\n');
}
async function capture(handle) {
  const raw = JSON.parse(historyToJSON(await handle.fetchHistory()));
  return JSON.parse(JSON.stringify(raw, (key, value) => ['stackTrace', 'identity', 'taskId'].includes(key) ? undefined : value));
}

const port = await openPort();
const address = '127.0.0.1:' + port;
const server = spawn(process.env.TEMPORAL_CLI ?? 'temporal',
  ['server', 'start-dev', '--headless', '--ip', '127.0.0.1', '--port', String(port)], {stdio: 'ignore'});
const stopped = once(server, 'exit');
let connection;
let native;
try {
  await until('Temporal', () => new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
    socket.once('error', () => resolve(false));
  }));
  connection = await Connection.connect({address});
  native = await NativeConnection.connect({address});
  const client = new Client({connection});
  const workflowBundle = await bundleWorkflowCode({workflowsPath: fileURLToPath(new URL('../../src/engine/delivery-core-v2.ts', import.meta.url))});

  async function run(issue, entries, providers, body, extra = () => ({})) {
    const manifest = parseGateManifest(entries);
    const threadId = issueTaskId(repository, issue);
    const workflowId = threadId + '-intake';
    const sourceSession = issue === 17 ? sessionId : '11111111-1111-4111-8111-1111111111' + issue;
    const taskQueue = 'xieshu-v2-' + workflowId;
    const started = await client.workflow.start('deliveryCoreV2', {workflowId, taskQueue, args: [
      {engineVersion: 'v2', workflowId: threadId, issue, repository, baseBranch: 'main', gateManifest: manifest, target, sessionId: sourceSession},
    ]});
    const runId = started.firstExecutionRunId;
    const handle = client.workflow.getHandle(workflowId, runId);
    store.putOperation(repository, {type: 'issueTaskIntake', id: workflowId, workflowId, runId, engineVersion: 'v2',
      address, onboardPlan: 'fixture-onboard', state: 'reserved'});
    const service = communicationService(store);
    const {threadId: boundThread} = service.bind({repository, issue, session: sourceSession});
    assert.equal(boundThread, threadId);
    const thread = store.communicationThread(threadId);
    store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: thread.sessionId}});
    const activities = deliveryCoreActivities({filename, workflowId, runId, threadId, repository, manifest, providers: Object.values(providers)});
    const worker = await Worker.create({connection: native, taskQueue, workflowBundle, maxHeartbeatThrottleInterval: '1 second',
      activities: {...activities, ...extra(activities, {workflowId, runId, threadId})}});
    const timeout = Promise.withResolvers();
    const timer = setTimeout(() => timeout.reject(new Error('Case timed out: ' + issue)), 45_000);
    try {
      await worker.runUntil(() => Promise.race([body({handle, runId, threadId, workflowId, service}), timeout.promise]),
        {promiseCompletionTimeout: '5s'});
    } finally { clearTimeout(timer); }
    const history = await capture(handle);
    assert.equal(history.events.at(-1).eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED');
    assert.ok(!history.events.some(event =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === 'watchIssueContinuation'));
    return history;
  }

  const checks = ['v1', 'v2'].map(version => ({...gate('check', 'readonly', version), evaluate: evidence}));
  const versions = await Promise.all(checks.map((check, index) => {
    return run(10 + index, [check], checks, async ({handle, threadId, runId}) => {
      assert.equal((await handle.result()).phase, 'closed');
      assert.ok(store.transitionEvents(threadId, runId).length >= 5);
    });
  }));
  await saveFixture('manifest-versions', {histories: versions});

  const upstream = gate('upstream');
  const waiting = gate('waiting');
  const seen = [];
  const watcher = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const drift = await run(12, [upstream, waiting], {
    upstream: {...upstream, evaluate(context) {
      seen.push([context.target.sha, context.target.baseSha, context.target.pr, context.target.policyDigest]);
      return evidence(context);
    }},
    waiting: {...waiting, async evaluate(context) {
      if (context.target.baseSha === target.baseSha) return evidence(context, 'wait');
      assert.equal(await cancelled.promise, true);
      return evidence(context);
    },
      async watch(context) {
        watcher.resolve();
        try {
          await delay(25_000, undefined, {signal: context.cancellationSignal});
          return evidence(context, 'wait');
        } finally { cancelled.resolve(context.cancellationSignal.aborted); }
      }},
  }, async ({handle}) => {
    await watcher.promise;
    assert.equal((await handle.query('state')).verdict, 'wait');
    const changed = {...target, baseSha: 'c'.repeat(40)};
    await handle.signal('deliveryTargetChanged', changed);
    const result = await handle.result();
    assert.equal(await cancelled.promise, true);
    assert.equal(result.target.baseSha, changed.baseSha);
    assert.deepEqual(seen, [target, changed].map(candidate =>
      [candidate.sha, candidate.baseSha, candidate.pr, candidate.policyDigest]));
  });
  await saveFixture('target-drift', drift);

  const a = gate('first-effect', 'side-effect');
  const b = gate('second-effect', 'side-effect');
  const writes = [];
  const reconcile = [];
  const lost = await run(13, [a, b], {
    [a.id]: {...a, provider: a.id, dispatch(key) { writes.push([a.id, key]); return applied({ok: true}); }, reconcile: assert.fail},
    [b.id]: {...b, provider: b.id, dispatch: assert.fail, reconcile(key) {
      reconcile.push(key);
      if (reconcile.length === 1) throw new Error('Original provider read unavailable');
      return applied({ok: true});
    }},
  }, async ({handle, threadId, runId}) => {
    assert.equal((await handle.result()).phase, 'closed');
    assert.deepEqual(writes.map(([id]) => id), [a.id, b.id]);
    assert.deepEqual(reconcile, [writes[1][1], writes[1][1]]);
    assert.deepEqual(store.transitionEvents(threadId, runId).map(row => row.payload.state.verdict).filter(Boolean),
      ['reconcile-required', 'read-unavailable', 'pass', 'pass']);
  }, activities => ({
    async dispatchGateOnce(context, key) {
      if (context.gate.id === a.id) return activities.dispatchGateOnce(context, key);
      assert.equal(store.transitionGateIntent(key, 'dispatched').changed, true);
      writes.push([b.id, key]);
      throw ApplicationFailure.nonRetryable('External effect applied but the Activity receipt was lost', 'VerificationRerunUncertain');
    },
  }));
  await saveFixture('lost-dispatch-receipt', lost);

  consumeDeliveryTransitions(store);
  const check = gate('human-check');
  let green = false;
  let loseReceipt = true;
  const calls = [];
  const delayedPersistence = Promise.withResolvers();
  const persistAllowed = Promise.withResolvers();
  const outage = await run(17, [check], {[check.id]: {...check, evaluate: context => evidence(context, green ? 'pass' : 'block-for-human')}},
    async ({handle, threadId, runId, service, workflowId}) => {
      const initial = await listenCommunication(service, {port: 0});
      const offlinePort = initial.url;
      await initial.close();
      await assert.rejects(fetch(offlinePort + '/v1/service'));
      await delayedPersistence.promise;
      assert.equal((await handle.query('state')).publishedSequence, 1);
      assert.equal(store.transitionEvents(threadId, runId).length, 1);
      persistAllowed.resolve();
      const blocked = await until('a locally published block while 4330 is down', async () => {
        const state = await handle.query('state');
        return state.verdict === 'block-for-human' && state;
      });
      assert.equal(store.transitionEvents(threadId, runId).length, blocked.publishedSequence);
      assert.equal(store.transitionCursor(DELIVERY_TRANSITION_CONSUMER, threadId, runId), null);

      const {items: [item]} = await handle.query('continuationState');
      const listener = await listenCommunication(service, {port: Number(new URL(offlinePort).port), continuation: issueContinuationClient(store, {
        async openV2(reservation, action, args, updateId) {
          assert.equal(reservation.workflowId, workflowId);
          assert.equal(reservation.runId, runId);
          calls.push({action, updateId});
          const response = await handle.executeUpdate(action === 'claim' ? 'claimContinuation' : 'finishContinuation', {args: [args], updateId});
          if (action === 'claim' && loseReceipt) {
            loseReceipt = false;
            throw new Error('Receiver lost the Update result');
          }
          return response;
        },
      })});
      let resultBody;
      try {
        assert.equal(consumeDeliveryTransitions(store), blocked.publishedSequence);
        assert.equal(consumeDeliveryTransitions(store), 0);
        assert.equal(store.threadDriveSnapshot(threadId).delivery.verdict, 'block-for-human');
        const [wake] = store.pendingWakeOutbox(threadId);
        assert.deepEqual(wake.pendingItemIds, [item.id]);
        store.putWakeOutbox({...wake, status: 'delivered'});
        assert.equal((await handle.query('continuationState')).items[0].result, undefined);
        const {file} = grantAccess(store, {role: 'agent', repository, threadId, issue: 17, session: sessionId,
          api: listener.url, env: {XIESHU_COMMUNICATION_HOME: path.join(root, 'grants')}});
        const {token} = JSON.parse(await readFile(file, 'utf8'));
        const agent = communicationClient(listener.url, {token, session: sessionId});
        const claimBody = {id: item.id};
        await assert.rejects(agent.changeContinuation(threadId, 'claim', claimBody), {status: 503});
        assert.equal(store.continuationCommand({threadId, runId, action: 'claim', operationKey: item.id}).status, 'pending');
        const claim = await agent.changeContinuation(threadId, 'claim', claimBody);
        assert.equal(claim.status, 'claimed');
        assert.equal(calls[0].updateId, calls[1].updateId);
        assert.deepEqual(await agent.changeContinuation(threadId, 'claim', claimBody), claim);
        assert.equal(calls.length, 2);
        consumeDeliveryTransitions(store);
        assert.equal(store.wakeOutbox(threadId, wake.operationKey).status, 'settled');

        const message = await agent.message(threadId, {operationKey: claim.claim.operationKey, text: 'The original work has finished.'});
        resultBody = {id: item.id, operationKey: claim.claim.operationKey, sequence: message.sequence, outcome: 'completed'};
        const wrong = await agent.changeContinuation(threadId, 'result', {...resultBody, sequence: message.sequence + 1, commandKey: 'wrong-sequence'});
        assert.equal(wrong.status, 'blocked');
        const wrongSession = await handle.executeUpdate('finishContinuation', {updateId: 'wrong-session',
          args: [{...resultBody, sessionId: 'wrong-session', commandKey: 'wrong-session'}]});
        assert.equal(wrongSession.reason, 'continuation-session-mismatch');
        const finished = await agent.changeContinuation(threadId, 'result', resultBody);
        assert.equal(finished.result.sequence, message.sequence);
        assert.equal(finished.result.eventId, message.eventId);
        assert.deepEqual(await agent.changeContinuation(threadId, 'result', resultBody), finished);
        await assert.rejects(agent.changeContinuation(threadId, 'result', {...resultBody, outcome: 'blocked'}), {status: 409});
        // A separately delivered Temporal Update with the same business key also
        // returns the original outcome without reading or applying the result again.
        assert.deepEqual(await handle.executeUpdate('finishContinuation', {updateId: 'duplicate-finish',
          args: [{...resultBody, commandKey: resultBody.operationKey, sessionId}]}), finished);
      } finally { await listener.close(); }
      green = true;
      await handle.signal('recheckIssueWorktree');
      const final = await handle.result();
      assert.equal(final.phase, 'closed');
      assert.equal(final.continuation.items[0].result.sequence, resultBody.sequence);
      consumeDeliveryTransitions(store);
      const rows = store.transitionEvents(threadId, runId);
      assert.deepEqual(rows.map(row => row.sequence), Array.from({length: final.publishedSequence}, (_, index) => index + 1));
      assert.equal(rows.filter(row => row.kind === 'continuation.claimed').length, 1);
      assert.equal(rows.filter(row => row.kind === 'continuation.finished').length, 1);
      assert.equal(store.transitionCursor(DELIVERY_TRANSITION_CONSUMER, threadId, runId).lastSequence, final.publishedSequence);
    }, activities => ({
      async publishTransitionEvent(event) {
        if (event.sequence === 2) {
          delayedPersistence.resolve();
          await persistAllowed.promise;
        }
        return activities.publishTransitionEvent(event);
      },
    }));
  await saveFixture('outage-continuation', outage);
  console.log('deliveryCoreV2: five original Runs passed manifest coexistence, target drift, original-key recovery and offline continuation');
} finally {
  await connection?.close();
  await native?.close();
  server.kill('SIGTERM');
  await stopped.catch(() => {});
  store.close();
  await rm(root, {recursive: true, force: true});
}
