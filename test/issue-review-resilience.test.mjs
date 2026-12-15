import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import { bindDeliveryWriter } from '../src/agents/delivery-writer-binding.mjs';
import { inspectOrcaWorkerLifecycle, isOrcaWorkerTerminated } from '../src/agents/worker-dispatch.mjs';
import { communicationCommand } from '../src/control/communication-cli.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { classifyDeliveryReviewFailure } from '../src/control/issue-review.mjs';
import { collectIssueWorkerMail } from '../src/control/issue-worker-mail.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { parseGateManifest } from '../src/domain/delivery-core.mjs';
import { normalizeReviewConclusion, reviewerBrief, REVIEW_REPORT_SUBJECT } from '../src/domain/issue-review.mjs';
import { putSetting } from './fixtures/config-settings.mjs';

const projectBin = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
const SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const MAIN_SESSION = '11111111-1111-4111-8111-111111111111';
const REVIEWER_SESSION = '22222222-2222-4222-8222-222222222222';
const DELEGATION_ID = 'del-review-478';

function validFinding(overrides = {}) {
  return {
    path: 'src/domain/issue-review.mjs',
    line: 42,
    side: 'candidate',
    severity: 'blocking',
    trigger: 'Reviewer submits invalid side',
    impact: 'Gate waits indefinitely',
    evidence: 'src/domain/issue-review.mjs:42',
    counterevidence: 'Checked callers',
    ...overrides,
  };
}

function validConclusion(overrides = {}) {
  return {
    delegationId: DELEGATION_ID,
    sessionId: REVIEWER_SESSION,
    sha: SHA,
    checks: [{criterion: 'AC1', result: 'passed', evidence: 'verified on commit'}],
    findings: [],
    dismissed: [],
    ...overrides,
  };
}

const sampleDelegation = {
  operationId: DELEGATION_ID,
  scope: {baseSha: SHA, review: {mode: 'full', diffBaseSha: BASE_SHA}},
  assignee: {sessionId: REVIEWER_SESSION},
};

test('AC1: normalizeReviewConclusion splits side/location/severity error codes with exact field paths and actual values', () => {
  const findings = Array.from({length: 6}, (_, index) =>
    validFinding({line: 10 + index, ...(index === 5 ? {side: 'advisory'} : {})}));
  assert.throws(
    () => normalizeReviewConclusion(validConclusion({findings}), sampleDelegation),
    error => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'invalid-review-side');
      assert.equal(error.field, 'findings[5].side');
      assert.equal(error.actual, 'advisory');
      assert.match(error.message, /base.*candidate/);
      return true;
    },
  );

  assert.throws(
    () => normalizeReviewConclusion(validConclusion({findings: [validFinding({path: '../escape.mjs'})]}), sampleDelegation),
    error => {
      assert.equal(error.code, 'invalid-review-location');
      assert.equal(error.field, 'findings[0].path');
      assert.equal(error.actual, '../escape.mjs');
      return true;
    },
  );

  assert.throws(
    () => normalizeReviewConclusion(validConclusion({findings: [validFinding(), validFinding({line: 0})]}), sampleDelegation),
    error => {
      assert.equal(error.code, 'invalid-review-location');
      assert.equal(error.field, 'findings[1].line');
      assert.equal(error.actual, 0);
      return true;
    },
  );

  assert.throws(
    () => normalizeReviewConclusion(validConclusion({findings: [validFinding(), validFinding(), validFinding({severity: 'warning'})]}), sampleDelegation),
    error => {
      assert.equal(error.code, 'invalid-review-severity');
      assert.equal(error.field, 'findings[2].severity');
      assert.equal(error.actual, 'warning');
      assert.equal(error.message, '审查发现严重度须为 blocking 或 advisory');
      return true;
    },
  );

  // Valid base/candidate and blocking/advisory pass; owner/sha security checks remain strict.
  const normalized = normalizeReviewConclusion(validConclusion({
    findings: [
      validFinding({side: 'base', severity: 'advisory'}),
      validFinding({side: 'candidate', severity: 'blocking'}),
    ],
  }), sampleDelegation);
  assert.equal(normalized.findings.length, 2);
  assert.throws(
    () => normalizeReviewConclusion(validConclusion({sha: BASE_SHA}), sampleDelegation),
    {status: 422, code: 'wrong-review-sha'},
  );
  assert.throws(
    () => normalizeReviewConclusion(validConclusion({sessionId: MAIN_SESSION}), sampleDelegation),
    {status: 403, code: 'review-owner-mismatch'},
  );
});

test('AC1: communication submit-review blocks malformed/oversized input locally without calling orca send, and forwards valid payloads', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'xs-submit-review-'));
  t.after(() => rm(tmp, {recursive: true, force: true}));

  const calls = [];
  const fakeRun = async (_program, args) => {
    const bodyPath = args[args.indexOf('--body-file') + 1];
    const body = await readFile(bodyPath, 'utf8');
    calls.push({args, body: JSON.parse(body)});
    return JSON.stringify({ok: true, result: {message: {id: `msg_sent_${calls.length}`}}});
  };

  const baseArgs = [
    'submit-review',
    '--delegation', DELEGATION_ID,
    '--sha', SHA,
    '--session', REVIEWER_SESSION,
    '--to', 'run:run_478',
    '--from', `orca_session_id:${REVIEWER_SESSION}`,
    '--task-id', 'task_478',
    '--dispatch-id', 'ctx_478',
  ];

  // 1) side: "advisory" rejected locally via communicationCommand — zero orca send calls.
  const badSideFile = path.join(tmp, 'bad-side.json');
  await writeFile(badSideFile, JSON.stringify(validConclusion({findings: [validFinding({side: 'advisory'})]})));
  await assert.rejects(
    communicationCommand([...baseArgs, '--type', 'worker_done', '--body-file', badSideFile], {run: fakeRun}),
    error => {
      assert.equal(error.code, 'invalid-review-side');
      assert.equal(error.field, 'findings[0].side');
      assert.equal(error.actual, 'advisory');
      assert.match(error.message, /findings\[0\]\.side/);
      assert.match(error.message, /invalid-review-side/);
      return true;
    },
  );
  assert.equal(calls.length, 0);

  // 2) Real CLI entrypoint (bin/project.mjs communication submit-review) exits non-zero and prints exact field path.
  const cliResult = spawnSync(process.execPath, [projectBin, 'communication', ...baseArgs, '--body-file', badSideFile], {
    encoding: 'utf8',
    env: {...process.env, ORCA_CLI_COMMAND: 'definitely-not-called-orca'},
  });
  assert.notEqual(cliResult.status, 0);
  assert.match(cliResult.stderr, /invalid-review-side/);
  assert.match(cliResult.stderr, /findings\[0\]\.side/);
  assert.match(cliResult.stderr, /advisory/);

  // 3) Oversized text rejected locally via stdin — zero orca send calls.
  await assert.rejects(
    communicationCommand([...baseArgs, '--body-file', '-'], {
      run: fakeRun,
      readStdinText: async () => JSON.stringify(validConclusion({
        checks: [{criterion: 'AC1', result: 'ok', evidence: '长'.repeat(1001)}],
      })),
    }),
    error => {
      assert.equal(error.code, 'invalid-review-text');
      assert.equal(error.limit, 1000);
      assert.equal(error.actual, 1001);
      return true;
    },
  );
  assert.equal(calls.length, 0);

  // 4) Valid worker_done sends with --outcome succeeded and returns native receipt.
  const okWorkerDone = await communicationCommand([...baseArgs, '--type', 'worker_done', '--body-file', '-'], {
    run: fakeRun,
    readStdinText: async () => JSON.stringify(validConclusion({findings: [validFinding({side: 'base', severity: 'advisory'})]})),
  });
  assert.equal(okWorkerDone.ok, true);
  assert.equal(okWorkerDone.result.message.id, 'msg_sent_1');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('worker_done'));
  assert.ok(calls[0].args.includes('--outcome'));
  assert.ok(calls[0].args.includes('succeeded'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--subject') + 1], REVIEW_REPORT_SUBJECT);
  assert.equal(calls[0].body.findings[0].side, 'base');

  // 5) Valid status resubmission omits --outcome.
  const okStatus = await communicationCommand([...baseArgs, '--type', 'status', '--body-file', '-'], {
    run: fakeRun,
    readStdinText: async () => JSON.stringify(validConclusion()),
  });
  assert.equal(okStatus.result.message.id, 'msg_sent_2');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes('status'));
  assert.equal(calls[1].args.includes('--outcome'), false);
});

test('AC2: reviewerBrief points to submit-review with injected command and retry failure summary while keeping legacy brief clean', () => {
  const record = {
    operationId: DELEGATION_ID,
    scope: {baseSha: SHA, review: {mode: 'full', diffBaseSha: BASE_SHA}},
  };
  const brief = reviewerBrief(record, {
    submitCommand: "'/usr/bin/node' '/opt/xieshu/bin/project.mjs' communication submit-review",
    retryNotice: 'review-malformed-submission: invalid-review-side findings[0].side="advisory"',
  }).join('\n');
  assert.match(brief, /communication submit-review --delegation del-review-478/);
  assert.match(brief, /请勿跳过校验裸调 orca orchestration send/);
  assert.match(brief, /自动补派重审提醒.*invalid-review-side/);

  const legacyBrief = reviewerBrief({
    operationId: DELEGATION_ID,
    scope: {baseSha: SHA, review: {mode: 'full', diffBaseSha: BASE_SHA, respectSeverity: false}},
  }).join('\n');
  assert.match(legacyBrief, /communication submit-review/);
  assert.doesNotMatch(legacyBrief, /severity/i);
  assert.doesNotMatch(legacyBrief, /advisory/i);
});

test('AC2: inspectOrcaWorkerLifecycle normalizes live/exited/released/failed states and treats unreachable probes as unavailable', async () => {
  const live = await inspectOrcaWorkerLifecycle('ctx_live', '/tmp', async (_prog, args) => {
    assert.deepEqual(args.slice(0, 4), ['orchestration', 'worker-show', '--dispatch', 'ctx_live']);
    return JSON.stringify({ok: true, result: {
      dispatchId: 'ctx_live', state: 'ready', stage: 'input_accepted', liveness: 'live', terminalState: 'active',
    }});
  });
  assert.deepEqual(live, {status: 'available', state: 'ready', stage: 'input_accepted', liveness: 'live', terminalState: 'active'});
  assert.equal(isOrcaWorkerTerminated(live), false);

  for (const raw of [
    {dispatchId: 'ctx_dead', state: 'running', stage: 'input_accepted', liveness: 'exited', terminalState: 'active'},
    {dispatchId: 'ctx_dead', state: 'ready', stage: 'input_accepted', liveness: 'unknown', terminalState: 'released'},
    {dispatchId: 'ctx_dead', state: 'failed', stage: 'turn_failed', liveness: 'unknown', terminalState: 'unknown'},
  ]) {
    const observed = await inspectOrcaWorkerLifecycle('ctx_dead', '/tmp', async () => JSON.stringify({ok: true, result: raw}));
    assert.equal(observed.status, 'available');
    assert.equal(isOrcaWorkerTerminated(observed), true);
  }

  const unreachable = await inspectOrcaWorkerLifecycle('ctx_timeout', '/tmp', async () => {
    throw Object.assign(new Error('ETIMEDOUT'), {code: 'ETIMEDOUT'});
  });
  assert.equal(unreachable.status, 'unavailable');
  assert.equal(isOrcaWorkerTerminated(unreachable), false);

  const mismatched = await inspectOrcaWorkerLifecycle('ctx_expected', '/tmp', async () =>
    JSON.stringify({ok: true, result: {dispatchId: 'ctx_other', liveness: 'exited', terminalState: 'released'}}));
  assert.equal(mismatched.status, 'unavailable');
  assert.equal(isOrcaWorkerTerminated(mismatched), false);
});

test('AC2: collectIssueWorkerMail preserves structured rejection fields and reviewFeedback v5 vs v4 handles malformed/exited/unavailable safely', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xs-review-feedback-478-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const tree = path.join(root, 'worktree');
  const stateRoot = path.join(root, 'state');
  const filename = path.join(root, 'registry.sqlite');
  const repository = 'example/review-resilience';
  const branch = 'xieshu/issue-478';
  const threadId = 'issue-478-test';
  const workflowId = threadId + '-intake';
  const runId = 'run-intake-478';
  const workspaceIdentity = 'wt2:local:478';
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: ['app.mjs']};

  execFileSync('git', ['init', '-b', branch, tree], {encoding: 'utf8'});
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {cwd: tree});
  execFileSync('git', ['config', 'user.name', 'Test'], {cwd: tree});
  await writeFile(path.join(tree, 'app.mjs'), 'export const v = 1;\n');
  execFileSync('git', ['add', 'app.mjs'], {cwd: tree});
  execFileSync('git', ['commit', '-m', 'init'], {cwd: tree});
  const candidateSha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: tree, encoding: 'utf8'}).trim();

  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({profile, state: 'active', onboardPlan: 'plan-1'});
  store.putOperation(repository, {
    id: workflowId, workflowId, runId, engineVersion: 'v2',
    type: 'issueTaskIntake', state: 'reserved', onboardPlan: 'plan-1',
  });
  store.putCommunicationThread({
    threadId, repository, issue: 478, sessionId: MAIN_SESSION,
    continuation: {intakeRunId: runId, sessionId: MAIN_SESSION, workspaceIdentity},
  });
  putSetting(store, 'review.dispatchEnabled', true, {repository});
  const delegation = {
    threadId,
    repository,
    issue: 478,
    operationId: DELEGATION_ID,
    status: 'assigned',
    deliveryReview: true,
    reviewRequired: true,
    owner: {mainSessionId: MAIN_SESSION, runId},
    target: {id: 'repo::review-tree', path: tree},
    scope: {kind: 'review', baseSha: candidateSha, review: {mode: 'full', diffBaseSha: BASE_SHA}},
    assignee: {
      runId: 'run_native_478',
      taskId: 'task_478',
      dispatchId: 'ctx_478',
      sessionId: REVIEWER_SESSION,
      worktreeId: 'repo::review-tree',
      sender: {handle: `orca_session_id:${REVIEWER_SESSION}`, paneKey: `structured-agent-session-${REVIEWER_SESSION}:pane-1`},
    },
  };
  store.putIssueDelegation(delegation);

  const taskInput = {
    workflowId: threadId, repository, issue: 478, branch, baseSha: BASE_SHA,
    workspaceIdentity, sessionId: MAIN_SESSION, profileDigest: 'p1', pathPolicyDigest: 'pp1',
  };
  const taskReceipt = {
    result: {
      worktree: {path: tree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
      launch: {outcome: {sessionId: MAIN_SESSION}},
    },
  };
  await bindDeliveryWriter(tree, taskInput, taskReceipt);

  let mailboxMessages = [];
  let lifecycleReply = {status: 'unavailable', state: null, stage: null, liveness: null, terminalState: null, reason: 'timeout'};
  const mailRun = async () => JSON.stringify({ok: true, result: {messages: mailboxMessages, count: mailboxMessages.length}});

  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId, runId}}}));

  const digest = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const v4Manifest = parseGateManifest(issueDeliveryManifest.entries.map(entry =>
    entry.id === 'review-dispatch' ? {...entry, implementationVersion: 'v1', paramsDigest: digest([entry.id, 'v1'])}
      : ['candidate-review', 'merge-review'].includes(entry.id)
        ? {...entry, implementationVersion: 'v4', paramsDigest: digest([entry.id, 'v4'])}
        : entry));

  const makeActivities = manifest => issueDeliveryCoreActivities({
    request: {workflowId: threadId, repository, issue: 478, stateRoot, profileDigest: 'p1', pathPolicyDigest: 'pp1', gateManifest: manifest},
    project: profile,
    managed: {},
    filename,
    runId,
    collectReviewMail: (s, th, inp, onReport, opts) => collectIssueWorkerMail(s, th, inp, onReport, {...opts, run: mailRun}),
    inspectWorkerLifecycle: async () => lifecycleReply,
  });

  const v5Activities = makeActivities(issueDeliveryManifest);
  const v4Activities = makeActivities(v4Manifest);
  const v5Gate = issueDeliveryManifest.entries.find(entry => entry.id === 'candidate-review');
  const v4Gate = v4Manifest.entries.find(entry => entry.id === 'candidate-review');
  const target = {repository, pr: null, branch, sha: candidateSha, baseSha: BASE_SHA, policyDigest: 'pp1'};
  const ctxFor = (manifest, gate) => ({
    instanceId: runId, stage: 'pre-publish', round: 1, target, manifestDigest: manifest.manifestDigest,
    gate, stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: DELEGATION_ID}}},
  });

  // 1) Empty mailbox + worker-show unavailable -> MUST stay wait/review-pending (never false-positive exit).
  const unavailableWait = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(unavailableWait.verdict, 'wait');
  assert.equal(unavailableWait.reason, 'review-pending');

  // 2) Malformed worker_done (side: "advisory") -> v5 returns structured block-for-human; v4 preserves legacy wait.
  const badMail = {
    id: 'msg-bad-side-1',
    sequence: 1,
    run_id: 'run_native_478',
    to_handle: 'run:run_native_478',
    from_handle: delegation.assignee.sender.handle,
    sender_pane_key: delegation.assignee.sender.paneKey,
    type: 'worker_done',
    subject: REVIEW_REPORT_SUBJECT,
    created_at: '2026-12-15T16:00:00Z',
    payload: JSON.stringify({taskId: 'task_478', dispatchId: 'ctx_478', outcome: 'succeeded'}),
    body: JSON.stringify(validConclusion({sha: candidateSha, findings: [validFinding({side: 'advisory'})]})),
  };
  mailboxMessages = [badMail];

  const v5Malformed = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(v5Malformed.verdict, 'block-for-human');
  assert.match(v5Malformed.reason, /invalid-review-side/);
  assert.match(v5Malformed.reason, /findings\[0\]\.side/);
  assert.equal(v5Malformed.receipt.kind, 'review-malformed-submission');
  assert.equal(v5Malformed.receipt.recoverable, true);
  assert.equal(v5Malformed.receipt.messageId, 'msg-bad-side-1');
  assert.equal(v5Malformed.receipt.type, 'worker_done');
  assert.equal(v5Malformed.receipt.code, 'invalid-review-side');
  assert.equal(v5Malformed.receipt.field, 'findings[0].side');
  assert.equal(v5Malformed.receipt.actual, 'advisory');

  const v4Malformed = await v4Activities.evaluateGate(ctxFor(v4Manifest, v4Gate));
  assert.equal(v4Malformed.verdict, 'wait');
  assert.equal(v4Malformed.reason, 'review-pending');

  // 3) Status resubmission on same delegation heals cleanly to pass.
  mailboxMessages = [badMail, {
    ...badMail,
    id: 'msg-status-fix-2',
    sequence: 2,
    type: 'status',
    payload: JSON.stringify({taskId: 'task_478', dispatchId: 'ctx_478'}),
    body: JSON.stringify(validConclusion({sha: candidateSha, findings: []})),
  }];
  const healed = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(healed.verdict, 'pass');

  // 4) Silent exit without worker_done (liveness: exited, terminalState: released) -> block-for-human with workerState.
  mailboxMessages = [];
  lifecycleReply = {status: 'available', state: 'failed', stage: 'turn_failed', liveness: 'exited', terminalState: 'released'};
  const exited = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(exited.verdict, 'block-for-human');
  assert.equal(exited.receipt.kind, 'review-worker-exited');
  assert.equal(exited.receipt.recoverable, true);
  assert.deepEqual(exited.receipt.workerState, {state: 'failed', stage: 'turn_failed', liveness: 'exited', terminalState: 'released'});

  // 5) Native escalation alone while worker-show is unavailable MUST stay wait/review-pending (no false-positive exit).
  lifecycleReply = {status: 'unavailable', state: null, stage: null, liveness: null, terminalState: null, reason: 'timeout'};
  mailboxMessages = [{
    id: 'msg-esc-3',
    sequence: 3,
    run_id: 'run_native_478',
    to_handle: 'run:run_native_478',
    from_handle: delegation.assignee.sender.handle,
    sender_pane_key: null,
    type: 'escalation',
    subject: 'Worker stopped on an error without reporting',
    created_at: '2026-12-15T16:05:00Z',
    payload: JSON.stringify({
      taskId: 'task_478', dispatchId: 'ctx_478',
      handle: delegation.assignee.sender.handle, sessionId: REVIEWER_SESSION,
      turnOutcome: 'failure', failureKind: 'providerResponseFailed',
    }),
    body: 'provider failed',
  }];
  const unavailableWithAlert = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(unavailableWithAlert.verdict, 'wait');
  assert.equal(unavailableWithAlert.reason, 'review-pending');

  // 5b) Once worker-show confirms termination, read-only native escalation alert is attached to diagnostics.
  lifecycleReply = {status: 'available', state: 'failed', stage: 'turn_failed', liveness: 'exited', terminalState: 'released'};
  const alerted = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(alerted.verdict, 'block-for-human');
  assert.equal(alerted.receipt.kind, 'review-worker-exited');
  assert.equal(alerted.receipt.alert.reason, 'providerResponseFailed');
  assert.equal(alerted.receipt.alert.messageId, 'msg-esc-3');
  assert.match(alerted.reason, /alert=providerResponseFailed/);

  // 6) Live worker with an earlier escalation stays wait/review-pending.
  lifecycleReply = {status: 'available', state: 'ready', stage: 'input_accepted', liveness: 'live', terminalState: 'active'};
  const liveDespiteAlert = await v5Activities.evaluateGate(ctxFor(issueDeliveryManifest, v5Gate));
  assert.equal(liveDespiteAlert.verdict, 'wait');
  assert.equal(liveDespiteAlert.reason, 'review-pending');

  // 7) Transient sender-unavailable rejection returns read-unavailable instead of malformed block.
  const senderUnavailable = classifyDeliveryReviewFailure({
    delegationId: DELEGATION_ID,
    sha: candidateSha,
    rejected: [{messageId: 'm1', type: 'worker_done', code: 'report-sender-unavailable', error: '暂未核对'}],
  });
  assert.deepEqual(senderUnavailable, {kind: 'read-unavailable', reason: 'review-sender-unavailable'});
});
