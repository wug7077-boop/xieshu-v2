import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Context } from '@temporalio/activity';
import { bindDeliveryWriter } from '../src/agents/delivery-writer-binding.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { claimContinuation, compactActivityTask, evaluateGateAdmission, evaluateReviewFeedback, evaluateSeparatedGateStage,
  finishContinuation, gateFailureVerdict, isHistoryBudgetNearLimit, nextReadUnavailableDelayMs, parseGateManifest,
  transitionEvent, validateReviewRiskAcceptance } from '../src/domain/delivery-core.mjs';
import { consumeDeliveryTransitions, DELIVERY_TRANSITION_CONSUMER } from '../src/control/delivery-transition-consumer.mjs';
import { observeDeliveryTermination } from '../src/control/delivery-terminal.mjs';
import { resolveLiveCoordinatorHandle } from '../src/control/controller-wake-client.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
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

test('TD-02 AC2 & AC3: nextReadUnavailableDelayMs and isHistoryBudgetNearLimit cover boundaries and defaults', () => {
  const sequence = [];
  let delay = 5_000;
  for (let i = 0; i < 6; i++) {
    sequence.push(delay);
    delay = nextReadUnavailableDelayMs(delay);
  }
  assert.deepEqual(sequence, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.equal(nextReadUnavailableDelayMs(0), 10_000);
  assert.equal(nextReadUnavailableDelayMs(-500), 10_000);
  assert.equal(nextReadUnavailableDelayMs(undefined), 10_000);
  assert.equal(nextReadUnavailableDelayMs(Number.NaN), 10_000);
  assert.equal(nextReadUnavailableDelayMs(Number.POSITIVE_INFINITY), 60_000);
  assert.equal(nextReadUnavailableDelayMs(1_000, {initialMs: 1_000, maxMs: 5_000}), 2_000);
  assert.equal(nextReadUnavailableDelayMs(3_000, {initialMs: 1_000, maxMs: 5_000}), 5_000);

  assert.equal(isHistoryBudgetNearLimit(), false);
  assert.equal(isHistoryBudgetNearLimit(null), false);
  assert.equal(isHistoryBudgetNearLimit({}), false);
  assert.equal(isHistoryBudgetNearLimit({historyLength: 34_999, historySize: 34_999_999, continueAsNewSuggested: false}), false);
  assert.equal(isHistoryBudgetNearLimit({continueAsNewSuggested: true}), true);
  assert.equal(isHistoryBudgetNearLimit({historyLength: 35_000}), true);
  assert.equal(isHistoryBudgetNearLimit({historyLength: 35_001}), true);
  assert.equal(isHistoryBudgetNearLimit({historySize: 35_000_000}), true);
  assert.equal(isHistoryBudgetNearLimit({historySize: 35_000_001}), true);
  assert.equal(isHistoryBudgetNearLimit({historyLength: 99, historySize: 999}, {maxEvents: 100, maxBytes: 1_000}), false);
  assert.equal(isHistoryBudgetNearLimit({historyLength: 100}, {maxEvents: 100, maxBytes: 1_000}), true);
  assert.equal(isHistoryBudgetNearLimit({historySize: 1_000}, {maxEvents: 100, maxBytes: 1_000}), true);
});

test('TD-02 AC1: compactActivityTask shrinks >25 KB task to <1.5 KB while preserving writer semantics and issueDeliveryCoreActivities compatibility', async t => {
  assert.equal(compactActivityTask(undefined), undefined);
  assert.equal(compactActivityTask(null), undefined);
  assert.equal(compactActivityTask(false), undefined);
  assert.equal(compactActivityTask(''), undefined);

  const scratch = mkdtempSync(path.join(tmpdir(), 'xieshu-td02-compact-'));
  t.after(() => rmSync(scratch, {recursive: true, force: true}));
  const tree = path.join(scratch, 'repo');
  const stateRoot = path.join(scratch, 'state');
  mkdirSync(tree, {recursive: true});
  mkdirSync(stateRoot, {recursive: true});
  const git = (...args) => execFileSync('git', args, {cwd: tree, encoding: 'utf8'}).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(path.join(tree, 'README.md'), 'init\n');
  git('add', 'README.md');
  git('commit', '-m', 'init');
  const baseSha = git('rev-parse', 'HEAD');
  const issue = 358;
  const threadId = issueTaskId(repository, issue);
  const branch = 'xieshu/' + threadId;
  git('checkout', '-b', branch);
  writeFileSync(path.join(tree, 'work.txt'), 'candidate\n');
  git('add', 'work.txt');
  git('commit', '-m', 'candidate');
  const sha = git('rev-parse', 'HEAD');
  const realTree = realpathSync(tree);
  const gitDir = git('rev-parse', '--path-format=absolute', '--absolute-git-dir');
  const workspaceIdentity = 'wt2:td02-compact';
  const profileDigest = '1'.repeat(64);
  const pathPolicyDigest = '2'.repeat(64);
  const operationId = 'op-td02-1';
  const scopeDigest = '3'.repeat(64);

  const filename = path.join(scratch, 'registry.sqlite');
  const store = openProjectStore(filename);
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['work.txt']};
  const workflowId = threadId + '-intake';
  store.put({profile, state: 'active', onboardPlan: 'original'});
  store.putOperation(repository, {
    id: workflowId, workflowId, runId, engineVersion: 'v2',
    type: 'issueTaskIntake', state: 'reserved', onboardPlan: 'original',
  });
  store.putCommunicationThread({
    threadId, issue, repository, sessionId,
    continuation: {intakeRunId: runId, sessionId, workspaceIdentity},
  });
  putSetting(store, 'review.dispatchEnabled', true, {repository: repository});
  store.close();

  const claims = await openWriterClaims(realTree, {registryFilename: filename});
  let confirmedWriter;
  try {
    const claim = {repository, workspaceIdentity, gitDir, workflowId: threadId, sliceId: 'delivery', operationId, scopeDigest};
    claims.acquire(claim);
    claims.beginLaunch(claim);
    confirmedWriter = {...claims.confirmLaunch(claim, sessionId), confirmationSource: 'orca-launch-receipt'};
  } finally {
    claims.close();
  }

  const taskInput = {
    verifyForMerge: true,
    workflowId: threadId,
    repository,
    baseBranch: 'main',
    profileDigest,
    issue,
    pathPolicyDigest,
    pathMode: 'general',
    branch,
    baseSha,
    workspaceIdentity,
    sessionId,
  };
  const bulkyPrompt = 'BRIEF_BODY_' + 'x'.repeat(25_000);
  const fullTask = {
    input: taskInput,
    plan: {
      writerProtocol: 1,
      repository,
      issue,
      workflowId: threadId,
      operationId,
      repoId: 'repo-1',
      repoPath: '/srv/orca/source/example',
      displayName: '#358 TD-02',
      enableGitHooks: true,
      branch,
      baseRef: 'refs/remotes/origin/main',
      baseSha,
      allowedPaths: ['src/**', 'test/**'],
      issueCard: {title: 'TD-02', body: 'y'.repeat(2_000)},
      prompt: bulkyPrompt,
    },
    receipt: {
      ok: true,
      writer: confirmedWriter,
      recovery: {source: 'orca-launch-receipt', operationId, observedHead: baseSha, plannedHead: baseSha},
      result: {
        worktree: {
          id: 'wt-1',
          repoId: 'repo-1',
          projectId: 'github:' + repository,
          path: realTree,
          branch: 'refs/heads/' + branch,
          head: baseSha,
          comment: 'xieshu:intake:' + operationId,
          displayName: '#358 TD-02',
          identity: {key: workspaceIdentity, kind: 'worktree-v2', extra: 'z'.repeat(1_000)},
        },
        launch: {
          worktreeId: 'wt-1',
          operationId: 'native-op-1',
          outcome: {kind: 'structured', sessionId, metadata: 'm'.repeat(1_000)},
          prompt: {outcome: 'journaled', text: bulkyPrompt},
        },
        naming: {status: 'confirmed', displayName: '#358 TD-02', detail: 'n'.repeat(1_000)},
      },
    },
  };

  const fullSize = Buffer.byteLength(JSON.stringify(fullTask), 'utf8');
  const compact = compactActivityTask(fullTask);
  const compactJson = JSON.stringify(compact);
  const compactSize = Buffer.byteLength(compactJson, 'utf8');
  assert.ok(fullSize > 25_000, `expected bulky task > 25KB, got ${fullSize}`);
  assert.ok(compactSize < 1_500, `expected compact task < 1.5KB, got ${compactSize}`);
  assert.ok(!compactJson.includes('BRIEF_BODY_'));
  assert.deepEqual(compact.input, taskInput);
  assert.deepEqual(compact.plan, {operationId, enableGitHooks: true});
  assert.equal(compact.receipt.ok, true);
  assert.equal(Object.hasOwn(compact.receipt, 'role'), false);
  assert.equal(Object.hasOwn(compact.receipt, 'recovery'), false);
  assert.deepEqual(Object.keys(compact.receipt.writer).sort(), ['holder', 'status']);
  assert.deepEqual(compact.receipt.result, {
    worktree: {path: realTree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
    launch: {outcome: {sessionId}},
  });

  // Strict Object.hasOwn(receipt, 'writer') & minimal fixture handling.
  const withoutWriter = compactActivityTask({
    input: taskInput,
    plan: {operationId},
    receipt: {result: {worktree: {path: realTree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}}}},
  });
  assert.equal(Object.hasOwn(withoutWriter.receipt, 'writer'), false);
  assert.equal(Object.hasOwn(withoutWriter.receipt, 'ok'), false);
  assert.equal(Object.hasOwn(withoutWriter.plan, 'enableGitHooks'), false);
  assert.deepEqual(withoutWriter.receipt.result, {
    worktree: {path: realTree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
  });

  const nullWriter = compactActivityTask({input: taskInput, receipt: {writer: null}});
  assert.equal(Object.hasOwn(nullWriter.receipt, 'writer'), true);
  assert.equal(nullWriter.receipt.writer, null);
  assert.equal(nullWriter.plan, undefined);
  await assert.rejects(bindDeliveryWriter(realTree, taskInput, nullWriter.receipt), /写入权/);

  const readOnly = compactActivityTask({input: taskInput, receipt: {role: 'read-only-acceptance'}});
  assert.equal(readOnly.receipt.role, 'read-only-acceptance');
  await assert.rejects(bindDeliveryWriter(realTree, taskInput, readOnly.receipt), /只读/);

  const launchOnly = compactActivityTask({input: taskInput, receipt: {result: {launch: {outcome: {sessionId}}}}});
  assert.deepEqual(launchOnly.receipt.result, {launch: {outcome: {sessionId}}});

  // Real issueDeliveryCoreActivities integration against compacted task.
  const controller = new AbortController();
  t.mock.method(Context, 'current', () => ({
    info: {workflowExecution: {workflowId, runId}},
    heartbeat: () => {},
    cancellationSignal: controller.signal,
  }));
  let capturedRegistration;
  let capturedFeedback;
  let capturedGithubArgs;
  let remoteBase = baseSha;
  const activities = issueDeliveryCoreActivities({
    request: {
      workflowId: threadId, repository, issue, stateRoot,
      profileDigest, pathPolicyDigest, gateManifest: issueDeliveryManifest,
    },
    project: profile,
    managed: {},
    filename,
    runId,
    attachIssueConversation: async () => {},
    advanceReview: async (_store, reg) => {
      capturedRegistration = reg;
      return {status: 'assigned', operationId: 'rev-op-1'};
    },
    sendAuthorFeedback: async (_input, payload) => {
      capturedFeedback = payload;
      return {messageId: 'msg-fb-1'};
    },
    resolveCoordinator: async () => 'term_coord_1',
    githubApi: async () => ({commit: {sha: remoteBase}}),
    githubFactory: resolve => {
      capturedGithubArgs = resolve();
      return {
        confirmCreatedPublication: async () => ({status: 'confirmed', pr: 7, head: sha, remoteHead: sha}),
      };
    },
  });

  // bindDeliveryCore exercises taskPath() + bindDeliveryWriter().
  assert.deepEqual(await activities.bindDeliveryCore(compact), {sessionId});

  // candidate-base exercises taskPath().
  const gate = id => issueDeliveryManifest.entries.find(entry => entry.id === id);
  const baseTarget = {repository, pr: 7, branch, sha, baseSha, policyDigest: pathPolicyDigest};
  const evaluateBase = () => activities.evaluateGate({
    instanceId: runId, stage: 'pre-publish', round: 1, target: baseTarget,
    manifestDigest: issueDeliveryManifest.manifestDigest, gate: gate('candidate-base'), task: compact,
  });
  assert.equal((await evaluateBase()).verdict, 'pass');
  const configureReview = openProjectStore(filename);
  try {
    const {projectId} = configureReview.projectIdentity(repository);
    const setReview = (enabled, expectedRevision) => configureReview.putContainerConfigOverride(projectId, 'single-pr-default',
      {set: {'review.dispatchEnabled': enabled}}, {expectedRevision});
    setReview(false, 0);
    configureReview.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    const db = new DatabaseSync(filename);
    t.after(() => db.close());
    db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
      INSERT INTO flow_plugins VALUES('issue-review', 'repository:${repository}', '{"enabled":true}');`);
    const blocked = await evaluateBase();
    assert.deepEqual([blocked.verdict, blocked.reason], ['wait', 'review-disabled']);
    setReview(true, 1);
    configureReview.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
    db.exec('DROP TABLE flow_plugins');
    assert.equal((await evaluateBase()).verdict, 'pass');
  } finally {
    configureReview.close();
  }

  // publication-readback exercises githubFor() + taskPath().
  const pubOutcome = await activities.evaluateGate({
    instanceId: runId, stage: 'candidate', round: 1, target: baseTarget,
    manifestDigest: issueDeliveryManifest.manifestDigest, gate: gate('publication-readback'), task: compact,
  });
  assert.equal(pubOutcome.verdict, 'pass');
  assert.equal(capturedGithubArgs.worktreePath, realTree);
  assert.equal(capturedGithubArgs.workspaceIdentity, workspaceIdentity);

  // review-dispatch exercises registration() + enableHooks + assertMayWrite().
  const reviewCtx = {
    instanceId: runId, stage: 'pre-publish', round: 1, target: {...baseTarget, pr: null},
    manifestDigest: issueDeliveryManifest.manifestDigest, gate: gate('review-dispatch'), task: compact,
  };
  const reviewIntent = await activities.ensureGateIntent(reviewCtx);
  const reviewDispatched = await activities.dispatchGateOnce(reviewCtx, reviewIntent.operationKey);
  assert.equal(reviewDispatched.verdict, 'pass');
  assert.equal(capturedRegistration.enableHooks, true);
  assert.deepEqual(capturedRegistration.binding, taskInput);

  // author-feedback exercises taskPath() + bindDeliveryWriter() + feedbackFor().
  remoteBase = '9'.repeat(40);
  const fbCtx = {
    instanceId: runId, stage: 'feedback', round: 2, target: {...baseTarget, baseSha: remoteBase},
    manifestDigest: issueDeliveryManifest.manifestDigest, gate: gate('author-feedback'), task: compact,
    feedback: {verdict: 'reject-to-author', reason: 'candidate-must-sync-base'},
  };
  const fbIntent = await activities.ensureGateIntent(fbCtx);
  const fbDispatched = await activities.dispatchGateOnce(fbCtx, fbIntent.operationKey);
  assert.equal(fbDispatched.verdict, 'pass');
  assert.equal(capturedFeedback.baseDrift.baseSha, baseSha);
  assert.equal(capturedFeedback.baseDrift.remoteBaseSha, remoteBase);
  remoteBase = baseSha;

  // watchDeliveryTarget exercises taskPath() + readCandidate() with compacted task.
  const watchTask = {
    ...compact,
    input: {
      ...compact.input,
      commandRunner: async (exe, args, options) => {
        if (exe === 'git') {
          if (args[0] === 'remote') return {stdout: `git@github.com:${repository}.git\n`};
          return {stdout: execFileSync(exe, args, {...options, encoding: 'utf8'})};
        }
        if (args[0] === 'worktree' && args[1] === 'show') {
          return JSON.stringify({ok: true, result: {worktree: {
            id: 'wt-1', identity: {key: workspaceIdentity}, repoId: 'repo-1',
            projectId: 'github:' + repository, path: realTree, branch: 'refs/heads/' + branch, head: sha,
          }}});
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return JSON.stringify({ok: true, result: {truncated: false, agents: [{orcaSessionId: sessionId, worktreeId: 'wt-1', state: 'done'}]}});
        }
        if (args[0] === 'agent' && args[1] === 'show') {
          return JSON.stringify({ok: true, result: {orcaSessionId: sessionId, places: [{worktreeId: 'wt-1', state: 'done'}]}});
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return JSON.stringify({ok: true, result: {orcaSessionId: sessionId, state: 'done', entries: [
            {id: 'e1', kind: 'message', role: 'assistant', text: `done\nXIESHU_CANDIDATE ${threadId} ${sha}`},
          ]}});
        }
        throw new Error(`unexpected command: ${exe} ${args.join(' ')}`);
      },
    },
  };
  const sampled = await activities.watchDeliveryTarget(watchTask, undefined);
  assert.equal(sampled.sha, sha);
  assert.equal(sampled.branch, branch);
});

test('TD-02 B1: issueDeliveryCoreActivities.watchDeliveryTarget returns null when idle and propagates first-poll and follow-up read failures', async t => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'xieshu-td02-b1-'));
  t.after(() => rmSync(scratch, {recursive: true, force: true}));
  const tree = path.join(scratch, 'repo');
  const stateRoot = path.join(scratch, 'state');
  mkdirSync(tree, {recursive: true});
  mkdirSync(stateRoot, {recursive: true});
  const git = (...args) => execFileSync('git', args, {cwd: tree, encoding: 'utf8'}).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(path.join(tree, 'README.md'), 'init\n');
  git('add', 'README.md');
  git('commit', '-m', 'init');
  const baseSha = git('rev-parse', 'HEAD');
  const issue = 359;
  const threadId = issueTaskId(repository, issue);
  const workflowId = threadId + '-intake';
  const branch = 'xieshu/' + threadId;
  git('checkout', '-b', branch);
  writeFileSync(path.join(tree, 'work.txt'), 'candidate\n');
  git('add', 'work.txt');
  git('commit', '-m', 'candidate');
  const sha = git('rev-parse', 'HEAD');
  const realTree = realpathSync(tree);
  const workspaceIdentity = 'wt2:td02-b1';
  const profileDigest = '4'.repeat(64);
  const pathPolicyDigest = '5'.repeat(64);
  const filename = path.join(scratch, 'registry.sqlite');
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'ci', allowedPaths: ['work.txt']};
  const store = openProjectStore(filename);
  store.put({profile, state: 'active', onboardPlan: 'original'});
  store.close();

  const controller = new AbortController();
  t.mock.method(Context, 'current', () => ({
    info: {workflowExecution: {workflowId, runId}},
    heartbeat: () => {},
    cancellationSignal: controller.signal,
  }));

  let orcaEntries = [];
  const commandRunner = async (exe, args, options) => {
    if (exe === 'git') {
      if (args[0] === 'remote') return {stdout: `git@github.com:${repository}.git\n`};
      return {stdout: execFileSync(exe, args, {...options, encoding: 'utf8'})};
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      return JSON.stringify({ok: true, result: {worktree: {
        id: 'wt-b1', identity: {key: workspaceIdentity}, repoId: 'repo-b1',
        projectId: 'github:' + repository, path: realTree, branch: 'refs/heads/' + branch, head: sha,
      }}});
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return JSON.stringify({ok: true, result: {truncated: false, agents: [{orcaSessionId: sessionId, worktreeId: 'wt-b1', state: 'done'}]}});
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      return JSON.stringify({ok: true, result: {orcaSessionId: sessionId, places: [{worktreeId: 'wt-b1', state: 'done'}]}});
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return JSON.stringify({ok: true, result: {orcaSessionId: sessionId, state: 'done', entries: orcaEntries}});
    }
    throw new Error(`unexpected command: ${exe} ${args.join(' ')}`);
  };

  let githubCalls = 0;
  let githubHandler = async () => ({commit: {sha: baseSha}});
  const activities = issueDeliveryCoreActivities({
    request: {
      workflowId: threadId, repository, issue, stateRoot,
      profileDigest, pathPolicyDigest, gateManifest: issueDeliveryManifest,
    },
    project: profile,
    managed: {},
    filename,
    runId,
    githubApi: async (...args) => {
      githubCalls += 1;
      return githubHandler(...args);
    },
  });

  const task = compactActivityTask({
    input: {
      workflowId: threadId, repository, issue, branch, baseSha,
      workspaceIdentity, sessionId, profileDigest, pathPolicyDigest,
      commandRunner,
    },
    receipt: {
      result: {
        worktree: {path: realTree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
        launch: {outcome: {sessionId}},
      },
    },
    plan: {operationId: 'op-b1'},
  });

  // (1) Normal idle poll with no candidate and no prior returns null when the watch slice expires.
  let nowTick = 0;
  const dateMock = t.mock.method(Date, 'now', () => (nowTick++ === 0 ? 1_000 : 10 * 60_000));
  try {
    assert.equal(await activities.watchDeliveryTarget(task, undefined), null);
    assert.equal(githubCalls, 0);
  } finally {
    dateMock.mock.restore();
  }

  // (2) First-poll currentBase() network failure rejects instead of returning null.
  orcaEntries = [{id: 'e1', kind: 'message', role: 'assistant', text: `done\nXIESHU_CANDIDATE ${threadId} ${sha}`}];
  githubHandler = async () => { throw new Error('ENETUNREACH first-poll'); };
  await assert.rejects(
    activities.watchDeliveryTarget(task, undefined),
    /ENETUNREACH first-poll/,
  );

  // (3) First poll matches prior (populates latest), second poll throws -> rejects instead of returning stale latest.
  const prior = {repository, pr: null, branch, sha, reportId: 'e1', baseSha, policyDigest: pathPolicyDigest};
  let followUpAttempt = 0;
  githubHandler = async () => {
    followUpAttempt += 1;
    if (followUpAttempt === 1) return {commit: {sha: baseSha}};
    throw new Error('ENETUNREACH second-poll');
  };
  await assert.rejects(
    activities.watchDeliveryTarget(task, prior),
    /ENETUNREACH second-poll/,
  );
  assert.equal(followUpAttempt, 2);
});

test('issueDeliveryCoreActivities readback escalates definitive conflict receipts to block-for-human across side-effect gates', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-conflict-readback-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const filename = path.join(root, 'registry.sqlite');
  const repository = 'acme/conflict-readback';
  const branch = 'xieshu/issue-88';
  const baseBranch = 'main';
  const sha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const threadId = `issue-${createHash('sha256').update(repository + '#88').digest('hex').slice(0, 12)}`;
  const workflowId = `${threadId}-intake`;
  const runId = 'run-conflict-readback';
  const sessionId = '00000000-0000-4000-8000-000000000088';
  const workspaceIdentity = 'wt2:local:conflict-readback';
  const project = {repository, baseBranch, workflow: 'ci.yml', job: 'check', allowedPaths: ['src/']};
  const policyDigest = createHash('sha256').update('policy').digest('hex');
  const approval = {repository, pr: 17, sha, decisionId: 'dec-merge-1'};

  const seed = openProjectStore(filename);
  seed.put({profile: project, state: 'active', pathPolicyDigest: policyDigest});
  seed.close();

  const observed = [];
  const activities = issueDeliveryCoreActivities({
    request: {
      workflowId: threadId,
      repository,
      issue: 88,
      baseBranch,
      branch,
      sessionId,
      workspaceIdentity,
      stateRoot: path.join(root, 'state'),
      pathPolicyDigest: policyDigest,
      gateManifest: issueDeliveryManifest,
    },
    project,
    managed: {repository, baseBranch, workflow: 'ci.yml', job: 'check'},
    filename,
    runId,
    attachIssueConversation: async () => {},
    githubFactory: () => ({
      reconcileInitialPush: async () => { observed.push('push'); return {status: 'conflict', reason: 'unexpected-head'}; },
      reconcileInitialPublication: async () => { observed.push('publish-initial'); return {status: 'conflict', reason: 'duplicate-open-prs'}; },
      confirmCreatedPublication: async () => { observed.push('publish-confirm'); return {status: 'conflict', reason: 'created-pr-head-mismatch'}; },
      reconcilePublication: async () => { observed.push('publish-repair'); return {status: 'conflict', reason: 'pull-request-closed-without-merge'}; },
      reconcileMerge: async () => { observed.push('merge'); return {status: 'conflict', reason: 'approval-binding-mismatch'}; },
    }),
  });

  const task = {
    input: {workflowId: threadId, repository, issue: 88, profileDigest: policyDigest, pathPolicyDigest: policyDigest,
      branch, workspaceIdentity, sessionId},
    receipt: {result: {worktree: {path: root, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
      launch: {outcome: {sessionId}}}},
    plan: {enableGitHooks: false},
  };
  const mockCurrent = t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId, runId}}}));
  t.after(() => mockCurrent.mock.restore());

  for (const [index, entry] of [
    {gateId: 'push-initial-candidate', pr: null, sha, reason: 'unexpected-head'},
    {gateId: 'publish-candidate', pr: null, sha, reason: 'duplicate-open-prs'},
    {gateId: 'publish-candidate', pr: 17, sha, reason: 'created-pr-head-mismatch'},
    {gateId: 'publish-candidate', pr: 17, sha: 'd'.repeat(40), previousPublication: {pr: 17, sha: 'c'.repeat(40)}, reason: 'pull-request-closed-without-merge'},
    {gateId: 'merge-candidate', pr: 17, sha, reason: 'approval-binding-mismatch'},
  ].entries()) {
    const gate = issueDeliveryManifest.entries.find(item => item.id === entry.gateId);
    const context = {
      instanceId: runId,
      stage: gate.timing,
      round: index + 1,
      gate,
      manifestDigest: issueDeliveryManifest.manifestDigest,
      target: {repository, pr: entry.pr, branch, sha: entry.sha, baseSha, policyDigest},
      ...(entry.previousPublication ? {previousPublication: entry.previousPublication} : {}),
      task,
      approval,
    };
    const intent = await activities.ensureGateIntent(context);
    const store = openProjectStore(filename);
    try {
      assert.equal(store.transitionGateIntent(intent.operationKey, 'dispatched').changed, true);
      assert.equal(store.transitionGateIntent(intent.operationKey, 'reconcile-required').changed, true);
    } finally {
      store.close();
    }
    const readback = await activities.reconcileGateByOriginalKey(context, intent.operationKey);
    assert.equal(readback.verdict, 'block-for-human', entry.reason);
    assert.equal(readback.reason, entry.reason);

    const inspectStore = openProjectStore(filename);
    try {
      assert.equal(inspectStore.gateIntent(intent.operationKey).state, 'failed', entry.reason);
    } finally {
      inspectStore.close();
    }
  }
  assert.deepEqual(observed, ['push', 'publish-initial', 'publish-confirm', 'publish-repair', 'merge']);
});
