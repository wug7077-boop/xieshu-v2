import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApplicationFailure } from '@temporalio/activity';
import { openProjectStore } from '../src/control/project-store.mjs';
import { dispatchOnce, effectBinding, ensureIntent } from '../src/control/separated-gate-executor.mjs';
import { createMergeFixture } from './integration/merge-fixture.mjs';
import { createPublicationFixture } from './integration/publication-fixture.mjs';

async function fixtureFor(t, options) {
  const fixture = await createMergeFixture(options);
  t.after(() => fixture.cleanup());
  return fixture;
}

async function reconcile(fixture) {
  return fixture.invoke('reconcileMerge', fixture.input, fixture.approval);
}

async function loseMergeReply(fixture) {
  await assert.rejects(
    fixture.invoke('mergeCandidate', { ...fixture.input, approval: fixture.approval }, fixture.pr, fixture.candidateSha),
    error => error.type === 'MergeReceiptUncertain',
  );
}

function mergeWrites(calls) {
  return calls.filter(call => call.method === 'PUT' && call.endpoint.endsWith('/merge'));
}

test('合并前的两次读取之间同 SHA 的 CI 回到 pending：返回等待原因，未发送 PUT', async (t) => {
  const fixture = await fixtureFor(t, { mergeResponse: { merged: true }, readbacks: ['merged'] });
  const { input, approval, pr, candidateSha } = fixture;
  const merge = () => fixture.invoke('mergeCandidate', { ...input, approval }, pr, candidateSha);
  const check = await fixture.invoke('inspectCandidate', input, pr, candidateSha);
  assert.equal(check.status, 'passed');
  await fixture.setCheck('pending');

  await assert.rejects(merge, error => error instanceof ApplicationFailure && error.type === 'MergeCheckPendingBeforeWrite');
  assert.equal(mergeWrites(await fixture.calls()).length, 0);

  await fixture.setCheck('passed');
  assert.deepEqual(await merge(), { mergeSha: fixture.mergeSha });
  const writes = mergeWrites(await fixture.calls());
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sha, approval.sha);
});

test('写入前 CI 失败、候选变化或批准不符时拒绝，均不进入 pending 重试', async (t) => {
  const fixture = await fixtureFor(t);
  const { input, approval, pr, candidateSha } = fixture;
  const merge = decision => fixture.invoke('mergeCandidate', { ...input, approval: decision }, pr, candidateSha);
  const reject = error => error instanceof ApplicationFailure && error.type === 'Error';

  await fixture.setCheck('failed');
  await assert.rejects(() => merge(approval), reject);
  await fixture.setCheck('pending', '1'.repeat(40));
  await assert.rejects(() => merge(approval), reject);
  await fixture.setCheck('pending');
  await assert.rejects(() => merge({ ...approval, decisionId: 'unbound' }), reject);
  assert.equal(mergeWrites(await fixture.calls()).length, 0);
});

test('合并写入后回执丢失：原批准可读后只读核对，最终确认同一候选', async (t) => {
  const fixture = await fixtureFor(t);

  await loseMergeReply(fixture);
  const afterWrite = await fixture.calls();
  assert.equal(mergeWrites(afterWrite).length, 1);
  assert.ok(mergeWrites(afterWrite)[0].applied);
  assert.equal(mergeWrites(afterWrite)[0].acknowledgement, 'lost');

  const pending = await reconcile(fixture);
  assert.deepEqual(pending, {
    status: 'pending', repository: fixture.approval.repository,
    baseBranch: fixture.input.baseBranch, pr: fixture.pr,
    head: null, mergeSha: null, reason: 'github-read-unavailable',
  });
  const confirmed = await reconcile(fixture);
  assert.deepEqual(confirmed, {
    status: 'confirmed', repository: fixture.approval.repository,
    baseBranch: fixture.input.baseBranch, pr: fixture.pr,
    head: fixture.candidateSha, mergeSha: fixture.mergeSha,
  });

  const calls = await fixture.calls();
  assert.equal(mergeWrites(calls).length, 1);
  assert.equal(calls.filter(call => call.endpoint.includes('/actions/workflows/')).length, 1);
});

test('开放 PR 的预合并 SHA 不会被报告成合并 SHA', async (t) => {
  const fixture = await fixtureFor(t, {
    readbacks: [{ merged: false, state: 'open', mergeSha: '8'.repeat(40) }],
  });
  const result = await reconcile(fixture);

  assert.equal(result.status, 'pending');
  assert.equal(result.head, fixture.candidateSha);
  assert.equal(result.mergeSha, null);
  assert.equal(result.reason, 'merge-receipt-not-confirmed');
  assert.equal(mergeWrites(await fixture.calls()).length, 0);
});

test('候选变化或关闭但未合并的 PR 返回冲突，不再写入', async (t) => {
  const changed = await fixtureFor(t, {
    readbacks: [{ merged: true, state: 'closed', head: '8'.repeat(40) }],
  });
  await loseMergeReply(changed);
  const changedResult = await reconcile(changed);
  assert.equal(changedResult.status, 'conflict');
  assert.equal(changedResult.reason, 'approved-candidate-changed');

  const closed = await fixtureFor(t, {
    readbacks: [{ merged: false, state: 'closed' }],
  });
  await loseMergeReply(closed);
  const closedResult = await reconcile(closed);
  assert.equal(closedResult.status, 'conflict');
  assert.equal(closedResult.reason, 'pull-request-closed-without-merge');
  assert.equal(mergeWrites(await changed.calls()).length, 1);
  assert.equal(mergeWrites(await closed.calls()).length, 1);
});

test('批准原件不可读时等待，原件与 Workflow 不符时返回冲突', async (t) => {
  const missing = await fixtureFor(t, { approvalRecord: 'missing' });
  const unavailable = await reconcile(missing);
  assert.equal(unavailable.status, 'pending');
  assert.equal(unavailable.reason, 'approval-record-unavailable');
  assert.equal((await missing.calls()).length, 0);

  const mismatched = await fixtureFor(t, { approvalRecord: 'mismatch' });
  const conflict = await reconcile(mismatched);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.reason, 'approval-binding-mismatch');
  assert.equal((await mismatched.calls()).length, 0);
});

function requestRerun(fixture) {
  const {input, approval, pr, candidateSha: sha} = fixture;
  const verification = {repository: input.repository, pr, headSha: sha, headBranch: input.branch,
    baseBranch: input.baseBranch, baseSha: input.baseSha, testedSha: '7'.repeat(40), workflow: 'pilot.yml',
    jobName: 'candidate-test', runId: 111, attempt: 1, workflowId: 123};
  return fixture.invoke('requestVerificationRerun', input, approval, pr, sha, verification);
}

test('重测前缺少批准原件时沿同一门禁操作键重试，期间无 GitHub 写入', async (t) => {
  const fixture = await fixtureFor(t, {approvalRecord: 'missing'});
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const gate = {id: 'verification-rerun', timing: 'pre-merge', kind: 'side-effect',
    implementationVersion: 'v1', paramsDigest: '3'.repeat(64)};
  const {repository, branch, baseSha, workflowId} = fixture.input;
  const context = {instanceId: workflowId, stage: gate.timing, gate, round: 1,
    target: {repository, pr: fixture.pr, branch, sha: fixture.candidateSha, baseSha, policyDigest: '4'.repeat(64)}};
  const provider = {...gate, provider: gate.id, dispatch: () => requestRerun(fixture)};
  const binding = effectBinding(context, provider);
  const {operationKey} = ensureIntent(store, binding);

  await assert.rejects(() => requestRerun(fixture), {type: 'VerificationRerunReadUnavailable', nonRetryable: true});
  assert.deepEqual(await dispatchOnce(store, operationKey, provider, context), {
    verdict: 'read-unavailable', operationKey, reason: 'verification-rerun-read-unavailable', retryableRead: true,
  });
  assert.deepEqual(await fixture.calls(), []);

  await writeFile(path.join(path.dirname(fixture.repo), 'approval.json'), JSON.stringify({
    action: 'merge', workflowId, ...fixture.approval, source: 'local fixture',
  }));
  const restored = ensureIntent(store, binding, {retryReadUnavailable: true});
  assert.equal(restored.operationKey, operationKey);
  assert.equal(restored.state, 'intent-recorded');
  // This GitHub fixture has no verification run response. The resumed dispatch reaches the first preflight GET.
  await dispatchOnce(store, operationKey, provider, context);
  const calls = await fixture.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.ok(calls[0].endpoint.endsWith('/actions/runs/111'));
});

test('重测前原件内容冲突时沿原绑定失败路径拒绝，未调用 GitHub', async (t) => {
  let env;
  const fixture = await createPublicationFixture({
    workflowId: 'rerun-approval-conflict',
    configureTransport({root, env: transport}) {
      env = transport;
      env.PILOT_APPROVAL_FILE = path.join(root, 'approval.json');
      return writeFile(env.PILOT_APPROVAL_FILE, JSON.stringify({action: 'merge', decisionId: 'other-decision'}));
    },
  });
  t.after(() => fixture.cleanup());
  const {input, pr, candidateSha: sha} = fixture;
  const approval = {repository: input.repository, pr, sha, decisionId: 'operator-decision'};
  const moduleUrl = new URL('../src/github/activities.mjs', import.meta.url);
  // Check the raw Activity error before the fixture's Temporal error serialization.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { requestVerificationRerun } from ${JSON.stringify(moduleUrl.href)};
    await assert.rejects(() => requestVerificationRerun(...JSON.parse(process.argv[1])),
      {conflictReason: 'binding-or-scope'});
  `, JSON.stringify([input, approval, pr, sha])], {cwd: fixture.repo, env, timeout: 20_000});
  assert.deepEqual((await fixture.calls()).github, []);
});

test('回读不依赖 Orca 或当前工作树仍在线', async (t) => {
  const fixture = await fixtureFor(t, { worktreeUnavailable: true, readbacks: ['open'] });
  const result = await reconcile(fixture);
  assert.equal(result.status, 'pending');
  assert.equal(result.head, fixture.candidateSha);
  assert.deepEqual((await fixture.calls()).map(call => call.method), ['GET']);
});

test('合并 PUT 明确拒绝不算回执丢失，缺少 merged 布尔值则要求回读', async (t) => {
  for (const status of [405, 409, 422]) {
    const fixture = await fixtureFor(t, { mergeResponse: { httpStatus: status } });
    await assert.rejects(
      fixture.invoke('mergeCandidate', { ...fixture.input, approval: fixture.approval }, fixture.pr, fixture.candidateSha),
      error => error.type !== 'MergeReceiptUncertain',
    );
    const writes = mergeWrites(await fixture.calls());
    assert.equal(writes.length, 1);
    assert.equal(writes[0].applied, false);
  }

  const refused = await fixtureFor(t, { mergeResponse: { merged: false } });
  await assert.rejects(
    refused.invoke('mergeCandidate', { ...refused.input, approval: refused.approval }, refused.pr, refused.candidateSha),
    error => error.type !== 'MergeReceiptUncertain',
  );

  const ambiguous = await fixtureFor(t, { mergeResponse: {}, readbacks: ['merged'] });
  await assert.rejects(
    ambiguous.invoke('mergeCandidate', { ...ambiguous.input, approval: ambiguous.approval }, ambiguous.pr, ambiguous.candidateSha),
    error => error.type === 'MergeReceiptUncertain',
  );
  const result = await reconcile(ambiguous);
  assert.equal(result.status, 'confirmed');
  assert.equal(mergeWrites(await ambiguous.calls()).length, 1);
});
