import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  finalizeCiCodeGovernance,
  verifyRepoCodeGovernance,
} from '../scripts/check-code-governance.mjs';
import { checkLockfileIntegrity } from '../scripts/check-lockfile-integrity.mjs';
import { checkStaticJsTs } from '../scripts/check-static-js-ts.mjs';
import { collectRepoSnapshot } from '../src/control/code-governance.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { verifyGovernanceCompliance, parseCodeGovernanceManifest, parseGateReport, summarizeCandidateCodeGovernance } from '../src/domain/code-governance.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const SHA40_RE = /^[a-f0-9]{40}$/;

function currentHeadSha() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

test('本仓 docs/code-governance.json 通过零依赖静态验真与控制端绑定对账（node-js-ts@1 / strict）', (t) => {
  const manifestPath = path.join(repoRoot, 'docs', 'code-governance.json');
  assert.equal(existsSync(manifestPath), true, 'docs/code-governance.json must exist');
  const parsedManifest = parseCodeGovernanceManifest(readFileSync(manifestPath, 'utf8'));
  assert.equal(parsedManifest.template, 'node-js-ts@1');
  assert.equal(parsedManifest.tier, 'strict');
  assert.ok(parsedManifest.orchestrators.some(o => o.id === 'check:gates'));

  // 1. Zero-dependency verifier
  const zeroDep = verifyRepoCodeGovernance({ rootDir: repoRoot, mode: 'local' });
  assert.equal(zeroDep.ok, true, JSON.stringify(zeroDep.violations, null, 2));
  assert.deepEqual(zeroDep.violations, []);

  // 2. Control-plane store verification with isolated SQLite binding
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-self-gov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(statePath);
  try {
    store.put({
      state: 'active',
      profile: {
        repository: 'wug7077-boop/xieshu-v2',
        baseBranch: 'main',
        workflow: 'check.yml',
        job: 'delivery-checks',
        allowedPaths: ['docs/'],
      },
    });
    store.putCodeGovernanceBinding({
      repository: 'wug7077-boop/xieshu-v2',
      template: 'node-js-ts@1',
      traits: [],
      tier: 'strict',
      protectedPaths: ['docs/code-governance.json'],
    }, { operationKey: 'self-gov-test-1', actorScope: 'test', boundBy: 'test' });

    // 本轮回执在全量单测结束时才发布，静态对账只使用登记策略和当前工作树。
    const controlRes = verifyGovernanceCompliance({
      binding: store.codeGovernanceBinding('wug7077-boop/xieshu-v2'),
      repoSnapshot: collectRepoSnapshot(repoRoot),
      manifest: readFileSync(manifestPath, 'utf8'),
      mode: 'local',
    });
    assert.equal(controlRes.ok, true, JSON.stringify(controlRes.violations, null, 2));
    assert.deepEqual(controlRes.violations, []);
  } finally {
    store.close();
  }
});

test('scripts/check-code-governance.mjs 与 scripts/check-gates.mjs 保持零外部 npm 依赖', () => {
  for (const rel of ['scripts/check-code-governance.mjs', 'scripts/check-gates.mjs', 'scripts/check-no-test-only.mjs', 'scripts/check-lockfile-integrity.mjs']) {
    const text = readFileSync(path.join(repoRoot, rel), 'utf8');
    const imports = [...text.matchAll(/^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map(m => m[1]);
    for (const spec of imports) {
      assert.ok(
        spec.startsWith('node:') || spec === '../src/domain/code-governance.mjs',
        `${rel} must remain zero-dependency, found import "${spec}"`,
      );
    }
  }
});

test('checkLockfileIntegrity 在本仓通过，在缺失锁文件、依赖漂移或冲突标记反例上准确失败', (t) => {
  const real = checkLockfileIntegrity({ rootDir: repoRoot });
  assert.equal(real.ok, true, JSON.stringify(real.violations));
  assert.ok(real.checkedWorkspaces >= 15);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-lockfile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'demo',
    dependencies: { foo: '1.0.0' },
  }));
  assert.equal(checkLockfileIntegrity({ rootDir: dir }).ok, false);

  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'demo',
    lockfileVersion: 3,
    packages: { '': { name: 'demo', dependencies: { foo: '2.0.0' } } },
  }));
  const drifted = checkLockfileIntegrity({ rootDir: dir });
  assert.equal(drifted.ok, false);
  assert.match(drifted.violations[0].message, /foo/);

  writeFileSync(path.join(dir, 'package-lock.json'), '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> main\n');
  const conflicted = checkLockfileIntegrity({ rootDir: dir });
  assert.equal(conflicted.ok, false);
  assert.match(conflicted.violations[0].message, /冲突标记/);
});

test('checkStaticJsTs 在本仓通过，在语法错误或失效 workspace exports 目标上准确失败', (t) => {
  const real = checkStaticJsTs({ rootDir: repoRoot });
  assert.equal(real.ok, true, JSON.stringify(real.violations));
  assert.ok(real.checkedFiles >= 200);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-static-js-ts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/broken'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'demo',
    workspaces: ['packages/*'],
  }));
  writeFileSync(path.join(dir, 'packages/broken/package.json'), JSON.stringify({
    name: '@demo/broken',
    exports: { '.': './src/does-not-exist.mjs' },
  }));
  writeFileSync(path.join(dir, 'src/syntax-bad.mjs'), 'export function broken( { return 1; }\n');

  const res = checkStaticJsTs({ rootDir: dir, roots: ['src'] });
  assert.equal(res.ok, false);
  assert.ok(res.violations.some(v => v.file === 'src/syntax-bad.mjs'));
  assert.ok(res.violations.some(v => v.file === 'packages/broken/package.json'));
});

test('AC3: finalizeCiCodeGovernance 在 PR 首轮、重测与 merge_group 均产出匹配 SHA 的合规 gate-report.json，失败时准确拦截', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-ci-gov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const headSha = currentHeadSha();
  assert.match(headSha, SHA40_RE);

  const manifest = parseCodeGovernanceManifest(readFileSync(path.join(repoRoot, 'docs/code-governance.json'), 'utf8'));
  const checkGatesOrch = manifest.orchestrators.find(o => o.id === 'check:gates');
  assert.ok(checkGatesOrch, 'check:gates orchestrator must be registered');
  const allGates = new Map([...manifest.gates, ...manifest.extraGates].map(g => [g.id, g]));

  const staticGates = checkGatesOrch.gates
    .filter(id => id !== 'xieshu.code-governance')
    .map(id => {
      const g = allGates.get(id);
      return {
        id,
        status: 'pass',
        durationMs: 12,
        violations: [],
        skipped: false,
        ...(g?.command && { command: g.command }),
        ...(g?.script && { script: g.script }),
        ...(g?.anchor && { anchor: g.anchor }),
      };
    });

  const revision = (runId, attempt, event = 'pull_request') => ({
    GITHUB_EVENT_NAME: event,
    RECEIPT_JSON: JSON.stringify({repository: 'wug7077-boop/xieshu-v2', runId, attempt, event,
      baseSha: 'b'.repeat(40), headSha, testedSha: headSha,
      mode: attempt === 1 ? 'unit-only' : 'full', suites: attempt === 1 ? [] : ['npm run test:integration']}),
  });
  // 1) pull_request attempt 1 (integration skipped by path selector)
  const out1 = path.join(dir, 'pr1-gate-report.json');
  const ghOut1 = path.join(dir, 'pr1-gh-output');
  const ghSum1 = path.join(dir, 'pr1-summary.md');
  const pr1 = finalizeCiCodeGovernance({
    rootDir: repoRoot,
    outputPath: out1,
    env: {
      GITHUB_REPOSITORY: 'wug7077-boop/xieshu-v2',
      ...revision('9001', 1),
      GITHUB_RUN_ID: '9001',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_OUTPUT: ghOut1,
      GITHUB_STEP_SUMMARY: ghSum1,
      HEAD_SHA: headSha,
      PREPARE_RESULT: 'success',
      UNIT_RESULT: 'success',
      INTEGRATION_RESULT: 'skipped',
      HAS_INTEGRATION: 'false',
      STATIC_GATES_JSON: JSON.stringify(staticGates),
    },
  });
  assert.equal(pr1.ok, true, JSON.stringify(pr1.verification.violations, null, 2));
  assert.equal(pr1.verification.summary.ciVerified, true);
  assert.equal(pr1.artifact, `gate-report-main-9001-1`);
  const parsed1 = parseGateReport(readFileSync(out1, 'utf8'));
  assert.equal(parsed1.commitSha, headSha);
  assert.equal(parsed1.mode, 'ci');
  assert.equal(parsed1.gates.some(g => g.skipped), false);
  assert.equal(parsed1.gates.some(g => g.id === 'test:integration'), false);
  assert.match(readFileSync(ghOut1, 'utf8'), new RegExp(`artifact=gate-report-main-9001-1`));

  // 2) pull_request rerun (attempt 2) & merge_group with full integration
  const out2 = path.join(dir, 'mg-gate-report.json');
  const mg = finalizeCiCodeGovernance({
    rootDir: repoRoot,
    outputPath: out2,
    env: {
      GITHUB_REPOSITORY: 'wug7077-boop/xieshu-v2',
      ...revision('9002', 2),
      GITHUB_RUN_ID: '9002',
      GITHUB_RUN_ATTEMPT: '2',
      HEAD_SHA: headSha,
      PREPARE_RESULT: 'success',
      UNIT_RESULT: 'success',
      INTEGRATION_RESULT: 'success',
      HAS_INTEGRATION: 'true',
      STATIC_GATES_JSON: JSON.stringify(staticGates),
    },
  });
  assert.deepEqual(parsed1.execution.unselected, ['test:integration']);
  const queue = finalizeCiCodeGovernance({ rootDir: repoRoot, outputPath: path.join(dir,'queue.json'),
    env: { ...revision('9004', 2, 'merge_group'), GITHUB_RUN_ID: '9004', GITHUB_RUN_ATTEMPT: '2',
      HEAD_SHA: headSha, PREPARE_RESULT: 'success', UNIT_RESULT: 'success', HAS_INTEGRATION: 'true',
      INTEGRATION_RESULT: 'success', STATIC_GATES_JSON: JSON.stringify(staticGates) } });
  assert.equal(queue.ok, true, JSON.stringify(queue.verification.violations));
  assert.equal(queue.report.execution.timing, 'merge-queue');
  assert.equal(mg.ok, true, JSON.stringify(mg.verification.violations, null, 2));
  assert.equal(mg.verification.summary.ciVerified, true);
  assert.equal(mg.report.gates.some(g => g.id === 'test:integration' && g.status === 'pass'), true);

  const check = (extra = {}) => finalizeCiCodeGovernance({ rootDir: repoRoot, outputPath: path.join(dir,'missing.json'),
    env: { ...revision('9005', 1), GITHUB_RUN_ID: '9005', GITHUB_RUN_ATTEMPT: '1',
      HEAD_SHA: headSha, PREPARE_RESULT: 'success', UNIT_RESULT: 'success', HAS_INTEGRATION: 'false',
      INTEGRATION_RESULT: 'skipped', STATIC_GATES_JSON: JSON.stringify(staticGates), ...extra } });
  assert.throws(() => check({ GITHUB_RUN_ATTEMPT: '2' }), /不一致/);
  assert.throws(() => check({ ...revision('9005', 1, 'merge_group'), GITHUB_EVENT_NAME: 'merge_group' }), /不一致/);
  assert.equal(check({ STATIC_GATES_JSON: JSON.stringify(staticGates.slice(1)) }).ok, false);

  // 3) Negative: unit-tests failure must fail finalizeCiCodeGovernance even if STATIC_GATES_JSON attempts to spoof test=pass
  const outFail = path.join(dir, 'fail-gate-report.json');
  const failed = finalizeCiCodeGovernance({
    rootDir: repoRoot,
    outputPath: outFail,
    env: {
      GITHUB_REPOSITORY: 'wug7077-boop/xieshu-v2',
      ...revision('9003', 1),
      GITHUB_RUN_ID: '9003',
      GITHUB_RUN_ATTEMPT: '1',
      HEAD_SHA: headSha,
      PREPARE_RESULT: 'success',
      UNIT_RESULT: 'failure',
      INTEGRATION_RESULT: 'skipped',
      HAS_INTEGRATION: 'false',
      STATIC_GATES_JSON: JSON.stringify([
        ...staticGates,
        { id: 'test', status: 'pass', durationMs: 1, violations: [], skipped: false },
      ]),
    },
  });
  assert.equal(failed.ok, false);
  assert.ok(failed.verification.violations.some(v => v.code === 'gate-failed' && v.gateId === 'test'));

  // 4) Workflow wiring check: check.yml keeps delivery-verification-* contract and adds gate-report upload
  const workflowText = readFileSync(path.join(repoRoot, '.github/workflows/check.yml'), 'utf8');
  assert.match(workflowText, /delivery-verification\.mjs finalize/);
  assert.match(workflowText, /delivery-verification\.json/);
  assert.match(workflowText, /npm run check:gates/);
  assert.match(workflowText, /check-code-governance\.mjs finalize-ci/);
  assert.match(workflowText, /gate-report\.json/);

  // 5) Zero-dep CLI invocation exits 0
  const cli = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/check-code-governance.mjs'), '--ci', '--report', out2], {
    cwd: repoRoot,
    env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_RUN_ID: '9002',
      GITHUB_RUN_ATTEMPT: '2', BASE_SHA: 'b'.repeat(40), TESTED_SHA: headSha },
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);

  // 6) Merge approval card read-only summary reconciles cleanly with zero conflicts and zero skipped
  const approvalSummary = summarizeCandidateCodeGovernance({
    candidateSha: headSha,
    repository: 'wug7077-boop/xieshu-v2',
    report: mg.report,
    binding: {
      schemaVersion: 1,
      repository: 'wug7077-boop/xieshu-v2',
      template: 'node-js-ts@1',
      traits: [],
      tier: 'strict',
      protectedPaths: ['docs/code-governance.json'],
      manifestPath: 'docs/code-governance.json',
    },
    manifest: readFileSync(path.join(repoRoot, 'docs/code-governance.json'), 'utf8'),
    now: new Date().toISOString(),
  });
  assert.ok(approvalSummary, 'approval summary must be produced for matching candidateSha');
  assert.deepEqual(approvalSummary.conflicts, []);
  assert.equal(approvalSummary.report.failed, 0);
  assert.equal(approvalSummary.report.skipped, 0);
  assert.equal(approvalSummary.report.passed, mg.report.gates.length);
});
