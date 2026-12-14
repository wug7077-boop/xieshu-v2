import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { bindDeliveryWriter } from '../src/agents/delivery-writer-binding.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { dispatchOnce, effectBinding, ensureIntent } from '../src/control/separated-gate-executor.mjs';
import { issueTaskId, taskApprovalFile } from '../src/domain/issue-task.mjs';
import { bindPathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import { githubActivitiesFor } from '../src/github/activities.mjs';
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

test('mergeCandidate 遇 config-drift 确定性拒绝、遇 read-unavailable 按只读不可用处理且不发送 PUT', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-merge-drift-443-'));
  const prevPath = process.env.PATH;
  const prevOrca = process.env.ORCA_CLI_COMMAND;
  const prevState = process.env.XIESHU_MERGE_DRIFT_STATE;
  t.after(async () => {
    process.env.PATH = prevPath;
    if (prevOrca === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = prevOrca;
    if (prevState === undefined) delete process.env.XIESHU_MERGE_DRIFT_STATE;
    else process.env.XIESHU_MERGE_DRIFT_STATE = prevState;
    await rm(root, {recursive: true, force: true});
  });

  const repository = 'example/target';
  const issue = 443;
  const threadId = issueTaskId(repository, issue);
  const workflowId = threadId + '-intake';
  const runId = 'run-merge-drift-443';
  const branch = 'xieshu/' + threadId;
  const sessionId = 'session-merge-443';
  const workspaceIdentity = 'wt2:local:merge-443';
  const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'required job', allowedPaths: ['src/main.mjs']};
  const profileDigestValue = projectDigest(profile);
  const pathPolicy = bindPathPolicy(repository, threadId, {rules: [], exceptions: []}, {mode: 'open'});
  const blobA = 'a'.repeat(40);
  const blobB = 'b'.repeat(40);

  const repoDir = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const binDir = path.join(root, 'bin');
  const ledgerPath = path.join(root, 'calls.jsonl');
  await mkdir(repoDir, {recursive: true});
  await mkdir(stateRoot, {recursive: true});
  await mkdir(binDir, {recursive: true});
  await writeFile(ledgerPath, '');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {cwd: repoDir, encoding: 'utf8'}).trim();
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  await writeFile(path.join(repoDir, 'a.txt'), '1\n');
  git('add', 'a.txt');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-b', branch);
  await writeFile(path.join(repoDir, 'a.txt'), '2\n');
  git('add', 'a.txt');
  git('commit', '-m', 'cand');
  const headSha = git('rev-parse', 'HEAD');
  const tree = await realpath(repoDir);

  const approval = {repository, pr: 9, sha: headSha, decisionId: 'dec-merge-443'};
  const approvalFile = taskApprovalFile(stateRoot, threadId);
  await mkdir(path.dirname(approvalFile), {recursive: true});
  await writeFile(approvalFile, JSON.stringify({action: 'merge', workflowId: threadId, ...approval, source: 'local test'}));

  const stateFile = path.join(root, 'gh-state.json');
  const ghPath = path.join(binDir, 'gh');
  const orcaPath = path.join(binDir, 'orca');
  await writeFile(orcaPath, `#!/usr/bin/env node
const cfg = JSON.parse(require('node:fs').readFileSync(process.env.XIESHU_MERGE_DRIFT_STATE, 'utf8'));
process.stdout.write(JSON.stringify({ok: true, result: {worktree: {
  id: 'wt-m', identity: {key: cfg.workspaceIdentity}, repoId: 'repo-m',
  projectId: 'github:' + cfg.repository, path: cfg.tree, branch: 'refs/heads/' + cfg.branch, head: cfg.headSha,
}}}));
`);
  await chmod(orcaPath, 0o755);
  await writeFile(ghPath, `#!/usr/bin/env node
const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync(process.env.XIESHU_MERGE_DRIFT_STATE, 'utf8'));
const args = process.argv.slice(2);
const endpoint = args.find(a => a.startsWith('repos/'));
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
fs.appendFileSync(cfg.ledgerPath, JSON.stringify({method, endpoint}) + '\\n');
const prefix = 'repos/' + cfg.repository;
const fail = msg => { process.stderr.write(msg); process.exit(1); };
const ok = v => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (endpoint === prefix + '/pulls/9') {
  ok({
    number: 9, state: 'open', merged: false,
    head: {sha: cfg.headSha, ref: cfg.branch, repo: {full_name: cfg.repository}},
    base: {ref: 'main', repo: {full_name: cfg.repository}},
    body: '<!-- xieshu-v2-pilot ' + cfg.threadId + ' -->',
  });
}
if (cfg.failWorkflowRead && (endpoint === prefix || endpoint.startsWith(prefix + '/git/ref/') ||
    endpoint.startsWith(prefix + '/contents/') || endpoint === prefix + '/actions/workflows/ci.yml')) {
  fail('gh: Internal Server Error (HTTP 500)');
}
if (endpoint === prefix) ok({full_name: cfg.repository, id: 17});
if (endpoint === prefix + '/git/ref/heads/main') ok({ref: 'refs/heads/main', object: {type: 'commit', sha: cfg.baseSha}});
if (endpoint === prefix + '/contents/.github/workflows/ci.yml?ref=' + cfg.baseSha) {
  if (cfg.baseEntry === '404') fail('gh: Not Found (HTTP 404)');
  ok({type: 'file', encoding: 'base64', sha: cfg.baseBlob, content: Buffer.from('on: pull_request\\n').toString('base64')});
}
if (endpoint === prefix + '/contents/.github/workflows/ci.yml?ref=' + cfg.headSha) {
  if (cfg.candidateEntry === 'dir') ok([{type: 'file', name: 'nested.yml', sha: cfg.candidateBlob}]);
  ok({type: 'file', encoding: 'base64', sha: cfg.candidateBlob, content: Buffer.from('on: pull_request\\n').toString('base64')});
}
if (endpoint === prefix + '/actions/workflows/ci.yml') {
  if (cfg.workflowMetadata404) fail('gh: Not Found (HTTP 404)');
  ok({state: 'active', path: '.github/workflows/ci.yml'});
}
fail('unexpected: ' + method + ' ' + endpoint);
`);
  await chmod(ghPath, 0o755);
  process.env.PATH = binDir + path.delimiter + process.env.PATH;
  process.env.ORCA_CLI_COMMAND = orcaPath;
  process.env.XIESHU_MERGE_DRIFT_STATE = stateFile;

  const setGh = overrides => writeFile(stateFile, JSON.stringify({
    repository, threadId, branch, baseSha, headSha, tree, workspaceIdentity, ledgerPath,
    failWorkflowRead: false, baseBlob: blobB, candidateBlob: blobB, ...overrides,
  }));

  const managed = {repositoryId: 17, workflowBlob: blobA, pathPolicy};
  const taskInput = {workflowId: threadId, repository, issue, baseBranch: 'main', branch, baseSha,
    profileDigest: profileDigestValue, pathPolicyDigest: pathPolicy.digest, pathMode: pathPolicy.mode,
    sessionId, workspaceIdentity, verifyForMerge: true};
  const taskReceipt = {result: {worktree: {path: tree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
    launch: {outcome: {sessionId}}}};
  await bindDeliveryWriter(tree, taskInput, taskReceipt);

  const gh = githubActivitiesFor(() => ({
    project: profile, managed, approvalFile, pathPolicy, workflowId: threadId,
    workspaceIdentity, branch, sessionId, candidateSha: headSha, worktreePath: tree, allowMovedLocalHead: true,
  }));

  // 1) config-drift (project-ci-config-drift) -> 确定性拒绝（带 conflictReason，不发 PUT）。
  await setGh({baseBlob: blobB, candidateBlob: blobB});
  await assert.rejects(
    () => gh.mergeCandidate({...taskInput, approval}, 9, headSha),
    error => error.conflictReason === 'project-ci-config-drift' && error.constructor.name === 'Error',
  );
  // verifyForMerge: false 同样确定性拒绝。
  await assert.rejects(
    () => gh.mergeCandidate({...taskInput, verifyForMerge: false, approval}, 9, headSha),
    error => error.conflictReason === 'project-ci-config-drift',
  );

  // 2) config-drift (candidate-workflow-drift & 删除/目录漂移) -> 确定性拒绝。
  await setGh({baseBlob: blobA, candidateBlob: blobB});
  await assert.rejects(
    () => gh.mergeCandidate({...taskInput, approval}, 9, headSha),
    error => error.conflictReason === 'candidate-workflow-drift',
  );
  await setGh({baseBlob: blobA, candidateBlob: blobA, baseEntry: '404', workflowMetadata404: true});
  await assert.rejects(
    () => gh.mergeCandidate({...taskInput, approval}, 9, headSha),
    error => error.conflictReason === 'project-ci-config-drift',
  );
  await setGh({baseBlob: blobA, candidateBlob: blobA, candidateEntry: 'dir'});
  await assert.rejects(
    () => gh.mergeCandidate({...taskInput, approval}, 9, headSha),
    error => error.conflictReason === 'candidate-workflow-drift',
  );

  // 3) read-unavailable -> 抛出 InitialReadUnavailable（按只读不可用退避处理）。
  await setGh({baseBlob: blobA, candidateBlob: blobA, failWorkflowRead: true});
  await assert.rejects(
    () => gh.mergeCandidate({...taskInput, approval}, 9, headSha),
    error => error.constructor.name === 'InitialReadUnavailable',
  );

  // 4) 经由 issueDeliveryCoreActivities 的 merge-candidate 门禁映射：config-drift -> block-for-human，read-unavailable -> read-unavailable。
  const registry = path.join(root, 'registry.sqlite');
  const db = openProjectStore(registry);
  try {
    db.put({profile, state: 'active', repositoryId: 17, workflowBlob: blobA, onboardPlan: 'plan-1'});
    db.putOperation(repository, {id: workflowId, workflowId, type: 'issueTaskIntake', engineVersion: 'v2',
      onboardPlan: 'plan-1', state: 'reserved', runId, managed});
    db.putCommunicationThread({threadId, repository: repository.toLowerCase(), issue, sessionId,
      continuation: {intakeRunId: runId, sessionId}});
    db.putIssueDelegation({
      operationId: 'rev-1', threadId, repository, issue, status: 'assigned',
      owner: {runId, mainSessionId: sessionId},
      assignee: {sessionId: 'reviewer-session-1', runId: 'rev-run-1'},
      scope: {baseSha: headSha, review: {diffBaseSha: baseSha}},
      reviewReceipt: {conclusion: {decision: 'approve', findings: []}},
    });
  } finally { db.close(); }

  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId, runId}}}));
  const activities = issueDeliveryCoreActivities({
    request: {workflowId: threadId, repository, issue, stateRoot, profileDigest: profileDigestValue,
      pathPolicyDigest: pathPolicy.digest, gateManifest: issueDeliveryManifest},
    project: profile,
    managed,
    filename: registry,
    runId,
    githubApi: async () => ({commit: {sha: baseSha}}),
    attachIssueConversation: async () => {},
  });
  const mergeGate = issueDeliveryManifest.entries.find(e => e.id === 'merge-candidate');
  const makeCtx = round => ({
    instanceId: runId, stage: 'pre-merge', round,
    target: {repository, pr: 9, branch, sha: headSha, baseSha, policyDigest: pathPolicy.digest},
    manifestDigest: issueDeliveryManifest.manifestDigest, gate: mergeGate,
    task: {input: taskInput, receipt: taskReceipt, plan: {operationId: 'plan-op'}},
    approval, review: {operationId: 'rev-1'},
  });

  await setGh({baseBlob: blobB, candidateBlob: blobB, failWorkflowRead: false});
  const driftCtx = makeCtx(1);
  const driftIntent = await activities.ensureGateIntent(driftCtx);
  const driftOutcome = await activities.dispatchGateOnce(driftCtx, driftIntent.operationKey);
  assert.equal(driftOutcome.verdict, 'block-for-human');
  assert.equal(driftOutcome.reason, 'project-ci-config-drift');

  await setGh({baseBlob: blobA, candidateBlob: blobA, failWorkflowRead: true});
  const unavailCtx = makeCtx(2);
  const unavailIntent = await activities.ensureGateIntent(unavailCtx);
  const unavailOutcome = await activities.dispatchGateOnce(unavailCtx, unavailIntent.operationKey);
  assert.equal(unavailOutcome.verdict, 'read-unavailable');
  assert.equal(unavailOutcome.retryableRead, true);

  const calls = (await readFile(ledgerPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(calls.filter(c => c.method === 'PUT' && c.endpoint.endsWith('/merge')).length, 0);
});
