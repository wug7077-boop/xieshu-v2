const SHA = /^[a-f\d]{40}$/i;
const LOWER_SHA = /^[a-f0-9]{40}$/;

const ordinaryCorePhases = new Set([
  'registered', 'awaiting-worktree-plan', 'launching', 'awaiting-worktree-reconciliation', 'awaiting-task-conversation',
  'coordinating', 'discovering-candidate', 'evaluating-gates', 'publishing', 'confirming-created-pr', 'checking-ci',
  'awaiting-review', 'awaiting-approval', 'awaiting-review-risk-decision', 'rechecking-for-merge', 'sending-feedback',
  'awaiting-repair-candidate', 'reconciliation-required', 'merged', 'closed', 'cancelled', 'failed',
]);

const fixedSliceCorePhases = new Set([
  'registered', 'discovering-candidate', 'evaluating-gates', 'publishing', 'confirming-created-pr',
  'checking-ci', 'awaiting-approval', 'rechecking-for-merge', 'reconciliation-required', 'merged',
]);
const repairSliceCorePhases = new Set(['sending-feedback', 'awaiting-repair-candidate']);

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

/** Single shared validator for ordinary single-PR deliveryCoreV2 query and completion states. */
export function ordinaryDeliveryCoreState(state, input) {
  if (state?.engineVersion !== 'v2' || !ordinaryCorePhases.has(state.phase)) return null;
  if (state.attempt !== undefined && state.attempt !== null &&
      (!Number.isSafeInteger(state.attempt) || state.attempt < 0)) return null;
  if (state.target !== undefined && state.target !== null) {
    if (typeof state.target !== 'object' || Array.isArray(state.target) || state.target.repository !== input?.repository) return null;
    if (state.target.sha !== undefined && !matches(SHA, state.target.sha)) return null;
    if (state.target.baseSha !== undefined && !matches(SHA, state.target.baseSha)) return null;
    if (state.target.branch !== undefined && typeof state.target.branch !== 'string') return null;
    if (state.target.policyDigest !== undefined && typeof state.target.policyDigest !== 'string') return null;
    if (state.target.pr !== undefined && state.target.pr !== null &&
        !(Number.isSafeInteger(state.target.pr) && state.target.pr > 0)) return null;
  }
  if (state.sha !== undefined && state.sha !== null && !matches(SHA, state.sha)) return null;
  if (state.pr !== undefined && state.pr !== null && !(Number.isSafeInteger(state.pr) && state.pr > 0)) return null;
  if (state.mergeSha !== undefined && state.mergeSha !== null &&
      (state.phase !== 'merged' || !matches(SHA, state.mergeSha))) return null;
  if (state.target?.sha && state.sha && state.target.sha.toLowerCase() !== state.sha.toLowerCase()) return null;
  if (state.target?.pr !== undefined && state.pr !== undefined && state.target.pr !== state.pr) return null;
  if (state.phase === 'merged') {
    const mergedPr = state.pr ?? state.target?.pr;
    const mergedSha = state.sha ?? state.target?.sha;
    if (!matches(SHA, state.mergeSha) || !matches(SHA, mergedSha) ||
        !(Number.isSafeInteger(mergedPr) && mergedPr > 0)) return null;
  }
  if (state.reviewCircuitBreaker !== undefined && state.reviewCircuitBreaker !== null &&
      (typeof state.reviewCircuitBreaker !== 'object' || Array.isArray(state.reviewCircuitBreaker) ||
        (state.reviewCircuitBreaker.sha !== undefined && !matches(SHA, state.reviewCircuitBreaker.sha)))) {
    return null;
  }
  return state;
}

/** Single shared validator for slice child deliveryCoreV2 query and completion states. */
export function slicePrCoreState(state, input) {
  const repairable = input?.sliceDelivery?.mode === 'split' && input?.maxRepairs === 1;
  if (state?.engineVersion !== 'v2' ||
      !(fixedSliceCorePhases.has(state.phase) || (repairable && repairSliceCorePhases.has(state.phase)))) return null;
  if (state.mergeSha !== undefined && state.mergeSha !== null &&
      (state.phase !== 'merged' || !matches(LOWER_SHA, state.mergeSha))) return null;
  const { target } = state;
  if (!target) return ['registered', 'discovering-candidate'].includes(state.phase) ? state : null;
  if (typeof target !== 'object' || Array.isArray(target)) return null;
  const pin = input?.target;
  if (!pin || typeof pin !== 'object') return null;
  const repair = repairable && state.attempt === 2 && state.sha !== pin.sha && matches(LOWER_SHA, state.sha) &&
    typeof target.reportId === 'string' && target.reportId.length > 0;
  const prValid = target.pr === null ? state.phase !== 'merged' : (Number.isSafeInteger(target.pr) && target.pr > 0);
  const mergeValid = state.phase !== 'merged' || matches(LOWER_SHA, state.mergeSha);
  return ['repository', 'branch', 'baseSha', 'policyDigest'].every(key => target[key] === pin[key]) &&
    target.sha === state.sha && target.pr === state.pr && prValid && mergeValid &&
    (state.reportId === undefined || state.reportId === target.reportId) &&
    (repair || (state.attempt === 1 && state.sha === pin.sha && target.reportId === pin.reportId)) ? state : null;
}

export function validateDeliveryCoreV2State(state, input) {
  return input?.sliceDelivery ? slicePrCoreState(state, input) : ordinaryDeliveryCoreState(state, input);
}
