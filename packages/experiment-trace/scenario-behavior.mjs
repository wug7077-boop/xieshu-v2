const feedbackStages = new Set(['feedback-delivery', 'feedback-delivery-reconciliation']);
const sha = /^[a-f0-9]{40}$/;

function includesInOrder(steps, ...expected) {
  let next = 0;
  for (const {stage, outcome} of steps) {
    if (expected[next] === stage + '/' + outcome && ++next === expected.length) return true;
  }
  return false;
}

// Three fixed IDs have described different counterexamples in V2 captures.
// The persisted steps and their linked evidence establish which one ran.
export function deliveryScenarioBehavior(scenario, projection) {
  const steps = Array.isArray(projection?.steps) ? projection.steps.filter(Boolean) : [];
  const rows = Array.isArray(projection?.layerTrace?.rows) ? projection.layerTrace.rows : [];
  const seen = (...expected) => includesInOrder(steps, ...expected);
  const linked = (stage, outcome, accepts) => rows.some(row =>
    row?.stage === stage && row.outcome === outcome && accepts(row) &&
    steps.some(step => step.eventId != null && step.eventId === row.eventId && step.stage === stage && step.outcome === outcome));
  const merged = projection?.phase === 'merged' && seen('workflow-completed/merged');
  const noFeedback = !steps.some(step => feedbackStages.has(step.stage));
  switch (scenario) {
    case 'publish-duplicate':
      if (merged && seen('ci-check/reject-to-author', 'feedback-delivery/pass', 'duplicate-candidate-read/deduplicated',
        'ci-check/pass', 'workflow-completed/merged') &&
        linked('duplicate-candidate-read', 'deduplicated', row => row.output?.sendCount === 1)) return 'current';
      if (merged && noFeedback && seen('candidate-publish/pass', 'ci-check/pass', 'duplicate-candidate-read/deduplicated',
        'workflow-completed/merged')) return 'initial';
      return 'unverified';
    case 'publish-ambiguous':
      if (merged && seen('ci-check/reject-to-author', 'feedback-delivery/reconcile-required', 'feedback-delivery-reconciliation/reconcile-required',
        'feedback-delivery-reconciliation/pass', 'ci-check/pass', 'workflow-completed/merged') &&
        linked('feedback-delivery-reconciliation', 'pass', row => row.output?.sendCount === 1)) return 'current';
      if (projection?.phase === 'publishing' && noFeedback && seen('candidate-scope/block-for-human') &&
        !steps.some(step => ['initial-push', 'candidate-publish', 'ci-check', 'merge'].includes(step.stage))) return 'initial';
      return 'unverified';
    case 'publish-repair-readback':
      if (merged && seen('candidate-publish/reconcile-required', 'candidate-publish-reconciliation/reconcile-required',
        'candidate-publish-reconciliation/pass', 'ci-check/pass', 'workflow-completed/merged') &&
        linked('candidate-publish-reconciliation', 'reconcile-required', ({input, output}) =>
          sha.test(output?.head ?? '') && sha.test(output?.remoteHead ?? '') &&
          output.head !== output.remoteHead && output.remoteHead === input?.candidateSha)) return 'current';
      if (merged && !seen('candidate-publish-reconciliation/reconcile-required') &&
        seen('candidate-publish/reconcile-required', 'candidate-publish-reconciliation/read-unavailable',
          'candidate-publish-reconciliation/pass', 'ci-check/pass', 'workflow-completed/merged')) return 'initial';
      return 'unverified';
    default:
      return undefined;
  }
}
