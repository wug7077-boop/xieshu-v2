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

const publicationScenario = 'publish-repair-readback';
const mergeScenario = 'merge-receipt-lost';
const mergeTrial = import('./merge-scenario.mjs');
const approvedCiScenario = 'approved-ci-pending';
const approvedCiTrial = import('./approved-ci-scenario.mjs');
const approvedVerificationTrial = import('./approved-verification-scenario.mjs');
const initialPublicationTrial = import('./initial-publication-scenario.mjs');
const initialPublicationScenario = 'create-pr-receipt-lost';
const initialPushScenario = 'initial-push-receipt-lost';
const initialPushTrial = import('./initial-push-scenario.mjs');
const knownPrTrial = import('./known-pr-scenario.mjs');
const knownPrScenario = 'known-pr-readback-unavailable';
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
  if (!scenarios.has(id)) scenarios.set(id, { candidates: 0, feedback: [], published: [], inspections: 0, observations: {}, recoveryObservations: [], readbackActivityIds: [], transportLedger: new Map() });
  return scenarios.get(id);
}
// 空闲等待由 Workflow 的观察 Activity 承担。场景里的一次性读取仍是取证依据，
// 所以未变化的观察只是一段有界等待；需要真实观察的场景在 watchActivities 里替换。
const WATCH_SLICE_MS = Number(process.env.XIESHU_LAB_WATCH_SLICE_MS ?? 1000);
async function idleWatch(input, prior) {
  const s = scenario(input.workflowId);
  s.watches = (s.watches ?? 0) + 1;
  await new Promise(resolve => setTimeout(resolve, WATCH_SLICE_MS));
  return false;
}
const watchActivities = { watchCandidate: idleWatch, watchCandidateCheck: idleWatch, watchIssueReview: idleWatch,
  watchVerificationRerun: async (...args) => scenario(args[0].workflowId).verificationScenario.watchVerificationRerun(...args) };
const activities = {
  ...watchActivities,
  watchCandidate: (input, previousSha, prior) => (scenario(input.workflowId).watch ?? watchActivities).watchCandidate(input, previousSha, prior),
  watchCandidateCheck: (input, pr, sha, prior) => (scenario(input.workflowId).watch ?? watchActivities).watchCandidateCheck(input, pr, sha, prior),
  watchIssueReview: (input, sha, prior) => (scenario(input.workflowId).watch ?? watchActivities).watchIssueReview(input, sha, prior),
  async readCandidate(input, previousSha) {
    const s = scenario(input.workflowId);
    s.candidates++;
    const proposed = s.mergeFixture?.candidateSha ?? {
      [initialPublicationScenario]: s.initialFixture?.candidateSha,
      [initialPushScenario]: s.initialFixture?.candidateSha,
      [knownPrScenario]: s.initialFixture?.candidateSha,
      [publicationScenario]: s.fixture && (previousSha === s.fixture.previousSha ? s.fixture.candidateSha : s.fixture.previousSha),
      'publish-green': sha.green,
      'publish-repair': previousSha === sha.fail ? sha.repaired : sha.fail,
      'publish-duplicate': sha.duplicate,
      'publish-ambiguous': s.repairReady && previousSha === sha.ambiguous ? sha.repaired : sha.ambiguous,
    }[input.workflowId];
    const observations = s.observations[activityInfo().activityId] = [];
    const candidate = await (await adapters).observedCandidate(input,previousSha,proposed,observations);
    if (input.workflowId === 'publish-duplicate' && s.duplicateReadGate && previousSha === proposed && candidate === null) {
      const read = {
        activityId: activityInfo().activityId,
        workflowId: input.workflowId,
        sessionId: input.sessionId,
        workspaceIdentity: input.workspaceIdentity,
        previousSha: previousSha ?? null,
        proposedSha: proposed,
        returnedSha: null,
      };
      s.duplicateReadObservation = read;
      s.duplicateReadGate.observed.resolve(read);
      await s.duplicateReadGate.release.promise;
    }
    return candidate;
  },
  async inspectCandidate(input, pr, candidateSha) {
    const s = scenario(input.workflowId);
    s.inspections++;
    if (s.verificationScenario) return { status: 'passed', head: candidateSha,
      checkUrl: `https://ci.example.invalid/${input.workflowId}/initial`, verification: s.verificationScenario.baseline };
    if (s.mergeFixture && input.workflowId !== mergeScenario)
      return (await approvedCiTrial).inspectApproved(s, activityInfo().activityId, input, pr, candidateSha);
    if (s.initialFixture) {
      s.inspectedPr = pr;
      s.inspectedSha = candidateSha;
      const observations = s.observations[activityInfo().activityId] = [];
      const result = await s.initialFixture.invoke('inspectCandidate', input, pr, candidateSha);
      observations.push({ title: '检查绑定 PR 的 CI', decision: '受测 GitHub 检查适配器读回通过结果',
        input: { repository: input.repository, pr, head: candidateSha },
        output: { status: result.status, head: candidateSha, checkUrl: result.checkUrl } });
      return result;
    }
    const failed = (s.fixture && candidateSha === s.fixture.previousSha) || (input.workflowId === 'publish-repair' && candidateSha === sha.fail) ||
      (input.workflowId === 'publish-ambiguous' && candidateSha === sha.ambiguous) || input.workflowId === 'publish-duplicate';
    const status = failed ? 'failed' : 'passed';
    return { status, head: candidateSha, checkUrl: `https://ci.example.invalid/${input.workflowId}/${candidateSha}`, summary: 'local mock verdict' };
  },
  async requestVerificationRerun(input, approval, pr, candidateSha, verification) {
    return scenario(input.workflowId).verificationScenario.requestVerificationRerun(input, approval, pr, candidateSha, verification);
  },
  async inspectVerificationRerun(input, pr, candidateSha, verification) {
    return scenario(input.workflowId).verificationScenario.inspectVerificationRerun(input, pr, candidateSha, verification);
  },
  async pushInitialCandidate(input, candidateSha) {
    const s = scenario(input.workflowId);
    if (input.workflowId === initialPushScenario)
      return (await initialPushTrial).measurePush(s, activityInfo().activityId, 'pushInitialCandidate', input, candidateSha);
    if (s.initialFixture) return s.initialFixture.invoke('pushInitialCandidate', input, candidateSha);
    return { head: candidateSha, observedPr: null };
  },
  async publishCandidate(input, candidateSha, repair, prepared) {
    const s = scenario(input.workflowId);
    if (input.workflowId === knownPrScenario) {
      s.currentActivityId = activityInfo().activityId;
      return (await knownPrTrial).publishKnownPr(s, input, candidateSha, prepared);
    }
    if (input.workflowId === initialPublicationScenario) {
      s.publishActivityId = activityInfo().activityId;
      return (await initialPublicationTrial).publishInitialCandidate(s, input, candidateSha, prepared);
    }
    if (input.workflowId === initialPushScenario) {
      if (!prepared) return (await initialPushTrial).measurePush(s, activityInfo().activityId, 'publishCandidate', input, candidateSha);
      return (await initialPushTrial).measureCreate(s, activityInfo().activityId, input, candidateSha, prepared);
    }
    if (repair != null) assert.deepEqual(repair, { pr: 42, previousSha: s.published.at(-1) });
    s.published.push(candidateSha);
    if (s.fixture && candidateSha === s.fixture.candidateSha) {
      if (!repair) {
        s.unavailable = '该版本未向发布 Activity 绑定原 PR 与失败 SHA';
        throw new Error(s.unavailable);
      }
      return measurePublication('publishCandidate', input, candidateSha, repair);
    }
    // The initial PR and H1 are seeded in the publication fixture.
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
  async reconcilePublication(input, candidateSha, repair) {
    const s = scenario(input.workflowId);
    s.readbackActivityIds.push(activityInfo().activityId);
    if (s.readbackGate) {
      s.readbackEntered.resolve();
      await s.readbackGate.promise;
    }
    return measurePublication('reconcilePublication', input, candidateSha, repair);
  },
  async reconcileInitialPush(input, candidateSha) {
    const s = scenario(input.workflowId);
    const id = activityInfo().activityId;
    s.readbackActivityIds.push(id);
    if (s.readbackGate) {
      s.readbackEntered.resolve();
      await s.readbackGate.promise;
    }
    return (await initialPushTrial).measureRead(s, id, input, candidateSha);
  },
  async confirmCreatedPublication(input, candidateSha, pr) {
    const s = scenario(input.workflowId);
    const activityId = activityInfo().activityId;
    s.currentActivityId = activityId;
    s.readbackActivityIds.push(activityId);
    if (s.readbackGate) {
      s.readbackEntered.resolve();
      await s.readbackGate.promise;
    }
    return input.workflowId === knownPrScenario
      ? (await knownPrTrial).confirmKnownPr(s, input, candidateSha, pr)
      : (await initialPushTrial).measureCreatedPrRead(s, activityId, input, candidateSha, pr);
  },
  async reconcileInitialPublication(input, candidateSha) {
    const s = scenario(input.workflowId);
    const activityId = activityInfo().activityId;
    s.currentActivityId = activityId;
    s.readbackActivityIds.push(activityId);
    return (await initialPublicationTrial).reconcileInitialCandidate(s, input, candidateSha);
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
  async reconcileMerge(input, approval) {
    return (await mergeTrial).measureMerge(scenario(input.workflowId), activityInfo().activityId, 'reconcileMerge', input, approval);
  },
  async mergeCandidate(args, pr, candidateSha) {
    if (scenario(args.workflowId).verificationScenario) {
      scenario(args.workflowId).verificationScenario.mergeVerification = args.verification;
      return (await approvedCiTrial).mergeApproved(scenario(args.workflowId), activityInfo().activityId, args, pr, candidateSha);
    }
    if (args.workflowId === initialPublicationScenario) {
      const s = scenario(args.workflowId);
      s.currentActivityId = activityInfo().activityId;
      return (await initialPublicationTrial).mergeInitialCandidate(s, args, pr, candidateSha);
    }
    if (scenario(args.workflowId).mergeFixture && args.workflowId !== mergeScenario)
      return (await approvedCiTrial).mergeApproved(scenario(args.workflowId), activityInfo().activityId, args, pr, candidateSha);
    if (args.workflowId === mergeScenario)
      return (await mergeTrial).measureMerge(scenario(args.workflowId), activityInfo().activityId, 'mergeCandidate', args, pr, candidateSha);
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
  const s = scenario(id);
  const fixture = s.fixture ?? s.mergeFixture ?? s.initialFixture ?? s.verificationScenario?.fixture;
  if (fixture) return { ...fixture.input, maxRepairs: 1, ...(s.verificationScenario && { verifyForMerge: true }) };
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
  const updatePromise = handle.executeUpdate('approve', { args: [{ repository: input(id).repository, pr: 42, sha: candidateSha, decisionId: `${id}-approval` }] });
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
async function captureDuplicateRead(handle, activityId) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const history = historyJson(await handle.fetchHistory());
    const scheduled = history.events.find(event =>
      event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED' &&
      event.activityTaskScheduledEventAttributes?.activityId === activityId);
    if (scheduled) {
      const completed = history.events.find(event =>
        event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED' &&
        String(event.activityTaskCompletedEventAttributes?.scheduledEventId) === String(scheduled.eventId));
      if (completed) {
        const laterRead = history.events.find(event =>
          event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED' &&
          event.activityTaskScheduledEventAttributes?.activityType?.name === 'readCandidate' &&
          Number(event.eventId) > Number(completed.eventId));
        if (laterRead) throw new Error(`duplicate candidate evidence captured after another readCandidate was scheduled (${laterRead.eventId})`);
        return { history, scheduled, completed };
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for readCandidate activity ${activityId} to complete`);
}
async function withTimeout(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function fetchState(capture) {
  if (capture.skipStateQuery) return null;
  if (capture.handle) {
    try {
      capture.state = await capture.handle.query('state');
      return capture.state;
    } catch { /* completed or intentionally closed executions may no longer answer queries */ }
  }
  return capture.result ?? capture.state ?? null;
}
async function readCaptureSnapshot(capture) {
  if (capture.snapshot) return capture.snapshot;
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
  if (id === 'publish-duplicate' && scenario(id).duplicateReadObservation)
    artifact.duplicateReadObservation = scenario(id).duplicateReadObservation;
  if (scenario(id).observedRun) artifact.observedRun = scenario(id).observedRun;
  if (scenario(id).initialPublicationTransport) artifact.initialPublicationTransport = scenario(id).initialPublicationTransport;
  if (scenario(id).initialPushTransport) artifact.initialPushTransport = scenario(id).initialPushTransport;
  if (scenario(id).knownPrTransport) artifact.knownPrTransport = scenario(id).knownPrTransport;
  if (scenario(id).mergeTransport) artifact.mergeTransport = scenario(id).mergeTransport;
  if (scenario(id).runId) {
    artifact.workflowId = id;
    artifact.runId = scenario(id).runId;
  }
  if (scenario(id).unavailable && !errorText) {
    artifact.verdict = 'unavailable';
    artifact.error = scenario(id).unavailable;
  }
  if (errorText) artifact.error = errorText.slice(0, 1000);
  await fs.writeFile(path.join(captureDir, `${id}.json`), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
}
async function run(id, label, fn, options = {}) {
  if (process.env.XIESHU_LAB_SCENARIO && process.env.XIESHU_LAB_SCENARIO !== id) return;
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

  if (scenario(id).fixtureCleanup) {
    try { await scenario(id).fixtureCleanup(); }
    catch (error) { failures.push({ scenario: id, error: `fixture cleanup failed: ${briefError(error)}` }); }
    scenario(id).fixtureCleanup = null;
  }

  if (errorText) console.error(`not ok - ${id}: ${errorText}`);
  else if (scenario(id).unavailable) console.log(`unavailable - ${label}: ${scenario(id).unavailable}`);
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

// The fixture records PR GETs at the transport boundary. The pre-push ownership
// check is deliberately outside the numbered sequence, which starts after H2 is pushed.
async function measurePublication(activity, input, candidateSha, repair) {
  const s = scenario(input.workflowId);
  const f = s.fixture;
  assert.deepEqual(input, { ...f.input, maxRepairs: 1 });
  assert.deepEqual(repair, { pr: f.pr, previousSha: f.previousSha });
  assert.equal(candidateSha, f.candidateSha);
  const observed = s.observations[activityInfo().activityId] = [];
  const before = await f.calls();
  let result;
  try {
    result = await f.invoke(activity, input, candidateSha, repair);
    return result;
  } finally {
    const after = await f.calls();
    let readNumber = before.reads.filter(read => read.afterPush).length;
    for (const read of after.reads.slice(before.reads.length)) {
      const title = read.afterPush ? '核对原 PR 的发布结果' : '推送前核对原 PR';
      const output = {
        pr: read.pr, head: read.head, pushCount: read.afterPush ? after.git.length : before.git.length,
        sendCount: s.transportLedger.get(input.workflowId + '\0' + s.feedback[0].key).sendCount,
      };
      if (read.afterPush) output.readNumber = ++readNumber;
      else output.beforePush = true;
      if (result?.remoteHead) output.remoteHead = result.remoteHead;
      const decision = read.head === f.previousSha ? '原 PR 仍显示失败候选'
        : read.head === candidateSha ? '原 PR 已显示修复候选' : '原 PR 回读与这两个候选不符';
      observed.push({ title, input: { ...repair, candidateSha }, decision, output });
    }
  }
}

async function publicationReadbackScenario(capture) {
  const id = publicationScenario;
  const s = scenario(id);
  const { createPublicationFixture } = await import('./publication-fixture.mjs');
  const f = s.fixture = await createPublicationFixture({
    workflowId: id, pr: 42,
    responses: ['previous', ...Array(6).fill('previous'), 'candidate'],
  });
  const gh = await import('../../src/github/activities.mjs');
  const supports = typeof gh.reconcilePublication === 'function';
  const { previousSha, candidateSha, pr } = f;
  s.readbackActivityIds = [];
  capture.worker = await startWorker(id);
  const firstIdentity = capture.worker.identity;
  capture.handle = await startWorkflow(id);
  const handle = capture.handle;
  s.runId = handle.firstExecutionRunId;
  const waiting = 'awaiting-publication-reconciliation';
  const afterPublish = await waitFor(handle, state => state.phase === waiting || state.phase === 'reconciliation-required', capture);
  if (s.unavailable) {
    assert.equal(supports, false, 'a current product must bind the repair to its original PR');
    capture.result = await handle.result();
    return;
  }

  const sendCount = () => s.transportLedger.get(id + '\0' + s.feedback[0].key).sendCount;
  const observed = await f.calls();
  assert.deepEqual(observed.reads.filter(r => !r.afterPush).map(r => r.head), [previousSha]);
  assert.deepEqual(observed.reads.filter(r => r.afterPush).map(r => r.head), Array(5).fill(previousSha));
  assert.equal(observed.git.length, 1);
  assert.equal(sendCount(), 1);
  assert.equal(s.inspections, 1, 'H2 CI requires a confirmed publication');
  assert.equal(afterPublish.sha, candidateSha);
  assert.equal(afterPublish.pr, pr);
  if (!supports) {
    assert.equal(afterPublish.phase, 'reconciliation-required');
    capture.result = await handle.result();
    return;
  }
  assert.equal(afterPublish.phase, waiting);
  assert.equal(afterPublish.publication.sha, candidateSha);
  assert.equal(afterPublish.publication.previousSha, previousSha);
  assert.equal(afterPublish.publication.pr, pr);
  await capture.worker.stop();
  capture.worker = null;
  const resumedIdentity = `fixture-${id}-resumed`;
  capture.worker = await startWorker(id, resumedIdentity);
  const restarted = await waitFor(handle, state => state.phase === waiting, capture);
  assert.deepEqual(restarted.publication, afterPublish.publication);
  assert.equal((await handle.describe()).runId, s.runId);
  const update = sha => handle.executeUpdate('reconcilePublication', { args: [sha] });
  await assert.rejects(update(previousSha), { name: 'WorkflowUpdateFailedError' });
  const staleDecision = { repository: f.input.repository, pr, sha: previousSha, decisionId: 'stale-approval' };
  await assert.rejects(handle.executeUpdate('approve', { args: [{ ...staleDecision, sha: candidateSha }] }), { name: 'WorkflowUpdateFailedError' });
  assert.equal(s.readbackActivityIds.length, 0);

  // Hold the first CLI request inside the read Activity, so the second Update
  // must share the sixth GET rather than consuming the fixture's seventh reply.
  const cli = async () => {
    const { stdout } = await runCommand('npm', ['run', '--silent', 'delivery', '--', 'reconcile-publication', id, candidateSha], {
      cwd: path.resolve(__dirname, '../..'), env: { ...process.env, TEMPORAL_ADDRESS: temporalAddress }, timeout: 30_000,
    });
    const reply = JSON.parse(stdout);
    assert.equal(reply.workflowId, id);
    return reply.result;
  };
  s.readbackGate = Promise.withResolvers();
  s.readbackEntered = Promise.withResolvers();
  const firstRequest = cli();
  let secondRequest;
  try {
    await Promise.race([s.readbackEntered.promise, firstRequest.then(() => { throw new Error('read Activity did not start'); })]);
    secondRequest = await handle.startUpdate('reconcilePublication', { args: [candidateSha], waitForStage: 'ACCEPTED' });
  } finally {
    s.readbackGate.resolve();
    s.readbackGate = null;
  }
  const pending = await firstRequest;
  assert.deepEqual(await secondRequest.result(), pending);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.head, previousSha);
  assert.equal(pending.remoteHead, candidateSha);
  const sixth = await f.calls();
  assert.deepEqual(sixth.reads.filter(r => r.afterPush).map(r => r.head), Array(6).fill(previousSha));
  assert.equal(sixth.git.length, 1);
  assert.equal(s.readbackActivityIds.length, 1);
  assert.equal((await handle.query('state')).phase, waiting);
  assert.equal(s.inspections, 1);
  assert.equal(sendCount(), 1);
  s.recoveryObservations.push({
    kind: 'publication-worker-replay', workflowId: id, runId: s.runId,
    previousWorkerIdentity: firstIdentity, workerIdentity: resumedIdentity, readbackActivityId: s.readbackActivityIds[0],
    phase: restarted.phase, pushCount: sixth.git.length, sendCount: sendCount(),
  });

  const confirmed = await cli();
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.pr, pr);
  assert.equal(confirmed.head, candidateSha);
  assert.equal(confirmed.remoteHead, candidateSha);
  const ready = await waitFor(handle, state => state.phase === 'awaiting-approval', capture);
  assert.equal(ready.sha, candidateSha);
  assert.equal(ready.attempt, 2);
  await assert.rejects(handle.executeUpdate('approve', { args: [staleDecision] }), { name: 'WorkflowUpdateFailedError' });
  await approve(handle, id, candidateSha, capture);
  const finalCalls = await f.calls();
  assert.deepEqual(finalCalls.reads.filter(r => r.afterPush).map(r => r.head), [...Array(6).fill(previousSha), candidateSha]);
  assert.equal(finalCalls.git.length, 1);
  assert.equal(s.feedback.length, 1);
  assert.equal(sendCount(), 1);
  assert.deepEqual(s.published, [previousSha, candidateSha]);
  assert.equal((await handle.describe()).runId, s.runId);
  const { events } = historyJson(await handle.fetchHistory());
  const schedules = events.filter(e => e.activityTaskScheduledEventAttributes);
  const scheduled = name => schedules.filter(e => e.activityTaskScheduledEventAttributes.activityType.name === name);
  assert.equal(scheduled('publishCandidate').length, 2);
  assert.equal(scheduled('sendFeedback').length, 1);
  assert.equal(scheduled('reconcilePublication').length, 2);
  assert.equal(scheduled('mergeCandidate').length, 1);
  const starter = scheduledEvent => events.find(e =>
    e.activityTaskStartedEventAttributes?.scheduledEventId === scheduledEvent.eventId).activityTaskStartedEventAttributes.identity;
  assert.equal(starter(scheduled('publishCandidate')[1]), firstIdentity);
  assert.equal(starter(scheduled('reconcilePublication')[0]), resumedIdentity);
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
    const duplicate = scenario('publish-duplicate');
    duplicate.duplicateReadGate = { observed: Promise.withResolvers(), release: Promise.withResolvers() };
    capture.worker = await startWorker('publish-duplicate');
    capture.handle = await startWorkflow('publish-duplicate');
    try {
      await waitFor(capture.handle, s => s.phase === 'awaiting-repair-candidate', capture);
      const repeated = await withTimeout(duplicate.duplicateReadGate.observed.promise, 30000,
        'timed out waiting for Orca to report the same failed SHA again');
      const repeatedSha = sha.duplicate;
      assert.equal(repeated.workflowId, 'publish-duplicate');
      assert.equal(repeated.sessionId, input('publish-duplicate').sessionId);
      assert.equal(repeated.workspaceIdentity, input('publish-duplicate').workspaceIdentity);
      assert.equal(repeated.previousSha, repeatedSha);
      assert.equal(repeated.proposedSha, repeatedSha);
      assert.equal(repeated.returnedSha, null, 'the repeated failed SHA is observed and rejected as a duplicate');
      duplicate.duplicateReadGate.release.resolve();

      const { history, scheduled, completed } = await captureDuplicateRead(capture.handle, repeated.activityId);
      capture.state = await capture.handle.query('state');
      assert.equal(capture.state.phase, 'awaiting-repair-candidate');
      assert.equal(duplicate.feedback.length, 1, 'the duplicate failed SHA must not send a second feedback');
      assert.equal(duplicate.feedback[0]?.sha, repeatedSha, 'the single prior feedback is bound to the repeated SHA');
      const feedback = duplicate.feedback[0];
      const ledger = duplicate.transportLedger.get(`publish-duplicate\0${feedback.key}`);
      assert.equal(ledger?.sendCount, 1, 'the external feedback transport must be called exactly once');
      assert.equal(ledger?.sessionId, repeated.sessionId, 'the feedback and repeated report use the same session');
      const feedbackSchedules = history.events.filter(event =>
        event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED' &&
        event.activityTaskScheduledEventAttributes?.activityType?.name === 'sendFeedback');
      assert.equal(feedbackSchedules.length, 1, 'the captured history contains one feedback activity');
      const feedbackCompleted = history.events.find(event =>
        event.activityTaskCompletedEventAttributes?.scheduledEventId === feedbackSchedules[0].eventId);
      assert.ok(feedbackCompleted && Number(feedbackCompleted.eventId) < Number(scheduled.eventId),
        'the repeated read follows the completed feedback delivery');
      repeated.completedEventId = completed.eventId;
      capture.snapshot = { state: capture.state, history };
    } finally {
      duplicate.duplicateReadGate.release.resolve();
      duplicate.duplicateReadGate = null;
    }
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

  await run(publicationScenario, 'repair publication readback matches the observed product behavior', publicationReadbackScenario);
  await run(mergeScenario, 'GitHub applies one merge PUT and loses the receipt', async capture => {
    await (await mergeTrial).exerciseMergeReceipt(capture, scenario(mergeScenario), { startWorker, startWorkflow, waitFor, historyJson, address: temporalAddress });
  });

  const readCli = async (workflowId, candidateSha) => {
    const { stdout } = await runCommand('npm', ['run', '--silent', 'delivery', '--', 'reconcile-publication', workflowId, candidateSha], {
      cwd: path.resolve(__dirname, '../..'), env: { ...process.env, TEMPORAL_ADDRESS: temporalAddress }, timeout: 30_000,
    });
    const reply = JSON.parse(stdout);
    assert.equal(reply.workflowId, workflowId);
    return reply.result;
  };
  const initialDependencies = { startWorker, startWorkflow, waitFor, historyJson, readCli };
  await run(initialPublicationScenario, 'GitHub creates one initial PR and loses the receipt', async capture => {
    await (await initialPublicationTrial).exerciseInitialPublication(capture, scenario(initialPublicationScenario), initialDependencies);
  });
  await run(initialPushScenario, 'Git applies one initial push before losing its reply, then PR creation waits for ref confirmation', async capture => {
    await (await initialPushTrial).exerciseInitialPush(capture, scenario(initialPushScenario), initialDependencies);
  });
  await run(knownPrScenario, 'PR creation returns its number before detail readback becomes temporarily unavailable', async capture => {
    await (await knownPrTrial).exerciseKnownPrReadback(capture, scenario(knownPrScenario), initialDependencies);
  });
  // Negative controls use their own Runs, so their histories cannot be mistaken for S10 evidence.
  for (const [id, terminal] of [[approvedCiScenario, 'passed'], [approvedCiScenario + '-failed', 'failed'], [approvedCiScenario + '-stale', 'stale']]) {
    await run(id, 'the original approval waits for the bound SHA and final CI verdict: ' + terminal, async capture => {
      await (await approvedCiTrial).exerciseApprovedCi(id, terminal, capture, scenario(id), { startWorker, startWorkflow, waitFor, historyJson });
    });
  }
  for (const [id, terminal] of [
    ['approved-verification-rerun', 'passed'],
    ['approved-verification-rerun-failed', 'failed'],
    ['approved-verification-rerun-stale-base', 'stale'],
    ['approved-verification-rerun-uncertain', 'uncertain'],
  ]) {
    await run(id, 'required merge verification reruns once and gates merge: ' + terminal, async capture => {
      const s = scenario(id);
      const workflowSource = await fs.readFile(workflowPath, 'utf8');
      if (!workflowSource.includes('verifyForMerge') || !workflowSource.includes('requestVerificationRerun')) {
        s.unavailable = '当前 workflow 基线不支持合并前验证重跑';
        return;
      }
      s.verificationScenario = await (await approvedVerificationTrial).createVerificationScenario(id, terminal);
      s.mergeFixture = s.verificationScenario.fixture;
      try {
        await (await approvedVerificationTrial).exerciseVerificationRerun(id, terminal, capture, s.verificationScenario,
          { startWorker, startWorkflow, waitFor });
      } finally {
        await s.verificationScenario.fixture.cleanup();
      }
    });
  }
  if (!captureDir) await run('manual-required-verification', 'manual PR delivery also reruns before merge', async () =>
    (await import('./manual-verification.mjs')).exerciseManualVerification(client, temporalAddress));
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
  await scenarios.get(publicationScenario)?.fixture?.cleanup();
  await scenarios.get(mergeScenario)?.mergeFixture?.cleanup();
  for (const s of scenarios.values()) await s.verificationScenario?.fixture?.cleanup();
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});
