import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  envLockKey,
  validateArtifactPayload,
  validateWaitResolution,
  worktreeLockKey,
} from '../src/platform/contracts/orchestration.mjs';
import {
  computeRetryDelayMs,
  evaluateCandidateDrift,
  evaluateJoin,
  evaluateReviewOutcome,
  planCascadeCancel,
  planCompensation,
  readySteps,
} from '../src/domain/orchestrator-kernel.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

test('C0 contracts validate all 6 standard renderable artifact kinds and reject malformed payloads', () => {
  assert.ok(validateArtifactPayload('checklist', {
    items: [{ id: 'AC1', title: 'Smoke passes', status: 'pass', source: 'auto' }],
  }));
  assert.throws(() => validateArtifactPayload('checklist', {
    items: [{ id: 'AC1', title: 'Bad', status: 'unknown', source: 'auto' }],
  }), /状态无效/);

  assert.ok(validateArtifactPayload('pr', { repository: 'org/repo', pr: 12, branch: 'feat/x', sha: SHA_A, baseSha: SHA_B }));
  assert.throws(() => validateArtifactPayload('pr', { repository: 'org/repo', pr: 12, branch: 'feat/x', sha: 'short' }), /40 位/);

  assert.ok(validateArtifactPayload('review', { round: 1, maxRounds: 3, blocking: [], advisory: [{ msg: 'nit' }] }));
  assert.ok(validateArtifactPayload('deploy', { environment: 'staging', targetSha: SHA_A, status: 'deployed' }));
  assert.ok(validateArtifactPayload('media', { mimeType: 'image/png', artifactPath: 'shots/a.png', sha256: '0'.repeat(64) }));
  assert.ok(validateArtifactPayload('decision_card', {
    waitId: 'w1', title: 'Approve', actions: [{ id: 'approve', label: 'Yes' }],
  }));
  assert.equal(worktreeLockKey('/tmp/wt1'), 'worktree:/tmp/wt1');
  assert.equal(envLockKey('Org/Repo', 'Staging'), 'env:org/repo:staging');
});

test('validateWaitResolution enforces strong repo + pr + 40-char SHA binding', () => {
  const wait = {
    waitId: 'w1', kind: 'approval', status: 'open',
    binding: { repository: 'org/repo', pr: 42, sha: SHA_A },
  };
  assert.equal(validateWaitResolution(wait, { action: 'approve', repository: 'org/repo', pr: 42, sha: SHA_B, decisionId: 'd1' }).valid, false);
  assert.equal(validateWaitResolution(wait, { action: 'approve', repository: 'org/repo', pr: 99, sha: SHA_A, decisionId: 'd1' }).valid, false);
  assert.equal(validateWaitResolution(wait, { action: 'approve', repository: 'org/repo', pr: 42, sha: SHA_A, decisionId: '' }).valid, false);
  assert.equal(validateWaitResolution(wait, { action: 'approve', repository: 'ORG/REPO', pr: 42, sha: SHA_A, decisionId: 'd1' }).valid, true);
});

test('readySteps resolves DAG dependencies and nextRetryAt backoff timestamps', () => {
  const steps = [
    { stepId: 'a', status: 'completed', dependsOn: [] },
    { stepId: 'b', status: 'pending', dependsOn: ['a'], nextRetryAt: 1000 },
    { stepId: 'c', status: 'pending', dependsOn: ['a'], nextRetryAt: 5000 },
    { stepId: 'd', status: 'pending', dependsOn: ['b', 'c'], nextRetryAt: null },
  ];
  assert.deepEqual(readySteps(steps, 2000).map(s => s.stepId), ['b']);
  assert.deepEqual(readySteps(steps, 5000).map(s => s.stepId), ['b', 'c']);
  assert.equal(computeRetryDelayMs(1), 5000);
  assert.equal(computeRetryDelayMs(10), 60000);
});

test('evaluateJoin supports all, any, and settle_all policies', () => {
  const children = [
    { runId: 'c1', status: 'completed' },
    { runId: 'c2', status: 'failed' },
    { runId: 'c3', status: 'running' },
  ];
  assert.equal(evaluateJoin('all', children).settled, true);
  assert.equal(evaluateJoin('all', children).ok, false);
  assert.equal(evaluateJoin('any', children).settled, true);
  assert.equal(evaluateJoin('any', children).ok, true);
  assert.equal(evaluateJoin('any', children).winnerRunId, 'c1');
  assert.equal(evaluateJoin('settle_all', children).settled, false);
  assert.equal(evaluateJoin('settle_all', [children[0], children[1]]).settled, true);
});

test('planCascadeCancel recursively collects active descendants and skips terminal runs', () => {
  const runs = [
    { runId: 'root', parentRunId: null, status: 'running' },
    { runId: 'c1', parentRunId: 'root', status: 'waiting' },
    { runId: 'c2', parentRunId: 'root', status: 'completed' },
    { runId: 'gc1', parentRunId: 'c1', status: 'running' },
    { runId: 'other', parentRunId: null, status: 'running' },
  ];
  assert.deepEqual(planCascadeCancel(runs, 'root'), ['root', 'c1', 'gc1']);
});

test('planCompensation orders rollback steps in reverse chronological order', () => {
  const steps = [
    { stepId: 's1', status: 'completed', compensateStep: 'r1', finishedAt: '2026-12-16T00:01:00Z' },
    { stepId: 's2', status: 'completed', compensateStep: 'r2', finishedAt: '2026-12-16T00:02:00Z' },
    { stepId: 's3', status: 'failed', compensateStep: null, finishedAt: '2026-12-16T00:03:00Z' },
  ];
  assert.deepEqual(planCompensation(steps, 's3').map(p => p.compensateStepId), ['r2', 'r1']);
});

test('evaluateReviewOutcome enforces blocking/advisory grading, 3-round circuit breaker, and risk acceptance', () => {
  assert.equal(evaluateReviewOutcome({ round: 1, maxRounds: 3, findings: [{ severity: 'advisory', msg: 'nit' }] }).verdict, 'pass');
  assert.equal(evaluateReviewOutcome({ round: 2, maxRounds: 3, findings: [{ msg: 'missing severity defaults blocking' }] }).verdict, 'reject');
  assert.equal(evaluateReviewOutcome({ round: 3, maxRounds: 3, findings: [{ severity: 'blocking', msg: 'bug' }] }).verdict, 'circuit-break');
  assert.equal(evaluateReviewOutcome({ round: 3, maxRounds: 3, findings: [{ severity: 'blocking', msg: 'bug' }], riskAccepted: true }).verdict, 'waived');
  assert.equal(evaluateReviewOutcome({ round: 1, findings: [], riskAccepted: true }).verdict, 'waived');
});

test('evaluateCandidateDrift invalidates open approval and review_risk waits on new SHA', () => {
  const waits = [
    { waitId: 'w-app', kind: 'approval', status: 'open' },
    { waitId: 'w-risk', kind: 'review_risk', status: 'open' },
    { waitId: 'w-fault', kind: 'review_protocol_error', status: 'open' },
    { waitId: 'w-other', kind: 'user_input', status: 'open' },
  ];
  assert.equal(evaluateCandidateDrift({ currentSha: SHA_A, observedSha: SHA_A, openWaits: waits }).drifted, false);
  const drift = evaluateCandidateDrift({ currentSha: SHA_A, observedSha: SHA_B, openWaits: waits });
  assert.equal(drift.drifted, true);
  assert.equal(drift.nextStage, 'reviewing');
  assert.deepEqual(drift.cancelWaitIds, ['w-app', 'w-risk', 'w-fault']);
});
