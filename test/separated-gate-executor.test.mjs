import assert from 'node:assert/strict';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { dispatchOnce, ensureIntent, gateIntentOutcome, reconcileByOriginalKey, runSeparatedGateStage } from '../src/control/separated-gate-executor.mjs';
import { parseGateManifest } from '../src/platform/contracts/delivery-gates.mjs';

const target = {repository: 'example/gate', pr: 10, branch: 'work', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyDigest: 'policy'};
const stage = 'candidate';
const instanceId = 'delivery-run';
const check = {id: 'check', timing: stage, kind: 'readonly', implementationVersion: 'v1', paramsDigest: 'params'};
const review = {...check, kind: 'side-effect', id: 'review'};
const context = {instanceId, stage, target, round: 1, gate: review};
const intentFor = store => ensureIntent(store, {...target, instanceId, stage, gateId: review.id,
  provider: review.id, targetSha: target.sha, round: 1});

test('original-key readback waits for pending evidence and durably blocks a definitive conflict', async t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const {operationKey} = intentFor(store);
  store.transitionGateIntent(operationKey, 'dispatched');
  const error = {verdict: 'block-for-human', reason: 'unexpected-head'};
  let observations = 0;
  const provider = {...review, provider: review.id, dispatch: assert.fail, reconcile(key) {
    assert.equal(key, operationKey);
    return ++observations === 1 ? {status: 'pending'} : {status: 'rejected', error};
  }};
  assert.deepEqual(await reconcileByOriginalKey(store, operationKey, provider, context),
    {verdict: 'reconcile-required', operationKey});
  assert.equal(store.gateIntent(operationKey).state, 'reconcile-required');
  const blocked = {...error, operationKey};
  assert.deepEqual(await reconcileByOriginalKey(store, operationKey, provider, context), blocked);
  assert.deepEqual(await reconcileByOriginalKey(store, operationKey, provider, context), blocked);
  assert.equal(store.gateIntent(operationKey).state, 'failed');
  assert.deepEqual(store.gateIntent(operationKey).error, error);
  assert.equal(observations, 2);
});

test('a sibling rejection surfaces an in-flight dispatched intent without sending or reconciling it', t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const intent = intentFor(store);
  assert.equal(store.transitionGateIntent(intent.operationKey, 'dispatched').changed, true);
  const manifest = parseGateManifest([check, review]);
  const provider = {...review, provider: review.id, dispatch: assert.fail, reconcile: assert.fail};
  return runSeparatedGateStage({store, manifest, instanceId, stage, target, round: 1, providers: {
    check: {...check, evaluate: () => ({...target, verdict: 'reject-to-author', evidenceId: 'failure'})},
    review: provider,
  }}).then(result => {
    assert.equal(result.verdict, 'reconcile-required');
    assert.equal(result.operationKey, intent.operationKey);
    assert.deepEqual(result.outcomes.map(o => o.verdict), ['reject-to-author', 'reconcile-required']);
    assert.equal(store.gateIntent(intent.operationKey).state, 'dispatched');
  });
});

test('verification rerun pre-read failure and uncertain write stay distinct in durable intents', async t => {
  for (const [type, verdict, state] of [
    ['VerificationRerunReadUnavailable', 'read-unavailable', 'failed'],
    ['VerificationRerunUncertain', 'reconcile-required', 'reconcile-required'],
  ]) {
    await t.test(type, async () => {
      const store = openProjectStore(':memory:');
      try {
        const {operationKey} = intentFor(store);
        const dispatch = t.mock.fn(() => { throw Object.assign(new Error(type), {type}); });
        const provider = {...review, provider: review.id, dispatch, reconcile: assert.fail};
        assert.equal((await dispatchOnce(store, operationKey, provider, context)).verdict, verdict);
        assert.equal((await dispatchOnce(store, operationKey, provider, context)).verdict, verdict);
        assert.equal(store.gateIntent(operationKey).state, state);
        assert.equal(dispatch.mock.callCount(), 1);
      } finally { store.close(); }
    });
  }
});

test('an uncertain merge persists bounded, redacted diagnostics for the original exec failure', async t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const {operationKey} = intentFor(store);
  const beyondLimit = new Error('omitted by the cause depth limit');
  const transport = new Error('socket closed', {cause: beyondLimit});
  const request = Object.assign(new Error('gh api: request failed', {cause: transport}), {
    code: 'ECONNRESET', status: 503,
  });
  const execError = Object.assign(new Error('gh api returned Bearer fake.bearer.token', {cause: request}), {
    code: 1, exitCode: 1,
    stderr: 'HTTP 503 from https://fixture-user:fixture-password@github.example\n' +
      'Authorization: Basic fixture-basic-auth\n' +
      'token ghp_FixturePersonalToken and github_pat_FixtureFineGrainedToken\n' + 'x'.repeat(800),
  });
  const error = Object.assign(new Error('GitHub merge receipt uncertain', {cause: execError}), {
    name: 'MergeReceiptUncertain',
    code: 'MERGE_RECEIPT_UNCERTAIN',
  });
  const provider = {...review, provider: review.id, dispatch() { throw error; }, reconcile: assert.fail};
  assert.equal((await dispatchOnce(store, operationKey, provider, context)).verdict, 'reconcile-required');

  const saved = store.gateIntent(operationKey).error;
  assert.equal(saved.name, 'MergeReceiptUncertain');
  assert.equal(saved.message, error.message);
  assert.equal(saved.code, error.code);
  assert.match(saved.cause.message, /^gh api returned Bearer /);
  assert.equal(saved.cause.code, 1);
  assert.equal(saved.cause.exitCode, 1);
  assert.match(saved.cause.stderr, /^HTTP 503 from https:\/\/.*@github\.example/);
  assert.equal(saved.cause.stderr.length, 512);
  assert.equal(saved.cause.cause.code, 'ECONNRESET');
  assert.equal(saved.cause.cause.status, 503);
  assert.equal(saved.cause.cause.cause.message, 'socket closed');
  assert.equal(saved.cause.cause.cause.cause, undefined);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-user|fixture-password|fixture-basic-auth|fake\.bearer\.token|ghp_Fixture|github_pat_Fixture/);
});

async function savedDispatchError(t, error) {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const {operationKey} = intentFor(store);
  const provider = {...review, provider: review.id, dispatch() { throw error; }, reconcile: assert.fail};
  assert.equal((await dispatchOnce(store, operationKey, provider, context)).verdict, 'reconcile-required');
  return store.gateIntent(operationKey).error;
}

test('long diagnostics are bounded before matching, including a truncated URL credential', async t => {
  const error = Object.assign(new Error('a'.repeat(40_000)), {
    stderr: 'https://fixture-login:fixture-password' + 'a'.repeat(40_000) + '@github.example',
  });
  const started = performance.now();
  const saved = await savedDispatchError(t, error);
  assert.ok(performance.now() - started < 500, 'serializing the diagnostic must stay within the latency budget');
  assert.equal(saved.message.length, 512);
  assert.doesNotMatch(saved.stderr, /fixture-login|fixture-password/);
});

test('folded authorization and unterminated quoted credentials are redacted on every line', async t => {
  const error = Object.assign(new Error('Bearer "fixture-open-bearer'), {
    stderr: "Authorization:\r\n  Basic folded-fixture\r\n\tmore-folded-fixture\r\n" +
      "Basic 'fixture-open-basic\nplain diagnostic\nBearer fixture-long-" + 'a'.repeat(5_000),
  });
  const saved = await savedDispatchError(t, error);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-open|folded-fixture|fixture-long/);
  assert.match(saved.stderr, /plain diagnostic/);
});

test('byte diagnostics and causes without safe string coercion persist on the original intent', async t => {
  const cause = Object.assign(Object.create(null), {
    stderr: Buffer.from('gh: 拒绝 Bearer fixture-buffer'),
    cause: {stderr: new Uint8Array(Buffer.from('another read')), toString() { throw new TypeError('fixture'); }},
  });
  const saved = await savedDispatchError(t, new Error('uncertain merge', {cause}));
  assert.equal(saved.cause.message, '[object Object]');
  assert.match(saved.cause.stderr, /^gh: 拒绝 Bearer /);
  assert.doesNotMatch(saved.cause.stderr, /fixture-buffer/);
  assert.equal(saved.cause.cause.message, '[object Object]');
  assert.equal(saved.cause.cause.stderr, 'another read');
});

test('URL userinfo after punctuation is redacted in bounded long diagnostics', async t => {
  const error = Object.assign(new Error('a'.repeat(40_000)), {
    stderr: '...https://fixture-user:fixture-password@github.example/path ' + 'a'.repeat(2 * 1024 * 1024),
  });
  const started = performance.now();
  const saved = await savedDispatchError(t, error);
  assert.ok(performance.now() - started < 500, 'diagnostic matching must stay within the latency budget');
  assert.equal(saved.message.length, 512);
  assert.equal(saved.stderr.length, 512);
  assert.ok(saved.stderr.startsWith('...https://[redacted]@github.example/path '));
});

test('escaped quoted authentication values are redacted in wrapped diagnostics', async t => {
  const error = Object.assign(new Error(JSON.stringify({
    bearer: 'Bearer "fixture-bearer" then continue',
    basic: 'Basic "dXNlcjpwYXNz"',
    unclosed: 'Bearer "fixture-unclosed',
    detail: 'connection reset',
  })), {
    stderr: ["Basic \\'fixture-apostrophe\\' after authentication", "Bearer \\'fixture-open-apostrophe"].join('\n'),
  });
  const saved = await savedDispatchError(t, error);
  assert.deepEqual(JSON.parse(saved.message), {
    bearer: 'Bearer [redacted] then continue',
    basic: 'Basic [redacted]',
    unclosed: 'Bearer [redacted]',
    detail: 'connection reset',
  });
  assert.equal(saved.stderr, 'Basic [redacted] after authentication\nBearer [redacted]');
});

test('failed reject-to-author intents persist and forward structured receipt only when present', async t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const {operationKey} = intentFor(store);
  const receipt = {
    kind: 'path-gate',
    pathGate: {
      sha: target.sha,
      baseSha: target.baseSha,
      version: 'e'.repeat(64),
      violations: [{path: '.github/workflows/ci.yml', rule: 'platform.github-workflows'}],
    },
  };
  const dispatch = t.mock.fn(() => ({
    status: 'rejected',
    error: {verdict: 'reject-to-author', reason: '敏感路径发布门禁拒绝候选', receipt},
  }));
  const provider = {...review, provider: review.id, dispatch, reconcile: assert.fail};

  const first = await dispatchOnce(store, operationKey, provider, context);
  assert.deepEqual(first, {
    verdict: 'reject-to-author',
    operationKey,
    reason: '敏感路径发布门禁拒绝候选',
    receipt,
  });
  assert.deepEqual(store.gateIntent(operationKey).error.receipt, receipt);
  assert.deepEqual(await dispatchOnce(store, operationKey, provider, context), first);
  assert.deepEqual(gateIntentOutcome(ensureIntent(store, {
    ...target, instanceId, stage, gateId: review.id, provider: review.id, targetSha: target.sha, round: 1,
  })), first);
  assert.equal(dispatch.mock.callCount(), 1);

  const withoutReceipt = gateIntentOutcome({
    state: 'failed', operationKey, error: {verdict: 'reject-to-author', reason: 'plain-reject'},
  });
  assert.deepEqual(withoutReceipt, {verdict: 'reject-to-author', operationKey, reason: 'plain-reject'});
  assert.equal(Object.hasOwn(withoutReceipt, 'receipt'), false);

  const blockedWithReceipt = gateIntentOutcome({
    state: 'failed', operationKey, error: {verdict: 'block-for-human', reason: 'conflict', receipt},
  });
  assert.deepEqual(blockedWithReceipt, {verdict: 'block-for-human', operationKey, reason: 'conflict'});
  assert.equal(Object.hasOwn(blockedWithReceipt, 'receipt'), false);
});
