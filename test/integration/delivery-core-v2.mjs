// TEMPORAL_CLI=/path/to/temporal node test/integration/delivery-core-v2.mjs [--record <fixture-directory>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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
import { readClosedContinuationUpdate, recoverDeliveryContinuationCommands } from '../../src/control/delivery-continuation-client.mjs';
import { observeDeliveryTermination } from '../../src/control/delivery-terminal.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../../src/control/issue-delivery-core.mjs';
import { issueContinuationClient } from '../../src/control/issue-continuation-client.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { parseGateManifest } from '../../src/domain/delivery-core.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { dispatchDeliveryEffect, githubDeliveryEffects } from '../../src/control/delivery-effects.mjs';
import { createMergeFixture } from './merge-fixture.mjs';
import { runDeliveryCoreRecoveryScenarios } from './delivery-core-v2-recovery.mjs';

const repository = 'Example/Delivery-Core';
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
async function until(label, probe, timeoutMs = 35_000) {
  const untilAt = Date.now() + timeoutMs;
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

  async function run(issue, entries, providers, body, extra = () => ({}), terminal = 'COMPLETED', prepared = true, inputOverrides = {}, timeoutMs = 45_000) {
    const repository = inputOverrides.target?.repository ?? profile.repository;
    const manifest = parseGateManifest(entries);
    const threadId = issueTaskId(repository, issue);
    const workflowId = threadId + '-intake';
    const sourceSession = issue === 17 ? sessionId : '11111111-1111-4111-8111-1111111111' + issue;
    const taskQueue = 'xieshu-v2-' + workflowId;
    const started = await client.workflow.start('deliveryCoreV2', {workflowId, taskQueue, args: [
      {engineVersion: 'v2', workflowId: threadId, issue, repository, baseBranch: 'main', gateManifest: manifest,
        ...(prepared && {target, sessionId: sourceSession}), ...inputOverrides},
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
      activities: {...activities, ...extra(activities, {workflowId, runId, threadId, sourceSession})}});
    const timeout = Promise.withResolvers();
    const timer = setTimeout(() => timeout.reject(new Error('Case timed out: ' + issue)), timeoutMs);
    try {
      await worker.runUntil(() => Promise.race([body({handle, runId, threadId, workflowId, service}), timeout.promise]),
        {promiseCompletionTimeout: '5s'});
    } finally { clearTimeout(timer); }
    const history = await capture(handle);
    assert.equal(history.events.at(-1).eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_' + terminal);
    assert.ok(!history.events.some(event =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === 'watchIssueContinuation'));
    return history;
  }

  // Use the production GitHub adapter and gate on a local git remote, then inspect
  // the durable intent and the actual Temporal verdict. Only the external CLIs are fakes.
  for (const [issue, options, reason] of [
    [84, {mergeResponse: {httpStatus: 422}}, 'GitHub 拒绝写入 (HTTP 422)'],
    [85, {readbacks: [{state: 'closed', merged: false}]}, 'pull-request-closed-without-merge'],
    [86, {preflightOutage: true, readbacks: ['unavailable', {merged: true, mergeSha: null}, 'merged']}, null],
  ]) {
    const fixture = await createMergeFixture(options);
    try {
      const {input, approval, candidateSha, pr} = fixture;
      if (options.preflightOutage) await fixture.setCheck('unavailable');
      const observed = {...target, repository: input.repository, branch: input.branch, sha: candidateSha,
        baseSha: input.baseSha, pr};
      if (!store.get(input.repository)) store.put({profile: {...profile, repository: input.repository},
        state: 'active', onboardPlan: 'fixture-onboard'});
      const pin = issueDeliveryManifest.entries.find(entry => entry.id === 'merge-candidate');
      const adapter = {
        mergeCandidate: (bound, number, sha) => fixture.invoke('mergeCandidate', bound, number, sha),
        reconcileMerge: (...args) => fixture.invoke('reconcileMerge', ...args),
      };
      const effect = githubDeliveryEffects({githubFor: () => adapter, inputFor: () => input})[pin.id];
      const provider = {...pin, provider: pin.id,
        dispatch: (key, ctx) => dispatchDeliveryEffect(effect, key, {...ctx, approval}),
        reconcile: (key, ctx) => effect.reconcile(key, {...ctx, approval})};
      await run(issue, [pin], [provider], async ({handle, runId}) => {
        if (options.preflightOutage) {
          await until('pre-merge reads back off before the first PUT', async () =>
            (await handle.query('state')).verdict === 'read-unavailable');
          const calls = await fixture.calls();
          assert.ok(calls.length && calls.every(call => call.method === 'GET' && !call.available));
          await fixture.setCheck('passed');
        }
        if (reason) {
          const state = await until('merge needs a human', async () => {
            const current = await handle.query('state');
            return current.verdict === 'block-for-human' && current;
          });
          assert.equal(state.reason, reason);
          await handle.cancel();
          await assert.rejects(handle.result());
        } else {
          assert.equal((await handle.result()).phase, 'closed');
        }
        const intents = store.gateIntents({instanceId: runId, stage: pin.timing, targetSha: candidateSha});
        assert.equal(intents.length, 1);
        assert.equal(intents[0].state, reason ? 'failed' : 'confirmed');
        if (reason) assert.equal(intents[0].error.reason, reason);
        else assert.equal(intents[0].receipt.mergeSha, fixture.mergeSha);
        assert.equal((await fixture.calls()).filter(call => call.method === 'PUT').length, 1);
        const history = await handle.fetchHistory();
        const reads = history.events.map(event => event.activityTaskScheduledEventAttributes)
          .filter(attrs => attrs?.activityType.name === 'reconcileGateByOriginalKey');
        // A rejected PUT needs no readback. Otherwise every partial or unavailable
        // observation must be resolved against the exact original operation.
        assert.deepEqual(reads.map(attrs => JSON.parse(Buffer.from(attrs.input.payloads[1].data).toString())),
          Array(options.readbacks?.length ?? 0).fill(intents[0].operationKey));
        await Worker.runReplayHistory({workflowBundle}, history, handle.workflowId);
      }, undefined, reason ? 'CANCELED' : 'COMPLETED', true, {target: observed});
    } finally { await fixture.cleanup(); }
  }

  const checks = ['v1', 'v2'].map(version => ({...gate('check', 'readonly', version), evaluate: evidence}));
  const upstream = gate('upstream');
  const waiting = gate('waiting');
  const seen = [];
  const watcher = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const a = gate('first-effect', 'side-effect');
  const b = gate('second-effect', 'side-effect');
  const writes = [];
  const reconcile = [];
  const [versions, drift, lost] = await Promise.all([
    Promise.all(checks.map((check, index) => run(10 + index, [check], checks, async ({handle, threadId, runId}) => {
      assert.equal((await handle.result()).phase, 'closed');
      assert.ok(store.transitionEvents(threadId, runId).length >= 5);
    }))),
    run(12, [upstream, waiting], {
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
    }),
    run(13, [a, b], {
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
        ['reconcile-required', 'read-unavailable', 'pass', 'pass', 'pass']);
    }, activities => ({
      async dispatchGateOnce(context, key) {
        if (context.gate.id === a.id) return activities.dispatchGateOnce(context, key);
        assert.equal(store.transitionGateIntent(key, 'dispatched').changed, true);
        writes.push([b.id, key]);
        throw ApplicationFailure.nonRetryable('External effect applied but the Activity receipt was lost', 'VerificationRerunUncertain');
      },
    })),
  ]);
  await Promise.all([
    saveFixture('manifest-versions', {histories: versions}),
    saveFixture('target-drift', drift),
    saveFixture('lost-dispatch-receipt', lost),
  ]);

  consumeDeliveryTransitions(store);
  const check = gate('human-check');
  let green = false;
  let loseReceipt = true;
  const calls = [];
  const delayedPersistence = Promise.withResolvers();
  const persistAllowed = Promise.withResolvers();
  const outage = await run(17, [check], {[check.id]: {...check, evaluate: context => evidence(context, green ? 'pass' : 'block-for-human')}},
    async ({handle, threadId, runId, workflowId}) => {
      let httpStore = openProjectStore(filename);
      const initial = await listenCommunication(communicationService(httpStore), {port: 0});
      const offlinePort = initial.url;
      await initial.close();
      httpStore.close();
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
      const clock = new DatabaseSync(filename);
      try {
        clock.prepare('UPDATE workflow_transition_events SET recorded_at=? WHERE stream=? AND epoch=?')
          .run(new Date(Date.now() - 12 * 60 * 60_000).toISOString(), threadId, runId);
      } finally { clock.close(); }
      httpStore = openProjectStore(filename);
      let listener = await listenCommunication(communicationService(httpStore),
        {port: Number(new URL(offlinePort).port), continuation: issueContinuationClient(httpStore, {
        async openV2(reservation, action, args, updateId) {
          assert.equal(reservation.workflowId, workflowId);
          assert.equal(reservation.runId, runId);
          calls.push({action, updateId});
          if (action === 'claim' && loseReceipt) {
            loseReceipt = false;
            throw new Error('4330 stopped after committing the command and before sending it');
          }
          return handle.executeUpdate(action === 'claim' ? 'claimContinuation' : 'finishContinuation', {args: [args], updateId});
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
        const {file} = grantAccess(store, {role: 'agent', repository: repository.toLowerCase(), threadId, issue: 17, session: sessionId,
          api: listener.url, env: {XIESHU_COMMUNICATION_HOME: path.join(root, 'grants')}});
        const {token} = JSON.parse(await readFile(file, 'utf8'));
        let agent = communicationClient(listener.url, {token, session: sessionId});
        const claimBody = {id: item.id};
        await assert.rejects(agent.changeContinuation(threadId, 'claim', claimBody), {status: 503});
        assert.equal(store.continuationCommand({threadId, runId, action: 'claim', operationKey: item.id}).status, 'pending');
        await listener.close();
        httpStore.close();
        httpStore = openProjectStore(filename);
        listener = await listenCommunication(communicationService(httpStore),
          {port: Number(new URL(offlinePort).port), continuation: issueContinuationClient(httpStore)});
        agent = communicationClient(listener.url, {token, session: sessionId});
        assert.equal(httpStore.pendingContinuationCommands()[0].updateId, calls[0].updateId);
        await recoverDeliveryContinuationCommands(httpStore);
        assert.equal(httpStore.pendingContinuationCommands().length, 0);
        const claim = await agent.changeContinuation(threadId, 'claim', claimBody);
        assert.equal(claim.status, 'claimed');
        assert.deepEqual(await handle.executeUpdate('claimContinuation', {updateId: calls[0].updateId,
          args: [{...claimBody, commandKey: item.id, sessionId}]}), claim);
        assert.deepEqual(await agent.changeContinuation(threadId, 'claim', claimBody), claim);
        assert.equal(calls.length, 1);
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
      } finally { await listener.close(); httpStore.close(); }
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
  // Watch-only verdicts must replace obsolete work. Cancellation must also persist its own terminal projection.
  const first = gate('first-block');
  const second = gate('watched-check');
  let firstCleared = false;
  await run(18, [first, second], {
    [first.id]: {...first, evaluate: c => evidence(c, firstCleared ? 'pass' : 'block-for-human')},
    [second.id]: {...second, evaluate: c => evidence(c, 'wait'), watch: c => evidence(c, 'read-unavailable')},
  }, async ({handle, threadId, runId}) => {
    const prior = await until('initial actionable block', async () => (await handle.query('continuationState')).items[0]);
    consumeDeliveryTransitions(store);
    assert.equal(store.pendingWakeOutbox(threadId).length, 1);
    firstCleared = true;
    await handle.signal('recheckIssueWorktree');
    await until('read failure observed only by watch', async () => (await handle.query('state')).verdict === 'read-unavailable');
    assert.deepEqual((await handle.query('continuationState')).items, []);
    const old = await handle.executeUpdate('claimContinuation', {args: [{id: prior.id, commandKey: prior.id,
      sessionId: store.communicationThread(threadId).sessionId}]});
    assert.equal(old.status, 'blocked');
    await handle.cancel();
    await assert.rejects(handle.result());
    assert.equal(store.latestTransitionEvent(threadId, runId).payload.state.phase, 'cancelled');
    consumeDeliveryTransitions(store);
    assert.equal(store.threadDriveSnapshot(threadId).terminal, 'cancelled');
    assert.equal(store.pendingWakeOutbox(threadId).length, 0);
  }, undefined, 'CANCELED');

  let changedVerdict = 'block-for-human';
  await run(24, [check], {[check.id]: {...check, evaluate: c =>
    ({...evidence(c, changedVerdict), reason: changedVerdict === 'reject-to-author' ? 'Fix the candidate' : 'Check the binding'})}},
    async ({handle, threadId}) => {
      const before = await until('blocked item', async () => (await handle.query('continuationState')).items[0]);
      consumeDeliveryTransitions(store);
      const [wake] = store.pendingWakeOutbox(threadId);
      changedVerdict = 'reject-to-author';
      await handle.signal('recheckIssueWorktree');
      const after = await until('updated guidance', async () => {
        const [item] = (await handle.query('continuationState')).items;
        return item?.next === 'Fix the candidate' && item;
      });
      assert.notEqual(after.id, before.id);
      consumeDeliveryTransitions(store);
      assert.equal(store.wakeOutbox(threadId, wake.operationKey).status, 'settled');
      assert.deepEqual(store.pendingWakeOutbox(threadId).map(row => row.itemIds), [[after.id]]);
      changedVerdict = 'pass';
      await handle.signal('deliveryTargetChanged', {...target, baseSha: 'd'.repeat(40)});
      assert.equal((await handle.result()).phase, 'closed');
    });

  // Remaining scenarios use distinct issue/workflow IDs and do not assert global transition consumer counts,
  // so the two 30s continuation-close grace timers (issues 19 & 22) overlap with manifest/edge checks and recovery scenarios.
  const runManifestAndAdmissionChecks = async () => {
    const expectedLatestVersions = new Map([
      ['candidate-base', 'v1'],
      ['review-dispatch', 'v2'],
      ['candidate-review', 'v5'],
      ['push-initial-candidate', 'v2'],
      ['publish-candidate', 'v2'],
      ['publication-readback', 'v1'],
      ['candidate-verification', 'v2'],
      ['merge-review', 'v5'],
      ['verification-rerun', 'v1'],
      ['verified-rerun', 'v3'],
      ['merge-candidate', 'v1'],
      ['author-feedback', 'v3'],
    ]);
    assert.deepEqual(
      new Map(issueDeliveryManifest.entries.map(pin => [pin.id, pin.implementationVersion])),
      expectedLatestVersions,
    );
    const pinAt = (entry, version) => ({...entry, implementationVersion: version,
      paramsDigest: createHash('sha256').update(JSON.stringify([entry.id, version])).digest('hex')});
    const legacyV1Entries = issueDeliveryManifest.entries.map(entry => pinAt(entry, 'v1'));
    const legacyRerunV2Entries = legacyV1Entries.map(entry =>
      entry.id === 'verified-rerun' ? pinAt(entry, 'v2') : entry);
    const legacyReviewV2Entries = issueDeliveryManifest.entries.map(entry =>
      entry.id === 'review-dispatch' ? pinAt(entry, 'v1')
        : ['candidate-review', 'merge-review', 'author-feedback'].includes(entry.id) ? pinAt(entry, 'v2') : entry);
    const legacyReviewV3Entries = issueDeliveryManifest.entries.map(entry =>
      entry.id === 'review-dispatch' ? pinAt(entry, 'v1')
        : ['candidate-review', 'merge-review'].includes(entry.id) ? pinAt(entry, 'v3')
          : entry.id === 'author-feedback' ? pinAt(entry, 'v2') : entry);
    const legacyReviewV4Entries = issueDeliveryManifest.entries.map(entry =>
      entry.id === 'review-dispatch' ? pinAt(entry, 'v1')
        : ['candidate-review', 'merge-review'].includes(entry.id) ? pinAt(entry, 'v4') : entry);
    const legacyV3Providers = Object.fromEntries(legacyReviewV3Entries.map(pin => [pin.id, pin.kind === 'readonly'
      ? {...pin, evaluate: evidence}
      : {...pin, provider: pin.id, dispatch: () => applied({ok: true}), reconcile: assert.fail}]));
    await Promise.all([
      ...[
        [20, legacyV1Entries],
        [21, legacyRerunV2Entries],
        [28, legacyReviewV2Entries],
        [29, legacyReviewV3Entries],
        [90, legacyReviewV4Entries],
        [27, issueDeliveryManifest.entries],
      ].map(([issue, entries]) => {
        const manifestProviders = Object.fromEntries(entries.map(pin => [pin.id, pin.kind === 'readonly'
          ? {...pin, evaluate: evidence}
          : {...pin, provider: pin.id, dispatch: () => applied({ok: true}), reconcile: assert.fail}]));
        return run(issue, entries, manifestProviders, async ({handle}) => {
          assert.equal((await handle.result()).phase, 'closed');
        }, (_activities, {threadId, runId}) => {
          // The production factory must load all historical v1, verified-rerun@v2, review@v2/v3/v4, and latest v5/v2 pins.
          const {validateGateStage} = issueDeliveryCoreActivities({request: {workflowId: threadId, repository,
            stateRoot: root, gateManifest: parseGateManifest(entries)}, project: profile, managed: {}, filename, runId});
          return {validateGateStage};
        });
      }),
      // Startup validation rejects invalid maxReviewRounds or explicit maxReviewRounds paired with legacy review pins non-retryably.
      ...[[50, 0], [51, 21]].map(([issue, badRounds]) =>
        run(issue, [check], {[check.id]: {...check, evaluate: evidence}}, async ({handle}) => {
          await assert.rejects(handle.result(), error => error?.cause?.type === 'DeliveryCoreAdmissionRejected');
        }, undefined, 'FAILED', true, {maxReviewRounds: badRounds})),
      run(52, legacyReviewV3Entries, legacyV3Providers, async ({handle}) => {
        await assert.rejects(handle.result(), error => error?.cause?.type === 'DeliveryCoreAdmissionRejected');
      }, undefined, 'FAILED', false, {maxReviewRounds: 3}),
    ]);
  };

  const runClaimAbandonedClose = async () => {
    let cleared = false;
    await run(19, [check], {[check.id]: {...check, evaluate: c => evidence(c, cleared ? 'pass' : 'block-for-human')}},
      async ({handle, threadId, runId, service}) => {
        const item = await until('claim before close', async () => (await handle.query('continuationState')).items[0]);
        const thread = store.communicationThread(threadId);
        const actor = {role: 'agent', session: thread.sessionId};
        const continuation = issueContinuationClient(store);
        const {claim} = await continuation(thread, 'claim', {id: item.id}, actor);
        const message = await service.message(threadId, {operationKey: claim.operationKey, text: 'Result posted before closure'}, actor);
        const body = {id: item.id, operationKey: claim.operationKey, sequence: message.sequence, outcome: 'completed'};
        cleared = true;
        await handle.signal('recheckIssueWorktree');
        const end = await handle.result();
        assert.equal(end.continuation.items[0].disposition, 'continuation-abandoned');
        const late = await continuation(thread, 'result', body, actor);
        assert.equal(late.reason, 'continuation-abandoned');
        assert.deepEqual(await continuation(thread, 'result', body, actor), late);
        assert.equal(store.continuationCommand({threadId, runId, action: 'finish', operationKey: claim.operationKey}).status, 'rejected');
      }, undefined, 'COMPLETED', true, {}, 90_000);
  };

  const runClosingOutage = async () => {
    let closeWithPending = false;
    const closingOutage = await run(22, [check], {[check.id]: {...check, evaluate: c => evidence(c, closeWithPending ? 'pass' : 'block-for-human')}},
      async ({handle, threadId, runId, service}) => {
        const item = await until('claim before outage', async () => (await handle.query('continuationState')).items[0]);
        const thread = store.communicationThread(threadId);
        const actor = {role: 'agent', session: thread.sessionId};
        let claim;
        const offline = issueContinuationClient(store, {
          async openV2(_reservation, action, command, updateId) {
            if (action === 'claim') claim = (await handle.executeUpdate('claimContinuation', {updateId, args: [command]})).claim;
            throw new Error('4330 unavailable after committing the command');
          },
        });
        await assert.rejects(offline(thread, 'claim', {id: item.id}, actor), {status: 503});
        const result = await service.message(threadId, {operationKey: claim.operationKey, text: 'Ready before 4330 outage'}, actor);
        const finish = {id: item.id, operationKey: claim.operationKey, sequence: result.sequence, outcome: 'completed'};
        const equivalent = {...finish, commandKey: 'same-result-sent-again'};
        await assert.rejects(offline(thread, 'result', finish, actor), {status: 503});
        await assert.rejects(offline(thread, 'result', equivalent, actor), {status: 503});
        const finishKeys = [claim.operationKey, equivalent.commandKey].map(operationKey => ({threadId, runId, action: 'finish', operationKey}));
        const pending = finishKeys.map(key => store.continuationCommand(key));
        assert.deepEqual(pending.map(row => row.status), ['pending', 'pending']);
        assert.notEqual(pending[0].updateId, pending[1].updateId);
        closeWithPending = true;
        await handle.signal('recheckIssueWorktree');
        const ended = await handle.result();
        const settlement = ended.continuation.items[0].result;
        assert.equal(settlement.eventId, result.eventId);
        const applied = finishKeys.map(key => store.continuationCommand(key));
        assert.deepEqual(applied.map(row => row.status), ['applied', 'applied']);
        assert.deepEqual(applied.map(row => row.result), [settlement, settlement].map(result => ({status: 'settled', result})));
        assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'continuation.finished').length, 1);

        const claimKey = {threadId, runId, action: 'claim', operationKey: item.id};
        const transient = issueContinuationClient(store, {
          openV2: (_reservation, _action, _body, updateId) => readClosedContinuationUpdate({
            fetchHistory: () => handle.fetchHistory(),
            getUpdateHandle: () => ({result() { throw new Error('transient receipt poll deadline'); }}),
          }, updateId),
        });
        await assert.rejects(transient(thread, 'claim', {id: item.id}, actor), {status: 503});
        assert.equal(store.continuationCommand(claimKey).status, 'pending');
        const restored = await issueContinuationClient(store)(thread, 'claim', {id: item.id}, actor);
        assert.deepEqual(restored.claim, claim);
        assert.equal(restored.status, 'claimed');
      }, undefined, 'COMPLETED', true, {}, 90_000);
    assert.ok(closingOutage.events.some(event => event.timerFiredEventAttributes));
    assert.ok(!closingOutage.events.some(event =>
      event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name === 'finishContinuation'));
    await saveFixture('outage-continuation', {restart: outage, close: closingOutage});
  };

  const runCanceledFinish = async () => {
    const readingCanceledFinish = Promise.withResolvers();
    const releaseCanceledFinish = Promise.withResolvers();
    await run(26, [check], {[check.id]: {...check, evaluate: c => evidence(c, 'block-for-human')}},
      async ({handle, threadId, runId}) => {
        const item = await until('claim before canceling the Run', async () => (await handle.query('continuationState')).items[0]);
        const thread = store.communicationThread(threadId);
        const actor = {role: 'agent', session: thread.sessionId};
        const continuation = issueContinuationClient(store);
        const {claim} = await continuation(thread, 'claim', {id: item.id}, actor);
        // No result message matches this sequence, so cutoff settlement cannot apply the command.
        const finish = {id: item.id, operationKey: claim.operationKey, sequence: 1, outcome: 'completed'};
        const firstAttempt = assert.rejects(continuation(thread, 'result', finish, actor), {status: 503});
        try {
          await readingCanceledFinish.promise;
          await handle.cancel();
          await assert.rejects(handle.result({followRuns: false}));
          await firstAttempt;
          const key = {threadId, runId, action: 'finish', operationKey: claim.operationKey};
          const pending = store.continuationCommand(key);
          assert.equal(pending.status, 'pending');
          const {events} = await handle.fetchHistory();
          const accepted = events.find(event =>
            event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.meta?.updateId === pending.updateId);
          assert.ok(accepted);
          const receipt = events.map(event => event.workflowExecutionUpdateCompletedEventAttributes).find(receipt =>
            receipt?.acceptedEventId?.toString() === accepted.eventId.toString());
          assert.match(receipt?.outcome?.failure?.message ?? '', /activity cancelled/i);
          assert.equal(store.latestTransitionEvent(threadId, runId).payload.continuation.items[0].disposition, 'continuation-abandoned');

          const terminal = await continuation(thread, 'result', finish, actor);
          assert.deepEqual(terminal, {status: 'blocked', reason: 'continuation-abandoned'});
          assert.equal(store.continuationCommand(key).status, 'rejected');
          assert.deepEqual(store.continuationCommand(key).result, terminal);
          assert.deepEqual(await continuation(thread, 'result', finish, actor), terminal);
        } finally { releaseCanceledFinish.resolve(); }
      }, activities => ({
        async readContinuationResult(...args) {
          readingCanceledFinish.resolve();
          await releaseCanceledFinish.promise;
          return activities.readContinuationResult(...args);
        },
      }), 'CANCELED');
  };

  const runTerminatedFinish = async () => {
    const verifyingFinish = Promise.withResolvers();
    const releaseEvidence = Promise.withResolvers();
    await run(25, [check], {[check.id]: {...check, evaluate: c => evidence(c, 'block-for-human')}},
      async ({handle, threadId, runId, workflowId, service}) => {
        const item = await until('claim before terminating Run', async () => (await handle.query('continuationState')).items[0]);
        const thread = store.communicationThread(threadId);
        const actor = {role: 'agent', session: thread.sessionId};
        const continuation = issueContinuationClient(store);
        const {claim} = await continuation(thread, 'claim', {id: item.id}, actor);
        const result = await service.message(threadId, {operationKey: claim.operationKey, text: 'Result before termination'}, actor);
        const finish = {id: item.id, operationKey: claim.operationKey, sequence: result.sequence, outcome: 'completed'};
        const firstAttempt = continuation(thread, 'result', finish, actor).catch(error => error);
        try {
          await verifyingFinish.promise;
          await handle.terminate('Interrupt the accepted finish before its Activity completes');
          const {status} = await handle.describe();
          assert.equal(status.name, 'TERMINATED');
          observeDeliveryTermination(filename, {workflowId, runId, threadId, repository}, status.name);
          assert.equal((await firstAttempt).status, 503);

          const key = {threadId, runId, action: 'finish', operationKey: claim.operationKey};
          const row = store.continuationCommand(key);
          assert.equal(row.status, 'pending');
          const {events} = await handle.fetchHistory();
          assert.ok(events.some(event => event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.meta?.updateId === row.updateId));
          assert.ok(!events.some(event => event.workflowExecutionUpdateCompletedEventAttributes?.meta?.updateId === row.updateId));
          const terminal = await continuation(thread, 'result', finish, actor);
          assert.deepEqual(terminal, {status: 'blocked', reason: 'continuation-abandoned'});
          assert.equal(store.continuationCommand(key).status, 'rejected');
          assert.deepEqual(await continuation(thread, 'result', finish, actor), terminal);
        } finally { releaseEvidence.resolve(); }
      }, activities => ({
        async readContinuationResult(...args) {
          verifyingFinish.resolve();
          await releaseEvidence.promise;
          return activities.readContinuationResult(...args);
        },
      }), 'TERMINATED');
  };

  const runShortLivedRejection = async () => {
    const early = gate('early-read');
    const expiring = gate('short-lived-rejection');
    let deliveredWatch = false;
    await run(23, [early, expiring], {
      [early.id]: {...early, async evaluate(c) {
        if (deliveredWatch) await delay(2600);
        return evidence(c);
      }},
      [expiring.id]: {...expiring, evaluate: c => evidence(c, deliveredWatch ? 'pass' : 'wait'), watch(c) {
        deliveredWatch = true;
        return {...evidence(c, 'reject-to-author'), expiresAt: Date.now() + 2000};
      }},
    }, async ({handle, threadId, runId}) => {
      assert.equal((await handle.result()).phase, 'closed');
      assert.ok(deliveredWatch);
      assert.ok(!store.transitionEvents(threadId, runId).some(row =>
        ['reject-to-author', 'read-unavailable'].includes(row.payload.state.verdict)));
    });
  };

  const coreStageResults = await Promise.allSettled([
    runClaimAbandonedClose(),
    runClosingOutage(),
    (async () => {
      await runManifestAndAdmissionChecks();
      await Promise.all([
        runCanceledFinish(),
        runTerminatedFinish(),
        runShortLivedRejection(),
      ]);
    })(),
  ]);
  const coreStageFailure = coreStageResults.find(result => result.status === 'rejected');
  if (coreStageFailure) throw coreStageFailure.reason;

  await runDeliveryCoreRecoveryScenarios({run, target, until, store, address, workflowBundle, openPort, filename, repository, client, native});
  console.log('deliveryCoreV2: original Runs passed manifest coexistence, target drift, original-key recovery and offline continuation');
} finally {
  await connection?.close();
  await native?.close();
  server.kill('SIGTERM');
  await stopped.catch(() => {});
  store.close();
  await rm(root, {recursive: true, force: true});
}
