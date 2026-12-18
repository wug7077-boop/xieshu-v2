/**
 * C0 pure micro-orchestrator kernel rules (zero I/O, zero wall-clock reads).
 * Implements DAG scheduling, Fork/Join policies, cascade cancellation, Saga compensation,
 * review circuit-breaker evaluation, candidate SHA drift invalidation, and exponential backoff.
 */
import {
  JOIN_POLICIES,
  SHA_PATTERN,
  TERMINAL_RUN_STATUSES,
} from '../platform/contracts/orchestration.mjs';

export const DEFAULT_MAX_REVIEW_ROUNDS = 3;
export const DEFAULT_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_BACKOFF_MAX_MS = 60_000;

// A settled review advances exactly one counter. All reads and retries of an
// unsettled dispatch must keep using the original operation.
export function reviewOperationKey({runId, context}) {
  const {sha, reviewRounds = 0, reviewProtocolFailures = 0} = context;
  return `review:${runId}:${sha}:${reviewRounds}:${reviewProtocolFailures}`;
}

/** Exponential backoff for transient external read/network failures (K6). */
export function computeRetryDelayMs(attempt, { baseMs = DEFAULT_BACKOFF_BASE_MS, maxMs = DEFAULT_BACKOFF_MAX_MS } = {}) {
  const power = Math.max(0, Math.min(10, (Number(attempt) || 1) - 1));
  return Math.min(baseMs * 2 ** power, maxMs);
}

/**
 * Return pending steps whose DAG dependencies (`dependsOn`) are all completed
 * and whose `nextRetryAt` (if any) has elapsed.
 */
export function readySteps(steps, nowMs) {
  const byId = new Map(steps.map(step => [step.stepId, step]));
  return steps.filter(step => {
    if (step.status !== 'pending') return false;
    if (step.nextRetryAt != null && nowMs < step.nextRetryAt) return false;
    const deps = Array.isArray(step.dependsOn) ? step.dependsOn : [];
    return deps.every(depId => ['completed', 'compensated'].includes(byId.get(depId)?.status));
  });
}

/**
 * Evaluate Fork/Join completion for a parent's child runs.
 * Policies:
 *   - 'all': resolves ok when all completed; fails fast on any failed/cancelled (unless failFast=false)
 *   - 'any': resolves ok as soon as one child completes; fails only if all children terminate without success
 *   - 'settle_all': waits until every child reaches a terminal state, then returns full summary
 */
export function evaluateJoin(policy, childRuns, { failFast = true } = {}) {
  if (!JOIN_POLICIES.includes(policy)) throw new TypeError(`不支持的 Join 策略：${policy}`);
  const total = childRuns.length;
  const completed = childRuns.filter(run => run.status === 'completed');
  const failed = childRuns.filter(run => run.status === 'failed' || run.status === 'cancelled');
  const terminalCount = completed.length + failed.length;
  const summary = {
    policy,
    total,
    completedIds: completed.map(run => run.runId),
    failedIds: failed.map(run => run.runId),
  };

  if (total === 0) return { settled: true, ok: true, summary };

  if (policy === 'any') {
    if (completed.length > 0) return { settled: true, ok: true, winnerRunId: completed[0].runId, summary };
    if (terminalCount === total) return { settled: true, ok: false, reason: 'all-children-failed', summary };
    return { settled: false, ok: false, summary };
  }

  if (policy === 'all') {
    if (failed.length > 0 && (failFast || terminalCount === total)) {
      return { settled: true, ok: false, reason: 'child-failed', summary };
    }
    if (completed.length === total) return { settled: true, ok: true, summary };
    return { settled: false, ok: false, summary };
  }

  // settle_all
  if (terminalCount === total) {
    return { settled: true, ok: failed.length === 0, ...(failed.length > 0 && { reason: 'partial-child-failure' }), summary };
  }
  return { settled: false, ok: false, summary };
}

/**
 * Recursively collect all non-terminal run IDs rooted at `targetRunId` (breadth-first)
 * so cancelling a parent run cascades cleanly to every active descendant.
 */
export function planCascadeCancel(allRuns, targetRunId) {
  const byParent = new Map();
  const byId = new Map();
  for (const run of allRuns) {
    byId.set(run.runId, run);
    if (run.parentRunId) {
      const list = byParent.get(run.parentRunId) ?? [];
      list.push(run.runId);
      byParent.set(run.parentRunId, list);
    }
  }
  const result = [];
  const visited = new Set();
  const queue = [targetRunId];
  while (queue.length > 0) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    const run = byId.get(id);
    if (!run) continue;
    if (!TERMINAL_RUN_STATUSES.has(run.status)) result.push(id);
    for (const childId of byParent.get(id) ?? []) queue.push(childId);
  }
  return result;
}

/**
 * Saga rollback planner: given completed steps (ordered by `finishedAt` ascending) plus
 * an optional failed step that also declares a `compensateStep`, return the compensation
 * step IDs to run in reverse chronological order.
 */
export function planCompensation(steps, failedStepId = null) {
  const eligible = steps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) =>
      step.compensateStep &&
      (step.status === 'completed' || (failedStepId && step.stepId === failedStepId)),
    );
  eligible.sort((a, b) => {
    const timeCmp = String(b.step.finishedAt ?? '').localeCompare(String(a.step.finishedAt ?? ''));
    return timeCmp !== 0 ? timeCmp : b.index - a.index;
  });
  const seen = new Set();
  const plan = [];
  for (const { step } of eligible) {
    if (seen.has(step.compensateStep)) continue;
    seen.add(step.compensateStep);
    plan.push({
      forStepId: step.stepId,
      compensateStepId: step.compensateStep,
    });
  }
  return plan;
}

export function validReviewFindings(findings) {
  return Array.isArray(findings) && findings.every(item =>
    item !== null && typeof item === 'object' && !Array.isArray(item) &&
    (item.severity === undefined || ['blocking', 'advisory'].includes(item.severity)));
}

/**
 * Partition review findings by severity (`blocking` vs `advisory`, missing severity defaults to `blocking`)
 * and enforce the review round circuit breaker (K4).
 */
export function evaluateReviewOutcome({
  round,
  maxRounds = DEFAULT_MAX_REVIEW_ROUNDS,
  findings,
  riskAccepted = false,
}) {
  const blocking = [];
  const advisory = [];
  if (!validReviewFindings(findings)) throw new TypeError('独立审查 findings 格式无效');
  for (const item of findings) {
    if (item && item.severity === 'advisory') advisory.push(item);
    else blocking.push(item);
  }
  if (riskAccepted) {
    return { verdict: 'waived', reason: 'review-risk-accepted', blocking, advisory, circuitBroken: false };
  }
  if (blocking.length === 0) {
    return { verdict: 'pass', blocking, advisory, circuitBroken: false };
  }
  if (round >= maxRounds) {
    return {
      verdict: 'circuit-break',
      reason: 'review-round-limit-reached',
      blocking,
      advisory,
      circuitBroken: true,
    };
  }
  return {
    verdict: 'reject',
    reason: 'blocking-review-findings',
    blocking,
    advisory,
    circuitBroken: false,
  };
}

/**
 * Single deterministic candidate-SHA drift rule (K3):
 * Whenever the author produces a new valid 40-char SHA different from `currentSha`,
 * invalidate open approval/review-risk waits and reset to `reviewing`.
 */
export function evaluateCandidateDrift({ currentSha, observedSha, openWaits = [] }) {
  const normalized = typeof observedSha === 'string' ? observedSha.toLowerCase() : '';
  if (!SHA_PATTERN.test(normalized)) return { drifted: false, cancelWaitIds: [] };
  if (typeof currentSha === 'string' && currentSha.toLowerCase() === normalized) {
    return { drifted: false, cancelWaitIds: [] };
  }
  const cancelWaitIds = openWaits
    .filter(wait => wait.status === 'open' && ['approval', 'review_risk', 'review_protocol_error'].includes(wait.kind))
    .map(wait => wait.waitId);
  return {
    drifted: true,
    nextSha: normalized,
    nextStage: 'reviewing',
    cancelWaitIds,
  };
}
