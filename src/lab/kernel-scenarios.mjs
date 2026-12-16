// A scenario without matching test results cannot supply evidence for the archive.
const endToEnd = 'test/orchestrator-e2e.test.mjs';
export const kernelScenarios = {
  'kernel-rules': { file: 'test/orchestrator-kernel.test.mjs' },
  'single-pr-delivery-lifecycle-and-merge-crash-recovery': { file: endToEnd, prefix: 'E2E: single-pr-delivery ' },
  'review-3-round-circuit-breaker-and-risk-acceptance': { file: endToEnd, prefix: 'E2E: review ' },
  'invalid-ci-malformed-review-failed-run-and-default-daemon-recovery': { file: 'test/orchestrator-p0.test.mjs' },
  'parent-multi-agent-parallel-and-cascade-cancel': { file: endToEnd, prefix: 'E2E: parent-multi-agent ' },
  'deploy-verify-env-lock-and-saga-rollback': { file: endToEnd, prefix: 'E2E: deploy-verify ' },
  'orchestrator-http': { file: endToEnd, prefix: 'E2E: 4330 HTTP ' },
  'orchestration-board-custom-flow-and-isolation': { file: 'test/orchestration-board.test.mjs' },
  'orchestrator-receipts': { file: 'test/orchestrator-receipts.test.mjs' },
  'deployment-receipts': { file: 'test/orchestrator-deployment.test.mjs' },
  'orchestration-coordination': { file: 'test/orchestrator-coordination.test.mjs' },
  'orchestration-progress': { file: 'test/orchestrator-progress.test.mjs' },
  'wake-batch-recovery': { file: 'test/wake-batch.test.mjs' },
  'wake-delivery-recovery': { file: 'test/wake-delivery.test.mjs' },
};

export function passedKernelScenario(key, row) {
  const spec = kernelScenarios[key];
  return !!spec && row?.file === spec.file && Array.isArray(row.tests) && row.tests.length > 0 &&
    row.tests.every(test => test?.status === 'passed' && typeof test.name === 'string' &&
      test.name.trim() && test.name.startsWith(spec.prefix ?? ''));
}
