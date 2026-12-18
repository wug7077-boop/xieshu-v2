import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectOrcaWorkerLifecycle } from '../src/agents/worker-dispatch.mjs';
import { communicationCommand } from '../src/control/communication-cli.mjs';
import { classifyDeliveryReviewFailure, isOrcaWorkerTerminated, reviewerBrief } from './fixtures/legacy/control/issue-review.mjs';
import { normalizeReviewConclusion, REVIEW_REPORT_SUBJECT } from '../src/domain/issue-review.mjs';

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

test('AC2: classifyDeliveryReviewFailure classifies malformed submission, dead worker exit, and transient sender-unavailable', () => {
  const candidateSha = 'c'.repeat(40);
  const malformed = classifyDeliveryReviewFailure({
    delegationId: DELEGATION_ID,
    sha: candidateSha,
    rejected: [{
      messageId: 'msg-bad-side-1',
      type: 'worker_done',
      code: 'invalid-review-side',
      field: 'findings[0].side',
      actual: 'advisory',
      error: 'findings[0].side 非法',
    }],
  });
  assert.equal(malformed.kind, 'review-malformed-submission');
  assert.equal(malformed.receipt.recoverable, true);
  assert.equal(malformed.receipt.code, 'invalid-review-side');

  const exited = classifyDeliveryReviewFailure({
    delegationId: DELEGATION_ID,
    sha: candidateSha,
    lifecycle: {status: 'available', state: 'failed', stage: 'turn_failed', liveness: 'exited', terminalState: 'released'},
    alerts: [{source: {messageId: 'msg-esc-3'}, reason: 'providerResponseFailed'}],
  });
  assert.equal(exited.kind, 'review-worker-exited');
  assert.equal(exited.receipt.recoverable, true);
  assert.equal(exited.receipt.alert?.reason, 'providerResponseFailed');

  const unavailable = classifyDeliveryReviewFailure({
    delegationId: DELEGATION_ID,
    sha: candidateSha,
    lifecycle: {status: 'unavailable', state: null, stage: null, liveness: null, terminalState: null},
    alerts: [{source: {messageId: 'msg-esc-3'}, reason: 'providerResponseFailed'}],
  });
  assert.equal(unavailable, null);

  const senderUnavailable = classifyDeliveryReviewFailure({
    delegationId: DELEGATION_ID,
    sha: candidateSha,
    rejected: [{messageId: 'm1', type: 'worker_done', code: 'report-sender-unavailable', error: '暂未核对'}],
  });
  assert.deepEqual(senderUnavailable, {kind: 'read-unavailable', reason: 'review-sender-unavailable'});
});
