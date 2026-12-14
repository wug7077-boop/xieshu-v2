import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import proto from '@temporalio/proto';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundleCache = new Map();

function workflowBundleFor(entry) {
  const workflowsPath = path.resolve(here, '../src/engine', entry);
  let pending = bundleCache.get(workflowsPath);
  if (!pending) {
    pending = bundleWorkflowCode({ workflowsPath });
    bundleCache.set(workflowsPath, pending);
  }
  return pending;
}

async function replayFixture(file, entry, workflowType, verify) {
  const history = JSON.parse(await readFile(path.join(here, 'fixtures', file), 'utf8'));
  await replayHistory(history, entry, workflowType, verify);
}

async function replayHistory({events}, entry, workflowType, verify) {
  const start = events[0].workflowExecutionStartedEventAttributes;
  assert.equal(start.workflowType.name, workflowType);
  assert.ok(start.workflowId, 'fixture must retain the recorded workflow ID');
  verify(events);
  const history = typeof events[0].eventTime === 'string' ? {events} :
    proto.temporal.api.history.v1.History.fromObject({events});
  const workflowBundle = await workflowBundleFor(entry);
  await Worker.runReplayHistory({ workflowBundle }, history, start.workflowId);
}

function activityFailure(events, name, predicate) {
  const scheduled = new Set(events
    .filter(event => event.activityTaskScheduledEventAttributes?.activityType.name === name)
    .map(event => event.eventId));
  return events.find(event => {
    const attributes = event.activityTaskFailedEventAttributes;
    return attributes && scheduled.has(attributes.scheduledEventId) && predicate(attributes.failure);
  });
}

function activityResults(events, name) {
  const scheduled = new Set(events
    .filter(event => event.activityTaskScheduledEventAttributes?.activityType.name === name)
    .map(event => event.eventId));
  return events.flatMap(event => {
    const attributes = event.activityTaskCompletedEventAttributes;
    return attributes && scheduled.has(attributes.scheduledEventId)
      ? (attributes.result?.payloads ?? []).map(decodePayload) : [];
  });
}

function activityInputs(events, name) {
  return events.flatMap(event => {
    const activity = event.activityTaskScheduledEventAttributes;
    return activity?.activityType.name === name ? [activity.input.payloads.map(decodePayload)] : [];
  });
}

function workflowResult(event) {
  assert.equal(event.eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED');
  return decodePayload(event.workflowExecutionCompletedEventAttributes.result.payloads[0]);
}

function decodePayload(payload) {
  return JSON.parse(Buffer.from(payload.data, 'base64'));
}

function patchEvent(events, id) {
  const event = events.find(event => {
    const marker = event.markerRecordedEventAttributes;
    return marker?.markerName === 'core_patch' && decodePayload(marker.details['patch-data'].payloads[0]).id === id;
  });
  assert.ok(event, `fixture must record Temporal patch ${id}`);
  return event;
}

test('replays parallel slice collection through rejected reports and both accepted candidates', async () => {
  await replayFixture('parallel-slice-collection.json', 'parallel-slices.ts', 'parallelSliceCollection', events => {
    const results = activityResults(events, 'readSliceCandidate');
    assert.deepEqual(new Set(results.filter(result => result.status === 'rejected').map(result => result.reason)),
      new Set(['candidate-outside-allowed-paths', 'report-for-other-slice', 'duplicate-report']));
    const result = workflowResult(events.at(-1));
    assert.equal(result.phase, 'ready-for-integration');
    assert.deepEqual(result.slices.map(slice => [slice.id, slice.phase]), [['A', 'accepted'], ['B', 'accepted']]);
  });
});

test('replays combined slice delivery and its v2 child through approval and merge', async () => {
  const {events, childHistory} = JSON.parse(await readFile(path.join(here, 'fixtures', 'slice-pr-delivery-combined.json'), 'utf8'));
  const child = childHistory.events[0].workflowExecutionStartedEventAttributes;
  const input = decodePayload(child.input.payloads[0]);
  const result = workflowResult(childHistory.events.at(-1));
  await replayHistory({events}, 'slice-pr-delivery.ts', 'slicePrDelivery', events => {
    assert.deepEqual(activityResults(events, 'prepareSliceIntegration'), [{status: 'prepared', sha: input.target.sha}]);
    const started = events.find(event => event.startChildWorkflowExecutionInitiatedEventAttributes)
      .startChildWorkflowExecutionInitiatedEventAttributes;
    assert.equal(started.workflowType.name, 'deliveryCoreV2');
    assert.deepEqual(decodePayload(started.input.payloads[0]), input);
    assert.equal(input.target.reportId, child.workflowId + ':' + input.target.sha);
    const completed = events.find(event => event.childWorkflowExecutionCompletedEventAttributes)
      .childWorkflowExecutionCompletedEventAttributes;
    assert.equal(completed.workflowType.name, 'deliveryCoreV2');
    assert.equal(completed.workflowExecution.runId, child.originalExecutionRunId);
    assert.deepEqual(decodePayload(completed.result.payloads[0]), result);
    assert.equal(workflowResult(events.at(-1)).phase, 'merged');
  });
  await replayHistory(childHistory, 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    patchEvent(events, 'delivery-core-v2-slice-publication-v1');
    const update = events.find(event => event.workflowExecutionUpdateCompletedEventAttributes?.outcome?.success)
      .workflowExecutionUpdateCompletedEventAttributes;
    assert.deepEqual(decodePayload(update.outcome.success.payloads[0]), {status: 'accepted', pr: result.pr, sha: result.sha});
    const gates = events.flatMap(event => {
      const scheduled = event.activityTaskScheduledEventAttributes;
      return ['evaluateGate', 'dispatchGateOnce'].includes(scheduled?.activityType.name)
        ? [decodePayload(scheduled.input.payloads[0]).gate.id] : [];
    });
    assert.deepEqual(gates, input.gateManifest.entries.map(gate => gate.id));
    assert.equal(input.gateManifest.entries.find(gate => gate.id === 'verified-rerun').implementationVersion, 'v2');
    assert.equal(result.phase, 'merged');
    assert.equal(result.sha, input.target.sha);
  });
});

test('replays document governance recovery of the worktree and launch receipts', async () => {
  await replayFixture('document-governance-recovery.json', 'document-governance.ts', 'documentGovernance', events => {
    assert.ok(activityFailure(events, 'createGovernanceWorkspace', failure => failure.message.includes('receipt lost')));
    assert.deepEqual(activityResults(events, 'recoverGovernanceWorkspace').map(result => result.status), ['ok']);
    assert.deepEqual(activityResults(events, 'launchGovernanceClaude').map(result => result.status), ['pending', 'ok']);
    assert.equal(events.filter(event => event.eventType === 'EVENT_TYPE_TIMER_FIRED').length, 2);
    const result = workflowResult(events.at(-1));
    assert.equal(result.phase, 'ready');
    assert.ok(result.events.some(event => event.phase === 'recovering-worktree'));
    assert.ok(result.events.some(event => event.phase === 'recovering-claude'));
  });
});

test('replays both pinned manifest implementations against the v2 delivery workflow', async () => {
  const {histories} = JSON.parse(await readFile(path.join(here, 'fixtures/delivery-core-v2-manifest-versions.json'), 'utf8'));
  assert.equal(histories.length, 2);
  const versions = new Set();
  const workflowBundle = await workflowBundleFor('delivery-core-v2.ts');
  for (const {events} of histories) {
    const start = events[0].workflowExecutionStartedEventAttributes;
    assert.equal(start.workflowType.name, 'deliveryCoreV2');
    const {gateManifest} = decodePayload(start.input.payloads[0]);
    versions.add(gateManifest.entries[0].implementationVersion);
    const [[evaluation]] = activityInputs(events, 'evaluateGate');
    assert.deepEqual(evaluation.gate, gateManifest.entries[0]);
    assert.equal(evaluation.manifestDigest, gateManifest.manifestDigest);
    assert.equal(activityResults(events, 'evaluateGate').length, 1);
    assert.equal(workflowResult(events.at(-1)).phase, 'closed');
    await Worker.runReplayHistory({ workflowBundle }, {events}, start.workflowId);
  }
  assert.deepEqual(versions, new Set(['v1', 'v2']));
});

test('replays v2 cancellation and gate reevaluation when the candidate base moves', async () => {
  await replayFixture('delivery-core-v2-target-drift.json', 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    const reads = activityResults(events, 'evaluateGate');
    assert.equal(new Set(reads.map(result => result.baseSha)).size, 2);
    assert.ok(events.some(event => event.activityTaskCancelRequestedEventAttributes));
    const result = workflowResult(events.at(-1));
    assert.equal(result.target.baseSha, 'c'.repeat(40));
    assert.equal(result.phase, 'closed');
  });
});

test('replays a v2 lost dispatch receipt with original-key readback and no second dispatch', async () => {
  await replayFixture('delivery-core-v2-lost-dispatch-receipt.json', 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    assert.ok(activityFailure(events, 'dispatchGateOnce', failure => failure.applicationFailureInfo.type === 'VerificationRerunUncertain'));
    const writes = activityInputs(events, 'dispatchGateOnce');
    assert.deepEqual(writes.map(([context]) => context.gate.id), ['first-effect', 'second-effect']);
    const [, originalKey] = writes[1];
    assert.ok(originalKey);
    assert.deepEqual(activityInputs(events, 'reconcileGateByOriginalKey').map(([, key]) => key), [originalKey, originalKey]);
    assert.deepEqual(activityInputs(events, 'publishTransitionEvent').flatMap(([event]) => event.payload.state.verdict ?? []),
      ['reconcile-required', 'read-unavailable', 'pass', 'pass', 'pass']);
  });
});

test('replays durable v2 transitions followed by claim and finish on the original Run', async () => {
  const {restart, close} = JSON.parse(await readFile(path.join(here, 'fixtures/delivery-core-v2-outage-continuation.json'), 'utf8'));
  await replayHistory(restart, 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    const transitions = events.flatMap(event => {
      const activity = event.activityTaskScheduledEventAttributes;
      return activity?.activityType.name === 'publishTransitionEvent' ? [decodePayload(activity.input.payloads[0])] : [];
    });
    const result = workflowResult(events.at(-1));
    assert.deepEqual(transitions.map(event => event.sequence), Array.from({length: result.publishedSequence}, (_, index) => index + 1));
    assert.ok(transitions.some(event => event.payload.state.verdict === 'block-for-human'));
    assert.equal(transitions.filter(event => event.kind === 'continuation.claimed').length, 1);
    assert.equal(transitions.filter(event => event.kind === 'continuation.finished').length, 1);
    const updates = events.flatMap(event => event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest ?? []);
    assert.equal(updates.filter(update => update.input.name === 'claimContinuation').length, 1);
    assert.equal(updates.filter(update => update.input.name === 'finishContinuation').length, 4);
    assert.ok(result.continuation.items[0].result.eventId);
  });
  await replayHistory(close, 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    assert.ok(events.some(event => event.timerFiredEventAttributes));
    assert.ok(!events.some(event =>
      event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name === 'finishContinuation'));
    const [pending] = activityResults(events, 'sealContinuationFinishes');
    assert.equal(pending.length, 2);
    const [finish, equivalent] = pending;
    const journaled = events.flatMap(event => {
      const activity = event.activityTaskScheduledEventAttributes;
      return activity?.activityType.name === 'publishTransitionEvent' && activity.input.payloads.length === 2
        ? [activity.input.payloads.map(decodePayload)] : [];
    });
    assert.equal(journaled.length, 1);
    const [[transition, journal]] = journaled;
    assert.equal(transition.kind, 'continuation.finished');
    assert.equal(journal.updateId, finish.updateId);
    assert.deepEqual(workflowResult(events.at(-1)).continuation.items[0].result, journal.response.result);
    const acknowledgements = events.flatMap(event => {
      const activity = event.activityTaskScheduledEventAttributes;
      return activity?.activityType.name === 'acknowledgeContinuationFinish' ? [decodePayload(activity.input.payloads[0])] : [];
    });
    assert.equal(acknowledgements.length, 1);
    const [acknowledged] = acknowledgements;
    assert.equal(acknowledged.updateId, equivalent.updateId);
    assert.equal(acknowledged.commandKey, equivalent.command.commandKey);
    assert.deepEqual(acknowledged.response, journal.response);
  });
});

test('replays v2 workspace launch recovery: legacy pending reconciles, explicit pre-create read failure retries frozen plan', async () => {
  const {legacyPending, preCreateRecovery} = JSON.parse(
    await readFile(path.join(here, 'fixtures/delivery-core-v2-workspace-launch-recovery.json'), 'utf8'),
  );
  await replayHistory(legacyPending, 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    const launches = activityResults(events, 'launchIssueWorkspace');
    const recovers = activityResults(events, 'recoverIssueWorkspace');
    assert.equal(launches.length, 1);
    assert.equal(launches[0].status, 'pending');
    assert.equal(launches[0].preCreateReadUnavailable, undefined);
    assert.equal(recovers.length, 1);
    assert.equal(recovers[0].status, 'bound');
    assert.ok(!events.some(event => {
      const marker = event.markerRecordedEventAttributes;
      return marker?.markerName === 'core_patch' &&
        decodePayload(marker.details['patch-data'].payloads[0]).id === 'delivery-core-v2-pre-create-launch-retry-v1';
    }), 'legacy pending without pre-create evidence must stay on the old reconciliation path');
  });
  await replayHistory(preCreateRecovery, 'delivery-core-v2.ts', 'deliveryCoreV2', events => {
    patchEvent(events, 'delivery-core-v2-pre-create-launch-retry-v1');
    const [planned] = activityResults(events, 'planIssueWorkspace');
    const launchArgs = activityInputs(events, 'launchIssueWorkspace');
    const launches = activityResults(events, 'launchIssueWorkspace');
    assert.equal(launchArgs.length, 2);
    assert.deepEqual(launchArgs[0], [planned]);
    assert.deepEqual(launchArgs[1], [planned]);
    assert.equal(launches[0].status, 'pending');
    assert.equal(launches[0].preCreateReadUnavailable, true);
    assert.equal(launches[0].preCreateReadStage, 'orca-repo-list');
    assert.equal(launches[1].status, 'bound');
    assert.equal(activityInputs(events, 'recoverIssueWorkspace').length, 0);
    assert.ok(events.some(event => event.timerFiredEventAttributes));
  });
});
