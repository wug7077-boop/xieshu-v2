import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claimContinuation, evaluateGateAdmission, evaluateReviewFeedback, evaluateSeparatedGateStage,
  finishContinuation, gateFailureVerdict, parseGateManifest, transitionEvent, validateReviewRiskAcceptance } from '../src/domain/delivery-core.mjs';
import { consumeDeliveryTransitions, DELIVERY_TRANSITION_CONSUMER } from '../src/control/delivery-transition-consumer.mjs';
import { observeDeliveryTermination } from '../src/control/delivery-terminal.mjs';
import { resolveLiveCoordinatorHandle } from '../src/control/controller-wake-client.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const repository = 'example/core';
const manifest = parseGateManifest([
  {timing: 'candidate', id: '证据', kind: 'readonly', implementationVersion: 'v1', paramsDigest: 'proof'},
  {timing: 'candidate', id: 'verification', kind: 'side-effect', implementationVersion: 'v2', paramsDigest: 'rerun'},
]);
const target = {repository, pr: 10, branch: 'work', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyDigest: 'policy'};
const sessionId = '11111111-1111-4111-8111-111111111111';
const runId = 'original-run';

test('validates the ordered manifest, exact target, and six-state results in the pure core', () => {
  const legacyDigest = createHash('sha256').update(JSON.stringify(manifest.entries)).digest('hex');
  assert.equal(manifest.manifestDigest, legacyDigest);
  assert.equal(evaluateGateAdmission(manifest, target).verdict, 'pass');
  assert.equal(evaluateGateAdmission({...manifest, entries: [...manifest.entries].reverse()}, target).verdict, 'block-for-human');
  assert.equal(evaluateGateAdmission(manifest, {...target, policyDigest: ''}).verdict, 'block-for-human');
  const proof = {...target, verdict: 'pass', evidenceId: 'proof', expiresAt: 10_000};
  for (const drift of [{sha: 'new-head'}, {baseSha: 'new-base'}, {pr: 11}, {policyDigest: 'new-policy'}]) {
    assert.equal(evaluateSeparatedGateStage(manifest, {'证据': proof, verification: {verdict: 'pass'}},
      {...target, ...drift}, 1).verdict, 'read-unavailable');
  }
  assert.equal(evaluateSeparatedGateStage(manifest, {'证据': proof, verification: {verdict: 'pass'}}, target, 10_000).verdict,
    'read-unavailable');
  for (const [type, verdict] of [['VerificationRerunReadUnavailable', 'read-unavailable'],
    ['VerificationRerunUncertain', 'reconcile-required']]) {
    const verification = gateFailureVerdict({cause: {type}}, 'wait');
    assert.equal(verification, verdict);
    const result = evaluateSeparatedGateStage(manifest, {'证据': {...proof, verdict: 'reject-to-author'}, verification: {
      verdict: verification,
    }}, target, 1);
    assert.equal(result.verdict, verdict);
  }
  const review = {sha: target.sha, selectedSha: target.sha, enabled: true, status: 'completed'};
  assert.equal(evaluateReviewFeedback(target, {...review, findings: [{}]}).verdict, 'reject-to-author');
  assert.equal(evaluateReviewFeedback(target, {...review, findings: [{severity: 'advisory'}]}).verdict, 'pass');
  assert.equal(evaluateReviewFeedback(target, {...review, findings: [{severity: 'advisory'}, {severity: 'advisory'}]}).verdict, 'pass');
  assert.equal(evaluateReviewFeedback(target, {...review, findings: [{severity: 'advisory'}, {severity: 'blocking'}]}).verdict, 'reject-to-author');
  assert.equal(evaluateReviewFeedback(target, {...review, findings: [{severity: 'advisory'}, {}]}).verdict, 'reject-to-author');
  assert.equal(evaluateReviewFeedback(target, {...review, findings: [{severity: 'advisory'}]}, {respectSeverity: false}).verdict, 'reject-to-author');
  assert.equal(evaluateReviewFeedback(target, review).verdict, 'pass');
  assert.equal(evaluateReviewFeedback(target, {...review, selectedSha: 'wrong'}).verdict, 'wait');
});

test('claim and finish require the original session, key and event sequence', () => {
  const item = {id: 'check', ready: true, wake: {status: 'delivered'}};
  const state = {mode: 'active', sessionId, runId, items: [item]};
  const command = {sessionId, id: item.id, commandKey: item.id};
  assert.equal(claimContinuation(state, {...command, sessionId: 'other'}, 'now').status, 'blocked');
  const {claim} = claimContinuation(state, command, 'now');
  const claimed = {...state, items: [{...item, claim}]};
  const finish = {...command, operationKey: claim.operationKey, sequence: 5, outcome: 'completed'};
  assert.equal(finishContinuation(claimed, {...finish, operationKey: 'changed'}, undefined).status, 'blocked');
  assert.equal(finishContinuation(claimed, finish, undefined).status, 'read-result');
  const evidence = {sessionId, sequence: 5, operationKey: claim.operationKey, eventId: 'original-result'};
  assert.equal(finishContinuation(claimed, finish, {...evidence, sequence: 6}).status, 'blocked');
  assert.equal(finishContinuation(claimed, finish, {...evidence, sessionId: 'other'}).status, 'blocked');
  const finished = finishContinuation(claimed, finish, evidence);
  assert.equal(finished.status, 'settled');
  const archived = {...state, items: [{...item, claim, result: finished.result}]};
  assert.deepEqual(finishContinuation(archived, finish, undefined), finished);
  assert.equal(finishContinuation(archived, {...finish, sequence: 6}, undefined).status, 'blocked');
});

test('projection pauses only the missing stream, resumes in sequence, and commits cursor, drive, SSE and wake together', t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  assert.equal(store.foreignKeysEnabled(), true);
  store.put({profile: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['src/*']},
    state: 'active', onboardPlan: 'original'});
  function setup(issue, engineVersion) {
    const threadId = issueTaskId(repository, issue);
    const workflowId = threadId + '-intake';
    const ownRun = runId + '-' + issue;
    store.putOperation(repository, {id: workflowId, workflowId, type: 'issueTaskIntake', state: 'reserved',
      onboardPlan: 'original', runId: ownRun, engineVersion});
    store.putCommunicationThread({threadId, issue, repository, sessionId: sessionId.slice(0, -2) + issue,
      continuation: {intakeRunId: ownRun}});
    const thread = store.communicationThread(threadId);
    const append = (sequence, phase = 'checking-ci', items = []) => {
      const transition = transitionEvent(threadId, ownRun, sequence, 'delivery.phase', {
        continuation: {sessionId: thread.sessionId, mode: 'active', items}, state: {phase, target},
      });
      return store.appendTransitionEvent({...transition, workflowId, runId: ownRun, threadId, repository, engineVersion: 'v2'});
    };
    return {threadId, ownRun, append, cursor: () => store.transitionCursor(DELIVERY_TRANSITION_CONSUMER, threadId, ownRun)};
  }
  const v2 = setup(17, 'v2');
  const other = setup(18, 'v2');
  const legacy = setup(19, undefined);
  v2.append(1);
  v2.append(3, 'awaiting-approval');
  other.append(1);
  legacy.append(1);
  assert.equal(consumeDeliveryTransitions(store), 2);
  assert.equal(v2.cursor().lastSequence, 1);
  assert.equal(v2.cursor().blockedReason, 'gap-detected');
  assert.equal(other.cursor().lastSequence, 1);
  assert.equal(legacy.cursor().blockedReason, 'original-v2-run-unconfirmed');
  assert.equal(store.threadDriveSnapshot(legacy.threadId), null);

  const priorChanges = store.readChanges({repository, threadId: v2.threadId}).watermark;
  const item = {id: 'verify', ready: true, next: 'Check the candidate'};
  v2.append(2, 'checking-ci', [item]);
  v2.append(2, 'checking-ci', [item]);
  assert.throws(() => v2.append(2, 'closed'), {status: 409, code: 'delivery-transition-conflict'});

  const writeCursor = store.putTransitionCursor;
  store.putTransitionCursor = cursor => {
    if (cursor.stream === v2.threadId && cursor.lastSequence === 2) throw new Error('Rollback the projection');
    return writeCursor(cursor);
  };
  assert.throws(() => consumeDeliveryTransitions(store), /Rollback the projection/);
  assert.equal(v2.cursor().lastSequence, 1);
  assert.equal(store.threadDriveSnapshot(v2.threadId).revision, 1);
  assert.equal(store.readChanges({repository, threadId: v2.threadId}).watermark, priorChanges);
  assert.deepEqual(store.pendingWakeOutbox(v2.threadId), []);
  store.putTransitionCursor = writeCursor;

  assert.equal(consumeDeliveryTransitions(store), 2);
  assert.equal(v2.cursor().lastSequence, 3);
  assert.equal(v2.cursor().blockedReason, null);
  const drive = store.threadDriveSnapshot(v2.threadId);
  assert.equal(drive.revision, 3);
  assert.equal(drive.delivery.phase, 'awaiting-approval');
  const changes = store.readChanges({repository, threadId: v2.threadId, afterSeq: priorChanges});
  assert.deepEqual(changes.events.filter(change => change.entityKind === 'thread-drive').map(change => change.data.revision), [2, 3]);
  assert.equal(store.pendingWakeOutbox(v2.threadId).length, 0);
  assert.equal(consumeDeliveryTransitions(store), 0);
});

test('a confirmed abrupt termination fences the original stream and drains its outstanding wake', t => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'xieshu-terminal-v2-'));
  const filename = path.join(scratch, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => { store.close(); rmSync(scratch, {recursive: true, force: true}); });
  const threadId = issueTaskId(repository, 23);
  const workflowId = threadId + '-intake';
  const owner = {threadId, workflowId, repository, runId};
  store.put({profile: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['src/*']},
    state: 'active', onboardPlan: 'original'});
  store.putOperation(repository, {id: workflowId, workflowId, runId, engineVersion: 'v2',
    type: 'issueTaskIntake', state: 'reserved', onboardPlan: 'original'});
  store.putCommunicationThread({threadId, repository, issue: 23, sessionId, continuation: {intakeRunId: runId}});
  const initial = {...owner, stream: threadId, epoch: runId, sequence: 1, engineVersion: 'v2', kind: 'gate.evaluated',
    payload: {state: {phase: 'checking-ci', verdict: 'block-for-human', target}, continuation: {sessionId, mode: 'active',
      items: [{id: 'work', ready: true}, {id: 'claimed', ready: false, claim: {operationKey: 'original-claim'}}]}}};
  store.appendTransitionEvent(initial);
  consumeDeliveryTransitions(store);
  assert.equal(store.pendingWakeOutbox(threadId).length, 1);
  observeDeliveryTermination(filename, {...owner, runId: 'other-run'}, 'TERMINATED');
  assert.equal(store.latestTransitionEvent(threadId, runId).sequence, 1);
  observeDeliveryTermination(filename, owner, 'TERMINATED');
  observeDeliveryTermination(filename, owner, 'TERMINATED');
  assert.equal(store.latestTransitionEvent(threadId, runId).sequence, 2);
  assert.equal(store.latestTransitionEvent(threadId, runId).payload.continuation.items[0].disposition, 'continuation-abandoned');
  assert.throws(() => store.appendTransitionEvent({...initial, sequence: 3}), {code: 'delivery-transition-conflict'});
  consumeDeliveryTransitions(store);
  assert.equal(store.pendingWakeOutbox(threadId).length, 0);
  assert.equal(store.threadDriveSnapshot(threadId).terminal, 'cancelled');
});

test('resolveLiveCoordinatorHandle validates configured terminal before falling back cleanly', async () => {
  const seen = [];
  const run = async (_program, args) => {
    seen.push(args);
    const handle = args[args.indexOf('--terminal') + 1];
    if (handle === 'term_live_1') {
      return JSON.stringify({ok: true, result: {terminal: {
        handle, worktreeId: 'wt', tabId: 't1', leafId: 'l1', connected: true, writable: true, orphaned: false,
      }}});
    }
    return JSON.stringify({ok: true, result: {terminal: {handle, connected: false, writable: false, orphaned: true}}});
  };
  assert.equal(
    await resolveLiveCoordinatorHandle('issue-1-test', '/tmp', {
      env: {XIESHU_ORCA_COORDINATOR_HANDLE: 'term_live_1'}, run,
    }),
    'term_live_1'
  );
  assert.equal(
    await resolveLiveCoordinatorHandle('issue-1-test', '/tmp', {
      env: {XIESHU_ORCA_COORDINATOR_HANDLE: 'term_dead_1', XIESHU_COMMUNICATION_HOME: '/nonexistent-dir-for-test'}, run,
    }),
    null
  );
  assert.equal(seen.length, 2);
});

test('TD-01b AC3 & AC4: validateReviewRiskAcceptance enforces exact target and safe fields, and transition consumer projects compact circuit-breaker summary', t => {
  const sha = 'a'.repeat(40);
  const expected = { repository, sha };
  const valid = validateReviewRiskAcceptance({
    repository, sha, decisionId: 'risk-dec-1', reason: '  已评估风险并接受  ',
  }, expected);
  assert.deepEqual(valid, {
    valid: true,
    decision: { repository, sha, decisionId: 'risk-dec-1', reason: '已评估风险并接受' },
  });
  for (const invalid of [
    null,
    [],
    { repository: 'other/repo', sha, decisionId: 'd1', reason: 'ok' },
    { repository, sha: 'b'.repeat(40), decisionId: 'd1', reason: 'ok' },
    { repository, sha: sha.toUpperCase(), decisionId: 'd1', reason: 'ok' },
    { repository, sha: 'short', decisionId: 'd1', reason: 'ok' },
    { repository, sha, decisionId: '', reason: 'ok' },
    { repository, sha, decisionId: ' padded ', reason: 'ok' },
    { repository, sha, decisionId: 'line1\nline2', reason: 'ok' },
    { repository, sha, decisionId: 'd'.repeat(129), reason: 'ok' },
    { repository, sha, decisionId: 'd1', reason: '   ' },
    { repository, sha, decisionId: 'd1', reason: 'x'.repeat(1001) },
    { repository, sha, decisionId: 'd1', reason: 'bad\u0007control' },
    { repository, sha, decisionId: 'd1', reason: 'broken\ud800surrogate' },
  ]) {
    assert.equal(validateReviewRiskAcceptance(invalid, expected).valid, false);
  }

  // Transition consumer attaches compact 5-field reviewCircuitBreaker summary only when present.
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  store.put({
    profile: { repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['src/*'] },
    state: 'active', onboardPlan: 'original',
  });
  const threadId = issueTaskId(repository, 88);
  const workflowId = threadId + '-intake';
  store.putOperation(repository, {
    id: workflowId, workflowId, type: 'issueTaskIntake', state: 'reserved',
    onboardPlan: 'original', runId, engineVersion: 'v2',
  });
  store.putCommunicationThread({ threadId, issue: 88, repository, sessionId, continuation: { intakeRunId: runId } });
  const push = (sequence, kind, state) => {
    const transition = transitionEvent(threadId, runId, sequence, kind, {
      continuation: { sessionId, mode: 'active', items: [] },
      state,
    });
    store.appendTransitionEvent({ ...transition, workflowId, runId, threadId, repository, engineVersion: 'v2' });
  };
  push(1, 'delivery.target-selected', { phase: 'evaluating-gates', target });
  assert.equal(consumeDeliveryTransitions(store), 1);
  assert.equal(Object.hasOwn(store.threadDriveSnapshot(threadId).delivery, 'reviewCircuitBreaker'), false);

  push(2, 'delivery.review-circuit-broken', {
    phase: 'awaiting-review-risk-decision',
    verdict: 'block-for-human',
    reason: 'review-round-limit-reached',
    target,
    reviewCircuitBreaker: {
      roundCount: 3,
      maxRounds: 3,
      sha,
      delegationId: 'del-88',
      findings: [{ path: 'src/a.mjs', line: 10, impact: 'large payload omitted from drive snapshot' }],
      totalFindings: 2,
      omittedFindings: 0,
      advisoryFindings: 1,
      summary: 'src/a.mjs:10 large payload',
      acceptedDecision: null,
    },
  });
  assert.equal(consumeDeliveryTransitions(store), 1);
  const brokenSnapshot = store.threadDriveSnapshot(threadId);
  assert.equal(brokenSnapshot.delivery.phase, 'awaiting-review-risk-decision');
  assert.deepEqual(brokenSnapshot.delivery.reviewCircuitBreaker, {
    roundCount: 3,
    maxRounds: 3,
    sha,
    totalFindings: 2,
    acceptedDecision: null,
  });
  assert.equal(Object.hasOwn(brokenSnapshot.delivery.reviewCircuitBreaker, 'findings'), false);
});
