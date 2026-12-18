import { existsSync } from 'node:fs';
import { deliveryTerminalPhase, mainAgentDrive } from '../domain/main-agent-drive.mjs';
import { digest } from './communication-access.mjs';
import { investigationState } from './investigation-events.mjs';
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
  const observation = store.latestTerminalDeliveryObservation(threadId, runId);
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

const decisionKinds = {
  approval: 'merge-approval',
  review_risk: 'review-risk-decision',
  review_protocol_error: 'review-protocol-error',
};
const decisionPhases = {
  'merge-approval': 'awaiting-approval',
  'review-risk-decision': 'awaiting-review-risk-decision',
  'review-protocol-error': 'awaiting-review-protocol-recovery',
};

// Re-read open kernel waits; timeline messages can be acknowledged independently of the decision.
function deliveryDecision(store, thread) {
  if (!thread.issue || !thread.sessionId || thread.releasedAt || thread.mergedDelivery) return null;
  const {repository, threadId, issue} = thread;
  return store.readSnapshot(() => {
    const active = store.orchestrator.listRuns({repository, threadId, status: ['running', 'waiting', 'queued'], limit: 2});
    if (active.length !== 1) return null;
    const [run] = active;
    if (run.flowType !== 'single-pr-delivery' || run.context.issue !== issue ||
        (run.externalRef && run.externalRef !== 'issue:' + issue)) return null;
    const waits = store.orchestrator.listOpenWaits({runId: run.runId})
      .filter(wait => Object.hasOwn(decisionKinds, wait.kind));
    if (waits.length !== 1) return null;
    const [{kind, binding, stepId, waitId}] = waits;
    const {sha, pr} = run.context;
    if (!binding || binding.repository !== repository || !/^[a-f0-9]{40}$/.test(sha) ||
        binding.sha !== sha || stepId !== run.currentStep) return null;
    if (kind === 'approval' && (!Number.isSafeInteger(pr) || pr < 1 || binding.pr !== pr)) return null;
    if (kind === 'review_protocol_error' && stepId !== 'reviewing') return null;
    return {runId: run.runId, sha, kind: decisionKinds[kind],
      ...(kind === 'approval' && {pr}), ...(kind === 'review_protocol_error' && {waitId})};
  });
}

export function communicationDrive(store, {thread, events, requests, delegations, now, kernelDecisions}) {
  const saved = store.threadDriveSnapshot(thread.threadId);
  let snapshot = saved?.intakeRunId === thread.continuation?.intakeRunId ? saved : null;
  const decision = kernelDecisions && deliveryDecision(store, thread);
  if (kernelDecisions && Object.values(decisionPhases).includes(snapshot?.delivery?.phase)) {
    snapshot = {...snapshot, delivery: null};
  }
  if (decision) snapshot = {engineVersion: 'v2', delivery: {...decision, state: 'active',
    phase: decisionPhases[decision.kind]}};
  const finishedWorkers = new Set(events.filter(event => ['done', 'stuck'].includes(event.report?.state))
    .map(event => event.report.delegationId));
  const draft = events.findLast(event => event.type === 'draft.submitted');
  const launched = events.some(event => event.actor.role === 'control' && event.type === 'message.recorded' &&
    event.operationKey.startsWith('issue-start:'));
  const drive = mainAgentDrive({thread, events, requests, now, snapshot, terminal: decision ? undefined : saved?.terminal ?? threadDeliveryTerminal(store, thread, saved),
    awaitingFinalization: Boolean(thread.issue && !thread.finalization && !launched && draft &&
      draft.draft.items.every(item => item.status === 'confirmed')),
    investigations: investigationsFor(store, thread, events),
    delegations: delegations.filter(item => item.status === 'assigned' && !item.reviewReceipt && !finishedWorkers.has(item.operationId))
      .map(item => ({id: item.operationId, kind: item.scope.kind})),
  });
  return {...drive, ...(decision && drive.state !== 'TERMINAL' && {decision}), fingerprint: digest(JSON.stringify([drive.phase, snapshot?.delivery?.runId, snapshot?.delivery?.sha,
    drive.pending.map(item => item.id).sort()]))};
}

function snapshotFor(store, threadId, intakeRunId) {
  const current = store.threadDriveSnapshot(threadId);
  return current && current.intakeRunId === intakeRunId ? current : {intakeRunId, revision: 0};
}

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
