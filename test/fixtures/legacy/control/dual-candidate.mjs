import { dualCandidateReadback } from '../../../../src/control/dual-candidate.mjs';
import { isDeepStrictEqual } from 'node:util';
import { communicationError } from '../../../../src/domain/communication.mjs';
import { resolveContainerConfig } from '../../../../src/platform/contracts/container-config.mjs';
import { readCandidateRound } from './issue-candidate-count.mjs';

export function isDualCandidateEnabled(store, repository, containerId = 'single-pr-default') {
  const projectId = store.projectIdentity(repository)?.projectId;
  if (!projectId) return false;
  const {values} = resolveContainerConfig({
    businessType: 'single-pr', projectConfig: store.projectConfig(projectId).document,
    overrides: store.containerConfigOverride(projectId, containerId).document,
  });
  return values.candidates.dualCandidate;
}

export function candidateAcceptance(scope, issueCard) {
  return issueCard?.acceptance || scope.objective;
}

// Admit under the same transaction as the live repository switch check. The plan
// survives stopping the plugin and precedes all delegation writes for this attempt.
export async function dispatchDualCandidate(ctx, roundId, selection, delegate) {
  const {store, thread: {threadId}, binding: {repository}, owner, issueCard, authorize, containerId} = ctx;
  const round = store.transaction(() => {
    authorize();
    const current = readCandidateRound(store, threadId, roundId);
    const decision = current?.decisions.at(-1);
    if (decision?.count !== 2 || decision.ref.eventId !== selection.ref.eventId || !isDeepStrictEqual(current.owner, owner)) {
      throw communicationError(409, 'candidate-choice-changed', '本轮数量决定已变化，请沿原记录核对');
    }
    const issued = store.issueDelegations(threadId).filter(item =>
      item.round === roundId && isDeepStrictEqual(item.owner, owner));
    if (!issued.some(item => item.slot === 'B') && !isDualCandidateEnabled(store, repository, containerId)) return null;
    if (current.dualPlan) return current;
    const a = issued.find(item => item.slot === 'A');
    // A delegated before the plugin was installed received the round objective.
    const acceptance = a ? a.acceptance ?? current.scope.objective : candidateAcceptance(current.scope, issueCard);
    const started = {...current, dualPlan: {decision, slots: ['A', 'B'], acceptance}};
    store.putIssueCandidateRound(started);
    return started;
  });
  const unavailable = {status: 'extension-unavailable',
    reason: '本轮已选择双候选，待本仓启用双候选流程。改用单候选须引用用户的新决定。'};
  if (!round) return unavailable;

  for (const slot of round.dualPlan.slots) {
    const result = await delegate(slot, round.dualPlan.decision);
    if (result?.status === 'extension-unavailable') return unavailable;
  }
  return {status: 'dual-candidate', dualCandidate: dualCandidateReadback(readCandidateRound(store, threadId, roundId),
    store.issueDelegations(threadId), store.communicationEvents(threadId))};
}

function selectionEvidence(result, {source, sha}) {
  const candidates = result.candidates.filter(item => source === 'C' || item.slot === source);
  for (const item of candidates) {
    if ((!item.sha && !item.outputs.length) || (source !== 'C' && (item.status !== 'done' || (item.sha && item.sha !== sha)))) {
      throw communicationError(409, 'candidate-source-unconfirmed', '所选版本须能追溯到本轮对应候选的交卷或产物回执');
    }
  }
  return candidates.map(({slot, operationId, sha, outputs, evidence}) => ({
    slot, operationId, ...(sha && {sha}), outputs, reportSequences: evidence.map(item => item.sequence),
  }));
}

export async function selectDualCandidate(ctx, request, proveVersion) {
  const {store, thread: {threadId}, owner, authorize} = ctx;
  function readRound() {
    const round = readCandidateRound(store, threadId, request.round);
    if (!round?.dualPlan || !isDeepStrictEqual(round.owner, owner)) {
      throw communicationError(409, 'candidate-plan-required', '请沿本单原 Run 已开始的双候选轮次选择拟交付版本');
    }
    return round;
  }
  function replay(round) {
    const prior = round.selections?.find(item => item.key === request.key);
    if (!prior) return null;
    if (prior.sha !== request.sha || prior.source !== request.source) {
      throw communicationError(409, 'candidate-selection-conflict', '原选择键已固定另一版本或来源');
    }
    return {status: prior === round.selections.at(-1) ? 'candidate-selected' : 'selection-superseded', selected: prior};
  }
  function readSources(round, delegations) {
    return selectionEvidence(dualCandidateReadback(round, delegations, store.communicationEvents(threadId)), request);
  }

  const round = readRound();
  const repeated = replay(round);
  if (repeated) return repeated;
  const delegations = store.issueDelegations(threadId);
  const sources = readSources(round, delegations);
  const sourceDelegation = request.source === 'C' ? null : delegations.find(item => item.operationId === sources[0].operationId);
  await proveVersion(request.sha, sourceDelegation);
  return store.transaction(() => {
    authorize();
    const latest = readRound();
    const repeated = replay(latest);
    if (repeated) return repeated;
    if (latest.selections?.length !== round.selections?.length ||
        !isDeepStrictEqual(sources, readSources(latest, store.issueDelegations(threadId)))) {
      throw communicationError(409, 'candidate-selection-changed', '候选证据或拟交付版本已变化，请回读后再选择');
    }
    const selected = {key: request.key, sha: request.sha, source: request.source, sources};
    store.putIssueCandidateRound({...latest, selections: [...(latest.selections ?? []), selected]});
    return {status: 'candidate-selected', selected};
  });
}
