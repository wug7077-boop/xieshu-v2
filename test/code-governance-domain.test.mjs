import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  GATE_STATUSES,
  PILLARS,
  SCHEMA_VERSION,
  TAKEOVER_STATUSES,
  TEMPLATES,
  TIERS,
  TIMINGS,
  VIOLATION_CODES,
  coversProtectedPath,
  getGovernanceTemplate,
  isTemplateDowngrade,
  listGovernanceTemplates,
  matchGlob,
  parseCodeGovernanceManifest,
  parseGateReport,
  parseGovernanceBinding,
  parseGovernanceWaiver,
  resolveGovernanceTemplate,
  summarizeCandidateCodeGovernance,
  summarizeTakeoverHealth,
  validateManifestUpdate,
  verifyGovernanceCompliance,
} from '../src/domain/code-governance.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = '2026-12-15T12:00:00Z';
const FUTURE_EXPIRY = '2027-06-01T00:00:00Z';
const PAST_EXPIRY = '2026-01-01T00:00:00Z';

function buildXieshuV2Fixture() {
  const binding = {
    schemaVersion: 1,
    repository: 'wug7077-boop/xieshu-v2',
    template: 'node-js-ts@1',
    traits: [],
    tier: 'strict',
    protectedPaths: ['docs/code-governance.json', '.github/workflows/'],
    manifestPath: 'docs/code-governance.json',
    revision: 1,
    boundAt: '2026-12-01T00:00:00Z',
    boundBy: 'operator@xieshu',
  };

  const manifest = {
    schemaVersion: 1,
    template: 'node-js-ts@1',
    traits: [],
    tier: 'strict',
    entrypoints: ['package.json', 'bin/delivery.mjs', 'bin/project.mjs'],
    watchGlobs: ['scripts/check-*.mjs'],
    protectedPaths: [
      'docs/code-governance.json',
      '.github/workflows/',
      '.dependency-cruiser.cjs',
      'scripts/check-architecture.mjs',
    ],
    orchestrators: [
      {
        id: 'delivery-verification',
        anchor: 'scripts/delivery-verification.mjs',
        timings: ['local-ci', 'pr-ci'],
        gates: ['architecture', 'test'],
      },
    ],
    gates: [
      {
        id: 'typecheck',
        slots: ['typecheck', 'typecheck.static-js-ts'],
        pillar: 'typecheck',
        timings: ['local-ci', 'pr-ci'],
        script: 'typecheck',
        anchor: 'tsconfig.json',
      },
      {
        id: 'hygiene',
        pillar: 'lint',
        timings: ['pre-commit', 'local-ci', 'pr-ci'],
        script: 'check:hygiene',
        anchor: 'scripts/check-hygiene.mjs',
      },
      {
        id: 'hygiene.no-test-only',
        pillar: 'lint',
        timings: ['pre-commit', 'local-ci', 'pr-ci'],
        script: 'check:no-test-only',
        anchor: 'scripts/check-no-test-only.mjs',
      },
      {
        id: 'hygiene.lockfile-integrity',
        pillar: 'ci',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:lockfile',
        anchor: 'package-lock.json',
      },
      {
        id: 'architecture',
        pillar: 'architecture',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:architecture',
        anchor: 'scripts/check-architecture.mjs',
      },
      {
        id: 'test',
        pillar: 'test',
        timings: ['local-ci', 'pr-ci', 'merge-queue'],
        script: 'test',
        anchor: 'scripts/run-unit-shard.mjs',
      },
    ],
    extraGates: [
      {
        id: 'xieshu.hook-closure',
        pillar: 'architecture',
        timings: ['local-ci', 'pr-ci'],
        anchor: 'scripts/hook-closure.mjs',
        anchors: ['scripts/hook-closure-baseline.json'],
        testFiles: ['test/architecture.test.mjs'],
        description: '五类 Hook 轻量闭包与基线审计',
      },
      {
        id: 'xieshu.arch-docs',
        pillar: 'architecture',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:arch-docs',
        anchor: 'scripts/generate-architecture-html.mjs',
        testFiles: ['test/architecture.test.mjs'],
        description: '组件架构全景 HTML 与控制权不变量检查',
      },
      {
        id: 'xieshu.replay-history',
        pillar: 'test',
        timings: ['local-ci', 'pr-ci', 'merge-queue'],
        script: 'test:replay',
        anchor: 'test/replay-history.test.mjs',
        testFiles: ['test/replay-history.test.mjs'],
        description: 'Workflow 脱敏历史重放回归',
      },
    ],
    ciBindings: [
      {
        workflow: '.github/workflows/delivery-checks.yml',
        job: 'delivery-checks',
        timings: ['pr-ci', 'merge-queue'],
        gates: [
          'typecheck',
          'hygiene',
          'hygiene.no-test-only',
          'hygiene.lockfile-integrity',
          'architecture',
          'test',
          'xieshu.hook-closure',
          'xieshu.arch-docs',
          'xieshu.replay-history',
        ],
        reportPath: 'artifacts/gate-report.json',
      },
    ],
    waivers: [],
  };

  const repoSnapshot = {
    commitSha: SHA_A,
    files: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      '.dependency-cruiser.cjs',
      'docs/code-governance.json',
      'bin/delivery.mjs',
      'bin/project.mjs',
      'scripts/check-architecture.mjs',
      'scripts/check-hygiene.mjs',
      'scripts/check-no-test-only.mjs',
      'scripts/delivery-verification.mjs',
      'scripts/generate-architecture-html.mjs',
      'scripts/hook-closure.mjs',
      'scripts/hook-closure-baseline.json',
      'scripts/run-unit-shard.mjs',
      // 混合目录辅助脚本：未匹配 watchGlobs 且未接入 CI，绝不应误报
      'scripts/benchmark-hook-cold-start.mjs',
      'scripts/baseline-4449faf.mjs',
      'test/architecture.test.mjs',
      'test/replay-history.test.mjs',
      '.github/workflows/delivery-checks.yml',
    ],
    packageScripts: {
      typecheck: 'tsc --noEmit',
      'check:hygiene': 'node scripts/check-hygiene.mjs',
      'check:no-test-only': 'node scripts/check-no-test-only.mjs',
      'check:lockfile': 'npm ci --ignore-scripts --dry-run',
      'check:architecture': 'node scripts/check-architecture.mjs',
      'check:arch-docs': 'node scripts/generate-architecture-html.mjs --check',
      test: 'node --test test/*.test.mjs',
      'test:replay': 'node --test test/replay-history.test.mjs',
      // 非门禁业务脚本，不应触发漏登记误报
      delivery: 'node bin/delivery.mjs',
      workbench: 'node bin/workbench.mjs',
      'docs:arch': 'node scripts/generate-architecture-html.mjs',
      'bench:hooks': 'node scripts/benchmark-hook-cold-start.mjs',
    },
    workflows: {
      '.github/workflows/delivery-checks.yml': {
        jobs: {
          'delivery-checks': {
            steps: [
              { uses: 'actions/checkout@v4' },
              { run: 'npm ci --ignore-scripts' },
              { run: 'npm run typecheck && npm run check:hygiene && npm run check:no-test-only && npm run check:lockfile' },
              { run: 'npm run check:architecture && npm run check:arch-docs' },
              { run: 'npm test && npm run test:replay' },
            ],
          },
        },
      },
    },
  };

  const report = {
    schemaVersion: 1,
    commitSha: SHA_A,
    repository: 'wug7077-boop/xieshu-v2',
    generatedAt: NOW,
    mode: 'ci',
    gates: [
      { id: 'typecheck', status: 'pass', durationMs: 420, violations: [], skipped: false },
      { id: 'hygiene', status: 'pass', durationMs: 80, violations: [], skipped: false },
      { id: 'hygiene.no-test-only', status: 'pass', durationMs: 35, violations: [], skipped: false },
      { id: 'hygiene.lockfile-integrity', status: 'pass', durationMs: 120, violations: [], skipped: false },
      { id: 'architecture', status: 'pass', durationMs: 650, violations: [], skipped: false },
      { id: 'test', status: 'pass', durationMs: 1800, violations: [], skipped: false },
      { id: 'xieshu.hook-closure', status: 'pass', durationMs: 95, violations: [], skipped: false },
      { id: 'xieshu.arch-docs', status: 'pass', durationMs: 110, violations: [], skipped: false },
      { id: 'xieshu.replay-history', status: 'pass', durationMs: 310, violations: [], skipped: false },
    ],
  };

  return { binding, manifest, repoSnapshot, report };
}

function buildDshTunnelViewFixture() {
  const binding = {
    schemaVersion: 1,
    repository: 'wug7077-boop/dsh-tunnel-view',
    template: 'node-js-ts@1',
    traits: ['publishable'],
    tier: 'standard',
    protectedPaths: ['docs/code-governance.json', '.github/workflows/', 'package.json'],
  };

  const manifest = {
    schemaVersion: 1,
    template: 'node-js-ts@1',
    traits: ['publishable'],
    tier: 'standard',
    entrypoints: ['package.json', 'src/index.ts'],
    watchGlobs: ['scripts/check-*.mjs'],
    protectedPaths: ['docs/code-governance.json', '.github/workflows/', 'package.json'],
    orchestrators: [],
    gates: [
      {
        id: 'typecheck',
        pillar: 'typecheck',
        timings: ['local-ci', 'pr-ci'],
        script: 'typecheck',
        anchor: 'tsconfig.json',
      },
      {
        id: 'typecheck.static-js-ts',
        pillar: 'typecheck',
        timings: ['local-ci', 'pr-ci'],
        script: 'typecheck:strict',
        anchor: 'tsconfig.json',
      },
      {
        id: 'hygiene',
        pillar: 'lint',
        timings: ['pre-commit', 'local-ci', 'pr-ci'],
        script: 'lint',
        anchor: 'eslint.config.mjs',
      },
      {
        id: 'hygiene.no-test-only',
        pillar: 'lint',
        timings: ['pre-commit', 'local-ci', 'pr-ci'],
        script: 'check:no-test-only',
        anchor: 'scripts/check-no-test-only.mjs',
      },
      {
        id: 'hygiene.lockfile-integrity',
        pillar: 'ci',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:lockfile',
        anchor: 'package-lock.json',
      },
      {
        id: 'architecture',
        pillar: 'architecture',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:arch',
        anchor: 'scripts/check-arch.mjs',
      },
      {
        id: 'test',
        pillar: 'test',
        timings: ['local-ci', 'pr-ci', 'merge-queue'],
        script: 'test',
        anchor: 'test/tunnel.test.mjs',
      },
      {
        id: 'publishable.exports',
        pillar: 'typed-api',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:exports',
        anchor: 'scripts/check-exports.mjs',
      },
      {
        id: 'publishable.files',
        pillar: 'lint',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:files',
        anchor: 'scripts/check-files.mjs',
      },
      {
        id: 'publishable.npm-pack',
        pillar: 'ci',
        timings: ['local-ci', 'pr-ci', 'merge-queue'],
        script: 'check:pack',
        anchor: 'package.json',
      },
    ],
    extraGates: [
      {
        id: 'tunnel-view.dsh-manifest',
        pillar: 'typed-api',
        timings: ['local-ci', 'pr-ci'],
        script: 'check:plugin-manifest',
        anchor: 'scripts/check-plugin-manifest.mjs',
        testFiles: ['test/plugin-manifest.test.mjs'],
        description: 'DSH 插件声明与通道协议特化检查',
      },
    ],
    ciBindings: [
      {
        workflow: '.github/workflows/ci.yml',
        job: 'verify',
        timings: ['pr-ci'],
        gates: [
          'typecheck',
          'typecheck.static-js-ts',
          'hygiene',
          'hygiene.no-test-only',
          'hygiene.lockfile-integrity',
          'architecture',
          'test',
          'publishable.exports',
          'publishable.files',
          'publishable.npm-pack',
          'tunnel-view.dsh-manifest',
        ],
      },
    ],
    waivers: [],
  };

  const repoSnapshot = {
    commitSha: SHA_B,
    files: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'eslint.config.mjs',
      'docs/code-governance.json',
      'src/index.ts',
      'scripts/check-no-test-only.mjs',
      'scripts/check-arch.mjs',
      'scripts/check-exports.mjs',
      'scripts/check-files.mjs',
      'scripts/check-plugin-manifest.mjs',
      // 混合目录本地调试辅助脚本：未入 watchGlobs 也未接入 CI
      'scripts/dev-tunnel-mock.mjs',
      'test/tunnel.test.mjs',
      'test/plugin-manifest.test.mjs',
      '.github/workflows/ci.yml',
    ],
    packageScripts: {
      typecheck: 'tsc --noEmit',
      'typecheck:strict': 'tsc --noEmit --strict',
      lint: 'eslint .',
      'check:no-test-only': 'node scripts/check-no-test-only.mjs',
      'check:lockfile': 'npm ci --dry-run',
      'check:arch': 'node scripts/check-arch.mjs',
      'check:exports': 'node scripts/check-exports.mjs',
      'check:files': 'node scripts/check-files.mjs',
      'check:pack': 'npm pack --dry-run',
      'check:plugin-manifest': 'node scripts/check-plugin-manifest.mjs',
      test: 'node --test test/*.test.mjs',
      dev: 'node scripts/dev-tunnel-mock.mjs',
    },
    workflows: {
      '.github/workflows/ci.yml': {
        jobs: {
          verify: {
            steps: [
              { run: 'npm ci --ignore-scripts' },
              { run: 'npm run typecheck && npm run typecheck:strict && npm run lint' },
              { run: 'npm run check:no-test-only && npm run check:lockfile && npm run check:arch' },
              { run: 'npm run check:exports && npm run check:files && npm run check:pack && npm run check:plugin-manifest' },
              { run: 'npm test' },
            ],
          },
        },
      },
    },
  };

  const report = {
    schemaVersion: 1,
    commitSha: SHA_B,
    repository: 'wug7077-boop/dsh-tunnel-view',
    generatedAt: NOW,
    mode: 'ci',
    gates: manifest.ciBindings[0].gates.map((id) => ({
      id,
      status: 'pass',
      durationMs: 50,
      violations: [],
      skipped: false,
    })),
  };

  return { binding, manifest, repoSnapshot, report };
}

describe('enums, C0 boundary, and universal template registry (AC1 / AC4)', () => {
  test('exports frozen domain enumerations with expected members', () => {
    assert.equal(SCHEMA_VERSION, 1);
    assert.deepEqual(PILLARS, ['typed-api', 'typecheck', 'lint', 'architecture', 'hook', 'test', 'ci']);
    assert.deepEqual(TIMINGS, ['authoring', 'pretool', 'pre-commit', 'submit', 'local-ci', 'pr-ci', 'merge-queue']);
    assert.deepEqual(TIERS, ['observe', 'standard', 'strict']);
    assert.deepEqual(TAKEOVER_STATUSES, [
      'healthy',
      'pending-verification',
      'observing',
      'needs-attention',
      'drifted',
      'unknown',
    ]);
    assert.deepEqual(GATE_STATUSES, ['pass', 'fail', 'warn', 'skipped', 'error']);
    assert.ok(Object.isFrozen(PILLARS));
    assert.ok(Object.isFrozen(TIMINGS));
    assert.ok(Object.isFrozen(TIERS));
    assert.ok(Object.isFrozen(TAKEOVER_STATUSES));
    assert.ok(Object.isFrozen(TEMPLATES));
  });

  test('code-governance.mjs has zero I/O or cross-layer static imports (C0 boundary)', () => {
    const source = readFileSync(new URL('../src/domain/code-governance.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bimport\s+.*from\s+['"](?:node:)?(?:fs|child_process|http|https|net|sqlite|process|os)/);
    assert.doesNotMatch(source, /\bfrom\s+['"].*(?:src\/(?:control|agents|github|engine)|packages\/)/);
  });

  test('generic-repo@1 and node-js-ts@1 (with publishable trait) inherit slots cleanly without single-repo hardcoding', () => {
    assert.deepEqual(listGovernanceTemplates(), ['generic-repo@1', 'node-js-ts@1']);
    assert.ok(getGovernanceTemplate('generic-repo@1'));
    assert.ok(getGovernanceTemplate('node-js-ts@1'));
    assert.equal(getGovernanceTemplate('unknown@1'), undefined);

    const generic = resolveGovernanceTemplate('generic-repo@1');
    assert.deepEqual(generic.lineage, ['generic-repo@1']);
    assert.deepEqual(generic.requiredSlotIds, ['architecture', 'hygiene', 'test', 'typecheck']);
    assert.throws(() => resolveGovernanceTemplate('generic-repo@1', ['publishable']), /Unsupported trait/);

    const nodeBase = resolveGovernanceTemplate('node-js-ts@1');
    assert.deepEqual(nodeBase.lineage, ['generic-repo@1', 'node-js-ts@1']);
    assert.deepEqual(nodeBase.requiredSlotIds, [
      'architecture',
      'hygiene',
      'hygiene.lockfile-integrity',
      'hygiene.no-test-only',
      'test',
      'typecheck',
      'typecheck.static-js-ts',
    ]);

    const nodePublishable = resolveGovernanceTemplate('node-js-ts@1', ['publishable']);
    assert.deepEqual(nodePublishable.traits, ['publishable']);
    assert.deepEqual(nodePublishable.requiredSlotIds, [
      'architecture',
      'hygiene',
      'hygiene.lockfile-integrity',
      'hygiene.no-test-only',
      'publishable.exports',
      'publishable.files',
      'publishable.npm-pack',
      'test',
      'typecheck',
      'typecheck.static-js-ts',
    ]);

    assert.equal(isTemplateDowngrade('node-js-ts@1', 'generic-repo@1'), true);
    assert.equal(isTemplateDowngrade('generic-repo@1', 'node-js-ts@1'), false);

    // 禁止在通用模板中硬编码单仓特化结构
    const serialized = JSON.stringify(TEMPLATES).toLowerCase();
    for (const forbidden of ['xieshu', 'dsh-tunnel-view', 'temporal', 'cordis', 'orca', 'hook-closure']) {
      assert.equal(serialized.includes(forbidden), false, `template must not hardcode "${forbidden}"`);
    }
  });

  test('xieshu-v2 and dsh-tunnel-view fixtures share node-js-ts@1 with repo-specific checks in extraGates (AC1)', () => {
    const xieshu = buildXieshuV2Fixture();
    const xieshuLocal = verifyGovernanceCompliance({ ...xieshu, mode: 'local', now: NOW });
    assert.equal(xieshuLocal.ok, true, JSON.stringify(xieshuLocal.violations));
    assert.deepEqual(xieshuLocal.summary.customGates, [
      'xieshu.arch-docs',
      'xieshu.hook-closure',
      'xieshu.replay-history',
    ]);
    assert.equal(xieshuLocal.summary.ciVerified, false);

    const xieshuCi = verifyGovernanceCompliance({ ...xieshu, mode: 'ci', now: NOW });
    assert.equal(xieshuCi.ok, true, JSON.stringify(xieshuCi.violations));
    assert.equal(xieshuCi.summary.ciVerified, true);

    const tunnel = buildDshTunnelViewFixture();
    const tunnelLocal = verifyGovernanceCompliance({ ...tunnel, mode: 'local', now: NOW });
    assert.equal(tunnelLocal.ok, true, JSON.stringify(tunnelLocal.violations));
    assert.deepEqual(tunnelLocal.traits, ['publishable']);
    assert.deepEqual(tunnelLocal.summary.customGates, ['tunnel-view.dsh-manifest']);

    const tunnelCi = verifyGovernanceCompliance({ ...tunnel, mode: '--ci', now: NOW });
    assert.equal(tunnelCi.ok, true, JSON.stringify(tunnelCi.violations));
    assert.equal(tunnelCi.summary.ciVerified, true);
  });

  test('generic-repo@1 supports non-JS repositories cleanly', () => {
    const binding = {
      repository: 'org/rust-service',
      template: 'generic-repo@1',
      tier: 'standard',
    };
    const manifest = {
      schemaVersion: 1,
      template: 'generic-repo@1',
      tier: 'standard',
      entrypoints: ['Cargo.toml'],
      watchGlobs: ['scripts/check-*.sh'],
      protectedPaths: ['docs/code-governance.json', '.github/workflows/'],
      orchestrators: [],
      gates: [
        { id: 'typecheck', pillar: 'typecheck', timings: ['local-ci', 'pr-ci'], anchor: 'Cargo.toml', command: 'cargo check' },
        { id: 'hygiene', pillar: 'lint', timings: ['pre-commit', 'pr-ci'], anchor: 'scripts/check-clippy.sh' },
        { id: 'architecture', pillar: 'architecture', timings: ['pr-ci'], anchor: 'scripts/check-deps.sh' },
        { id: 'test', pillar: 'test', timings: ['pr-ci'], anchor: 'Cargo.toml', command: 'cargo test' },
      ],
      ciBindings: [
        {
          workflow: '.github/workflows/rust.yml',
          job: 'check',
          gates: ['typecheck', 'hygiene', 'architecture', 'test'],
        },
      ],
    };
    const repoSnapshot = {
      commitSha: SHA_A,
      files: [
        'Cargo.toml',
        'docs/code-governance.json',
        'scripts/check-clippy.sh',
        'scripts/check-deps.sh',
        'scripts/local-dev-helper.sh',
        '.github/workflows/rust.yml',
      ],
      workflows: {
        '.github/workflows/rust.yml': {
          jobs: {
            check: {
              steps: [
                { run: 'bash scripts/check-clippy.sh && bash scripts/check-deps.sh && cargo test' },
              ],
            },
          },
        },
      },
    };
    const res = verifyGovernanceCompliance({ binding, manifest, repoSnapshot, mode: 'local' });
    assert.equal(res.ok, true, JSON.stringify(res.violations));
  });
});

describe('schema parsers and pure path/glob helpers', () => {
  test('parseGovernanceBinding, parseGovernanceWaiver, parseCodeGovernanceManifest, and parseGateReport reject malformed input', () => {
    assert.throws(() => parseGovernanceBinding({ repository: 'bad-repo', template: 'generic-repo@1', tier: 'strict' }));
    assert.throws(() => parseGovernanceBinding({ repository: 'a/b', template: 'unknown@1', tier: 'strict' }));
    assert.throws(() => parseGovernanceBinding({ repository: 'a/b', template: 'generic-repo@1', tier: 'ultra' }));

    assert.throws(() => parseGovernanceWaiver({ id: 'w1', gateId: 'test', reason: 'tmp', expiresAt: 'not-a-date' }));
    assert.throws(
      () => parseGovernanceWaiver({ id: 'w1', gateId: 'test', reason: 'tmp', expiresAt: FUTURE_EXPIRY }, { requireApproval: true }),
      /approvedBy/,
    );

    const parsedWaiver = parseGovernanceWaiver({
      id: 'w-01',
      repository: 'a/b',
      gateId: 'architecture',
      reason: 'bootstrap',
      expiresAt: FUTURE_EXPIRY,
      approvedBy: 'maintainer',
    }, { requireApproval: true });
    assert.equal(parsedWaiver.id, 'w-01');
    assert.equal(parsedWaiver.approvedBy, 'maintainer');

    assert.throws(() => parseCodeGovernanceManifest('<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> main'), /conflict markers/);
    assert.throws(() => parseCodeGovernanceManifest({ schemaVersion: 2, template: 'generic-repo@1', tier: 'strict' }));

    assert.throws(() => parseGateReport({ schemaVersion: 1, commitSha: 'abc123', gates: [] }), /40-char/);
    assert.throws(() => parseGateReport({
      schemaVersion: 1,
      commitSha: SHA_A,
      gates: [{ id: 'test', status: 'pass', durationMs: 10, violations: [], skipped: true }],
    }), /must agree/);
    assert.throws(() => parseGateReport({
      schemaVersion: 1,
      commitSha: SHA_A,
      gates: [{ id: 'test', status: 'pass', durationMs: -1, violations: [], skipped: false }],
    }), /durationMs/);
  });

  test('matchGlob and coversProtectedPath handle globs and directory prefixes accurately', () => {
    assert.equal(matchGlob('scripts/check-*.mjs', 'scripts/check-architecture.mjs'), true);
    assert.equal(matchGlob('scripts/check-*.mjs', 'scripts/benchmark-hook-cold-start.mjs'), false);
    assert.equal(matchGlob('scripts/check-*.mjs', 'scripts/sub/check-foo.mjs'), false);
    assert.equal(matchGlob('scripts/**/check-*.mjs', 'scripts/sub/deep/check-foo.mjs'), true);
    assert.equal(matchGlob('.github/workflows/*.{yml,yaml}', '.github/workflows/ci.yaml'), true);

    assert.equal(coversProtectedPath(['scripts/'], 'scripts/check-architecture.mjs'), true);
    assert.equal(coversProtectedPath(['scripts/'], 'scripts/sub/'), true);
    assert.equal(coversProtectedPath(['scripts/check-architecture.mjs'], 'scripts/'), false);
    assert.equal(coversProtectedPath(['docs/code-governance.json'], 'docs/code-governance.json'), true);
  });
});

describe('validateManifestUpdate write guard (AC2)', () => {
  test('allows updating objective structural fields, expanding protectedPaths, and atomically replacing a required slot implementation', () => {
    const { binding, manifest } = buildXieshuV2Fixture();
    const next = structuredClone(manifest);
    next.entrypoints.push('bin/experiment.mjs');
    next.watchGlobs.push('scripts/verify-*.mjs');
    next.protectedPaths.push('scripts/hook-closure-baseline.json');
    // 原子替换必选槽位实现：把原 typecheck 替换为新的 tsgo 实现（按最终态判定仍满足 typecheck 与 typecheck.static-js-ts）
    next.gates = next.gates.filter((g) => g.id !== 'typecheck');
    next.gates.push({
      id: 'typecheck.tsgo',
      slots: ['typecheck', 'typecheck.static-js-ts'],
      pillar: 'typecheck',
      timings: ['local-ci', 'pr-ci'],
      script: 'typecheck:tsgo',
      anchor: 'tsconfig.json',
    });

    const result = validateManifestUpdate({ previous: manifest, next, binding, approvedWaivers: [], now: NOW });
    assert.equal(result.ok, true, JSON.stringify(result.violations));
    assert.equal(result.previousStatus, 'valid');
  });

  test('allows overwriting a corrupted or git-conflicted previous manifest with a valid next manifest', () => {
    const { binding, manifest } = buildXieshuV2Fixture();

    const conflictedPrev = '<<<<<<< HEAD\n{"schemaVersion":1}\n=======\n{"schemaVersion":1}\n>>>>>>> origin/main';
    const resConflict = validateManifestUpdate({ previous: conflictedPrev, next: manifest, binding, now: NOW });
    assert.equal(resConflict.ok, true, JSON.stringify(resConflict.violations));
    assert.equal(resConflict.previousStatus, 'conflicted');

    const corruptedPrev = '{ invalid json !!!';
    const resCorrupt = validateManifestUpdate({ previous: corruptedPrev, next: manifest, binding, now: NOW });
    assert.equal(resCorrupt.ok, true, JSON.stringify(resCorrupt.violations));
    assert.equal(resCorrupt.previousStatus, 'corrupted');
  });

  test('rejects template downgrade, closing a bound trait, and tier downgrade with binding-mismatch', () => {
    const { binding, manifest } = buildDshTunnelViewFixture();

    // 1. 降级模板：node-js-ts@1 -> generic-repo@1
    const downgradedTemplate = structuredClone(manifest);
    downgradedTemplate.template = 'generic-repo@1';
    downgradedTemplate.traits = [];
    downgradedTemplate.gates = downgradedTemplate.gates.filter((g) =>
      ['typecheck', 'hygiene', 'architecture', 'test'].includes(g.id));
    const r1 = validateManifestUpdate({ previous: manifest, next: downgradedTemplate, binding, now: NOW });
    assert.equal(r1.ok, false);
    assert.ok(r1.violations.some((v) => v.code === VIOLATION_CODES.BINDING_MISMATCH && v.field === 'template'));

    // 2. 关闭特征：traits: ['publishable'] -> []
    const closedTrait = structuredClone(manifest);
    closedTrait.traits = [];
    closedTrait.gates = closedTrait.gates.filter((g) => !g.id.startsWith('publishable.'));
    const r2 = validateManifestUpdate({ previous: manifest, next: closedTrait, binding, now: NOW });
    assert.equal(r2.ok, false);
    assert.ok(r2.violations.some((v) => v.code === VIOLATION_CODES.BINDING_MISMATCH && v.field === 'traits'));

    // 3. 降档位：standard -> observe
    const downgradedTier = structuredClone(manifest);
    downgradedTier.tier = 'observe';
    const r3 = validateManifestUpdate({ previous: manifest, next: downgradedTier, binding, now: NOW });
    assert.equal(r3.ok, false);
    assert.ok(r3.violations.some((v) => v.code === VIOLATION_CODES.BINDING_MISMATCH && v.field === 'tier'));
  });

  test('rejects unapproved, tampered, or expired waivers (unapproved-waiver) and accepts dual-signed waivers', () => {
    const { binding, manifest } = buildXieshuV2Fixture();

    // 未批豁免
    const nextUnapproved = structuredClone(manifest);
    nextUnapproved.gates = nextUnapproved.gates.filter((g) => g.id !== 'hygiene.lockfile-integrity');
    nextUnapproved.waivers = [
      {
        id: 'w-lockfile',
        gateId: 'hygiene.lockfile-integrity',
        reason: 'temporary migration',
        expiresAt: FUTURE_EXPIRY,
      },
    ];
    const rUnapproved = validateManifestUpdate({
      previous: manifest,
      next: nextUnapproved,
      binding,
      approvedWaivers: [],
      now: NOW,
    });
    assert.equal(rUnapproved.ok, false);
    assert.ok(rUnapproved.violations.some((v) => v.code === VIOLATION_CODES.UNAPPROVED_WAIVER && v.waiverId === 'w-lockfile'));

    // 双签匹配且未过期 -> 放行并豁免对应必选槽位
    const approvedWaiver = {
      id: 'w-lockfile',
      repository: binding.repository,
      gateId: 'hygiene.lockfile-integrity',
      reason: 'temporary migration',
      expiresAt: FUTURE_EXPIRY,
      approvedBy: 'maintainer@xieshu',
    };
    const rApproved = validateManifestUpdate({
      previous: manifest,
      next: nextUnapproved,
      binding,
      approvedWaivers: [approvedWaiver],
      now: NOW,
    });
    assert.equal(rApproved.ok, true, JSON.stringify(rApproved.violations));
    assert.equal(rApproved.waived.length, 1);

    // 篡改有效期（试图延长 expiresAt）-> unapproved-waiver
    const nextTampered = structuredClone(nextUnapproved);
    nextTampered.waivers[0].expiresAt = '2099-01-01T00:00:00Z';
    const rTampered = validateManifestUpdate({
      previous: manifest,
      next: nextTampered,
      binding,
      approvedWaivers: [approvedWaiver],
      now: NOW,
    });
    assert.equal(rTampered.ok, false);
    assert.ok(rTampered.violations.some((v) => v.code === VIOLATION_CODES.UNAPPROVED_WAIVER && v.reason === 'terms-mismatch'));

    // 已过期豁免 -> unapproved-waiver (expired)
    const expiredWaiver = { ...approvedWaiver, expiresAt: PAST_EXPIRY };
    const nextExpired = structuredClone(nextUnapproved);
    nextExpired.waivers[0].expiresAt = PAST_EXPIRY;
    const rExpired = validateManifestUpdate({
      previous: manifest,
      next: nextExpired,
      binding,
      approvedWaivers: [expiredWaiver],
      now: NOW,
    });
    assert.equal(rExpired.ok, false);
    assert.ok(rExpired.violations.some((v) => v.code === VIOLATION_CODES.UNAPPROVED_WAIVER && v.reason === 'expired'));

    // 省略 now 时含过期/未过期豁免必须 fail-closed，绝不加入 activeWaivers 绕过槽位或门禁校验
    const rOmittedNowExpired = validateManifestUpdate({
      previous: manifest,
      next: nextExpired,
      binding,
      approvedWaivers: [expiredWaiver],
    });
    assert.equal(rOmittedNowExpired.ok, false);
    assert.ok(rOmittedNowExpired.violations.some((v) =>
      v.code === VIOLATION_CODES.UNAPPROVED_WAIVER && v.reason === 'missing-evaluation-time'));
    assert.ok(rOmittedNowExpired.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_REQUIRED_SLOT && v.slot === 'hygiene.lockfile-integrity'));
    assert.equal(rOmittedNowExpired.waived.length, 0);

    const rOmittedNowFuture = validateManifestUpdate({
      previous: manifest,
      next: nextUnapproved,
      binding,
      approvedWaivers: [approvedWaiver],
    });
    assert.equal(rOmittedNowFuture.ok, false);
    assert.ok(rOmittedNowFuture.violations.some((v) =>
      v.code === VIOLATION_CODES.UNAPPROVED_WAIVER && v.reason === 'missing-evaluation-time'));
    assert.equal(rOmittedNowFuture.waived.length, 0);
  });

  test('rejects narrowing protectedPaths relative to previous manifest or binding (protected-path-narrowed)', () => {
    const { binding, manifest } = buildXieshuV2Fixture();

    // 删除受保护文件
    const narrowedFile = structuredClone(manifest);
    narrowedFile.protectedPaths = narrowedFile.protectedPaths.filter((p) => p !== '.dependency-cruiser.cjs');
    const r1 = validateManifestUpdate({ previous: manifest, next: narrowedFile, binding, now: NOW });
    assert.equal(r1.ok, false);
    assert.ok(r1.violations.some((v) => v.code === VIOLATION_CODES.PROTECTED_PATH_NARROWED && v.path === '.dependency-cruiser.cjs'));

    // 把目录前缀 .github/workflows/ 缩窄为单个文件 .github/workflows/delivery-checks.yml
    const narrowedDir = structuredClone(manifest);
    narrowedDir.protectedPaths = narrowedDir.protectedPaths.map((p) =>
      p === '.github/workflows/' ? '.github/workflows/delivery-checks.yml' : p);
    const r2 = validateManifestUpdate({ previous: manifest, next: narrowedDir, binding, now: NOW });
    assert.equal(r2.ok, false);
    assert.ok(r2.violations.some((v) => v.code === VIOLATION_CODES.PROTECTED_PATH_NARROWED && v.path === '.github/workflows/'));

    // 扩大目录覆盖（用 scripts/ 覆盖原有的 scripts/check-architecture.mjs）-> 放行
    const broadened = structuredClone(manifest);
    broadened.protectedPaths = broadened.protectedPaths.map((p) =>
      p === 'scripts/check-architecture.mjs' ? 'scripts/' : p);
    const r3 = validateManifestUpdate({ previous: manifest, next: broadened, binding, now: NOW });
    assert.equal(r3.ok, true, JSON.stringify(r3.violations));

    // 删除必选槽位且无替代或豁免 -> missing-required-slot
    const droppedSlot = structuredClone(manifest);
    droppedSlot.gates = droppedSlot.gates.filter((g) => g.id !== 'architecture');
    const r4 = validateManifestUpdate({ previous: manifest, next: droppedSlot, binding, now: NOW });
    assert.equal(r4.ok, false);
    assert.ok(r4.violations.some((v) => v.code === VIOLATION_CODES.MISSING_REQUIRED_SLOT && v.slot === 'architecture'));
  });
});

describe('verifyGovernanceCompliance full checks & double-insurance sentinel (AC2)', () => {
  test('rejects missing anchors across files, scripts, workflows, workflow jobs, and orchestrator workflow jobs (missing-anchor)', () => {
    const { binding, manifest, repoSnapshot } = buildXieshuV2Fixture();
    repoSnapshot.files = repoSnapshot.files.filter((f) => f !== 'scripts/check-hygiene.mjs');
    delete repoSnapshot.packageScripts['check:architecture'];
    repoSnapshot.workflows['.github/workflows/delivery-checks.yml'] = { jobs: { 'other-job': { steps: [] } } };
    manifest.orchestrators.push({
      id: 'ci-orchestrator',
      workflow: '.github/workflows/delivery-checks.yml',
      job: 'renamed-orchestrator-job',
      timings: ['pr-ci'],
      gates: ['architecture'],
    });

    const res = verifyGovernanceCompliance({ binding, manifest, repoSnapshot, mode: 'local', now: NOW });
    assert.equal(res.ok, false);
    const missing = res.violations.filter((v) => v.code === VIOLATION_CODES.MISSING_ANCHOR);
    assert.ok(missing.some((v) => v.path === 'scripts/check-hygiene.mjs'));
    assert.ok(missing.some((v) => v.script === 'check:architecture'));
    assert.ok(missing.some((v) => v.kind === 'ci-workflow-job' && v.job === 'delivery-checks'));
    assert.ok(missing.some((v) =>
      v.kind === 'orchestrator-workflow-job'
      && v.orchestratorId === 'ci-orchestrator'
      && v.job === 'renamed-orchestrator-job'));
  });

  test('enforces non-empty and existing testFiles on custom gates in standard/strict tiers, but not observe (missing-gate-tests)', () => {
    const { binding, manifest, repoSnapshot } = buildXieshuV2Fixture();

    // 1. strict 档自定义门禁未声明 testFiles
    const noTests = structuredClone(manifest);
    noTests.extraGates[0].testFiles = [];
    const r1 = verifyGovernanceCompliance({ binding, manifest: noTests, repoSnapshot, mode: 'local', now: NOW });
    assert.equal(r1.ok, false);
    assert.ok(r1.violations.some((v) => v.code === VIOLATION_CODES.MISSING_GATE_TESTS && v.gateId === 'xieshu.hook-closure'));

    // 2. standard 档自定义门禁 testFiles 指向不存在文件
    const tunnel = buildDshTunnelViewFixture();
    tunnel.repoSnapshot.files = tunnel.repoSnapshot.files.filter((f) => f !== 'test/plugin-manifest.test.mjs');
    const r2 = verifyGovernanceCompliance({ ...tunnel, mode: 'local', now: NOW });
    assert.equal(r2.ok, false);
    assert.ok(r2.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_GATE_TESTS
      && v.gateId === 'tunnel-view.dsh-manifest'
      && v.path === 'test/plugin-manifest.test.mjs'));

    // 3. observe 档允许自定义门禁暂不声明 testFiles
    const observeBinding = { ...binding, tier: 'observe' };
    const observeManifest = structuredClone(noTests);
    observeManifest.tier = 'observe';
    const r3 = verifyGovernanceCompliance({
      binding: observeBinding,
      manifest: observeManifest,
      repoSnapshot,
      mode: 'local',
      now: NOW,
    });
    assert.equal(r3.ok, true, JSON.stringify(r3.violations));
  });

  test('double-insurance sentinel detects unregistered gates from workflows, package.json#scripts, gate-report.json, and watchGlobs without false positives on mixed-dir helpers', () => {
    // Base fixture already includes mixed-dir helpers scripts/benchmark-hook-cold-start.mjs and scripts/baseline-4449faf.mjs
    const base = buildXieshuV2Fixture();
    const clean = verifyGovernanceCompliance({ ...base, mode: 'ci', now: NOW });
    assert.equal(clean.ok, true, JSON.stringify(clean.violations));

    // 1. watchGlobs 命中未登记文件
    const f1 = buildXieshuV2Fixture();
    f1.repoSnapshot.files.push('scripts/check-secret-policy.mjs');
    const r1 = verifyGovernanceCompliance({ ...f1, mode: 'local', now: NOW });
    assert.equal(r1.ok, false);
    assert.ok(r1.violations.some((v) =>
      v.code === VIOLATION_CODES.UNREGISTERED_GATE
      && v.source === 'watch-globs'
      && v.path === 'scripts/check-secret-policy.mjs'));

    // 2. 混合目录脚本虽未命中 watchGlobs，但被接入 .github/workflows/*.yml -> 固定入口反推拦截
    const f2 = buildXieshuV2Fixture();
    f2.repoSnapshot.workflows['.github/workflows/delivery-checks.yml'].jobs['delivery-checks'].steps.push({
      run: 'node scripts/benchmark-hook-cold-start.mjs',
    });
    const r2 = verifyGovernanceCompliance({ ...f2, mode: 'local', now: NOW });
    assert.equal(r2.ok, false);
    assert.ok(r2.violations.some((v) =>
      v.code === VIOLATION_CODES.UNREGISTERED_GATE
      && v.source === 'workflow'
      && v.path === 'scripts/benchmark-hook-cold-start.mjs'));

    // 3. 新增未登记 CI workflow job 执行检查命令 -> 固定入口反推拦截
    const f3 = buildXieshuV2Fixture();
    f3.repoSnapshot.files.push('.github/workflows/extra-security.yml');
    f3.repoSnapshot.workflows['.github/workflows/extra-security.yml'] = {
      jobs: {
        audit: { steps: [{ run: 'npx eslint .' }] },
      },
    };
    const r3 = verifyGovernanceCompliance({ ...f3, mode: 'local', now: NOW });
    assert.equal(r3.ok, false);
    assert.ok(r3.violations.some((v) =>
      v.code === VIOLATION_CODES.UNREGISTERED_GATE
      && v.source === 'workflow'
      && v.workflow === '.github/workflows/extra-security.yml'
      && v.job === 'audit'));

    // 4. package.json#scripts 新增未登记检查类脚本 -> 固定入口反推拦截
    const f4 = buildXieshuV2Fixture();
    f4.repoSnapshot.packageScripts['check:secrets'] = 'node scripts/baseline-4449faf.mjs';
    const r4 = verifyGovernanceCompliance({ ...f4, mode: 'local', now: NOW });
    assert.equal(r4.ok, false);
    assert.ok(r4.violations.some((v) =>
      v.code === VIOLATION_CODES.UNREGISTERED_GATE
      && v.source === 'package-scripts'
      && v.script === 'check:secrets'));

    // 5. gate-report.json 出现未登记门禁 id -> 固定入口反推拦截
    const f5 = buildXieshuV2Fixture();
    f5.report.gates.push({ id: 'shadow-lint', status: 'pass', durationMs: 12, violations: [], skipped: false });
    const r5 = verifyGovernanceCompliance({ ...f5, mode: 'ci', now: NOW });
    assert.equal(r5.ok, false);
    assert.ok(r5.violations.some((v) =>
      v.code === VIOLATION_CODES.UNREGISTERED_GATE
      && v.source === 'gate-report'
      && v.gateId === 'shadow-lint'));
  });

  test('--ci mode rejects SHA mismatch, unexpected skipped gates, failing gates, and missing report', () => {
    // 1. commitSha 错配
    const fSha = buildXieshuV2Fixture();
    fSha.report.commitSha = SHA_B;
    const rSha = verifyGovernanceCompliance({ ...fSha, mode: 'ci', now: NOW });
    assert.equal(rSha.ok, false);
    assert.equal(rSha.summary.ciVerified, false);
    assert.ok(rSha.violations.some((v) => v.code === VIOLATION_CODES.REPORT_SHA_MISMATCH));

    // 2. 意外 skipped
    const fSkip = buildXieshuV2Fixture();
    fSkip.report.gates[0] = { id: 'typecheck', status: 'skipped', durationMs: 0, violations: [], skipped: true, skipReason: 'cached' };
    const rSkip = verifyGovernanceCompliance({ ...fSkip, mode: 'ci', now: NOW });
    assert.equal(rSkip.ok, false);
    assert.ok(rSkip.violations.some((v) => v.code === VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE && v.gateId === 'typecheck'));

    // 3. 有双签豁免的 skipped -> 放行
    const skipWaiver = {
      id: 'w-skip-typecheck',
      repository: fSkip.binding.repository,
      gateId: 'typecheck',
      rule: VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE,
      reason: 'temporary runner image issue',
      expiresAt: FUTURE_EXPIRY,
      approvedBy: 'maintainer@xieshu',
    };
    fSkip.manifest.waivers = [skipWaiver];
    const rSkipWaived = verifyGovernanceCompliance({ ...fSkip, approvedWaivers: [skipWaiver], mode: 'ci', now: NOW });
    assert.equal(rSkipWaived.ok, true, JSON.stringify(rSkipWaived.violations));
    assert.equal(rSkipWaived.summary.ciVerified, true);

    // 4. 缺失 gate-report.json
    const fMissing = buildXieshuV2Fixture();
    const rMissing = verifyGovernanceCompliance({
      binding: fMissing.binding,
      manifest: fMissing.manifest,
      repoSnapshot: fMissing.repoSnapshot,
      mode: 'ci',
      now: NOW,
    });
    assert.equal(rMissing.ok, false);
    assert.ok(rMissing.violations.some((v) => v.code === VIOLATION_CODES.MISSING_GATE_REPORT));

    // 5. strict 档门禁失败被拦截；observe 档仅记录 warning
    const fFail = buildXieshuV2Fixture();
    fFail.report.gates[0] = {
      id: 'typecheck',
      status: 'fail',
      durationMs: 200,
      violations: [{ path: 'src/index.ts', line: 12, message: 'type error' }],
      skipped: false,
    };
    const rFailStrict = verifyGovernanceCompliance({ ...fFail, mode: 'ci', now: NOW });
    assert.equal(rFailStrict.ok, false);
    assert.ok(rFailStrict.violations.some((v) => v.code === VIOLATION_CODES.GATE_FAILED && v.gateId === 'typecheck'));

    fFail.binding.tier = 'observe';
    fFail.manifest.tier = 'observe';
    const rFailObserve = verifyGovernanceCompliance({ ...fFail, mode: 'ci', now: NOW });
    assert.equal(rFailObserve.ok, true, JSON.stringify(rFailObserve.violations));
    assert.equal(rFailObserve.warnings.length, 1);

    // 6. 省略 now 时，verifyGovernanceCompliance 对已过期豁免同样 fail-closed，禁止绕过 unexpected-skipped-gate
    const fOmitNow = buildXieshuV2Fixture();
    const expiredSkipWaiver = {
      id: 'w-expired-skip',
      repository: fOmitNow.binding.repository,
      gateId: 'typecheck',
      rule: VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE,
      reason: 'expired waiver',
      expiresAt: PAST_EXPIRY,
      approvedBy: 'maintainer@xieshu',
    };
    fOmitNow.manifest.waivers = [expiredSkipWaiver];
    fOmitNow.report.gates[0] = { id: 'typecheck', status: 'skipped', durationMs: 0, violations: [], skipped: true };
    const rOmitNow = verifyGovernanceCompliance({
      binding: fOmitNow.binding,
      approvedWaivers: [expiredSkipWaiver],
      manifest: fOmitNow.manifest,
      repoSnapshot: fOmitNow.repoSnapshot,
      report: fOmitNow.report,
      mode: 'ci',
    });
    assert.equal(rOmitNow.ok, false);
    assert.equal(rOmitNow.summary.ciVerified, false);
    assert.ok(rOmitNow.violations.some((v) =>
      v.code === VIOLATION_CODES.UNAPPROVED_WAIVER && v.reason === 'missing-evaluation-time'));
    assert.ok(rOmitNow.violations.some((v) =>
      v.code === VIOLATION_CODES.UNEXPECTED_SKIPPED_GATE && v.gateId === 'typecheck'));

    // 7. 跨仓/fork 报告（repository 不匹配）与本地报告（mode: 'local'）在 --ci 模式均被拒绝且 ciVerified === false
    const fCrossRepo = buildXieshuV2Fixture();
    fCrossRepo.report.repository = 'attacker/xieshu-v2';
    const rCrossRepo = verifyGovernanceCompliance({ ...fCrossRepo, mode: 'ci', now: NOW });
    assert.equal(rCrossRepo.ok, false);
    assert.equal(rCrossRepo.summary.ciVerified, false);
    assert.ok(rCrossRepo.violations.some((v) =>
      v.code === VIOLATION_CODES.INVALID_GATE_REPORT && v.reason === 'repository-mismatch'));

    const fLocalModeReport = buildXieshuV2Fixture();
    fLocalModeReport.report.mode = 'local';
    const rLocalModeReport = verifyGovernanceCompliance({ ...fLocalModeReport, mode: 'ci', now: NOW });
    assert.equal(rLocalModeReport.ok, false);
    assert.equal(rLocalModeReport.summary.ciVerified, false);
    assert.ok(rLocalModeReport.violations.some((v) =>
      v.code === VIOLATION_CODES.INVALID_GATE_REPORT && v.reason === 'mode-mismatch'));

    // 8. 空 ciBindings / 全 required: false / 仅引用空 gates 编排器 / 漏绑必选 pr-ci 槽位 + 空 gates 报告在 --ci 模式均必须拒绝
    const fEmptyCiBindings = buildXieshuV2Fixture();
    fEmptyCiBindings.manifest.ciBindings = [];
    fEmptyCiBindings.repoSnapshot.workflows = {};
    fEmptyCiBindings.report.gates = [];
    const rEmptyCiBindings = verifyGovernanceCompliance({ ...fEmptyCiBindings, mode: 'ci', now: NOW });
    assert.equal(rEmptyCiBindings.ok, false);
    assert.equal(rEmptyCiBindings.summary.ciVerified, false);
    assert.ok(rEmptyCiBindings.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_GATE_RESULT && v.reason === 'no-required-ci-gates'));
    assert.ok(rEmptyCiBindings.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_GATE_RESULT && v.reason === 'empty-gate-report'));

    const fOptionalCi = buildXieshuV2Fixture();
    fOptionalCi.manifest.ciBindings[0].required = false;
    fOptionalCi.report.gates = [];
    const rOptionalCi = verifyGovernanceCompliance({ ...fOptionalCi, mode: 'ci', now: NOW });
    assert.equal(rOptionalCi.ok, false);
    assert.equal(rOptionalCi.summary.ciVerified, false);
    assert.ok(rOptionalCi.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_GATE_RESULT && v.reason === 'no-required-ci-gates'));

    const fEmptyOrchCi = buildXieshuV2Fixture();
    fEmptyOrchCi.manifest.orchestrators.push({
      id: 'empty-orch',
      anchor: 'scripts/delivery-verification.mjs',
      timings: ['pr-ci'],
      gates: [],
    });
    fEmptyOrchCi.manifest.ciBindings[0].gates = ['empty-orch'];
    fEmptyOrchCi.report.gates = [];
    const rEmptyOrchCi = verifyGovernanceCompliance({ ...fEmptyOrchCi, mode: 'ci', now: NOW });
    assert.equal(rEmptyOrchCi.ok, false);
    assert.equal(rEmptyOrchCi.summary.ciVerified, false);
    assert.ok(rEmptyOrchCi.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_GATE_RESULT && v.reason === 'no-required-ci-gates'));

    const fMissingSlotInCi = buildXieshuV2Fixture();
    fMissingSlotInCi.manifest.ciBindings[0].gates = fMissingSlotInCi.manifest.ciBindings[0].gates.filter((id) => id !== 'architecture');
    fMissingSlotInCi.report.gates = fMissingSlotInCi.report.gates.filter((g) => g.id !== 'architecture');
    const rMissingSlotInCi = verifyGovernanceCompliance({ ...fMissingSlotInCi, mode: 'ci', now: NOW });
    assert.equal(rMissingSlotInCi.ok, false);
    assert.equal(rMissingSlotInCi.summary.ciVerified, false);
    assert.ok(rMissingSlotInCi.violations.some((v) =>
      v.code === VIOLATION_CODES.MISSING_GATE_RESULT && v.reason === 'unbound-ci-slot' && v.slot === 'architecture'));
  });
});

describe('summarizeTakeoverHealth 4-dimension aggregation (AC3)', () => {
  test('returns pending-verification when all 4 static dimensions pass without first SHA-verified CI report, and never fabricates healthy', () => {
    const noReport = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: 'pass',
      code: { ok: true, tier: 'strict' },
      hasVerifiedCiReport: false,
    });
    assert.equal(noReport.status, 'pending-verification');
    assert.equal(noReport.healthy, false);

    // 缺省或非布尔 truthy 的 hasVerifiedCiReport 绝不伪造 healthy
    const omittedReport = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: 'pass',
      code: { ok: true, tier: 'standard' },
    });
    assert.equal(omittedReport.status, 'pending-verification');
    assert.equal(omittedReport.healthy, false);

    const truthyStringReport = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: 'pass',
      code: { ok: true, tier: 'strict' },
      hasVerifiedCiReport: 'yes',
    });
    assert.equal(truthyStringReport.status, 'pending-verification');
    assert.equal(truthyStringReport.healthy, false);
  });

  test('returns healthy only when all 4 dimensions pass in enforcing tier AND hasVerifiedCiReport === true', () => {
    const xieshu = buildXieshuV2Fixture();
    const codeResult = verifyGovernanceCompliance({ ...xieshu, mode: 'ci', now: NOW });
    const res = summarizeTakeoverHealth({
      delivery: { checks: [{ name: '项目接入', status: 'pass' }, { name: 'GitHub 访问', status: 'pass' }] },
      injection: { items: [{ id: 'git-hooks', status: 'pass' }, { id: 'stop-hook', status: 'pass' }] },
      docs: 'pass',
      code: codeResult,
      hasVerifiedCiReport: codeResult.summary.ciVerified,
    });
    assert.equal(res.status, 'healthy');
    assert.equal(res.healthy, true);
  });

  test('returns observing when code governance is in observe tier even with verified CI report', () => {
    const res = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: 'pass',
      code: { ok: true, tier: 'observe' },
      hasVerifiedCiReport: true,
    });
    assert.equal(res.status, 'observing');
    assert.equal(res.healthy, false);
  });

  test('returns unknown when any dimension is unreachable, missing, or has unknown blocking check', () => {
    const rUnreachable = summarizeTakeoverHealth({
      delivery: { reachable: false, reason: 'GitHub API timeout' },
      injection: 'pass',
      docs: 'pass',
      code: { ok: true, tier: 'strict' },
      hasVerifiedCiReport: true,
    });
    assert.equal(rUnreachable.status, 'unknown');
    assert.equal(rUnreachable.healthy, false);

    const rMissingDim = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: undefined,
      code: { ok: true, tier: 'strict' },
      hasVerifiedCiReport: true,
    });
    assert.equal(rMissingDim.status, 'unknown');

    const rUnknownCheck = summarizeTakeoverHealth({
      delivery: {
        checks: [
          { name: '项目依赖', status: 'failed', detail: '依赖检查失败' },
          { name: 'GitHub 访问', status: 'unknown', detail: '暂不可读' },
        ],
      },
      injection: 'pass',
      docs: 'pass',
      code: 'pass',
      hasVerifiedCiReport: true,
    });
    assert.equal(rUnknownCheck.status, 'unknown');
    assert.match(rUnknownCheck.reasons[0], /GitHub 访问/);
  });

  test('returns drifted when workflowBlob or Hook drifts', () => {
    const rWorkflowBlob = summarizeTakeoverHealth({
      delivery: { workflowBlob: SHA_B, expectedWorkflowBlob: SHA_A, reason: 'workflowBlob 已变化' },
      injection: 'pass',
      docs: 'pass',
      code: { ok: true, tier: 'strict' },
      hasVerifiedCiReport: true,
    });
    assert.equal(rWorkflowBlob.status, 'drifted');
    assert.equal(rWorkflowBlob.healthy, false);

    const rDeliveryCheckDrift = summarizeTakeoverHealth({
      delivery: {
        checks: [
          { name: '项目接入', status: 'blocked', injectionStatus: 'drifted', detail: '目标分支 workflow 内容已变化' },
        ],
      },
      injection: 'pass',
      docs: 'pass',
      code: 'pass',
      hasVerifiedCiReport: true,
    });
    assert.equal(rDeliveryCheckDrift.status, 'drifted');

    const rHookDrift = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: { items: [{ id: 'stop-hook', status: 'drifted', reason: 'Hook 命令有差异' }] },
      docs: 'pass',
      code: { ok: true, tier: 'strict' },
      hasVerifiedCiReport: true,
    });
    assert.equal(rHookDrift.status, 'drifted');
  });

  test('returns needs-attention when any dimension has missing/failed/non-compliant status', () => {
    const rCodeFail = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: 'pass',
      code: { ok: false, tier: 'strict', violations: [{ code: 'missing-anchor', message: '锚点缺失' }] },
      hasVerifiedCiReport: true,
    });
    assert.equal(rCodeFail.status, 'needs-attention');
    assert.equal(rCodeFail.healthy, false);

    const rDocsMissing = summarizeTakeoverHealth({
      delivery: 'pass',
      injection: 'pass',
      docs: 'missing',
      code: 'pass',
      hasVerifiedCiReport: true,
    });
    assert.equal(rDocsMissing.status, 'needs-attention');
  });
});

describe('summarizeCandidateCodeGovernance read-only merge approval summary (issue #475)', () => {
  test('aggregates matching 40-char SHA gate-report.json and ignores mismatched SHA reports', () => {
    const f = buildXieshuV2Fixture();
    const matched = summarizeCandidateCodeGovernance({
      candidateSha: SHA_A,
      repository: f.binding.repository,
      report: f.report,
      binding: f.binding,
      manifest: f.manifest,
      now: NOW,
    });
    assert.ok(matched);
    assert.equal(matched.candidateSha, SHA_A);
    assert.equal(matched.governanceUrl, '/xieshu/repo-governance/?repository=wug7077-boop%2Fxieshu-v2');
    assert.equal(matched.conflicts.length, 0);
    assert.ok(matched.report);
    assert.equal(matched.report.commitSha, SHA_A);
    assert.equal(matched.report.total, f.report.gates.length);
    assert.equal(matched.report.passed, f.report.gates.length);
    assert.equal(matched.report.skipped, 0);
    assert.equal(matched.report.failed, 0);
    assert.ok(matched.report.durationMs > 0);

    // SHA mismatch with clean manifest => returns null (never exposes stale green light)
    const mismatched = summarizeCandidateCodeGovernance({
      candidateSha: SHA_B,
      repository: f.binding.repository,
      report: f.report,
      binding: f.binding,
      manifest: f.manifest,
      now: NOW,
    });
    assert.equal(mismatched, null);

    // Missing report + unbound repository => returns null
    const absent = summarizeCandidateCodeGovernance({
      candidateSha: SHA_A,
      repository: 'acme/legacy',
      report: null,
      binding: null,
      manifest: null,
      now: NOW,
    });
    assert.equal(absent, null);
  });

  test('detects tier downgrade (binding-mismatch) and unapproved waiver even when gate-report SHA mismatches or is absent', () => {
    const f = buildXieshuV2Fixture();
    f.binding.tier = 'strict';
    f.manifest.tier = 'observe';
    f.manifest.waivers = [{
      id: 'waiver-sneaky-1',
      repository: f.binding.repository,
      gateId: 'architecture',
      reason: 'bypassed local hook',
      expiresAt: FUTURE_EXPIRY,
    }];

    const result = summarizeCandidateCodeGovernance({
      candidateSha: SHA_B,
      repository: f.binding.repository,
      report: f.report, // report commitSha is SHA_A !== SHA_B
      binding: f.binding,
      approvedWaivers: [],
      manifest: f.manifest,
      now: NOW,
    });
    assert.ok(result);
    assert.equal(result.report, null, 'stale SHA report must never be exposed alongside conflicts');
    assert.ok(result.conflicts.some((c) => c.code === VIOLATION_CODES.BINDING_MISMATCH && c.field === 'tier'));
    assert.ok(result.conflicts.some((c) => c.code === VIOLATION_CODES.UNAPPROVED_WAIVER && c.waiverId === 'waiver-sneaky-1'));
  });
});

test('执行计划区分 PR 专项与队列，拒绝依赖环、缺证、越界范围和旧基线', async () => {
  const { buildGatePlans, joinGateReports } = await import('../src/domain/gate-plan.mjs');
  const fixture = buildXieshuV2Fixture();
  const { manifest, repoSnapshot, report } = fixture;
  manifest.entrypoints.push('docs/gate-plan.json');
  repoSnapshot.files.push('docs/gate-plan.json');
  const main = manifest.orchestrators[0];
  main.command = 'npm test';
  main.timings = ['local-ci', 'pr-ci', 'merge-queue'];
  main.gates = manifest.gates.map(g => g.id);
  for (const gate of manifest.gates) gate.timings = main.timings;
  for (const gate of manifest.extraGates) gate.timings = ['pr-ci'];
  const extra = manifest.extraGates.map(g => g.id);
  manifest.ciBindings[0].gates = [main.id];
  manifest.ciBindings.push({ workflow: manifest.ciBindings[0].workflow, job: 'quality', gates: extra, timings: ['pr-ci'] });
  repoSnapshot.workflows[manifest.ciBindings[0].workflow].jobs.quality = { steps: [] };
  const config = repoSnapshot.gatePlan = { schemaVersion: 1, orchestrator: main.id,
    needs: { test: ['architecture'] }, scopes: Object.fromEntries(report.gates.map(g => [g.id, 'scope-' + g.id])),
    manual: [], advisory: [extra[0]] };
  const parsed = parseCodeGovernanceManifest(manifest);
  const plans = buildGatePlans(parsed, config);
  assert.equal(plans['pr-ci'].steps.length, 9);
  assert.equal(plans['merge-queue'].steps.length, 6);
  assert.equal(plans['local-ci'].steps.at(-1).level, 2);
  assert.throws(() => buildGatePlans(parsed, { ...config, needs: { test: ['missing'] } }), /未知门禁/);
  assert.throws(() => buildGatePlans(parsed, { ...config, needs: { test: ['architecture'], architecture: ['test'] } }), /依赖环/);
  assert.throws(() => buildGatePlans(parsed, { ...config, advisory: ['test'] }), /不能降为/);
  assert.throws(() => buildGatePlans({ ...parsed, ciBindings: parsed.ciBindings.slice(0, 1) }, config), /缺少执行入口/);
  repoSnapshot.planDigest = 'd'.repeat(64);
  report.execution = { version: 1, timing: 'merge-queue', baseSha: SHA_B, testedSha: SHA_A,
    runId: '103', attempt: 1, planDigest: repoSnapshot.planDigest };
  const all = report.gates.map(g => ({ ...g, scope: config.scopes[g.id] }));
  report.gates = all.slice(0, 6);
  const verify = (ciTiming, receipt = report, expected = report.execution) =>
    verifyGovernanceCompliance({ ...fixture, mode: 'ci', now: NOW, ciTiming, report: receipt, expectedExecution: expected });
  const queue = verify('merge-queue');
  assert.equal(queue.summary.ciVerified, true, JSON.stringify(queue.violations));
  assert.equal(verify('pr-ci').summary.ciVerified, false);
  report.execution.timing = 'pr-ci';
  assert.equal(verify('pr-ci').summary.ciVerified, false);
  const quality = { ...report, gates: all.slice(6), execution: { ...report.execution, runId: '104' } };
  quality.gates[0].status = 'warn';
  const joined = joinGateReports(report, quality);
  assert.equal(verify('pr-ci', joined).summary.ciVerified, true);
  assert.equal(verify('pr-ci', joined, { ...report.execution, baseSha: SHA_A }).summary.ciVerified, false);
  assert.equal(verify('pr-ci', joined, { ...report.execution, testedSha: SHA_B }).summary.ciVerified, false);
  assert.equal(verify('pr-ci', joined, {}).summary.ciVerified, false);
  for (const change of [{ scope: 'subset' }, { status: 'warn' }, { status: 'fail' }, { skipped: true, status: 'skipped' }]) {
    const bad = structuredClone(joined);
    Object.assign(bad.gates[1], change);
    assert.equal(verify('pr-ci', bad).summary.ciVerified, false);
  }
  quality.execution.testedSha = SHA_B;
  assert.throws(() => joinGateReports(report, quality), /受测提交/);
  quality.execution.testedSha = SHA_A;
  report.execution.attempt = 2;
  assert.throws(() => joinGateReports(report, quality), /重测/);
});

test('合并提交实证严格核验父提交基线并拒绝含 unselected 条件项的 PR 首轮回执', () => {
  const fixture = buildXieshuV2Fixture();
  const { manifest, repoSnapshot, report } = fixture;
  const mergeSha = 'c'.repeat(40);
  const testedSha = 'e'.repeat(40);
  manifest.entrypoints.push('docs/gate-plan.json');
  repoSnapshot.files.push('docs/gate-plan.json');
  const main = manifest.orchestrators[0];
  main.command = 'npm test';
  main.timings = ['local-ci', 'pr-ci', 'merge-queue'];
  const allIds = [...manifest.gates.map(g => g.id), ...manifest.extraGates.map(g => g.id)];
  main.gates = allIds;
  for (const gate of [...manifest.gates, ...manifest.extraGates]) gate.timings = main.timings;
  const condGate = manifest.extraGates[0];
  const alwaysIds = allIds.filter(id => id !== condGate.id);
  const wfPath = manifest.ciBindings[0].workflow;
  manifest.ciBindings = [
    { workflow: wfPath, job: 'delivery-checks', gates: alwaysIds, timings: ['pr-ci', 'merge-queue'], required: true },
    { workflow: wfPath, job: 'always-gates', gates: alwaysIds, timings: ['pr-ci', 'merge-queue'], required: true },
    { workflow: wfPath, job: 'cond-gates', gates: [condGate.id], timings: ['pr-ci', 'merge-queue'], required: false },
  ];
  const wf = repoSnapshot.workflows[wfPath];
  wf.events = ['pull_request', 'merge_group'];
  wf.jobs['delivery-checks'] = { steps: [] };
  wf.jobs['always-gates'] = { steps: [] };
  wf.jobs['cond-gates'] = { steps: [] };
  repoSnapshot.gatePlan = {
    schemaVersion: 1,
    orchestrator: main.id,
    aggregateWorkflow: wfPath,
    finalizer: 'delivery-checks',
    needs: {},
    scopes: Object.fromEntries(allIds.map(id => [id, 'scope-' + id])),
    conditional: [condGate.id],
    manual: [],
    advisory: [],
  };
  repoSnapshot.planDigest = 'f'.repeat(64);
  repoSnapshot.commitSha = mergeSha;
  repoSnapshot.mergeProof = { mergeSha, baseSha: SHA_B, headSha: SHA_A };
  const fullGates = report.gates.filter(g => allIds.includes(g.id)).map(g => ({ ...g, scope: 'scope-' + g.id }));
  const prReport = {
    ...report,
    commitSha: SHA_A,
    gates: fullGates,
    execution: {
      version: 1,
      timing: 'pr-ci',
      baseSha: SHA_B,
      testedSha,
      runId: '201',
      attempt: 2,
      planDigest: repoSnapshot.planDigest,
    },
  };
  const okRes = verifyGovernanceCompliance({
    ...fixture,
    mode: 'ci',
    ciTiming: 'pr-ci',
    report: prReport,
    expectedExecution: prReport.execution,
    now: NOW,
  });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.violations));
  assert.equal(okRes.summary.ciVerified, true);
  assert.equal(okRes.summary.executionVerified, true);

  // 反例 1：合并前基线已漂移（report.execution.baseSha !== mergeProof.baseSha）
  const driftedReport = {
    ...prReport,
    execution: { ...prReport.execution, baseSha: '9'.repeat(40) },
  };
  const driftedRes = verifyGovernanceCompliance({
    ...fixture,
    mode: 'ci',
    ciTiming: 'pr-ci',
    report: driftedReport,
    expectedExecution: driftedReport.execution,
    now: NOW,
  });
  assert.equal(driftedRes.ok, false);
  assert.equal(driftedRes.summary.ciVerified, false);

  // 反例 2：PR 首轮跳过了条件门禁（execution.unselected 非空），不能当作主线全量实证
  const partialReport = {
    ...prReport,
    gates: fullGates.filter(g => g.id !== condGate.id),
    execution: { ...prReport.execution, attempt: 1, unselected: [condGate.id] },
  };
  const partialRes = verifyGovernanceCompliance({
    ...fixture,
    mode: 'ci',
    ciTiming: 'pr-ci',
    report: partialReport,
    expectedExecution: partialReport.execution,
    now: NOW,
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.summary.ciVerified, false);

  // 反例 3：mergeProof.mergeSha 与 commitSha 不一致时被域层拒绝
  const badProofRes = verifyGovernanceCompliance({
    ...fixture,
    repoSnapshot: { ...repoSnapshot, mergeProof: { mergeSha: SHA_A, baseSha: SHA_B, headSha: mergeSha } },
    mode: 'ci',
    ciTiming: 'pr-ci',
    report: prReport,
    expectedExecution: prReport.execution,
    now: NOW,
  });
  assert.equal(badProofRes.ok, false);
  assert.equal(badProofRes.summary.ciVerified, false);
});
