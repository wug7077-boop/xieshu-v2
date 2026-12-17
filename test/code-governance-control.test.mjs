import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import {
  applyCodeGovernanceManifest,
  codeGovernanceControl,
  verifyCodeGovernance,
} from '../src/control/code-governance.mjs';
import { smokeFixture, smokeGitEnv } from '../src/control/gate-smoke.mjs';
import { runPreToolGuardHook } from '../src/control/pretool-guard-hook.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const xieshuBin = path.join(repoRoot, 'bin', 'xieshu.mjs');
const projectBin = path.join(repoRoot, 'bin', 'project.mjs');

function runNode(script, args, { cwd = repoRoot, env = process.env, input } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 20_000,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    json() {
      return JSON.parse(this.stdout);
    },
  };
}

function createIsolatedRepoFixture(t, repository = 'acme/code-gov-demo') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'xieshu-code-gov-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  const statePath = path.join(root, 'registry.sqlite');
  mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
  mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });

  writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n');
  writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'code-gov-demo',
    version: '1.0.0',
    private: true,
    scripts: {
      typecheck: 'node scripts/check-types.mjs',
      hygiene: 'node scripts/check-hygiene.mjs',
      'check:architecture': 'node scripts/check-arch.mjs',
      test: 'node --test test/sample.test.mjs',
    },
  }, null, 2) + '\n');
  writeFileSync(path.join(repoDir, 'scripts/check-types.mjs'), 'console.log("types ok");\n');
  writeFileSync(path.join(repoDir, 'scripts/check-hygiene.mjs'), 'console.log("hygiene ok");\n');
  writeFileSync(path.join(repoDir, 'scripts/check-arch.mjs'), 'console.log("arch ok");\n');
  writeFileSync(path.join(repoDir, 'test/sample.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n`);
  writeFileSync(path.join(repoDir, '.github/workflows/ci.yml'), [
    'name: CI',
    'on: [pull_request]',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: npm run typecheck',
    '      - run: npm run hygiene',
    '      - run: npm run check:architecture',
    '      - run: npm test',
    '',
  ].join('\n'));
  writeFileSync(path.join(repoDir, '.gitignore'), '.xieshu/\n');

  const env = {
    ...smokeGitEnv(),
    HOME: root,
    XIESHU_PROJECT_STATE: statePath,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.test',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.test',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  git('add', '.');
  git('commit', '--quiet', '-m', 'init fixture');

  const store = openProjectStore(statePath);
  try {
    store.put({ state: 'active', profile: { repository, baseBranch: 'main' } });
  } finally {
    store.close();
  }

  return { root, repoDir, statePath, env, git, repository };
}

test('AC1: 独立于 DSH 宿主跑通 plan-adapt -> init -> apply-manifest -> gate -> run-gates -> verify 与 docs check/apply/verify 闭环', t => {
  const { root, repoDir, env, git, repository } = createIsolatedRepoFixture(t);

  // 1. Control-plane bind
  const bound = runNode(projectBin, [
    'code-governance', 'bind', repository,
    '--template', 'node-js-ts@1',
    '--tier', 'standard',
    '--protected-path', 'docs/code-governance.json',
    '--operation-key', 'ac1-bind-1',
  ], { env });
  assert.equal(bound.status, 0, bound.stderr);
  assert.equal(bound.json().binding.template, 'node-js-ts@1');
  assert.equal(bound.json().binding.tier, 'standard');

  // 2. Agent plan-adapt
  const plan = runNode(xieshuBin, ['governance', 'plan-adapt'], { cwd: repoDir, env });
  assert.equal(plan.status, 0, plan.stderr);
  const planData = plan.json();
  assert.deepEqual(planData.missingSlots, []);
  assert.equal(planData.proposedManifest.template, 'node-js-ts@1');
  assert.equal(planData.proposedManifest.ciBindings.length, 1);

  // 3. Agent init
  const initRes = runNode(xieshuBin, ['governance', 'init'], { cwd: repoDir, env });
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.equal(initRes.json().ok, true);
  assert.equal(initRes.json().written, true);
  assert.equal(existsSync(path.join(repoDir, 'docs/code-governance.json')), true);

  // 4. Agent gate register / update / remove (custom extra gate with testFiles)
  writeFileSync(path.join(repoDir, 'scripts/check-custom.mjs'), 'console.log("custom ok");\n');
  writeFileSync(path.join(repoDir, 'test/custom.test.mjs'), `import test from 'node:test';\ntest('c', () => {});\n`);
  const customGateFile = path.join(root, 'custom-gate.json');
  writeFileSync(customGateFile, JSON.stringify({
    id: 'custom-guard',
    pillar: 'lint',
    timings: ['local-ci'],
    command: 'node scripts/check-custom.mjs',
    anchor: 'scripts/check-custom.mjs',
    testFiles: ['test/custom.test.mjs'],
    description: 'custom check',
  }));
  const regRes = runNode(xieshuBin, ['governance', 'gate', 'register', customGateFile, '--extra'], { cwd: repoDir, env });
  assert.equal(regRes.status, 0, regRes.stderr);
  assert.equal(regRes.json().ok, true);

  const patchFile = path.join(root, 'custom-patch.json');
  writeFileSync(patchFile, JSON.stringify({ description: 'custom check v2' }));
  const updRes = runNode(xieshuBin, ['governance', 'gate', 'update', 'custom-guard', patchFile], { cwd: repoDir, env });
  assert.equal(updRes.status, 0, updRes.stderr);
  assert.equal(updRes.json().manifest.extraGates[0].description, 'custom check v2');

  const rmRes = runNode(xieshuBin, ['governance', 'gate', 'remove', 'custom-guard'], { cwd: repoDir, env });
  assert.equal(rmRes.status, 0, rmRes.stderr);
  assert.equal(rmRes.json().manifest.extraGates.length, 0);
  rmSync(path.join(repoDir, 'scripts/check-custom.mjs'));
  rmSync(path.join(repoDir, 'test/custom.test.mjs'));

  // 5. Agent apply-manifest (valid update succeeds; downgrade fails)
  const manifestObj = JSON.parse(readFileSync(path.join(repoDir, 'docs/code-governance.json'), 'utf8'));
  manifestObj.protectedPaths = ['docs/code-governance.json', 'scripts/'];
  const validDraft = path.join(root, 'valid-draft.json');
  writeFileSync(validDraft, JSON.stringify(manifestObj, null, 2));
  const applyOk = runNode(xieshuBin, ['governance', 'apply-manifest', validDraft], { cwd: repoDir, env });
  assert.equal(applyOk.status, 0, applyOk.stderr);
  assert.equal(applyOk.json().written, true);

  const downgradeDraft = path.join(root, 'downgrade-draft.json');
  writeFileSync(downgradeDraft, JSON.stringify({ ...manifestObj, tier: 'observe' }, null, 2));
  const applyDowngrade = runNode(xieshuBin, ['governance', 'apply-manifest', downgradeDraft], { cwd: repoDir, env });
  assert.equal(applyDowngrade.status, 1);
  assert.equal(applyDowngrade.json().ok, false);
  assert.ok(applyDowngrade.json().violations.some(v => v.code === 'binding-mismatch'));

  // Commit manifest so commitSha matches gate-report
  git('add', 'docs/code-governance.json');
  git('commit', '--quiet', '-m', 'add code-governance manifest');
  const headSha = git('rev-parse', 'HEAD');

  // 6. Agent run-gates (zero-intrusion wrapper producing standard gate-report.json)
  const runRes = runNode(xieshuBin, ['governance', 'run-gates', '--mode', 'ci'], { cwd: repoDir, env });
  assert.equal(runRes.status, 0, runRes.stderr);
  const runData = runRes.json();
  assert.equal(runData.ok, true);
  assert.equal(runData.report.commitSha, headSha);
  assert.ok(runData.report.gates.length >= 4);
  assert.ok(runData.report.gates.every(g => g.status === 'pass' && g.skipped === false));

  // 7. Agent verify (--ci) & inspect & control matrix
  const verifyRes = runNode(xieshuBin, ['governance', 'verify', '--ci'], { cwd: repoDir, env });
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  assert.equal(verifyRes.json().ok, true);
  assert.equal(verifyRes.json().summary.ciVerified, true);

  const inspectRes = runNode(xieshuBin, ['governance', 'inspect'], { cwd: repoDir, env });
  assert.equal(inspectRes.status, 0, inspectRes.stderr);
  assert.equal(inspectRes.json().compliance.ok, true);

  const matrixRes = runNode(projectBin, ['code-governance', 'matrix'], { env });
  assert.equal(matrixRes.status, 0, matrixRes.stderr);
  assert.equal(matrixRes.json().repositories.length, 1);
  assert.equal(matrixRes.json().repositories[0].bound, true);

  // 8. Symmetric docs check -> docs apply -> commit -> docs verify
  const docsCheck = runNode(xieshuBin, ['governance', 'docs', 'check'], { cwd: repoDir, env });
  assert.equal(docsCheck.status, 0, docsCheck.stderr);
  const planId = docsCheck.json().id;
  assert.match(planId, /^[a-f0-9]{64}$/);
  assert.ok(docsCheck.json().changes.length > 0);

  const docsApply = runNode(xieshuBin, ['governance', 'docs', 'apply', planId], { cwd: repoDir, env });
  assert.equal(docsApply.status, 0, docsApply.stderr);
  assert.ok(docsApply.json().applied.length > 0);

  git('add', '.');
  git('commit', '--quiet', '-m', 'apply document governance');

  const docsVerify = runNode(xieshuBin, ['governance', 'docs', 'verify'], { cwd: repoDir, env });
  assert.equal(docsVerify.status, 0, docsVerify.stderr);
  assert.equal(docsVerify.json().ok, true);
});

test('AC2: SQLite DELETE + FK、同键幂等与 409、waiver propose 仅 pending、4330 approve 后 verify 通过、revoke 后报 unapproved-waiver', async t => {
  const { root, repoDir, statePath, env, repository } = createIsolatedRepoFixture(t, 'acme/waiver-flow');

  // Remove architecture script so architecture slot requires a waiver
  const pkgPath = path.join(repoDir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  delete pkg.scripts['check:architecture'];
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  rmSync(path.join(repoDir, 'scripts/check-arch.mjs'));
  writeFileSync(path.join(repoDir, '.github/workflows/ci.yml'), [
    'name: CI',
    'on: [pull_request]',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: npm run typecheck',
    '      - run: npm run hygiene',
    '      - run: npm test',
    '',
  ].join('\n'));

  const store = openProjectStore(statePath);
  const service = communicationService(store);
  const listening = await listenCommunication(service, { port: 0, codeGovernance: codeGovernanceControl(store) });
  t.after(async () => {
    await listening.close();
    store.close();
  });

  // Verify PRAGMA foreign_keys = ON and journal_mode = delete
  assert.equal(store.foreignKeysEnabled(), true);
  assert.deepEqual(store.foreignKeyCheck(), []);

  const commEnv = { XIESHU_COMMUNICATION_HOME: root };
  const session = '11111111-1111-4111-8111-111111111111';
  const { threadId } = service.bind({ repository, issue: 1, session });
  grantAccess(store, { role: 'operator', repository, api: listening.url, env: commEnv });
  grantAccess(store, { role: 'workbench', repository, api: listening.url, env: commEnv });
  grantAccess(store, { role: 'agent', repository, threadId, session, api: listening.url, env: commEnv });

  const operator = communicationClient(listening.url, { token: machineCredential('operator', undefined, commEnv).token });
  const workbench = communicationClient(listening.url, { token: machineCredential('workbench', undefined, commEnv).token });
  const agent = communicationClient(listening.url, { token: machineCredential('agent', session, commEnv).token, session });

  // Binding via 4330: idempotent on same key, 409 on payload mismatch, 403 for agent
  const bindPayload = {
    repository,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'standard',
    protectedPaths: ['docs/code-governance.json'],
    expectedRevision: 0,
    operationKey: 'http-bind-1',
  };
  const b1 = await operator.putCodeGovernanceBinding(bindPayload);
  const b2 = await operator.putCodeGovernanceBinding(bindPayload);
  assert.deepEqual(b2, b1);
  assert.equal(b1.binding.revision, 1);

  await assert.rejects(
    () => operator.putCodeGovernanceBinding({ ...bindPayload, tier: 'strict' }),
    err => err.status === 409 && err.code === 'idempotency-payload-mismatch',
  );
  await assert.rejects(
    () => agent.putCodeGovernanceBinding({ ...bindPayload, operationKey: 'agent-bind-forbidden' }),
    err => err.status === 403,
  );

  // Agent proposes waiver via xieshu CLI -> must be pending only
  const proposeRes = runNode(xieshuBin, [
    'governance', 'waiver', 'propose',
    '--id', 'waive-arch-slot',
    '--gate', 'architecture',
    '--rule', 'missing-required-slot',
    '--reason', 'migration window',
    '--expires-at', '2099-12-31T00:00:00Z',
    '--operation-key', 'propose-op-1',
  ], { cwd: repoDir, env });
  assert.equal(proposeRes.status, 0, proposeRes.stderr);
  assert.equal(proposeRes.json().waiver.status, 'pending');
  assert.equal(proposeRes.json().waiver.approvedBy, undefined);

  // Same key + same payload replays; same key + different payload -> 409
  const proposeReplay = runNode(xieshuBin, [
    'governance', 'waiver', 'propose',
    '--id', 'waive-arch-slot',
    '--gate', 'architecture',
    '--rule', 'missing-required-slot',
    '--reason', 'migration window',
    '--expires-at', '2099-12-31T00:00:00Z',
    '--operation-key', 'propose-op-1',
  ], { cwd: repoDir, env });
  assert.equal(proposeReplay.status, 0);
  assert.equal(proposeReplay.json().waiver.id, 'waive-arch-slot');

  await assert.rejects(
    () => agent.proposeCodeGovernanceWaiver({
      repository,
      id: 'waive-other-2',
      gateId: 'architecture',
      rule: 'missing-required-slot',
      reason: 'conflict test',
      expiresAt: '2099-12-31T00:00:00Z',
      operationKey: 'agent-http-prop-1',
    }).then(() => agent.proposeCodeGovernanceWaiver({
      repository,
      id: 'waive-other-2',
      gateId: 'architecture',
      rule: 'missing-required-slot',
      reason: 'changed reason',
      expiresAt: '2099-12-31T00:00:00Z',
      operationKey: 'agent-http-prop-1',
    })),
    err => err.status === 409 && err.code === 'idempotency-payload-mismatch',
  );

  // Agent cannot self-approve over 4330
  await assert.rejects(
    () => agent.approveCodeGovernanceWaiver('waive-arch-slot', { repository, operationKey: 'agent-approve-try' }),
    err => err.status === 403,
  );

  // Before approval, applying a manifest declaring the pending waiver must fail with unapproved-waiver
  const draftManifest = {
    schemaVersion: 1,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'standard',
    entrypoints: ['package.json'],
    watchGlobs: [],
    protectedPaths: ['docs/code-governance.json'],
    orchestrators: [],
    gates: [
      { id: 'typecheck', slots: ['typecheck', 'typecheck.static-js-ts'], pillar: 'typecheck', timings: ['local-ci', 'pr-ci'], command: 'npm run typecheck', script: 'typecheck', anchor: 'scripts/check-types.mjs' },
      { id: 'hygiene', slots: ['hygiene', 'hygiene.no-test-only', 'hygiene.lockfile-integrity'], pillar: 'lint', timings: ['pre-commit', 'local-ci', 'pr-ci'], command: 'npm run hygiene', script: 'hygiene', anchor: 'scripts/check-hygiene.mjs' },
      { id: 'test', slot: 'test', pillar: 'test', timings: ['local-ci', 'pr-ci', 'merge-queue'], command: 'npm test', script: 'test' },
    ],
    extraGates: [],
    ciBindings: [
      { id: '.github/workflows/ci.yml#verify', workflow: '.github/workflows/ci.yml', job: 'verify', timings: ['pr-ci'], gates: ['hygiene', 'test', 'typecheck'], required: true },
    ],
    waivers: [
      {
        id: 'waive-arch-slot',
        repository,
        gateId: 'architecture',
        rule: 'missing-required-slot',
        reason: 'migration window',
        expiresAt: '2099-12-31T00:00:00Z',
      },
    ],
  };
  const beforeApprove = applyCodeGovernanceManifest({ cwd: repoDir, store, repository, draft: draftManifest });
  assert.equal(beforeApprove.ok, false);
  assert.ok(beforeApprove.violations.some(v => v.code === 'unapproved-waiver'));

  // Workbench approves waiver over 4330 (idempotent, 409 on payload mismatch)
  const approved1 = await workbench.approveCodeGovernanceWaiver('waive-arch-slot', {
    repository,
    operationKey: 'wb-approve-1',
    note: 'approved for migration',
  });
  const approved2 = await workbench.approveCodeGovernanceWaiver('waive-arch-slot', {
    repository,
    operationKey: 'wb-approve-1',
    note: 'approved for migration',
  });
  assert.deepEqual(approved2, approved1);
  assert.equal(approved1.waiver.status, 'approved');
  assert.ok(approved1.waiver.approvedBy);
  assert.ok(approved1.waiver.signature);

  await assert.rejects(
    () => workbench.approveCodeGovernanceWaiver('waive-arch-slot', {
      repository,
      operationKey: 'wb-approve-1',
      note: 'different note',
    }),
    err => err.status === 409 && err.code === 'idempotency-payload-mismatch',
  );

  // Now apply manifest and verify -> PASSES!
  const afterApprove = applyCodeGovernanceManifest({ cwd: repoDir, store, repository, draft: draftManifest });
  assert.equal(afterApprove.ok, true);
  assert.equal(afterApprove.written, true);

  const verifyPass = verifyCodeGovernance({ cwd: repoDir, store, repository });
  assert.equal(verifyPass.ok, true, JSON.stringify(verifyPass.violations));
  assert.equal(verifyPass.waived.length, 1);

  // Revoke waiver over 4330 -> subsequent verify MUST fail with unapproved-waiver!
  const revoked = await operator.revokeCodeGovernanceWaiver('waive-arch-slot', {
    repository,
    operationKey: 'op-revoke-1',
    note: 'window closed',
  });
  assert.equal(revoked.waiver.status, 'revoked');

  const verifyAfterRevoke = verifyCodeGovernance({ cwd: repoDir, store, repository });
  assert.equal(verifyAfterRevoke.ok, false);
  assert.ok(verifyAfterRevoke.violations.some(v => v.code === 'unapproved-waiver'));

  // Reject another pending waiver and verify state conflict on re-approve
  const rejected = await operator.rejectCodeGovernanceWaiver('waive-other-2', {
    repository,
    operationKey: 'op-reject-1',
    note: 'not justified',
  });
  assert.equal(rejected.waiver.status, 'rejected');
  await assert.rejects(
    () => operator.approveCodeGovernanceWaiver('waive-other-2', {
      repository,
      operationKey: 'op-approve-after-reject',
    }),
    err => err.status === 409 && err.code === 'waiver-state-conflict',
  );

  // Verify change_stream captured binding and waiver events
  const changes = store.readChanges({ afterSeq: 0, repository });
  const eventTypes = new Set(changes.events.map(e => e.eventType));
  assert.ok(eventTypes.has('code-governance-binding.created'));
  assert.ok(eventTypes.has('code-governance-waiver.created'));
  assert.ok(eventTypes.has('code-governance-waiver.updated'));
  assert.deepEqual(store.foreignKeyCheck(), []);
});

test('AC3: PreToolUse 三端精准拦截直改 docs/code-governance.json（主树/非受管树放行），且 apply-manifest 可覆写含冲突标记的旧清单', async t => {
  const fixture = await smokeFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const { root, main, target, sibling } = fixture;
  const repository = 'acme/pretool-gov';
  const workflowId = 'issue-472-test';
  const home = path.join(root, 'home');
  const statePath = path.join(root, 'registry.sqlite');
  mkdirSync(home, { recursive: true });
  const gitEnv = { ...smokeGitEnv(), HOME: home, XIESHU_PROJECT_STATE: statePath };
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${repository}.git`], { cwd: main, env: gitEnv });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target, env: gitEnv, encoding: 'utf8' }).trim();
  const targetGitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: target, env: gitEnv, encoding: 'utf8' }).trim();

  const store = openProjectStore(statePath);
  try {
    store.put({ state: 'active', profile: { repository, baseBranch: 'main' } });
    store.putCodeGovernanceBinding({
      repository,
      template: 'generic-repo@1',
      traits: [],
      tier: 'standard',
      protectedPaths: ['docs/code-governance.json'],
    }, { operationKey: 'ac3-bind', actorScope: 'test', boundBy: 'test' });
  } finally {
    store.close();
  }

  const claims = await openWriterClaims(main);
  try {
    const claim = {
      repository,
      gitDir: targetGitDir,
      workspaceIdentity: 'wt2:target',
      workflowId,
      sliceId: 'delivery',
      operationId: 'ac3-op',
      scopeDigest: 'a'.repeat(64),
      binding: { role: 'delivery', baseSha, pathPolicy: bindWorktreeScope(repository, workflowId) },
    };
    claims.acquire(claim);
    claims.beginLaunch(claim);
    claims.confirmLaunch(claim, 'ac3-session');
  } finally {
    claims.close();
  }

  const callHook = (agent, cwd, payload) => runPreToolGuardHook({
    agent,
    filename: statePath,
    home,
    env: gitEnv,
    cwd,
    stdinText: JSON.stringify(payload),
  });

  // Managed worktree: file edit tools (Claude, Codex, Antigravity) & Shell redirects MUST be blocked
  const claudeWrite = callHook('claude', target, {
    hook_event_name: 'PreToolUse', cwd: target, tool_name: 'Write',
    tool_input: { file_path: path.join(target, 'docs/code-governance.json'), content: '{}' },
  });
  assert.equal(claudeWrite.action, 'deny');
  assert.equal(claudeWrite.rule, 'code-governance-manifest');
  assert.match(claudeWrite.reason, /xieshu governance/);

  const claudeRedirect = callHook('claude', target, {
    hook_event_name: 'PreToolUse', cwd: target, tool_name: 'Bash',
    tool_input: { command: 'cd docs && echo "{}" > code-governance.json' },
  });
  assert.equal(claudeRedirect.action, 'deny');
  assert.equal(claudeRedirect.rule, 'code-governance-manifest');

  const codexPatch = callHook('codex', target, {
    hook_event_name: 'PreToolUse', cwd: target, tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Update File: docs/code-governance.json\n@@\n-a\n+b\n*** End Patch' },
  });
  assert.equal(codexPatch.action, 'deny');
  assert.equal(codexPatch.rule, 'code-governance-manifest');

  const agyEdit = callHook('antigravity', target, {
    hookEventName: 'PreToolUse', cwd: target,
    toolCall: { name: 'edit_file', args: { Path: path.join(target, 'docs/code-governance.json') } },
  });
  assert.equal(agyEdit.action, 'deny');
  assert.equal(agyEdit.rule, 'code-governance-manifest');

  // Allowed in managed worktree: reading manifest, mkdir docs, and invoking xieshu governance CLI
  const readAllowed = callHook('claude', target, {
    hook_event_name: 'PreToolUse', cwd: target, tool_name: 'Read',
    tool_input: { file_path: path.join(target, 'docs/code-governance.json') },
  });
  assert.equal(readAllowed.action, 'pass');

  const cliAllowed = callHook('claude', target, {
    hook_event_name: 'PreToolUse', cwd: target, tool_name: 'Bash',
    tool_input: { command: 'xieshu governance apply-manifest /tmp/draft.json' },
  });
  assert.equal(cliAllowed.action, 'pass');

  const mkdirDocsAllowed = callHook('claude', target, {
    hook_event_name: 'PreToolUse', cwd: target, tool_name: 'Bash',
    tool_input: { command: 'mkdir -p docs' },
  });
  assert.equal(mkdirDocsAllowed.action, 'pass');

  // Main checkout & unmanaged linked worktree MUST be allowed
  const mainWrite = callHook('claude', main, {
    hook_event_name: 'PreToolUse', cwd: main, tool_name: 'Write',
    tool_input: { file_path: path.join(main, 'docs/code-governance.json'), content: '{}' },
  });
  assert.equal(mainWrite.action, 'pass');

  const unmanagedRedirect = callHook('claude', sibling, {
    hook_event_name: 'PreToolUse', cwd: sibling, tool_name: 'Bash',
    tool_input: { command: 'echo "{}" > docs/code-governance.json' },
  });
  assert.equal(unmanagedRedirect.action, 'pass');

  // Conflicted docs/code-governance.json overwritten cleanly by apply-manifest
  writeFileSync(path.join(target, 'README.md'), '# Fixture\n');
  mkdirSync(path.join(target, 'docs'), { recursive: true });
  writeFileSync(path.join(target, 'docs/code-governance.json'), [
    '<<<<<<< HEAD',
    '{"tier":"standard"}',
    '=======',
    '{"tier":"strict"}',
    '>>>>>>> main',
    '',
  ].join('\n'));
  const cleanDraft = path.join(root, 'clean-draft.json');
  writeFileSync(cleanDraft, JSON.stringify({
    schemaVersion: 1,
    template: 'generic-repo@1',
    traits: [],
    tier: 'standard',
    entrypoints: ['README.md'],
    watchGlobs: [],
    protectedPaths: ['docs/code-governance.json'],
    orchestrators: [],
    gates: [
      { id: 'typecheck', slot: 'typecheck', pillar: 'typecheck', timings: ['local-ci', 'pr-ci'], command: 'true', anchor: 'README.md' },
      { id: 'hygiene', slot: 'hygiene', pillar: 'lint', timings: ['pre-commit', 'local-ci', 'pr-ci'], command: 'true', anchor: 'README.md' },
      { id: 'architecture', slot: 'architecture', pillar: 'architecture', timings: ['local-ci', 'pr-ci'], command: 'true', anchor: 'README.md' },
      { id: 'test', slot: 'test', pillar: 'test', timings: ['local-ci', 'pr-ci', 'merge-queue'], command: 'true', anchor: 'README.md' },
    ],
    extraGates: [],
    ciBindings: [],
    waivers: [],
  }, null, 2));

  const overwriteRes = runNode(xieshuBin, ['governance', 'apply-manifest', cleanDraft], { cwd: target, env: gitEnv });
  assert.equal(overwriteRes.status, 0, overwriteRes.stderr);
  assert.equal(overwriteRes.json().ok, true);
  assert.equal(overwriteRes.json().previousStatus, 'conflicted');
  assert.equal(overwriteRes.json().written, true);

  const verifyRes = runNode(xieshuBin, ['governance', 'verify'], { cwd: target, env: gitEnv });
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  assert.equal(verifyRes.json().ok, true);
});

test('审查回归：显式参数优先于 binding、Agent 禁覆盖受控参数、损坏报告返回结构化违规、run-gates 使用规范仓库大小写', t => {
  const { root, repoDir, env, git, repository } = createIsolatedRepoFixture(t, 'Acme/CaseDemo');
  // 模拟工作树 origin 使用全小写，而控制端绑定保持规范混合大小写
  git('remote', 'set-url', 'origin', 'https://github.com/acme/casedemo.git');

  const bound = runNode(projectBin, [
    'code-governance', 'bind', repository,
    '--template', 'node-js-ts@1',
    '--tier', 'standard',
    '--protected-path', 'docs/code-governance.json',
    '--operation-key', 'rev-bind-1',
  ], { env });
  assert.equal(bound.status, 0, bound.stderr);
  assert.equal(bound.json().binding.repository, 'Acme/CaseDemo');

  // 1. plan-adapt 显式参数优先于 binding（升档与追加特征生效）
  const planStrict = runNode(xieshuBin, [
    'governance', 'plan-adapt', '--tier', 'strict', '--traits', 'publishable',
  ], { cwd: repoDir, env });
  assert.equal(planStrict.status, 0, planStrict.stderr);
  assert.equal(planStrict.json().tier, 'strict');
  assert.deepEqual(planStrict.json().traits, ['publishable']);
  assert.equal(planStrict.json().proposedManifest.tier, 'strict');

  // 1b. init 显式传降档 --tier observe 与降模板 --template generic-repo@1 须被 validateManifestUpdate 拦截
  const initDowngradeTier = runNode(xieshuBin, ['governance', 'init', '--tier', 'observe'], { cwd: repoDir, env });
  assert.equal(initDowngradeTier.status, 1);
  assert.equal(initDowngradeTier.json().ok, false);
  assert.equal(initDowngradeTier.json().written, false);
  assert.ok(initDowngradeTier.json().violations.some(v => v.code === 'binding-mismatch' && v.reason === 'tier-downgrade'));
  assert.equal(existsSync(path.join(repoDir, 'docs/code-governance.json')), false);

  const initDowngradeTpl = runNode(xieshuBin, ['governance', 'init', '--template', 'generic-repo@1'], { cwd: repoDir, env });
  assert.equal(initDowngradeTpl.status, 1);
  assert.equal(initDowngradeTpl.json().ok, false);
  assert.ok(initDowngradeTpl.json().violations.some(v => v.code === 'binding-mismatch' && v.reason === 'template-downgrade'));

  // 2. Agent 侧禁止覆盖 --state / --now / --cwd / --commit-sha / --manifest-path
  for (const args of [
    ['governance', 'verify', '--state', '/tmp/fake.sqlite'],
    ['governance', 'verify', '--now', '2000-01-01T00:00:00Z'],
    ['governance', 'inspect', '--cwd', '/tmp'],
    ['governance', 'run-gates', '--commit-sha', 'a'.repeat(40)],
    ['governance', 'init', '--manifest-path', 'other.json'],
  ]) {
    const blocked = runNode(xieshuBin, args, { cwd: repoDir, env });
    assert.equal(blocked.status, 1, args.join(' '));
    assert.match(blocked.stderr, /Agent 侧禁止覆盖受控参数/, args.join(' '));
  }

  // 3. 正常 init + 提交后，run-gates 写入规范大小写 Acme/CaseDemo，verify --ci 不报 repository-mismatch
  const initOk = runNode(xieshuBin, ['governance', 'init'], { cwd: repoDir, env });
  assert.equal(initOk.status, 0, initOk.stderr);
  git('add', 'docs/code-governance.json');
  git('commit', '--quiet', '-m', 'add manifest');

  const runRes = runNode(xieshuBin, ['governance', 'run-gates', '--mode', 'ci'], { cwd: repoDir, env });
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(runRes.json().report.repository, 'Acme/CaseDemo');

  const verifyCi = runNode(xieshuBin, ['governance', 'verify', '--ci'], { cwd: repoDir, env });
  assert.equal(verifyCi.status, 0, verifyCi.stderr);
  assert.equal(verifyCi.json().ok, true);
  assert.equal(verifyCi.json().summary.ciVerified, true);

  // 4. 损坏/非 JSON 的 gate-report.json 不抛未捕获异常，而是返回结构化 invalid-gate-report
  const brokenReport = path.join(root, 'broken-report.json');
  writeFileSync(brokenReport, '{not valid json');
  const verifyBroken = runNode(xieshuBin, ['governance', 'verify', '--ci', '--report', brokenReport], { cwd: repoDir, env });
  assert.equal(verifyBroken.status, 1);
  const brokenJson = verifyBroken.json();
  assert.equal(brokenJson.ok, false);
  assert.ok(brokenJson.violations.some(v => v.code === 'invalid-gate-report'));

  const inspectBroken = runNode(xieshuBin, ['governance', 'inspect', '--report', brokenReport], { cwd: repoDir, env });
  assert.equal(inspectBroken.status, 0, inspectBroken.stderr);
  assert.ok(inspectBroken.json().localReport.parseError);
  assert.ok(inspectBroken.json().compliance.violations.some(v => v.code === 'invalid-gate-report'));
});

test('本机计划只启动一次编排器，缺少逐项回执和工作树变化均不能沿用旧绿灯', async t => {
  const { planCodeGovernanceGates, runCodeGovernanceGates, projectGatePlans, collectRepoSnapshot } =
    await import('../src/control/code-governance.mjs');
  const { parseCodeGovernanceManifest } = await import('../src/domain/code-governance.mjs');
  const { repoDir: cwd, repository, root } = createIsolatedRepoFixture(t);
  const timings = ['local-ci', 'pr-ci', 'merge-queue'];
  const gates = ['architecture', 'test'].map(id => ({ id, timings, pillar: id, script: id, command: 'exit 99' }));
  const manifest = { schemaVersion: 1, template: 'node-js-ts@1', tier: 'observe', traits: [],
    protectedPaths: ['docs/code-governance.json'], watchGlobs: [], entrypoints: ['docs/gate-plan.json'],
    orchestrators: [{ id: 'main', command: 'node runner.mjs', anchor: 'runner.mjs', timings, gates: gates.map(g => g.id) }],
    gates, extraGates: [], waivers: [],
    ciBindings: [{ workflow: '.github/workflows/ci.yml', job: 'verify', timings: timings.slice(1), gates: ['main'] }] };
  mkdirSync(path.join(cwd, 'docs'));
  writeFileSync(path.join(cwd, 'docs/code-governance.json'), JSON.stringify(manifest));
  writeFileSync(path.join(cwd, 'docs/gate-plan.json'), JSON.stringify({ schemaVersion: 1, orchestrator: 'main',
    scopes: { architecture: 'strict', test: 'all' }, manual: [], advisory: [], needs: { test: ['architecture'] } }));
  const counter = path.join(root, 'calls');
  writeFileSync(path.join(cwd, 'runner.mjs'), `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const e = process.env;
    appendFileSync(e.COUNTER, '1');
    if (e.EMPTY) process.exit(0);
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding:'utf8' }).trim();
    writeFileSync(e.XIESHU_GATE_REPORT, JSON.stringify({ repository: e.XIESHU_REPOSITORY, commitSha: sha,
      mode: 'local', execution: { version: 1, timing:'local-ci', worktreeDigest: e.XIESHU_WORKTREE_DIGEST,
        planDigest: e.DIGEST, runId: e.XIESHU_GATE_RUN_ID, attempt: 1, testedSha: sha },
      gates: [['architecture', 'strict'], ['test', 'all']].slice(0, e.PARTIAL ? 1 : 2)
        .map(([id, scope]) => ({id, scope, status: 'pass', durationMs: 1, violations: [], skipped: false})) }));
  `);
  assert.throws(() => planCodeGovernanceGates({ cwd }), /merge_group/);
  const workflow = path.join(cwd, '.github/workflows/ci.yml');
  writeFileSync(workflow, readFileSync(workflow, 'utf8').replace('[pull_request]', '[pull_request, merge_group]'));
  const plan = planCodeGovernanceGates({ cwd });
  assert.equal(plan.steps.length, 2);
  const { resolveCiGateSources } = await import('../src/control/repo-governance.mjs');
  const store = { codeGovernanceBinding: () => ({ manifestPath: 'docs/code-governance.json' }) };
  const options = { repoDirMap: new Map([[repository, cwd]]) };
  const sources = await resolveCiGateSources(store, repository, plan.commitSha, options);
  assert.equal(sources.planDigest, plan.planDigest);
  assert.equal(sources.main, '.github/workflows/ci.yml');
  await assert.rejects(resolveCiGateSources(store, repository, 'a'.repeat(40), options), /提交已变化/);
  assert.equal(existsSync(counter), false);
  const run = overrides => runCodeGovernanceGates({ cwd, repository,
    env: { ...process.env, COUNTER: counter, DIGEST: plan.planDigest, ...overrides } });
  assert.equal(run().ok, true);
  assert.equal(readFileSync(counter, 'utf8'), '1');
  const view = () => projectGatePlans(cwd, parseCodeGovernanceManifest(manifest), collectRepoSnapshot(cwd), repository)[0];
  assert.equal(view().ok, true);
  assert.throws(() => run({ EMPTY: 'yes' }), /缺少本轮逐项回执/);
  assert.equal(view().ok, false);
  assert.equal(run().ok, true);
  writeFileSync(path.join(cwd, 'README.md'), 'changed');
  assert.equal(view().ok, false);
  assert.throws(() => run({ EMPTY: 'yes' }), /缺少本轮逐项回执/);
  assert.equal(run({ PARTIAL: 'yes' }).ok, false);
  assert.equal(view().steps.at(-1).status, 'missing');
  assert.throws(() => runCodeGovernanceGates({ cwd, repository, mode: 'ci' }), /本机总入口/);
});
