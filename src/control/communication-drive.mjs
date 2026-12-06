import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { deliveryTerminalPhase, mainAgentDrive } from '../domain/main-agent-drive.mjs';
import { continuationItems } from '../domain/issue-continuation.mjs';
import { digest } from './communication-access.mjs';
import { investigationState } from './investigation-events.mjs';
import { settleWakeItems } from './wake-outbox.mjs';
import { openProjectStore } from './project-store.mjs';

export function threadDeliveryTerminal(store, thread, snapshot = store.threadDriveSnapshot(thread.threadId)) {
  if (thread.mergedDelivery) return 'merged';
  const {threadId, repository, continuation} = thread;
  const id = threadId + '-intake';
  const intake = store.operation(repository, id);
  if (intake && (intake.type !== 'issueTaskIntake' || intake.workflowId !== id ||
      intake.intakeRequest?.coordinationOnly || intake.intakeRequest?.acceptance === 'read-only')) return;
  const runId = continuation?.intakeRunId ?? intake?.runId;
  if (runId && intake?.runId && runId !== intake.runId) return;
  const saved = deliveryTerminalPhase({state: 'ended', phase: snapshot?.terminal});
  if (!thread.issue && saved && (!runId || snapshot.intakeRunId === runId)) return saved;
  if (intake && snapshot?.intakeRunId &&
      (runId === snapshot.intakeRunId || (!runId && saved))) {
    const phase = saved ?? deliveryTerminalPhase(snapshot.delivery ?? undefined);
    if (phase) return phase;
  }
  // Older controllers also journaled terminal observations without saving a terminal snapshot.
  const observation = store.latestDeliveryObservation(threadId);
  const observedIntake = observation?.content?.intakeRunId;
  if (runId && observedIntake && runId !== observedIntake) return;
  return deliveryTerminalPhase(observation?.delivery);
}

function investigationsFor(store, thread, events) {
  const recorded = new Set(events.filter(event => event.investigationRecord).map(event => event.investigationRecord.decisionId));
  return events.filter(event => event.investigation).flatMap(event => {
    const {decisionId: id, topic} = event.investigation;
    const decision = store.investigationDecision(id);
    if (decision?.threadId !== thread.threadId || decision.revision !== event.investigation.revision || recorded.has(id)) return [];
    let status = investigationState(store, decision);
    if (status === 'approved') {
      const current = store.clarificationTopic(thread.repository, topic);
      if (current?.activeDecisionId !== id || current.closure || current.epoch !== decision.binding.epoch) return [];
      status = decision.delivery ? 'dispatched' : decision.intent ? 'reconciling' : 'approved';
    }
    return [{id, topic, status}];
  });
}

export function communicationDrive(store, {thread, events, requests, delegations, now}) {
  const saved = store.threadDriveSnapshot(thread.threadId);
  const snapshot = saved?.intakeRunId === thread.continuation?.intakeRunId ? saved : null;
  const finishedWorkers = new Set(events.filter(event => ['done', 'stuck'].includes(event.report?.state))
    .map(event => event.report.delegationId));
  const draft = events.findLast(event => event.type === 'draft.submitted');
  const launched = events.some(event => event.actor.role === 'control' && event.type === 'message.recorded' &&
    event.operationKey.startsWith('issue-start:'));
  const drive = mainAgentDrive({thread, events, requests, now, snapshot, terminal: saved?.terminal ?? threadDeliveryTerminal(store, thread, saved),
    awaitingFinalization: Boolean(thread.issue && !thread.finalization && !launched && draft &&
      draft.draft.items.every(item => item.status === 'confirmed')),
    investigations: investigationsFor(store, thread, events),
    delegations: delegations.filter(item => item.status === 'assigned' && !item.reviewReceipt && !finishedWorkers.has(item.operationId))
      .map(item => ({id: item.operationId, kind: item.scope.kind})),
  });
  return {...drive, fingerprint: digest(JSON.stringify([drive.phase, snapshot?.delivery?.runId, snapshot?.delivery?.sha,
    drive.pending.map(item => item.id).sort()]))};
}

function readyItem(item) {
  return {id: item.id, ...(item.step?.next && {next: item.step.next}),
    ...(item.evidence?.answer?.sequence && {answerSequence: item.evidence.answer.sequence})};
}

function trackedItem(item) {
  return {...readyItem(item), ...(item.claim && {claim: {operationKey: item.claim.operationKey}}),
    ...(item.result && {result: true})};
}

function trackingOf(status) {
  return {mode: status.mode, items: (status.items ?? []).filter(item => item.claim || item.result).map(trackedItem)};
}

function snapshotFor(store, threadId, intakeRunId) {
  const current = store.threadDriveSnapshot(threadId);
  return current && current.intakeRunId === intakeRunId ? current : {intakeRunId, revision: 0};
}

// The task controller already holds the result of the verified original Run. Persist it for
// later hook reads, including threads that never registered continuation.
export function recordDriveTerminal(filename, {threadId, repository, issue, intakeRunId}, result) {
  const {pr, sha, mergeSha} = result ?? {};
  const phase = deliveryTerminalPhase({state: 'ended', phase: result?.phase});
  if (!filename || !phase || !existsSync(filename)) return;
  const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
  if (phase === 'merged' && !(validSha(sha) && validSha(mergeSha) && Number.isSafeInteger(pr) && pr > 0)) return;
  const store = openProjectStore(filename);
  try {
    store.transaction(() => {
      const thread = store.communicationThread(threadId);
      if (!thread || thread.repository !== repository.toLowerCase() || (thread.issue ?? undefined) !== (issue ?? undefined) ||
          (thread.continuation && thread.continuation.intakeRunId !== intakeRunId)) return;
      const id = threadId + '-intake';
      const intake = store.operation(repository, id);
      if (typeof intakeRunId === 'string' && intakeRunId && intake?.type === 'issueTaskIntake' && intake.workflowId === id) {
        if (intake.runId && intake.runId !== intakeRunId) return;
        if (!intake.runId) store.putOperation(repository, {...intake, runId: intakeRunId});
      }
      const snapshot = snapshotFor(store, threadId, intakeRunId);
      if (snapshot.terminal !== phase) store.putThreadDriveSnapshot(threadId, {...snapshot, terminal: phase});
      if (phase === 'merged' && !thread.mergedDelivery) store.putCommunicationThread({...thread, mergedDelivery: {pr, sha, mergeSha}});
    });
  } finally { store.close(); }
}

// Called inside the Activity's local transaction. Only the observation ages out. The operator's
// mode and accepted claim/result receipts stay usable when a poll is late or the Worker restarts.
export function recordDriveObservation(store, thread, {registration, plan, facts, status, revision, observedAt}) {
  const intakeRunId = registration.intakeRunId;
  const current = snapshotFor(store, thread.threadId, intakeRunId);
  const {observedAt: previousAt = 0, ...prior} = current;
  if (observedAt < previousAt) return;
  const {delivery, children} = facts;
  const next = {...prior, delivery: delivery ?? null,
    children: plan.steps.filter(step => children?.[step.id]?.state === 'active')
      .map(step => ({state: 'active', issue: step.childIssue, runId: step.childRunId})),
    ready: facts.hold ? [] : continuationItems(plan, facts).filter(item => item.ready).map(readyItem),
  };
  if (status && revision === current.revision) next.tracking = trackingOf(status);
  // Keep the freshness lease current without rewriting an unchanged row on every iteration.
  if (!isDeepStrictEqual(next, prior) || observedAt - previousAt >= 7000) {
    store.putThreadDriveSnapshot(thread.threadId, {...next, observedAt});
  }
}

export function recordDriveContinuation(store, binding, action, body, response) {
  if (!response || response.status === 'blocked') return;
  store.transaction(() => {
    const thread = store.communicationThread(binding.threadId);
    const intakeRunId = thread?.continuation?.intakeRunId;
    if (!intakeRunId || thread.sessionId !== binding.sessionId ||
        (binding.continuation && binding.continuation.intakeRunId !== intakeRunId)) return;
    const current = snapshotFor(store, thread.threadId, intakeRunId);
    if (response.claim || response.result) settleWakeItems(store, thread.threadId, [body.id]);
    const previous = current.tracking ?? {mode: 'active', items: []};
    let tracking = previous;
    if (response.mode) tracking = trackingOf(response);
    else if (response.claim || response.result) {
      const items = new Map(previous.items.map(item => [item.id, item]));
      const prior = items.get(body.id);
      items.set(body.id, response.result ? {...prior, id: body.id, result: true} :
        {...trackedItem({...response.item, id: body.id, claim: response.claim}), ...(prior?.result && {result: true})});
      tracking = {...previous, items: [...items.values()]};
    }
    if (!isDeepStrictEqual(previous, tracking) || (action === 'mode' && !current.tracking)) {
      store.putThreadDriveSnapshot(thread.threadId, {...current, revision: current.revision + 1, tracking});
    }
  });
}
