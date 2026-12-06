import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeContinuationPlan, STARTUP_CONTINUATION_PLAN } from '../src/domain/issue-continuation-plan.mjs';
import { fileURLToPath } from 'node:url';
import { Worker } from '@temporalio/worker';
import proto from '@temporalio/proto';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures/single-pr-78-events.json');
const workflowPath = path.resolve(here, '../src/engine/workflow.ts');
const replayWorkflowId = 'replay-workflow-001';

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
  await Worker.runReplayHistory({workflowsPath: path.resolve(here, '../src/engine', entry)}, history, start.workflowId);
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

function continuationUpdates(events) {
  const requests = new Map(events.flatMap(event => {
    const request = event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest;
    return request ? [[event.eventId, request.input]] : [];
  }));
  return events.flatMap(event => {
    const completion = event.workflowExecutionUpdateCompletedEventAttributes;
    if (!completion) return [];
    const request = requests.get(completion.acceptedEventId);
    if (!['claimIssueContinuation', 'finishIssueContinuation'].includes(request?.name)) return [];
    const command = decodePayload(request.args.payloads[1]);
    return [{
      id: typeof command === 'string' ? command : command.id,
      name: request.name,
      result: decodePayload(completion.outcome.success.payloads[0]),
      acceptedEventId: completion.acceptedEventId,
      event,
    }];
  });
}

test('replays the sanitized completed single-PR history offline', async () => {
  const history = JSON.parse(await readFile(fixturePath, 'utf8'));
  assert.equal(history.events.length, 78, 'fixture must retain the full recorded event history');
  assert.equal(history.events.at(-1).eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED');

  const typedHistory = proto.temporal.api.history.v1.History.fromObject(history);
  await Worker.runReplayHistory({ workflowsPath: workflowPath }, typedHistory, replayWorkflowId);
});

// 改动前录制的旧历史：发现候选、审查待定和待批准都由 Workflow 每五秒读一次。
// 新代码必须按原路径重放，不能因为换成了观察 Activity 而重放失败。
for (const [name, file, workflowId] of [
  ['发现候选、审查待定与待批准的空闲轮询', 'idle-poll-before-watch.json', 'record-idle-poll'],
  ['返修候选的空闲轮询', 'awaiting-repair-poll-before-watch.json', 'record-awaiting-repair'],
]) {
  test(`replays the recorded idle polls before observations existed: ${name}`, async () => {
    const { events } = JSON.parse(await readFile(path.join(here, 'fixtures', file), 'utf8'));
    const timers = events.filter(event => event.eventType === 'EVENT_TYPE_TIMER_STARTED');
    assert.ok(timers.length >= 2, 'fixture must contain the five-second idle polls');
    const history = proto.temporal.api.history.v1.History.fromObject({ events });
    await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, workflowId);
  });
}

test('replays the ambiguous feedback execution that closed before Workflow readback was available', async () => {
  const file = path.join(here, 'fixtures/feedback-closed-before-reconciliation.json');
  const { events } = JSON.parse(await readFile(file, 'utf8'));
  const end = events.at(-1).workflowExecutionCompletedEventAttributes.result.payloads[0];
  assert.equal(JSON.parse(Buffer.from(end.data, 'base64')).phase, 'reconciliation-required');
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, 'publish-ambiguous');
});

test('replays the pre-publish review that watched after candidate-changed', async () => {
  const file = path.join(here, 'fixtures/pre-publish-review-before-candidate-rediscovery.json');
  const { events } = JSON.parse(await readFile(file, 'utf8'));
  const advance = events.find(event => event.activityTaskScheduledEventAttributes?.activityType?.name === 'advanceIssueReview');
  const completion = events.find(event => event.activityTaskCompletedEventAttributes?.scheduledEventId === advance.eventId);
  const result = completion.activityTaskCompletedEventAttributes.result.payloads[0];
  assert.deepEqual(JSON.parse(Buffer.from(result.data, 'base64')), {status: 'candidate-changed'});
  assert.ok(events.slice(events.indexOf(completion) + 1).some(event =>
    event.activityTaskScheduledEventAttributes?.activityType?.name === 'watchPrePublishReview'));
  const history = proto.temporal.api.history.v1.History.fromObject({ events });
  await Worker.runReplayHistory({ workflowsPath: path.resolve(here, '../src/engine/auto-workflow.ts') }, history, 'review-report-changed');
});

for (const scenario of ['intake', 'continuation']) {
  test('replays the pre-gateway issue ' + scenario + ' history', async () => {
    const file = path.join(here, 'fixtures', 'issue-' + scenario + '-before-wake-gateway.json');
    const history = proto.temporal.api.history.v1.History.fromObject(JSON.parse(await readFile(file, 'utf8')));
    const scheduled = history.events.flatMap(event => event.activityTaskScheduledEventAttributes?.activityType?.name ?? []);
    assert.ok(scheduled.includes(scenario === 'intake' ? 'readAcceptanceBaseline' : 'sendIssueContinuation'));
    if (scenario === 'continuation') {
      const attachment = history.events.find(event => event.activityTaskScheduledEventAttributes?.activityType?.name === 'attachIssueConversation');
      const receipt = history.events.find(event => event.activityTaskCompletedEventAttributes?.scheduledEventId?.toString() === attachment.eventId.toString());
      const {registration} = JSON.parse(Buffer.from(receipt.activityTaskCompletedEventAttributes.result.payloads[0].data));
      const plan = normalizeContinuationPlan(STARTUP_CONTINUATION_PLAN, {issue: 7});
      assert.equal(registration.planDigest, createHash('sha256').update(JSON.stringify(plan)).digest('hex'));
    }
    await Worker.runReplayHistory({workflowsPath: path.resolve(here, '../src/engine/issue-intake.ts')}, history,
      scenario === 'intake' ? 'baseline-intake-205' : 'baseline-continuation-205-intake');
  });
}

test('replays the gate Run rejected under the legacy path list', async () => {
  await replayFixture('gate-runs/legacy-rejected.json', 'auto-workflow.ts', 'autoSinglePr', events => {
    assert.ok(activityFailure(events, 'pushInitialCandidate', failure => failure.message.includes('allowlist')));
    assert.equal(workflowResult(events.at(-1)).phase, 'reconciliation-required');
  });
});

test('replays the gate Run rejected under the frozen strict allowlist', async () => {
  await replayFixture('gate-runs/strict-rejected.json', 'auto-workflow.ts', 'autoSinglePr', events => {
    assert.ok(activityFailure(events, 'publishCandidate', failure => failure.message.includes('开工时固定的路径白名单')));
    assert.equal(workflowResult(events.at(-1)).phase, 'reconciliation-required');
  });
});

test('replays the gate Run from sensitive-path rejection through resumed CI checking', async () => {
  await replayFixture('gate-runs/ordinary-checking-ci.json', 'auto-workflow.ts', 'autoSinglePr', events => {
    assert.deepEqual(activityResults(events, 'inspectCandidate').map(result => result.status), ['failed']);
    const blocked = activityFailure(events, 'publishCandidate',
      failure => failure.applicationFailureInfo?.type === 'SensitivePathsBlocked');
    assert.ok(blocked);
    const laterActivities = events.slice(events.indexOf(blocked) + 1)
      .flatMap(event => event.activityTaskScheduledEventAttributes?.activityType.name ?? []);
    assert.ok(laterActivities.includes('sendFeedback'));
    assert.equal(laterActivities.at(-1), 'inspectCandidate');
    assert.equal(events.at(-1).eventType, 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED');
  });
});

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

test('replays a grouped continuation wake consumed only after both items are claimed', async () => {
  await replayFixture('issue-continuation-grouped-wake.json', 'issue-intake.ts', 'issueTaskIntake', events => {
    patchEvent(events, 'unified-continuation-wake-v1');
    patchEvent(events, 'continuation-wake-consumption-v1');
    const { continuation } = workflowResult(events.at(-1));
    assert.equal(continuation.wakes.length, 1);
    const [wake] = continuation.wakes;
    assert.equal(wake.status, 'settled');
    assert.equal(new Set(wake.itemIds).size, 2);

    const updates = continuationUpdates(events);
    const claims = updates.filter(update => update.result.status === 'claimed');
    assert.deepEqual(claims.map(update => update.id), wake.itemIds);
    assert.ok(claims[0].result.claim.at < claims[1].result.claim.at);
    assert.equal(wake.settledAt, claims[1].result.claim.at);
    const secondClaim = claims[1];
    const accepted = events.findIndex(event => event.eventId === secondClaim.acceptedEventId);
    const reads = events.slice(accepted + 1, events.indexOf(secondClaim.event))
      .flatMap(event => event.activityTaskScheduledEventAttributes?.activityType.name === 'readIssueContinuation'
        ? [decodePayload(event.activityTaskScheduledEventAttributes.input.payloads[1])] : []);
    assert.deepEqual(reads.map(read => [read.id, read.status, read.itemIds]), [[wake.id, 'uncertain', wake.itemIds]]);
    for (const id of wake.itemIds) {
      const itemUpdates = updates.filter(update => update.id === id);
      assert.deepEqual(itemUpdates.map(update => [update.name, update.result.status]), [
        ['claimIssueContinuation', 'claimed'],
        ['claimIssueContinuation', 'already-claimed'],
        ['finishIssueContinuation', 'settled'],
        ['finishIssueContinuation', 'settled'],
      ]);
    }
  });
});

test('replays a terminal candidate claimed and finished after delivery exits', async () => {
  await replayFixture('issue-continuation-terminal-candidate.json', 'issue-intake.ts', 'issueTaskIntake', events => {
    const child = events.find(event => event.childWorkflowExecutionCompletedEventAttributes);
    assert.ok(child);
    const childResult = decodePayload(child.childWorkflowExecutionCompletedEventAttributes.result.payloads[0]);
    assert.ok(childResult.reportId);
    const marker = patchEvent(events, 'settle-terminal-candidate-continuation-v1');
    const itemId = 'delivery:verify-candidate:' + childResult.sha;
    const updates = continuationUpdates(events).filter(update => update.id === itemId);
    assert.deepEqual(updates.map(update => [update.name, update.result.status]), [
      ['claimIssueContinuation', 'claimed'],
      ['claimIssueContinuation', 'already-claimed'],
      ['finishIssueContinuation', 'settled'],
    ]);
    assert.ok(events.indexOf(child) < events.indexOf(marker));
    assert.ok(events.indexOf(marker) < events.indexOf(updates[0].event));
    const result = workflowResult(events.at(-1));
    assert.equal(result.phase, 'reconciliation-required');
    assert.equal(result.reportId, childResult.reportId);
    assert.equal(result.continuation.mode, 'closed');
    assert.equal(result.continuation.items.find(item => item.id === itemId).result.outcome, 'blocked');
  });
});

test('replays terminal autoSinglePr retaining the rejected candidate report', async () => {
  await replayFixture('auto-single-pr-terminal-candidate.json', 'auto-workflow.ts', 'autoSinglePr', events => {
    patchEvent(events, 'initial-push-before-create-v1');
    patchEvent(events, 'retain-terminal-candidate-report-v1');
    assert.ok(activityFailure(events, 'pushInitialCandidate', failure => failure.message === 'base-diverged'));
    const candidate = activityResults(events, 'readCandidate').find(result => result?.reportId);
    assert.ok(candidate);
    const result = workflowResult(events.at(-1));
    assert.equal(result.phase, 'reconciliation-required');
    assert.equal(result.reportId, candidate.reportId);
  });
});

test('replays both pinned manifest implementations against the v2 delivery workflow', async () => {
  const {histories} = JSON.parse(await readFile(path.join(here, 'fixtures/delivery-core-v2-manifest-versions.json'), 'utf8'));
  assert.equal(histories.length, 2);
  const versions = new Set();
  for (const {events} of histories) {
    const start = events[0].workflowExecutionStartedEventAttributes;
    assert.equal(start.workflowType.name, 'deliveryCoreV2');
    const {gateManifest} = decodePayload(start.input.payloads[0]);
    versions.add(gateManifest.entries[0].implementationVersion);
    assert.equal(activityResults(events, 'evaluateGate').length, 1);
    assert.equal(workflowResult(events.at(-1)).phase, 'closed');
    await Worker.runReplayHistory({workflowsPath: path.resolve(here, '../src/engine/delivery-core-v2.ts')},
      {events}, start.workflowId);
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
    const inputs = name => events.flatMap(event => {
      const activity = event.activityTaskScheduledEventAttributes;
      return activity?.activityType.name === name ? [activity.input.payloads.map(decodePayload)] : [];
    });
    const writes = inputs('dispatchGateOnce');
    assert.deepEqual(writes.map(([context]) => context.gate.id), ['first-effect', 'second-effect']);
    assert.deepEqual(inputs('reconcileGateByOriginalKey').map(([, key]) => key), [writes[1][1], writes[1][1]]);
    assert.deepEqual(inputs('publishTransitionEvent').flatMap(([event]) => event.payload.state.verdict ?? []),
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
