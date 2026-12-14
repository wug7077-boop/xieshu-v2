import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { dispatchDeliveryEffect, githubDeliveryEffects } from '../src/control/delivery-effects.mjs';
import { dispatchOnce, ensureIntent, reconcileByOriginalKey, runSeparatedGateStage,
  watchSeparatedGate } from '../src/control/separated-gate-executor.mjs';
import { evaluateCandidatePublication, evaluateGateAdmission, evaluateMergeReadback, evaluateSeparatedGateStage,
  GATE_VERDICTS, isGateEvidenceValid, parseGateManifest, separatedGateOperationKey } from '../src/platform/contracts/delivery-gates.mjs';
import { createPublicationFixture } from './integration/publication-fixture.mjs';

const stage = 'candidate';
const instanceId = 'instance-317';
const target = {repository: 'acme/repo', pr: 17, branch: 'feature/gates', sha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40), policyDigest: 'policy-1'};
const now = Date.parse('2026-12-05T08:00:00.000Z');
const gate = (id, kind = 'readonly') => ({timing: stage, id, kind, implementationVersion: 'v1', paramsDigest: `params-${id}`});
const evidence = (verdict = 'pass', fields) => ({verdict, ...target, evidenceId: 'evidence-17', ...fields});
const applied = id => ({status: 'applied', receipt: {id}});

function registry(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'xieshu-gate-intents-'));
  const filename = path.join(directory, 'registry.sqlite');
  const stores = new Set();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return {
    filename,
    open(options) {
      const store = openProjectStore(filename, options);
      stores.add(store);
      return store;
    },
    close(store) {
      stores.delete(store);
      store.close();
    },
  };
}

function bindingFor(gate, provider = gate.id, candidate = target) {
  const {repository, pr, branch, sha: targetSha, baseSha, policyDigest} = candidate;
  return {instanceId, gateId: gate.id, stage, provider, repository, pr, branch, targetSha, baseSha, policyDigest, round: 1};
}

function writeProbe(filename) {
  const probe = new DatabaseSync(filename, {timeout: 100});
  try {
    probe.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS write_probe (id INTEGER); INSERT INTO write_probe VALUES (1); COMMIT');
  } finally {
    probe.close();
  }
}

test('pins gate order, version and parameters and rejects ambiguous manifests', () => {
  const a = gate('a');
  const b = gate('b', 'side-effect');
  const manifest = parseGateManifest([a, b]);
  const reorderedProperties = {paramsDigest: a.paramsDigest, implementationVersion: 'v1', kind: 'readonly', id: 'a', timing: stage};
  assert.equal(parseGateManifest([reorderedProperties, b]).manifestDigest, manifest.manifestDigest);
  assert.notEqual(parseGateManifest([b, a]).manifestDigest, manifest.manifestDigest);
  for (const fields of [{timing: 'start'}, {id: 'c'}, {kind: 'side-effect'}, {implementationVersion: 'v2'}, {paramsDigest: 'new'}]) {
    assert.notEqual(parseGateManifest([{...a, ...fields}, b]).manifestDigest, manifest.manifestDigest);
  }
  a.paramsDigest = 'mutated';
  assert.equal(manifest.entries[0].paramsDigest, 'params-a');
  assert.throws(() => manifest.entries.reverse(), TypeError);
  assert.throws(() => { manifest.entries[0].id = 'c'; }, TypeError);
  for (const entries of [null, [null], new Array(1), [a, {...a}], [{...b, timing: ''}], [{...b, kind: 'both'}],
    [{...a, paramsDigest: null}], [{...a, implementationVersion: ' '}], [{...b, id: ''}]]) {
    assert.throws(() => parseGateManifest(entries), TypeError);
  }
  assert.equal(evaluateGateAdmission(manifest, target).verdict, 'pass');
  assert.equal(evaluateGateAdmission({...manifest, entries: [b, a]}, target).verdict, 'block-for-human');
  assert.equal(evaluateGateAdmission(manifest, target, 'different-digest').verdict, 'block-for-human');
});

test('evidence is valid only for the exact target within its lifetime', () => {
  const expiresAt = new Date(now + 10).toISOString();
  const bound = evidence('pass', {expiresAt});
  assert.equal(isGateEvidenceValid(bound, target, now), true);
  assert.equal(isGateEvidenceValid(bound, target, expiresAt), false, 'expiry is exclusive');
  assert.equal(isGateEvidenceValid(bound, target, new Date(now + 11)), false);
  assert.equal(isGateEvidenceValid(bound, target, NaN), false);
  assert.equal(isGateEvidenceValid({...bound, expiresAt: 'invalid'}, target, now), false);
  for (const [field, drift] of Object.entries({repository: 'acme/other', pr: 18, branch: 'feature/other',
    sha: 'd'.repeat(40), baseSha: 'e'.repeat(40), policyDigest: 'policy-2'})) {
    assert.equal(isGateEvidenceValid(bound, {...target, [field]: drift}, now), false, field);
    assert.equal(isGateEvidenceValid({...bound, [field]: undefined}, target, now), false, `missing ${field}`);
  }
  assert.equal(isGateEvidenceValid(evidence('pass', {evidenceId: ''}), target, now), false);
  assert.equal(isGateEvidenceValid(evidence('pass', {pr: null}), {...target, pr: null}, now), true);
});

test('evaluates six verdicts in manifest order and keeps reading and reconciliation explicit', () => {
  const manifest = parseGateManifest([gate('b'), gate('a'), {...gate('later'), timing: 'merge'}]);
  const evaluate = outcomes => evaluateSeparatedGateStage(manifest, outcomes, {...target, stage}, now);
  assert.deepEqual(GATE_VERDICTS, ['pass', 'wait', 'reject-to-author', 'block-for-human', 'read-unavailable', 'reconcile-required']);
  for (const [rank, verdict] of GATE_VERDICTS.entries()) {
    const result = evaluate({a: evidence(GATE_VERDICTS[Math.max(0, rank - 1)]), b: evidence(verdict),
      later: {verdict: 'reconcile-required'}});
    assert.equal(result.verdict, verdict);
    assert.deepEqual(result.outcomes.map(gate => gate.gateId), ['b', 'a']);
  }
  assert.equal(evaluate({a: evidence('reject-to-author'), b: evidence('reject-to-author')}).gateId, 'b');
  assert.equal(evaluate({a: {verdict: 'reconcile-required'}, b: {verdict: 'read-unavailable'}}).gateId, 'a');
  assert.equal(evaluate({a: evidence(), b: evidence('reject-to-author', {sha: 'old'})}).verdict, 'read-unavailable');
  assert.equal(evaluate({a: evidence()}).verdict, 'wait');
});

test('publication and merge assistants decide from bound readback facts', () => {
  const baseBranch = 'main';
  const marker = '<!-- instance-317 -->';
  const pull = {number: target.pr, state: 'open', merged: false, body: marker,
    head: {sha: target.sha, ref: target.branch, repo: {full_name: target.repository}},
    base: {ref: baseBranch, repo: {full_name: target.repository}}};
  const publication = {target, baseBranch, marker, pull, remoteHead: target.sha};
  assert.equal(evaluateCandidatePublication(publication).receipt.pr, target.pr);
  assert.equal(evaluateCandidatePublication({...publication, target: {...target, pr: null}}).verdict, 'pass');
  assert.equal(evaluateCandidatePublication({...publication, remoteHead: undefined}).verdict, 'read-unavailable');
  assert.equal(evaluateCandidatePublication({...publication, pull: null}).verdict, 'reconcile-required');
  assert.equal(evaluateCandidatePublication({...publication, remoteHead: target.baseSha}).verdict, 'block-for-human');
  const mergeSha = 'c'.repeat(40);
  const merged = {...pull, state: 'closed', merged: true, merge_commit_sha: mergeSha};
  assert.equal(evaluateMergeReadback({target, baseBranch, marker, pull: merged}).receipt.mergeSha, mergeSha);
  assert.equal(evaluateMergeReadback({target, baseBranch, marker, pull: {...pull, merge_commit_sha: mergeSha}}).verdict,
    'reconcile-required');
  assert.equal(evaluateMergeReadback({target, baseBranch, marker}).verdict, 'read-unavailable');
  assert.equal(evaluateMergeReadback({target, baseBranch, marker, pull: {...merged, number: 19}}).verdict, 'block-for-human');
});

test('same operation binding has the same key and every scope component distinguishes it', () => {
  const binding = bindingFor(gate('review', 'side-effect'));
  const operationKey = separatedGateOperationKey(binding);
  assert.equal(separatedGateOperationKey({...binding}), operationKey);
  for (const fields of [{instanceId: 'other'}, {stage: 'merge'}, {provider: 'review-2'}, {round: 2},
    {targetSha: 'd'.repeat(40)}, {baseSha: 'e'.repeat(40)}]) {
    assert.notEqual(separatedGateOperationKey({...binding, ...fields}), operationKey);
  }
  assert.throws(() => separatedGateOperationKey({...binding, round: '1'}), TypeError);
});

test('a retry after A dispatched and B failed resumes B by key with no repeated review', async t => {
  const db = registry(t);
  const a = gate('review', 'side-effect');
  const b = gate('verification', 'side-effect');
  const manifest = parseGateManifest([a, b]);
  const calls = [];
  const providers = {
    review: {...a, provider: 'review', dispatch(key) { calls.push(['dispatch A', key]); return applied('review-1'); },
      reconcile() { assert.fail('confirmed A must reuse its receipt'); }},
    verification: {...b, provider: 'verification',
      dispatch(key) { calls.push(['dispatch B', key]); throw new Error('EOF after B dispatch'); },
      reconcile(key) { calls.push(['reconcile B', key]); return applied('verification-1'); }},
  };
  const dispatchA = separatedGateOperationKey(bindingFor(a));
  const dispatchB = separatedGateOperationKey(bindingFor(b));
  const run = (store, candidate = target) => runSeparatedGateStage({store, manifest, providers, instanceId, stage,
    target: candidate, round: 1});
  const firstStore = db.open();
  assert.equal((await run(firstStore)).verdict, 'reconcile-required');
  assert.equal(firstStore.gateIntent(dispatchA).state, 'confirmed');
  assert.equal(firstStore.gateIntent(dispatchB).error.message, 'EOF after B dispatch');
  db.close(firstStore);

  const secondStore = db.open();
  const retried = await run(secondStore);
  assert.equal(retried.verdict, 'pass');
  assert.deepEqual(retried.outcomes.map(result => result.receipt.id), ['review-1', 'verification-1']);
  assert.deepEqual(calls, [['dispatch A', dispatchA], ['dispatch B', dispatchB], ['reconcile B', dispatchB]]);
  assert.equal(secondStore.gateIntent(dispatchB).state, 'confirmed');

  for (const candidate of [{...target, sha: 'd'.repeat(40)}, {...target, baseSha: 'e'.repeat(40)}]) {
    assert.equal((await run(secondStore, candidate)).verdict, 'reconcile-required');
    const newKey = separatedGateOperationKey(bindingFor(a, a.id, candidate));
    assert.notEqual(newKey, dispatchA);
    assert.equal(secondStore.gateIntent(newKey).state, 'confirmed');
    assert.deepEqual(calls.at(-2), ['dispatch A', newKey]);
  }
});

test('side-effect receipts bind the repository, PR, branch and policy even on identical commits', async t => {
  const store = registry(t).open();
  const review = gate('review', 'side-effect');
  const manifest = parseGateManifest([review]);
  const provider = {...review, provider: review.id,
    dispatch: t.mock.fn(key => applied(key)), reconcile: t.mock.fn()};
  const run = candidate => runSeparatedGateStage({store, manifest, providers: {review: provider}, instanceId, stage,
    target: candidate, round: 1});
  const original = (await run(target)).outcomes[0];
  for (const drift of [{repository: 'acme/other'}, {pr: 18}, {branch: 'feature/other'}, {policyDigest: 'policy-2'}]) {
    const result = (await run({...target, ...drift})).outcomes[0];
    assert.equal(result.verdict, 'pass');
    assert.notEqual(result.operationKey, original.operationKey);
    assert.notDeepEqual(result.receipt, original.receipt);
  }
  assert.deepEqual((await run(target)).outcomes[0], original);
  assert.equal(provider.dispatch.mock.callCount(), 5);
  assert.equal(provider.reconcile.mock.callCount(), 0);

  const context = {instanceId, stage, round: 1, gate: review, target: {...target, pr: 18}};
  await assert.rejects(dispatchOnce(store, original.operationKey, provider, context), /绑定不匹配/);
  await assert.rejects(reconcileByOriginalKey(store, original.operationKey, provider, context), /绑定不匹配/);
});

test('an earlier rejection leaves later stored reconciliation visible without provider calls or new intents', async t => {
  const store = registry(t).open();
  const check = gate('check');
  const review = gate('review', 'side-effect');
  const publish = gate('publish', 'side-effect');
  const manifest = parseGateManifest([check, review, publish]);
  const providers = {
    check: {...check, evaluate: () => evidence()},
    review: {...review, provider: review.id, dispatch: t.mock.fn(() => { throw new Error('lost reply'); }),
      reconcile: t.mock.fn()},
    publish: {...publish, provider: publish.id, dispatch: t.mock.fn(), reconcile: t.mock.fn()},
  };
  const run = (candidate = target) => runSeparatedGateStage({store, manifest, providers, instanceId, stage, target: candidate, round: 1});
  const first = await run();
  assert.equal(first.verdict, 'reconcile-required');
  providers.check.evaluate = () => evidence('reject-to-author');
  const before = store.gateIntents({instanceId, stage, targetSha: target.sha});
  const blocked = await run();
  assert.equal(blocked.verdict, 'reconcile-required');
  assert.equal(blocked.operationKey, first.operationKey);
  assert.deepEqual(blocked.outcomes.map(outcome => outcome.verdict), ['reject-to-author', 'reconcile-required', 'wait']);
  providers.check.evaluate = ({target}) => evidence('reject-to-author', {pr: target.pr});
  assert.equal((await run({...target, pr: 18})).verdict, 'reject-to-author');
  assert.deepEqual(store.gateIntents({instanceId, stage, targetSha: target.sha}), before);
  assert.equal(providers.review.dispatch.mock.callCount(), 1);
  assert.equal(providers.review.reconcile.mock.callCount(), 0);
  assert.equal(providers.publish.dispatch.mock.callCount(), 0);
  assert.equal(providers.publish.reconcile.mock.callCount(), 0);
});

test('concurrent dispatch claims once and an overlapping negative read preserves confirmation', async t => {
  const db = registry(t);
  const store = db.open();
  const other = db.open();
  const review = gate('review', 'side-effect');
  const context = {instanceId, stage, round: 1, gate: review, target};
  const {operationKey, state} = ensureIntent(store, bindingFor(review));
  assert.equal(state, 'intent-recorded');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let dispatches = 0;
  const provider = {...review, provider: 'review',
    async dispatch(key) { dispatches++; entered.resolve(key); await release.promise; return applied('sent'); },
    reconcile() { return {status: 'not-found'}; }};
  const pending = dispatchOnce(store, operationKey, provider, context);
  try {
    assert.equal(await entered.promise, operationKey);
    assert.equal(ensureIntent(other, bindingFor(review)).state, 'dispatched');
    assert.deepEqual(await dispatchOnce(other, operationKey, provider, context), {verdict: 'reconcile-required', operationKey});
    assert.equal(dispatches, 1);
    writeProbe(db.filename);
    assert.deepEqual(await reconcileByOriginalKey(other, operationKey, provider, context),
      {verdict: 'reconcile-required', operationKey, observation: 'not-found'});
    assert.equal(other.gateIntent(operationKey).state, 'reconcile-required');
  } finally {
    release.resolve();
    await pending;
  }
  assert.deepEqual(await pending, {verdict: 'pass', operationKey, receipt: {id: 'sent'}});
  assert.equal(other.gateIntent(operationKey).state, 'confirmed');
  assert.equal(dispatches, 1);
});

test('lost receipts reconcile by the original key outside a write transaction', async t => {
  const db = registry(t);
  const store = db.open();
  const review = gate('review', 'side-effect');
  const context = {instanceId, stage, round: 1, gate: review, target};
  const {operationKey} = ensureIntent(store, bindingFor(review));
  const keys = [];
  const provider = {...review, provider: 'review',
    dispatch(key) { keys.push(['dispatch', key]); throw new Error('unexpected EOF'); },
    reconcile(key) { keys.push(['read', key]); throw new Error('query timeout'); }};
  assert.deepEqual(await dispatchOnce(store, operationKey, provider, context), {verdict: 'reconcile-required', operationKey});
  assert.equal(store.gateIntent(operationKey).state, 'reconcile-required');
  assert.deepEqual(await reconcileByOriginalKey(store, operationKey, provider, context), {verdict: 'read-unavailable', operationKey});
  assert.equal(store.gateIntent(operationKey).state, 'reconcile-required');
  const observed = {...provider, reconcile(key) {
    keys.push(['read', key]);
    writeProbe(db.filename);
    return applied('original-receipt');
  }};
  assert.deepEqual(await reconcileByOriginalKey(store, operationKey, observed, context),
    {verdict: 'pass', operationKey, receipt: {id: 'original-receipt'}});
  assert.equal(store.gateIntent(operationKey).state, 'confirmed');
  assert.deepEqual(keys, [['dispatch', operationKey], ['read', operationKey], ['read', operationKey]]);
});

test('an explicit unwritten rejection stays failed and cannot claim a second dispatch', async t => {
  const store = registry(t).open();
  const review = gate('review', 'side-effect');
  const context = {instanceId, stage, round: 1, gate: review, target};
  const binding = bindingFor(review);
  const {operationKey} = ensureIntent(store, binding);
  const error = {code: 'denied', message: 'Review was not created'};
  const provider = {...review, provider: 'review', dispatch: t.mock.fn(() => ({status: 'rejected', error}))};
  await assert.rejects(store.transaction(() => dispatchOnce(store, operationKey, provider, context)), /独立的写事务/);
  assert.equal(provider.dispatch.mock.callCount(), 0);
  assert.equal((await dispatchOnce(store, operationKey, provider, context)).verdict, 'block-for-human');
  const failed = ensureIntent(store, binding);
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.error, error);
  assert.equal((await dispatchOnce(store, operationKey, provider, context)).verdict, 'block-for-human');
  assert.equal((await reconcileByOriginalKey(store, operationKey, provider, context)).verdict, 'block-for-human');
  assert.equal(provider.dispatch.mock.callCount(), 1);
  assert.throws(() => ensureIntent(store, {...binding, gateId: 'different'}), /绑定不匹配/);
});

test('readonly failures and expired observations stop the stage before any write', async t => {
  const store = registry(t).open();
  const check = gate('check');
  const next = gate('next');
  const review = gate('review', 'side-effect');
  const manifest = parseGateManifest([check, next, review]);
  let current = now;
  const providers = {
    check: {...check, evaluate() { throw new Error('GET unavailable'); }, watch() { throw new Error('watch unavailable'); }},
    next: {...next, evaluate() { current += 20; return evidence(); }},
    review: {...review, provider: 'review', dispatch: t.mock.fn(() => applied('unexpected')), reconcile() {}},
  };
  const run = () => runSeparatedGateStage({store, manifest, providers, instanceId, stage, target, round: 1, clock: () => current});
  const result = await run();
  assert.equal(result.verdict, 'read-unavailable');
  assert.equal(result.gateId, 'check');
  const context = {instanceId, stage, gate: check, target, round: 1};
  assert.equal((await watchSeparatedGate(context, providers.check)).verdict, 'read-unavailable');
  providers.check.evaluate = () => evidence('pass', {expiresAt: now + 10});
  const expired = await run();
  assert.equal(expired.verdict, 'read-unavailable');
  assert.equal(expired.reason, 'invalid-gate-evidence');
  assert.equal(expired.gateId, 'check');
  providers.review.implementationVersion = 'v2';
  assert.deepEqual(await run(), {verdict: 'block-for-human', gateId: 'review', reason: 'gate-provider-mismatch'});
  assert.equal(providers.review.dispatch.mock.callCount(), 0);
  assert.deepEqual(store.gateIntents({instanceId, stage, targetSha: target.sha}), []);
});

test('migrates gate intents additively and reopens a current registry while a writer holds a reservation', t => {
  const db = registry(t);
  db.close(db.open());
  const sql = new DatabaseSync(db.filename);
  t.after(() => sql.close());
  const legacyTables = () => sql.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' AND name<>'gate_intents' ORDER BY name").all();
  const before = legacyTables();
  sql.exec('DROP TABLE gate_intents');
  const readonly = db.open({readOnly: true});
  assert.equal(readonly.gateIntent('missing'), null);
  assert.deepEqual(readonly.gateIntents({instanceId, stage, targetSha: target.sha}), []);
  db.close(readonly);

  db.close(db.open());
  assert.deepEqual(legacyTables(), before);
  assert.deepEqual(sql.prepare('PRAGMA index_info(gate_intents_target_idx)').all().map(column => column.name),
    ['instance_id', 'stage', 'target_sha']);
  sql.exec('BEGIN IMMEDIATE');
  try {
    const observer = db.open();
    assert.equal(observer.gateIntent('missing'), null);
    db.close(observer);
  } finally {
    sql.exec('ROLLBACK');
  }
});

test('rerun preflight reports unavailable GitHub reads without posting a rerun', async t => {
  const runId = 123;
  const testedSha = 'c'.repeat(40);
  const transport = new URL('./integration/approved-verification-gh.cjs', import.meta.url).href;
  let approval, config, configPath, callsPath;
  const fixture = await createPublicationFixture({workflowId: 'rerun-preflight-eof', pr: 17,
    async configureTransport({root, bin, env, input, candidateSha, pr}) {
      approval = {repository: input.repository, pr, sha: candidateSha, decisionId: 'test-approval'};
      env.PILOT_APPROVAL_FILE = path.join(root, 'approval.json');
      configPath = env.GH_FIXTURE;
      callsPath = env.GH_CALLS;
      const run = {id: runId, workflow_id: 15, head_sha: candidateSha,
        head_repository: {full_name: input.repository}, head_branch: input.branch, event: 'pull_request',
        pull_requests: [{number: pr, head: {sha: candidateSha, ref: input.branch},
          base: {ref: input.baseBranch, repo: {full_name: input.repository}}}]};
      config = {...input, pr, candidateSha, run, attempt: 1, testedSha, currentBaseSha: input.baseSha,
        workflow: 'pilot.yml', job: 'candidate-test', checkStatus: 'passed'};
      await writeFile(env.PILOT_APPROVAL_FILE, JSON.stringify({action: 'merge', workflowId: input.workflowId,
        ...approval, source: 'local fixture'}));
      await writeFile(path.join(bin, 'gh'), `#!/usr/bin/env node
import fs from 'node:fs';
const config = JSON.parse(fs.readFileSync(process.env.GH_FIXTURE, 'utf8'));
const endpoint = process.argv.find(arg => arg.startsWith('repos/'));
if (config.failEndpoint && endpoint?.includes(config.failEndpoint)) {
  const methodIndex = process.argv.indexOf('--method');
  const method = methodIndex < 0 ? 'GET' : process.argv[methodIndex + 1];
  fs.appendFileSync(process.env.GH_CALLS, JSON.stringify({method, endpoint}) + '\\n');
  console.error(config.failMessage);
  process.exit(1);
}
await import(${JSON.stringify(transport)});
`, {mode: 0o755});
    }});
  t.after(() => fixture.cleanup());
  const {input, pr, candidateSha} = fixture;
  const verification = {repository: input.repository, pr, runId, attempt: 1, headSha: candidateSha,
    headBranch: input.branch, baseBranch: input.baseBranch, workflow: config.workflow, jobName: config.job,
    baseSha: input.baseSha, testedSha, workflowId: config.run.workflow_id};
  const request = () => fixture.invoke('requestVerificationRerun', input, approval, pr, candidateSha, verification);
  const calls = async () => (await readFile(callsPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

  for (const [failEndpoint, failMessage] of [[`/actions/runs/${runId}`, 'unexpected EOF'],
    ['/actions/workflows/pilot.yml/runs?', 'TLS handshake timeout']]) {
    await t.test(failEndpoint, async () => {
      await writeFile(callsPath, '');
      await writeFile(configPath, JSON.stringify({...config, failEndpoint, failMessage}));
      await assert.rejects(request, {type: 'VerificationRerunReadUnavailable', nonRetryable: true, message: /尚未发送重测请求/});
      const observed = await calls();
      assert.ok(observed.every(call => call.method === 'GET'));
      assert.ok(observed.filter(call => call.endpoint.includes(failEndpoint)).length > 1, 'safe reads are retried');
    });
  }

  await t.test('an observed binding mismatch and a failed baseline stay explicit refusals', async () => {
    await writeFile(callsPath, '');
    await writeFile(configPath, JSON.stringify({...config, attempt: 2}));
    await assert.rejects(request, {type: 'Error', message: /验证运行尝试已变化/});
    await writeFile(configPath, JSON.stringify({...config, checkStatus: 'failed'}));
    await assert.rejects(request, {type: 'Error', message: /初次验证凭据已失效/});
    assert.ok((await calls()).every(call => call.method === 'GET'));
  });

  await t.test('only an ambiguous POST failure uses VerificationRerunUncertain', async () => {
    const failEndpoint = `/actions/runs/${runId}/rerun`;
    for (const [failMessage, type] of [
      ['unexpected EOF', 'VerificationRerunUncertain'],
      ['gh: upstream (HTTP 422) returned failure (HTTP 502)', 'VerificationRerunUncertain'],
      ['gh: HTTP 422 is irrelevant here (HTTP 502)', 'VerificationRerunUncertain'],
      ['gh: HTTP 422', 'GitHubWriteRejected'],
      ['gh: Validation Failed\nMore details here (HTTP 422)', 'GitHubWriteRejected'],
    ]) {
      await writeFile(callsPath, '');
      await writeFile(configPath, JSON.stringify({...config, failEndpoint, failMessage}));
      await assert.rejects(request, {type});
      assert.deepEqual((await calls()).filter(call => call.method === 'POST'),
        [{method: 'POST', endpoint: `repos/${input.repository}${failEndpoint}`}]);
    }
  });

  for (const slice of [false, true]) {
    for (const [scenario, failMessage, attempt, verdict] of [
      ['confirmed', 'unexpected EOF', 2, 'pass'],
      ['advanced', 'unexpected EOF', 3, 'block-for-human'],
      ['rejected', 'gh: HTTP 422', null, 'block-for-human'],
    ]) await t.test(`rerun ${scenario}, slice=${slice}: one POST per intent`, async t => {
      const store = registry(t).open();
      const pin = gate('verification-rerun', 'side-effect');
      const candidate = {...target, repository: input.repository, branch: input.branch, sha: candidateSha, baseSha: input.baseSha};
      const context = {instanceId, stage, round: 1, gate: pin, target: candidate, approval, verification};
      const {operationKey} = ensureIntent(store, bindingFor(pin, pin.id, candidate));
      const github = {
        requestVerificationRerun: request,
        reconcileVerificationRequest: (...args) => fixture.invoke('reconcileVerificationRequest', ...args),
      };
      const effect = githubDeliveryEffects({githubFor: () => github, inputFor: () => input, slice})[pin.id];
      const provider = {...pin, provider: pin.id, reconcile: effect.reconcile,
        dispatch: (key, ctx) => dispatchDeliveryEffect(effect, key, ctx)};
      await writeFile(callsPath, '');
      await writeFile(configPath, JSON.stringify({...config, failEndpoint: `/actions/runs/${runId}/rerun`, failMessage}));
      const read = () => reconcileByOriginalKey(store, operationKey, provider, context);
      let outcome = await dispatchOnce(store, operationKey, provider, context);
      if (attempt !== null) {
        assert.equal(outcome.verdict, 'reconcile-required');
        assert.equal((await read()).verdict, 'reconcile-required');
        await writeFile(configPath, JSON.stringify({...config, attempt}));
        outcome = await read();
      }
      assert.equal(outcome.verdict, verdict);
      assert.equal(store.gateIntent(operationKey).state, verdict === 'pass' ? 'confirmed' : 'failed');
      if (scenario === 'advanced') assert.equal(outcome.reason, 'verification-attempt-advanced');
      if (scenario === 'rejected') assert.match(outcome.reason, /HTTP 422/);
      if (scenario === 'confirmed') assert.deepEqual(outcome.receipt, {runId, previousAttempt: 1, expectedAttempt: 2});
      assert.deepEqual(await dispatchOnce(store, operationKey, provider, context), outcome);
      assert.equal((await calls()).filter(call => call.method === 'POST').length, 1);
    });
  }
});
