import assert from 'node:assert/strict';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { dispatchOnce, ensureIntent, runSeparatedGateStage } from '../src/control/separated-gate-executor.mjs';
import { parseGateManifest } from '../src/platform/contracts/delivery-gates.mjs';

const target = {repository: 'example/gate', pr: 10, branch: 'work', sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyDigest: 'policy'};
const stage = 'candidate';
const instanceId = 'delivery-run';
const check = {id: 'check', timing: stage, kind: 'readonly', implementationVersion: 'v1', paramsDigest: 'params'};
const review = {...check, kind: 'side-effect', id: 'review'};
const context = {instanceId, stage, target, round: 1, gate: review};
const intentFor = store => ensureIntent(store, {...target, instanceId, stage, gateId: review.id,
  provider: review.id, targetSha: target.sha, round: 1});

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
