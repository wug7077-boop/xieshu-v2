import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { historyToJSON } from '@temporalio/common/lib/proto-utils';
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { deliveryCoreActivities } from '../../src/control/delivery-core-activities.mjs';
import { issueDeliveryManifest } from '../../src/control/issue-delivery-core.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { parseGateManifest } from '../../src/domain/delivery-core.mjs';
import { createDeliveryCoreFixture } from './delivery-core-v2-experiment-fixture.mjs';

const scenarios = [
  'publish-green', 'publish-repair', 'publish-duplicate', 'publish-ambiguous', 'publish-repair-readback',
  'merge-receipt-lost', 'create-pr-receipt-lost', 'initial-push-receipt-lost', 'known-pr-readback-unavailable', 'approved-ci-pending',
];
const stages = ['pre-publish', 'candidate', 'feedback', 'pre-merge'];
const capture = process.env.XIESHU_LAB_CAPTURE_DIR;
const applied = receipt => ({status: 'applied', receipt});
const readback = receipt => {
  if (receipt.status === 'confirmed') return applied(receipt);
  if (receipt.reason?.includes('unavailable')) throw new Error(receipt.reason);
  return {status: 'pending'};
};

async function until(label, probe) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

function fixtureProviders(fixture) {
  const {invoke, scope} = fixture;
  const readChecks = result => {
    const {status, checkUrl, verification} = result;
    const verdict = {passed: 'pass', failed: 'reject-to-author', pending: 'wait',
      stale: 'block-for-human', 'read-unavailable': 'read-unavailable'}[status];
    return {verdict, reason: 'ci-' + status, receipt: {status, checkUrl, ...verification}};
  };
  const reads = {
    'candidate-base': async context => await scope(context)
      ? {verdict: 'pass'} : {verdict: 'block-for-human', reason: 'candidate-path-out-of-scope'},
    'publication-readback': async ({target}) => {
      const receipt = await invoke('confirmCreatedPublication', target.sha, target.pr);
      return {verdict: {confirmed: 'pass', pending: 'read-unavailable', conflict: 'block-for-human'}[receipt.status], receipt};
    },
    'candidate-verification': async ({target}) => readChecks(await invoke('inspectCandidate', target.pr, target.sha)),
    'verified-rerun': async ({target, verification}) =>
      readChecks(await invoke('inspectVerificationRerun', target.pr, target.sha, verification, {preserveReadFailure: true})),
  };
  const repairFor = ({target, previousPublication}) => target.pr && {
    pr: target.pr, previousSha: previousPublication.sha,
  };
  const effects = {
    'push-initial-candidate': {
      dispatch: async (_key, {target}) => applied(target.pr ? {head: target.sha, observedPr: target.pr}
        : await invoke('pushInitialCandidate', target.sha)),
      async reconcile(_key, {target}) {
        const receipt = await invoke('reconcileInitialPush', target.sha);
        return readback({...receipt, head: receipt.remoteHead});
      },
    },
    'publish-candidate': {
      async dispatch(_key, context) {
        const {target, stageOutcomes} = context;
        const repair = repairFor(context) || undefined;
        const receipt = await (repair ? invoke('publishCandidate', target.sha, repair) :
          invoke('publishCandidate', target.sha, null, {...stageOutcomes['push-initial-candidate'].receipt, recordCreatedPr: true}));
        return applied(receipt.status === 'created' ? {...receipt, head: target.sha} : receipt);
      },
      async reconcile(_key, context) {
        const {target} = context;
        return readback(await (target.pr
          ? invoke('reconcilePublication', target.sha, repairFor(context))
          : invoke('reconcileInitialPublication', target.sha)));
      },
    },
    'verification-rerun': {
      dispatch: async (_key, {target, approval, verification}) =>
        applied(await invoke('requestVerificationRerun', approval, target.pr, target.sha, verification)),
      async reconcile(_key, {target, verification}) {
        const {github} = await fixture.transport();
        const confirmed = github.find(row => row.ok && row.action === 'rerun-check' && row.pr === target.pr &&
          row.sha === target.sha && row.attempt === verification.attempt + 1);
        return confirmed ? applied({runId: verification.runId, expectedAttempt: confirmed.attempt}) : {status: 'pending'};
      },
    },
    'merge-candidate': {
      dispatch: async (_key, {approval, verification}) => applied(await fixture.merge(approval, verification)),
      reconcile: async (_key, {approval}) => readback(await fixture.reconcileMerge(approval)),
    },
    'author-feedback': {
      async dispatch(key, {target, feedback: cause, task}) {
        assert.equal(cause.verdict, 'reject-to-author');
        return applied(await fixture.sendFeedback({key, pr: target.pr, sha: target.sha, sessionId: task.input.sessionId}));
      },
      async reconcile(key) {
        const receipt = await fixture.readFeedback(key);
        return receipt ? applied(receipt) : {status: 'pending'};
      },
    },
  };
  return issueDeliveryManifest.entries.filter(({id}) => reads[id] || effects[id]).map(gate => {
    if (gate.kind === 'side-effect') return {...gate, provider: gate.id, ...effects[gate.id]};
    const evaluate = async context => ({...context.target, evidenceId: gate.id, ...await reads[gate.id](context)});
    return {...gate, evaluate, async watch(context) {
      await delay(200, undefined, {signal: context.cancellationSignal});
      return evaluate(context);
    }};
  });
}

async function runScenario({scenario, client, connection, workflowBundle, root}) {
  const fixture = await createDeliveryCoreFixture(scenario);
  const {input, pr, previousSha, candidateSha, fault} = fixture;
  const firstSha = fixture.repair ? previousSha : candidateSha;
  const threadId = scenario;
  const workflowId = threadId + '-intake';
  const taskQueue = 'experiment-' + scenario;
  const filename = path.join(root, scenario + '.sqlite');
  const store = openProjectStore(filename);
  let stopWorker, startRunId;
  try {
    await fixture.select(firstSha);
    const providers = fixtureProviders(fixture);
    const manifest = parseGateManifest(providers.map(({timing, id, kind, implementationVersion, paramsDigest}) =>
      ({timing, id, kind, implementationVersion, paramsDigest})));
    const start = await client.workflow.start('deliveryCoreV2', {workflowId, taskQueue, args: [
      {engineVersion: 'v2', workflowId: threadId, repository: input.repository, baseBranch: input.baseBranch, gateManifest: manifest},
    ]});
    const runId = startRunId = start.firstExecutionRunId;
    const handle = client.workflow.getHandle(workflowId, runId);
    const activities = deliveryCoreActivities({filename, workflowId, runId, threadId, repository: input.repository, manifest, providers});
    const target = {repository: input.repository, branch: input.branch, pr: null, sha: firstSha,
      baseSha: input.baseSha, policyDigest: 'fixture-scope', reportId: 'fixture-report-1'};
    let sample = target;
    let watchCursor;
    async function sampleCandidate(_task, prior) {
      watchCursor = prior;
      const read = () => ({...sample, pr: prior?.pr ?? null});
      await watchForChange(read, prior, {intervalMs: 50});
      return read();
    }
    async function startWorker(identity) {
      const worker = await Worker.create({connection, taskQueue, workflowBundle, identity,
        activities: {...activities, planIssueWorkspace: () => ({operationId: threadId}),
          launchIssueWorkspace: () => ({status: 'bound', binding: {input, receipt: {}}}),
          bindDeliveryCore: () => ({sessionId: input.sessionId}), watchDeliveryTarget: sampleCandidate},
        maxHeartbeatThrottleInterval: '1 second', shutdownGraceTime: '1 second',
      });
      const running = worker.run();
      // Cleanup awaits the same promise and observes SDK failures.
      running.catch(() => {});
      stopWorker = async () => {
        if (worker.getState() === 'RUNNING') worker.shutdown();
        await running;
      };
    }
    const firstWorker = 'fixture-' + scenario + '-first';
    const resumedWorker = 'fixture-' + scenario + '-resumed';
    await startWorker(firstWorker);

    const waitState = (label, matches) => until(label, async () => {
      const state = await handle.query('state');
      return matches(state) && state;
    });
    const shas = [...new Set([firstSha, candidateSha])];
    const intents = () => stages.flatMap(stage => shas.flatMap(targetSha => store.gateIntents({instanceId: runId, stage, targetSha})));
    const forGate = gate => intents().filter(intent => intent.gateId === gate);
    const waitGate = (gateId, verdict) => waitState(gateId + ' ' + verdict,
      state => state.gateId === gateId && state.verdict === verdict);
    async function recover(gate, {nextWrite, whilePending} = {}) {
      await waitGate(gate, whilePending ? 'reconcile-required' : 'read-unavailable');
      const pending = forGate(gate).find(intent => intent.state === 'reconcile-required');
      assert.ok(pending, 'the original intent is durably awaiting readback');
      const waitPendingRead = identity =>
        until('a completed readback still pending under the original key by ' + identity, async () => {
          const {events} = await handle.fetchHistory();
          const readIds = new Set(events.filter(event =>
            event.activityTaskScheduledEventAttributes?.activityType.name === 'reconcileGateByOriginalKey').map(event => String(event.eventId)));
          return events.some(event => {
            const attrs = event.activityTaskCompletedEventAttributes;
            if (attrs?.identity !== identity || !readIds.has(String(attrs.scheduledEventId))) return false;
            const result = JSON.parse(Buffer.from(attrs.result.payloads[0].data).toString());
            return result.operationKey === pending.operationKey && result.verdict === 'reconcile-required';
          });
        });
      if (whilePending) await waitPendingRead(firstWorker);
      const {github} = await fixture.transport();
      if (nextWrite) assert.ok(!github.some(row => row.action === nextWrite));
      await stopWorker();
      if (!whilePending) await fixture.release();
      await startWorker(resumedWorker);
      await handle.signal('recheckIssueWorktree');
      if (whilePending) {
        await waitPendingRead(resumedWorker);
        await whilePending();
        await fixture.release();
        await handle.signal('recheckIssueWorktree');
      }
      await until('confirmation under the original operation key', () => store.gateIntent(pending.operationKey)?.state === 'confirmed');
      assert.equal((await handle.describe()).runId, runId);
    }

    if (fault === 'push-reply') await recover('push-initial-candidate', {nextWrite: 'create-pr'});
    if (fault === 'create-reply') await recover('publish-candidate', {nextWrite: 'rerun-check'});
    if (fault === 'pr-details') {
      const waiting = await waitGate('publication-readback', 'read-unavailable');
      assert.equal(waiting.pr, pr);
      const [publication] = forGate('publish-candidate');
      assert.equal(publication.state, 'confirmed');
      assert.equal(publication.receipt.pr, pr);
      await fixture.release();
    }
    if (fixture.repair) {
      if (fault === 'feedback-reply') await recover('author-feedback', {async whilePending() {
        const sends = await fixture.feedback();
        assert.equal(sends.length, 1);
        assert.equal(sends[0].receiptLost, true);
      }});
      const original = await until('the original feedback receipt', () =>
        forGate('author-feedback').find(intent => intent.state === 'confirmed'));
      const sends = await fixture.feedback();
      assert.deepEqual(sends, [{key: original.operationKey, messageId: original.receipt.messageId,
        pr, sha: firstSha, sessionId: input.sessionId, receiptLost: fault === 'feedback-reply'}]);
      assert.equal(await fixture.remoteHead(), firstSha);
      if (scenario === 'publish-duplicate') {
        const rejected = await waitGate('candidate-verification', 'reject-to-author');
        const publications = forGate('publish-candidate');
        sample = {...target, reportId: 'fixture-report-duplicate'};
        await until('a second report of the failed SHA', () => watchCursor?.reportId === sample.reportId);
        assert.deepEqual(await handle.query('state'), rejected);
        assert.equal(rejected.pr, pr);
        assert.deepEqual(forGate('publish-candidate'), publications);
        assert.deepEqual(forGate('author-feedback'), [original]);
        assert.deepEqual(await fixture.feedback(), sends);
      }
      await fixture.select(candidateSha);
      sample = {...target, sha: candidateSha, reportId: 'fixture-report-2'};
      if (fault === 'repair-reply') await recover('publish-candidate', {nextWrite: 'rerun-check', async whilePending() {
        const {github} = await fixture.transport();
        assert.equal(await fixture.remoteHead(), candidateSha);
        assert.ok(github.some(row => row.action === 'pull' && row.ok && row.pr === pr &&
          row.sha === firstSha && row.remoteHead === candidateSha));
        assert.ok(!github.some(row => row.action === 'check' && row.sha === candidateSha));
      }});
    }

    const ready = await waitState('approval for the exact published head', row => row.phase === 'awaiting-approval' && row.sha === candidateSha);
    assert.equal(ready.pr, pr);
    assert.equal(await fixture.remoteHead(), candidateSha);
    const approval = {repository: input.repository, pr, sha: candidateSha, decisionId: scenario + '-approval'};
    await fixture.saveApproval(approval);
    await assert.rejects(handle.executeUpdate('approve', {args: [{...approval, pr: pr + 1}]}));
    assert.deepEqual(await handle.executeUpdate('approve', {args: [approval]}), {status: 'accepted', pr, sha: candidateSha});
    if (fault === 'rerun-pending') {
      const pending = await waitGate('verified-rerun', 'wait');
      assert.equal(pending.phase, 'rechecking-for-merge');
      assert.deepEqual(forGate('merge-candidate'), []);
      await fixture.release();
    }
    if (fault === 'merge-reply') await recover('merge-candidate');
    await until('merged result', async () => (await handle.describe()).status.name === 'COMPLETED');
    const state = await handle.result();
    assert.equal(state.phase, 'merged');
    assert.match(state.mergeSha, /^[a-f0-9]{40}$/);
    assert.equal(state.target.sha, candidateSha);

    const transport = await fixture.transport();
    const calls = action => transport.github.filter(row => row.action === action);
    const pushes = transport.git.filter(row => row.args[0] === 'push');
    const feedback = await fixture.feedback();
    assert.equal(feedback.length, fixture.repair ? 1 : 0);
    assert.equal(pushes.length, fixture.repair ? 2 : 1);
    for (const action of ['create-pr', 'rerun-check', 'merge-pr']) assert.equal(calls(action).length, 1);
    const [merge] = calls('merge-pr');
    assert.deepEqual({pr: merge.pr, sha: merge.requestedSha, mergeSha: merge.mergeSha},
      {pr, sha: candidateSha, mergeSha: state.mergeSha});
    if (fault === 'repair-reply') {
      const {github} = transport;
      const stale = github.findIndex(row => row.action === 'pull' && row.ok && row.sha === firstSha && row.remoteHead === candidateSha);
      const current = github.findIndex(row => row.action === 'pull' && row.ok && row.sha === candidateSha);
      const check = github.findIndex(row => row.action === 'check' && row.sha === candidateSha);
      assert.ok(stale >= 0 && stale < current && current < check);
    }
    const history = JSON.parse(historyToJSON(await handle.fetchHistory()));
    const record = {scenario, verdict: 'passed', history, state,
      deliveryCore: {scenarioVersion: 2, intents: intents(), transport, feedback}};
    if (capture) await writeFile(path.join(capture, scenario + '.json'), JSON.stringify(record) + '\n');
    console.log(scenario + ' ' + state.phase);
  } catch (error) {
    const latest = startRunId && store.transitionEvents(threadId, startRunId).at(-1);
    if (latest) console.error('Last workflow state:', latest.payload.state);
    throw error;
  } finally {
    try { await stopWorker?.(); }
    finally {
      store.close();
      await fixture.cleanup();
    }
  }
}

const selected = process.argv.slice(2);
assert.ok(selected.every(scenario => scenarios.includes(scenario)), 'Unknown experiment scenario');
const root = await mkdtemp(path.join(tmpdir(), 'xieshu-core-experiment-'));
const listener = net.createServer();
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const {port} = listener.address();
await new Promise(resolve => listener.close(resolve));
const address = '127.0.0.1:' + port;
const server = spawn(process.env.TEMPORAL_CLI ?? 'temporal',
  ['server', 'start-dev', '--headless', '--ip', '127.0.0.1', '--port', String(port)], {stdio: ['ignore', 'inherit', 'inherit']});
const stopped = once(server, 'exit');
let clientConnection, connection;
try {
  clientConnection = await Connection.connect({address, connectTimeout: '30s'});
  connection = await NativeConnection.connect({address});
  const client = new Client({connection});
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL('../../src/engine/delivery-core-v2.ts', import.meta.url)),
  });
  for (const scenario of selected.length ? selected : scenarios) {
    await runScenario({scenario, client, connection, workflowBundle, root});
  }
} finally {
  await connection?.close();
  await clientConnection?.close();
  server.kill();
  await stopped;
  await rm(root, {recursive: true, force: true});
}
