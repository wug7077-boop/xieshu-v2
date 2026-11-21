'use strict';

// Copy this file to the product's test/integration/ directory. It deliberately
// points Worker directly at ../../src/engine/auto-workflow.ts.
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runCommand = promisify(execFile);
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Client, Connection } = require('@temporalio/client');
const { NativeConnection, Worker } = require('@temporalio/worker');
const proto = require('@temporalio/proto');
const { activityInfo } = require('@temporalio/activity');
const adapters = import('./measured-activities.mjs');

const workflowPath = path.resolve(__dirname, '../../src/engine/auto-workflow.ts');
const baseSha = '0'.repeat(40);
const sha = { green: 'a'.repeat(40), fail: 'b'.repeat(40), repaired: 'c'.repeat(40), duplicate: 'd'.repeat(40), ambiguous: 'e'.repeat(40) };
const scenarios = new Map();
const captureDir = process.env.XIESHU_LAB_CAPTURE_DIR;
const failures = [];
let server;
let serverError;
let connection;
let client;
let scratch;
let temporalAddress;

function pickPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}
async function waitForServer(port) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Temporal CLI exited (${server.exitCode})${serverError ? `: ${serverError.message}` : ''}; port=${port}`);
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(); });
        socket.once('error', reject);
      });
      return;
    } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  throw new Error(`Timed out waiting for local Temporal CLI; port=${port}; cli=${process.env.TEMPORAL_CLI || 'temporal'}`);
}
function scenario(id) {
  if (!scenarios.has(id)) scenarios.set(id, { candidates: 0, feedback: [], published: [], inspections: 0, observations: {}, recoveryObservations: [], transportLedger: new Map() });
  return scenarios.get(id);
}
const activities = {
  async readCandidate(input, previousSha) {
    const s = scenario(input.workflowId);
    s.candidates++;
    const proposed = {
      'publish-green': sha.green,
      'publish-repair': previousSha === sha.fail ? sha.repaired : sha.fail,
      'publish-duplicate': sha.duplicate,
      'publish-ambiguous': s.repairReady && previousSha === sha.ambiguous ? sha.repaired : sha.ambiguous,
    }[input.workflowId];
    const observations = s.observations[activityInfo().activityId] = [];
    return (await adapters).observedCandidate(input,previousSha,proposed,observations);
  },
  async inspectCandidate(input, pr, candidateSha) {
    const s = scenario(input.workflowId);
    s.inspections++;
    const failed = (input.workflowId === 'publish-repair' && candidateSha === sha.fail) ||
      (input.workflowId === 'publish-ambiguous' && candidateSha === sha.ambiguous) || input.workflowId === 'publish-duplicate';
    const status = failed ? 'failed' : 'passed';
    return { status, head: candidateSha, checkUrl: `https://ci.example.invalid/${input.workflowId}/${candidateSha}`, summary: 'local mock verdict' };
  },
  async publishCandidate(input, candidateSha, repair) {
    const { published } = scenario(input.workflowId);
    if (repair !== undefined) assert.deepEqual(repair, { pr: 42, previousSha: published.at(-1) });
    published.push(candidateSha);
    return { pr: 42, head: candidateSha };
  },
  async sendFeedback(input, feedback) {
    const s = scenario(input.workflowId);
    s.feedback.push({ ...feedback });
    const observations = s.observations[activityInfo().activityId] = [];
    try {
      return await (await adapters).observedFeedback(input, feedback, observations, s.transportLedger, {
        phase: 'initial', loseAcknowledgement: input.workflowId === 'publish-ambiguous',
      });
    } catch (error) {
      if (s.restartGate) {
        s.restartGate.committed.resolve({ activityId: activityInfo().activityId, error });
        await s.restartGate.release.promise;
      }
      throw error;
    }
  },
  async reconcileFeedback(input, feedback) {
    const s = scenario(input.workflowId);
    assert.deepEqual(feedback, s.feedback[0], 'readback must use the exact original operation');
    const id = activityInfo().activityId;
    const observations = s.observations[id] = [];
    s.readbackActivityIds.push(id);
    if (s.readbackGate) await s.readbackGate.promise;
    return (await adapters).observedFeedback(input, feedback, observations, s.transportLedger, {
      phase: 'post-restart', readOnly: true, feedbackVisibleInHistory: s.feedbackVisible,
    });
  },
  async mergeCandidate(args, pr, candidateSha) {
    const observations = scenario(args.workflowId).observations[activityInfo().activityId] = [];
    await (await adapters).observedMergeGate(args,pr,candidateSha,observations);
    return { mergeSha: '9'.repeat(40) };
  },
};

async function startWorker(id, identity = `fixture-${id}-first`) {
  const taskQueue = `xieshu-v2-${id}`;
  const native = await NativeConnection.connect({ address: temporalAddress });
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath: workflowPath, activities, identity });
  const runPromise = worker.run();
  return {
    identity,
    async stop() {
      worker.shutdown();
      await runPromise;
      await native.close();
    },
  };
}
function input(id) {
  return { workflowId: id, repository: 'local/mock', branch: 'topic', baseBranch: 'main', workspaceIdentity: 'local-test', sessionId: '00000000-0000-4000-8000-000000000011', baseSha, maxRepairs: 1 };
}
async function startWorkflow(id) {
  return client.workflow.start('autoSinglePr', { workflowId: id, taskQueue: `xieshu-v2-${id}`, args: [input(id)] });
}
async function waitFor(handle, predicate, capture) {
  const deadline = Date.now() + 30000;
  let lastQueryError;
  while (Date.now() < deadline) {
    try {
      const state = await handle.query('state');
      capture.state = state;
      lastQueryError = undefined;
      if (predicate(state)) return state;
    } catch (error) {
      lastQueryError = briefError(error);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`workflow state timeout; lastState=${JSON.stringify(capture.state)}${lastQueryError ? `; lastQueryError=${lastQueryError}` : ''}`);
}
async function approve(handle, id, candidateSha, capture) {
  const updatePromise = handle.executeUpdate('approve', { args: [{ repository: 'local/mock', pr: 42, sha: candidateSha, decisionId: `${id}-approval` }] });
  const resultPromise = handle.result().then(result => { capture.result = result; return result; });
  const [updateResult, result] = await Promise.all([updatePromise, resultPromise]);
  assert.equal(updateResult.mergeSha, '9'.repeat(40));
  capture.state = result;
  assert.equal(result.phase, 'merged');
}
function briefError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 500);
}
function historyJson(history) {
  const json = proto.temporal.api.history.v1.History.toObject(history, {
    enums: String,
    bytes: String,
    longs: String,
  });
  if (!json || !Array.isArray(json.events)) throw new Error('Temporal history did not convert to { events: [...] }');
  for (const event of json.events) {
    if (typeof event.eventType !== 'string') throw new Error(`History event ${event.eventId} has a non-string eventType`);
  }
  return { events: json.events };
}
async function fetchState(capture) {
  if (capture.handle) {
    try {
      capture.state = await capture.handle.query('state');
      return capture.state;
    } catch { /* completed or intentionally closed executions may no longer answer queries */ }
  }
  return capture.result ?? capture.state ?? null;
}
async function readCaptureSnapshot(capture) {
  let history = null;
  if (capture.handle) {
    try {
      history = historyJson(await capture.handle.fetchHistory());
    } catch (error) {
      capture.historyError = `history capture failed: ${briefError(error)}`;
    }
  }
  const state = await fetchState(capture);
  return { state: state ?? null, history };
}
async function saveCapture(id, verdict, snapshot, errorText) {
  if (!captureDir) return;
  await fs.mkdir(captureDir, { recursive: true });
  const artifact = { scenario: id, verdict, state: snapshot.state, history: snapshot.history, adapterObservations:scenario(id).observations, recoveryObservations: scenario(id).recoveryObservations };
  if (scenario(id).runId) {
    artifact.workflowId = id;
    artifact.runId = scenario(id).runId;
  }
  if (errorText) artifact.error = errorText.slice(0, 1000);
  await fs.writeFile(path.join(captureDir, `${id}.json`), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
}
async function run(id, label, fn, options = {}) {
  const capture = { state: null, result: null, handle: null, worker: null };
  let errorText;
  try {
    await fn(capture);
  } catch (error) {
    errorText = briefError(error);
    failures.push({ scenario: id, error: errorText });
  }

  // Collect state and full history while the execution is still open. This is
  // essential for duplicate's explicit local drill cleanup below.
  let snapshot = { state: capture.result ?? capture.state ?? null, history: null };
  if (captureDir) {
    try { snapshot = await readCaptureSnapshot(capture); }
    catch (error) {
      const captureError = `snapshot failed: ${briefError(error)}`;
      errorText = [errorText, captureError].filter(Boolean).join('; ');
      failures.push({ scenario: id, error: captureError });
    }
    if (capture.historyError) {
      errorText = [errorText, capture.historyError].filter(Boolean).join('; ');
      failures.push({ scenario: id, error: capture.historyError });
    }
  }

  if (options.drillCleanup && capture.handle) {
    try {
      // This handle belongs only to this script's random-port, disposable local service.
      await capture.handle.terminate('bounded duplicate-feedback drill cleanup');
      options.drillCleanupCompleted = true;
    } catch (error) {
      errorText = [errorText, `drill cleanup failed: ${briefError(error)}`].filter(Boolean).join('; ');
      failures.push({ scenario: id, error: errorText });
    }
  }

  if (captureDir) {
    const cleanupNote = options.drillCleanupCompleted
      ? 'drill cleanup: local disposable workflow intentionally terminated after capturing the pre-termination business state and history'
      : undefined;
    try {
      await saveCapture(id, errorText ? 'failed' : 'passed', snapshot, [errorText, cleanupNote].filter(Boolean).join('; ') || undefined);
    } catch (error) {
      const captureError = `capture failed: ${briefError(error)}`;
      errorText = [errorText, captureError].filter(Boolean).join('; ');
      failures.push({ scenario: id, error: captureError });
      console.error(`not ok - ${id}: ${captureError}`);
    }
  }

  // Artifacts are durable before worker teardown so an assertion failure still
  // leaves the latest state and available history for offline replay/diagnosis.
  if (capture.worker) {
    try { await capture.worker.stop(); }
    catch (error) {
      const stopError = `worker teardown failed: ${briefError(error)}`;
      failures.push({ scenario: id, error: stopError });
      console.error(`not ok - ${id}: ${stopError}`);
    }
  }

  if (errorText) console.error(`not ok - ${id}: ${errorText}`);
  else console.log(`ok - ${label}`);
}

async function verifyWorkflowReadback(capture, scenarioState, feedback, sent, common) {
  const { handle } = capture;
  const { workflowId } = handle;
  const update = (candidateSha) => handle.executeUpdate('reconcileFeedback', { args: [candidateSha] });
  const readbackIds = scenarioState.readbackActivityIds;
  await assert.rejects(update(sha.green), { name: 'WorkflowUpdateFailedError' });
  assert.equal(readbackIds.length, 0, 'a stale SHA must be rejected before Activity dispatch');

  for (const visible of [false, true]) {
    scenarioState.feedbackVisible = visible;
    const before = scenarioState.transportLedger.get(`${workflowId}\0${feedback.key}`).sendCount;
    if (!visible) {
      // Two distinct requests are accepted while the same read Activity is in flight.
      scenarioState.readbackGate = Promise.withResolvers();
      let updates;
      try {
        updates = await Promise.all([1, 2].map(() => handle.startUpdate('reconcileFeedback', {
          args: [feedback.sha], waitForStage: 'ACCEPTED',
        })));
      } finally {
        scenarioState.readbackGate.resolve();
        scenarioState.readbackGate = null;
      }
      for (const result of await Promise.all(updates.map(entry => entry.result()))) {
        assert.deepEqual(result, { status: 'pending' });
      }
    } else {
      const { stdout } = await runCommand(process.execPath, [
        path.resolve(__dirname, '../../bin/delivery.mjs'), 'reconcile-feedback', workflowId, feedback.sha,
      ], { env: { ...process.env, TEMPORAL_ADDRESS: temporalAddress }, timeout: 30_000 });
      const reply = JSON.parse(stdout);
      assert.equal(reply.workflowId, workflowId);
      assert.deepEqual(reply.result, { status: 'confirmed', messageId: sent.messageId });
    }
    assert.equal(readbackIds.length, visible ? 2 : 1);
    const readbackActivityId = readbackIds.at(-1);
    const details = scenarioState.observations[readbackActivityId];
    assert.ok(!details.some(step => step.title === 'Orca 外部反馈传输'), 'readback attempted a new external send');
    const after = details.at(-1).output;
    assert.equal(after.operationId, sent.operationId);
    assert.equal(before, 1);
    assert.equal(after.sendCount, before);
    assert.equal(after.historyBodyMatched, visible);
    assert.equal(after.historyMessageMatched, visible);
    assert.equal(after.status, visible ? 'complete' : 'pending');
    const state = await waitFor(handle, state => state.phase === (visible ? 'awaiting-repair-candidate' : 'awaiting-feedback-reconciliation'), capture);
    assert.equal(state.sha, feedback.sha);
    assert.equal(state.feedback, visible ? sent.messageId : null);
    scenarioState.recoveryObservations.push({
      title: '沿原操作键核对反馈回执', operationKey: feedback.key,
      output: { ...common, phase: state.phase, readbackActivityId, status: after.status, sendCountBefore: before,
        sendCount: after.sendCount, historyBodyMatched: after.historyBodyMatched, messageIdMatched: after.historyMessageMatched },
    });
  }
  scenarioState.repairReady = true;
  const ready = await waitFor(handle, state => state.phase === 'awaiting-approval', capture);
  assert.equal(ready.sha, sha.repaired);
  assert.equal(ready.attempt, 2);
  assert.equal(ready.pr, 42);
  await assert.rejects(update(feedback.sha), { name: 'WorkflowUpdateFailedError' });
  await assert.rejects(handle.executeUpdate('approve', { args: [{
    repository: 'local/mock', pr: 42, sha: feedback.sha, decisionId: 'old-candidate',
  }] }), { name: 'WorkflowUpdateFailedError' });
  assert.equal(readbackIds.length, 2);
  await approve(handle, workflowId, sha.repaired, capture);
  const completed = await handle.describe();
  assert.equal(completed.runId, scenarioState.runId);
  assert.equal(completed.status.name, 'COMPLETED');
  assert.deepEqual(scenarioState.published, [feedback.sha, sha.repaired]);
  assert.equal(scenarioState.feedback.length, 1);
  assert.equal(scenarioState.transportLedger.size, 1);
  assert.equal(scenarioState.transportLedger.get(`${workflowId}\0${feedback.key}`).sendCount, 1);
  const { events } = historyJson(await handle.fetchHistory());
  const schedules = events.map(event => event.activityTaskScheduledEventAttributes).filter(Boolean);
  for (const [name, count] of [['sendFeedback', 1], ['reconcileFeedback', 2], ['mergeCandidate', 1]]) {
    assert.equal(schedules.filter(attrs => attrs.activityType.name === name).length, count, name);
  }
}

async function main() {
  if (!require('node:fs').existsSync(workflowPath)) throw new Error(`Workflow source not found: ${workflowPath}`);
  const temporalCli = process.env.TEMPORAL_CLI || 'temporal';
  const port = await pickPort();
  temporalAddress = `127.0.0.1:${port}`;
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-single-pr-temporal-'));
  process.env.V2_RECEIPT_DIR = path.join(scratch, 'receipts');
  server = spawn(temporalCli, ['server', 'start-dev', '--headless', '--port', String(port), '--db-filename', path.join(scratch, 'temporal.sqlite')], { stdio: 'ignore' });
  server.once('error', error => { serverError = error; });
  await waitForServer(port);
  connection = await Connection.connect({ address: temporalAddress });
  client = new Client({ connection });

  await run('publish-green', 'initial green candidate and approval merge', async capture => {
    capture.worker = await startWorker('publish-green');
    capture.handle = await startWorkflow('publish-green');
    const state = await waitFor(capture.handle, s => s.phase === 'awaiting-approval', capture);
    assert.equal(state.sha, sha.green);
    await approve(capture.handle, 'publish-green', sha.green, capture);
  });

  await run('publish-repair', 'failed candidate receives one feedback and repaired candidate passes', async capture => {
    capture.worker = await startWorker('publish-repair');
    capture.handle = await startWorkflow('publish-repair');
    const state = await waitFor(capture.handle, s => s.phase === 'awaiting-approval', capture);
    assert.equal(state.sha, sha.repaired);
    assert.equal(state.attempt, 2);
    assert.equal(scenario('publish-repair').feedback.length, 1);
    assert.equal(scenario('publish-repair').feedback[0].key, `publish-repair:${sha.fail}:https://ci.example.invalid/publish-repair/${sha.fail}`);
    await approve(capture.handle, 'publish-repair', sha.repaired, capture);
  });

  await run('publish-duplicate', 'same failed SHA does not send duplicate feedback', async capture => {
    capture.worker = await startWorker('publish-duplicate');
    capture.handle = await startWorkflow('publish-duplicate');
    await waitFor(capture.handle, s => s.phase === 'awaiting-repair-candidate', capture);
    await new Promise(resolve => setTimeout(resolve, 5200));
    capture.state = await capture.handle.query('state');
    assert.equal(capture.state.phase, 'awaiting-repair-candidate');
    assert.equal(scenario('publish-duplicate').feedback.length, 1);
  }, { drillCleanup: true });

  await run('publish-ambiguous', 'ambiguous feedback write is not repeated and requires reconciliation', async capture => {
    const id = 'publish-ambiguous';
    const s = scenario(id);
    s.readbackActivityIds = [];
    s.restartGate = { committed: Promise.withResolvers(), release: Promise.withResolvers() };
    capture.worker = await startWorker(id);
    const firstIdentity = capture.worker.identity;
    const resumedIdentity = `fixture-${id}-resumed`;
    let timer, activityId;
    try {
      capture.handle = await startWorkflow(id);
      s.runId = capture.handle.firstExecutionRunId;
      assert.ok(s.runId);
      // Hold the failed Activity response until the first Worker stops polling.
      const committed = await Promise.race([s.restartGate.committed.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for committed feedback')), 30000);
      })]);
      assert.match(committed.error.message, /simulated feedback sent but acknowledgement was lost/);
      activityId = committed.activityId;
      const stopping = capture.worker.stop();
      s.restartGate.release.resolve();
      await stopping;
      capture.worker = null;
    } finally {
      clearTimeout(timer);
      s.restartGate.release.resolve();
    }
    capture.worker = await startWorker(id, resumedIdentity);
    // An older product closed at the uncertainty boundary. New executions must stay
    // open on their original Run so the operator's readback goes through the Workflow.
    const { observedFeedback, supportsFeedbackReconciliation } = await adapters;
    const expectedPhase = supportsFeedbackReconciliation ? 'awaiting-feedback-reconciliation' : 'reconciliation-required';
    const state = await waitFor(capture.handle, value => value.phase === expectedPhase, capture);
    if (!supportsFeedbackReconciliation) capture.result = await capture.handle.result();
    const resumed = await capture.handle.describe();
    assert.equal(resumed.runId, s.runId);
    assert.equal(resumed.status.name, supportsFeedbackReconciliation ? 'RUNNING' : 'COMPLETED');
    const { events } = historyJson(await capture.handle.fetchHistory());
    const tasks = events.filter(e => e.workflowTaskCompletedEventAttributes);
    const failure = events.find(e => e.activityTaskFailedEventAttributes);
    assert.equal(failure.activityTaskFailedEventAttributes.identity, firstIdentity);
    assert.equal(tasks.at(-1).workflowTaskCompletedEventAttributes.identity, resumedIdentity);
    assert.equal(events.filter(e => e.activityTaskScheduledEventAttributes?.activityType?.name === 'sendFeedback').length, 1);
    assert.equal(s.feedback.length, 1);
    const [feedback] = s.feedback;
    assert.equal(feedback.sha, sha.ambiguous);
    assert.equal(feedback.key, `${id}:${sha.ambiguous}:https://ci.example.invalid/${id}/${sha.ambiguous}`);
    const ledgerKey = `${id}\0${feedback.key}`;
    const sent = s.transportLedger.get(ledgerKey);
    assert.equal(sent.sessionId, input(id).sessionId);
    assert.equal(sent.sendCount, 1);
    const pending = s.observations[activityId].at(-1).output;
    assert.equal(pending.status, 'pending');
    assert.equal(pending.operationId, sent.operationId);
    const common = { workerRestarted: true, phase: state.phase, activityId, operationId: sent.operationId,
      resumedTaskEventId: tasks.at(-1).eventId };
    s.recoveryObservations.push({
      title: '重启 Worker 并回放原执行', operationKey: feedback.key,
      output: { ...common, status: pending.status, sendCount: sent.sendCount },
    });

    if (supportsFeedbackReconciliation) {
      await verifyWorkflowReadback(capture, s, feedback, sent, common);
      return;
    }

    // Historical versions only exposed adapter readback after the Workflow closed.
    for (const visible of [false, true]) {
      const before = s.transportLedger.get(ledgerKey).sendCount;
      const details = [];
      const readback = observedFeedback(input(id), feedback, details, s.transportLedger, {
        phase: 'post-restart', feedbackVisibleInHistory: visible,
      });
      if (visible) {
        assert.equal((await readback).messageId, sent.messageId);
      } else {
        await assert.rejects(readback, {
          message: 'feedback outcome is unresolved; original session/operation was reread and no resend was attempted',
        });
      }
      const after = details.at(-1).output;
      assert.equal(after.operationId, sent.operationId);
      assert.equal(before, 1);
      assert.equal(after.sendCount, before);
      assert.equal(after.historyBodyMatched, visible);
      assert.equal(after.historyMessageMatched, visible);
      assert.equal(after.status, visible ? 'complete' : 'pending');
      s.recoveryObservations.push({
        title: '沿原操作键核对反馈回执', operationKey: feedback.key, details,
        output: { ...common, sendCountBefore: before, sendCount: after.sendCount, status: after.status,
          historyBodyMatched: after.historyBodyMatched, messageIdMatched: after.historyMessageMatched },
      });
    }
  });

  if (failures.length) {
    console.error(`FAIL ${failures.length} integration scenario(s): ${failures.map(x => x.scenario).join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('PASS local Temporal integration (measured Orca candidate/feedback adapters and merge gate, simulated external IO)');
  }
}

main().catch(error => {
  console.error(`Temporal integration setup failed: ${briefError(error)}`);
  process.exitCode = 1;
}).finally(async () => {
  try { await connection?.close(); } catch {}
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await Promise.race([once(server, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
  }
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});
