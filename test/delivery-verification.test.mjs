import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  expandMatrixSuites,
  finalizeVerification,
  planVerification,
  selectIntegration,
} from '../scripts/delivery-verification.mjs';
import { runIntegrationSuites, suiteCommand } from '../scripts/run-integration.mjs';
import { discoverUnitTests, partitionUnitTests } from '../scripts/run-unit-shard.mjs';

const script = fileURLToPath(new URL('../scripts/delivery-verification.mjs', import.meta.url));

test('验证选集按变更匹配，合并队列与重跑总是执行适用的完整集成', () => {
  const select = files => selectIntegration('pull_request', 1, files);
  assert.equal(select(['README.md', 'AGENTS.md', 'docs/history/a.md', 'docs/how-to/delivery-cli.md', 'docs/agents/task-card.md',
    'docs/explanation/design/协枢组件架构.html', 'docs/explanation/design/architecture-model.json', '.scratch/run/report.md']).mode, 'docs');
  assert.equal(select(['packages/communication/client/communication.js', 'packages/container-config/src/index.mjs',
    'test/communication-http.test.mjs', 'test/fixtures/communication-page.mjs', 'bin/stop-guard-hook.mjs',
    'src/control/stop-guard-runtime.mjs', 'src/control/session-hook-runtime.mjs',
    'src/control/clarification-hook-runtime.mjs', 'src/control/container-config.mjs', 'src/adapters/channels/client.mjs',
    '.github/workflows/experiment.yml', 'scripts/check-architecture.mjs']).mode, 'unit-only');
  assert.deepEqual(select(['docs/other/work.md', 'src/control/issue-continuation-client.mjs']).suites,
    ['test/integration/delivery-core-v2.mjs', 'test/integration/issue-continuation.mjs', 'test/integration/read-only-acceptance.mjs']);
  assert.deepEqual(select(['bin/communication-hook.mjs', 'src/control/communication-hook-runtime.mjs']).suites,
    ['test/integration/issue-continuation.mjs']);
  assert.deepEqual(select(['test/fixtures/config-settings.mjs']).suites,
    ['test/integration/issue-continuation.mjs']);
  assert.deepEqual(select(['src/business/acceptance/definition.mjs']).suites,
    ['test/integration/delivery-core-v2.mjs', 'test/integration/issue-continuation.mjs', 'test/integration/read-only-acceptance.mjs']);
  assert.deepEqual(select(['src/engine/issue-non-delivery.ts']).suites,
    ['test/integration/issue-continuation.mjs', 'test/integration/read-only-acceptance.mjs']);
  assert.deepEqual(select(['src/engine/slice-pr-delivery.ts']).suites,
    ['test/integration/delivery-core-v2.mjs', 'test/integration/delivery-entrypoints.mjs']);
  assert.deepEqual(select(['test/integration/delivery-core-v2-recovery.mjs', 'test/integration/delivery-core-v2.mjs']).suites,
    ['test/integration/delivery-core-v2.mjs']);
  assert.deepEqual(select(['test/integration/issue-intake.mjs', 'test/integration/issue-intake-transport.mjs']).suites,
    ['test/integration/delivery-entrypoints.mjs', 'test/integration/read-only-acceptance.mjs']);
  assert.equal(select(['README.md', 'src/control/unknown.mjs']).mode, 'full');
  assert.equal(select(['packages/new-unclassified-pkg/src/index.mjs']).mode, 'full');
  assert.equal(select(['packages/experiment-records/src/live-deliveries.mjs']).mode, 'full');
  assert.equal(select(['packages/experiment-trace/index.mjs']).mode, 'full');
  assert.equal(select(['test/fixtures/new-shared-fixture.mjs']).mode, 'full');
  assert.equal(select(['docs/reference/dynamic-policy.json']).mode, 'full');
  assert.equal(select([]).mode, 'full');
  assert.equal(selectIntegration('pull_request', 2, ['README.md']).mode, 'full');
  assert.equal(selectIntegration('merge_group', 1, ['README.md']).mode, 'full');
});

test('验证回执绑定实际 PR 合并快照及双亲，基线或检出版本不符即拒收', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delivery-verification-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'feature');
  writeFileSync(path.join(dir, 'README.md'), 'documented\n');
  git('add', 'README.md');
  git('commit', '-m', 'docs');
  const head = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  git('merge', '--no-ff', 'feature', '-m', 'test snapshot');
  const merged = git('rev-parse', 'HEAD');

  const eventFile = path.join(dir, 'event.json');
  const env = {
    ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventFile, GITHUB_SHA: merged,
    RUNNER_TEMP: dir, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '17', GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'outputs'),
  };
  const check = (target, candidate, testedSha, eventSha = testedSha) => {
    writeFileSync(eventFile, JSON.stringify({ pull_request: { base: { sha: target }, head: { sha: candidate } } }));
    return execFileSync(process.execPath, [script], { cwd: dir, env: { ...env, GITHUB_SHA: eventSha, CHECKED_OUT_SHA: testedSha },
      stdio: ['ignore', 'pipe', 'pipe'] });
  };
  check(base, head, merged);
  const receipt = JSON.parse(readFileSync(path.join(dir, 'delivery-verification.json')));
  assert.deepEqual([receipt.baseSha, receipt.headSha, receipt.testedSha, receipt.mode, receipt.status],
    [base, head, merged, 'docs', 'passed']);
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), `artifact=delivery-verification-17-1-${head}-${base}-${merged}\n`);
  assert.throws(() => check(head, head, merged), /PR 合并快照/);
  assert.throws(() => check(base, base, merged), /PR 合并快照/);
  assert.throws(() => check(base, head, head), /实际检出/);

  // Replace only the external npm process: the real git identity and receipt code still run.
  const receiptPath = path.join(dir, 'delivery-verification.json');
  rmSync(receiptPath);
  rmSync(env.GITHUB_OUTPUT);
  writeFileSync(path.join(dir, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$COMMAND_LOG"\nif [ "$*" = "run test:integration" ]; then exit 1; fi\n', { mode: 0o755 });
  env.PATH = dir + path.delimiter + process.env.PATH;
  env.COMMAND_LOG = path.join(dir, 'commands');
  env.GITHUB_RUN_ATTEMPT = '2';
  assert.throws(() => check(base, head, merged), /test:integration 执行失败/);
  assert.equal(readFileSync(env.COMMAND_LOG, 'utf8'), 'run experiment:setup\nrun test:integration\n');
  assert.equal(existsSync(receiptPath), false);
  assert.equal(existsSync(env.GITHUB_OUTPUT), false);

  // Rerunning the original event after main advances tests the new merge ref with the same PR head.
  git('checkout', '-b', 'advanced-main', base);
  git('commit', '--allow-empty', '-m', 'concurrent change');
  const advanced = git('rev-parse', 'HEAD');
  git('merge', '--no-ff', 'feature', '-m', 'fresh snapshot');
  const fresh = git('rev-parse', 'HEAD');
  writeFileSync(path.join(dir, 'npm'), '#!/bin/sh\nexit 0\n');
  check(base, head, fresh, merged);
  const current = JSON.parse(readFileSync(receiptPath));
  assert.deepEqual([current.headSha, current.baseSha, current.testedSha, current.mode], [head, advanced, fresh, 'full']);
  assert.throws(() => execFileSync(process.execPath, [script], {
    cwd: dir,
    env: { ...env, GITHUB_SHA: merged, CHECKED_OUT_SHA: fresh, MERGED_BASE_SHA: base },
    stdio: ['ignore', 'pipe', 'pipe'],
  }), /最新目标分支不符/);
  assert.throws(() => check(base, advanced, fresh, merged), /PR 合并快照/);
});

test('attempt === 1 允许首父严格快进包含滞后 webhook base.sha，并拒绝非祖先、互换或结构不符的合并快照', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delivery-verification-attempt1-base-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git('init', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), 'root\n');
  git('add', 'README.md');
  git('commit', '-m', 'root');
  const rootSha = git('rev-parse', 'HEAD');

  git('commit', '--allow-empty', '-m', 'base0');
  const base0 = git('rev-parse', 'HEAD');

  git('checkout', '-b', 'feature', base0);
  writeFileSync(path.join(dir, 'README.md'), 'candidate-docs\n');
  git('add', 'README.md');
  git('commit', '-m', 'candidate');
  const headSha = git('rev-parse', 'HEAD');

  // Advance main from base0 -> base1 with a non-doc file so diff(base1..merged) proves baseSha=base1.
  git('checkout', 'main');
  writeFileSync(path.join(dir, 'other-base-change.mjs'), 'export const advanced = true;\n');
  git('add', 'other-base-change.mjs');
  git('commit', '-m', 'base1');
  const base1 = git('rev-parse', 'HEAD');

  // GitHub generated refs/pull/<n>/merge with parents [base1, headSha] while webhook still reports base0.
  git('checkout', '--detach', base1);
  git('merge', '--no-ff', headSha, '-m', 'github merge ref on latest base1');
  const mergedAdvanced = git('rev-parse', 'HEAD');

  const eventFile = path.join(dir, 'event.json');
  const summaryFile = path.join(dir, 'summary.md');
  const outputFile = path.join(dir, 'plan.out');
  const runPlan = (targetBase, candidateHead, testedSha, eventSha = testedSha) => {
    rmSync(outputFile, { force: true });
    writeFileSync(eventFile, JSON.stringify({
      pull_request: { base: { sha: targetBase }, head: { sha: candidateHead } },
    }));
    execFileSync(process.execPath, [script, 'plan'], {
      cwd: dir,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_SHA: eventSha,
        CHECKED_OUT_SHA: testedSha,
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_RUN_ID: '49210219493',
        GITHUB_REPOSITORY: 'wug7077-boop/xieshu-v2',
        RUNNER_TEMP: dir,
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_OUTPUT: outputFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return Object.fromEntries(
      readFileSync(outputFile, 'utf8').trim().split('\n').map(line => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
    );
  };

  // AC1: base0 is a strict ancestor of parents[0] (base1), parents[1] === headSha, testedSha === eventSha.
  const outputs = runPlan(base0, headSha, mergedAdvanced);
  const receipt = JSON.parse(outputs.receipt_json);
  assert.equal(outputs.base_sha, base1);
  assert.equal(outputs.head_sha, headSha);
  assert.equal(outputs.tested_sha, mergedAdvanced);
  assert.equal(outputs.mode, 'docs');
  assert.equal(outputs.artifact, `delivery-verification-49210219493-1-${headSha}-${base1}-${mergedAdvanced}`);
  assert.deepEqual([receipt.baseSha, receipt.headSha, receipt.testedSha, receipt.mode],
    [base1, headSha, mergedAdvanced, 'docs']);

  const fin = finalizeVerification({
    ...process.env,
    RUNNER_TEMP: dir,
    PREPARE_RESULT: 'success',
    UNIT_RESULT: 'success',
    INTEGRATION_RESULT: 'skipped',
    HAS_INTEGRATION: 'false',
    RECEIPT_JSON: outputs.receipt_json,
    GITHUB_OUTPUT: path.join(dir, 'fin.out'),
    GITHUB_STEP_SUMMARY: summaryFile,
  });
  assert.equal(fin.artifact, `delivery-verification-49210219493-1-${headSha}-${base1}-${mergedAdvanced}`);
  const finalReceipt = JSON.parse(readFileSync(path.join(dir, 'delivery-verification.json'), 'utf8'));
  assert.equal(finalReceipt.baseSha, base1);

  // AC2-1: Diverged parents[0] (branched from rootSha, does not contain base0) is rejected.
  git('checkout', '--detach', rootSha);
  git('commit', '--allow-empty', '-m', 'diverged-base');
  git('merge', '--no-ff', headSha, '-m', 'diverged merge');
  const mergedDiverged = git('rev-parse', 'HEAD');
  assert.throws(() => runPlan(base0, headSha, mergedDiverged), /PR 合并快照与目标分支或批准的候选版本不符/);

  // AC2-2: Unrelated/orphan parents[0] is rejected.
  git('checkout', '--orphan', 'orphan-base');
  git('rm', '-rf', '.');
  writeFileSync(path.join(dir, 'orphan.txt'), 'unrelated\n');
  git('add', 'orphan.txt');
  git('commit', '-m', 'orphan base');
  git('merge', '--no-ff', '--allow-unrelated-histories', headSha, '-m', 'orphan merge');
  const mergedOrphan = git('rev-parse', 'HEAD');
  assert.throws(() => runPlan(base0, headSha, mergedOrphan), /PR 合并快照与目标分支或批准的候选版本不符/);

  // AC2-3: Merge snapshot whose first parent is older than webhook baseSha (base1 not ancestor of base0) is rejected.
  git('checkout', '--detach', base0);
  git('merge', '--no-ff', headSha, '-m', 'older merge on base0');
  const mergedOld = git('rev-parse', 'HEAD');
  assert.throws(() => runPlan(base1, headSha, mergedOld), /PR 合并快照与目标分支或批准的候选版本不符/);

  // AC2-4: Swapped parents [headSha, base1] is rejected.
  git('checkout', '--detach', headSha);
  git('merge', '--no-ff', base1, '-m', 'swapped parents');
  const mergedSwapped = git('rev-parse', 'HEAD');
  assert.throws(() => runPlan(base0, headSha, mergedSwapped), /PR 合并快照与目标分支或批准的候选版本不符/);

  // AC2-5: parents[1] !== headSha is rejected.
  git('checkout', '--detach', base1);
  git('merge', '--no-ff', headSha, '-m', 'valid merge for wrong head check');
  const mergedValid = git('rev-parse', 'HEAD');
  assert.throws(() => runPlan(base0, base1, mergedValid), /PR 合并快照与目标分支或批准的候选版本不符/);

  // AC2-6: testedSha !== eventSha is rejected on attempt === 1.
  assert.throws(() => runPlan(base0, headSha, mergedValid, mergedOld), /实际检出的提交与指定验证版本不符/);

  // AC2-7: Non-merge commit (parents.length !== 2) is rejected.
  git('checkout', '--detach', headSha);
  assert.throws(() => runPlan(base0, headSha, headSha), /PR 合并快照与目标分支或批准的候选版本不符/);
});

test('重测 prepare 在 runner 内显式拉取最新目标分支与固定候选并本地合并，覆盖通过、基线引入测试失败与合并冲突', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'delivery-verification-prepare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remoteDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const workDir = path.join(root, 'work');
  const baseRef = 'trial/delivery-verification-base';
  const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  gitIn(root, 'init', '--bare', remoteDir);
  gitIn(remoteDir, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  gitIn(root, 'clone', remoteDir, seedDir);
  gitIn(seedDir, 'checkout', '-b', baseRef);
  writeFileSync(path.join(seedDir, 'shared.txt'), 'line-1\n');
  writeFileSync(path.join(seedDir, 'app.mjs'), 'export const value = 1;\n');
  gitIn(seedDir, 'add', '.');
  gitIn(seedDir, 'commit', '-m', 'initial base');
  const base0 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', baseRef);

  gitIn(seedDir, 'checkout', '-b', 'feature/candidate', base0);
  writeFileSync(path.join(seedDir, 'shared.txt'), 'candidate-change\n');
  writeFileSync(path.join(seedDir, 'feature.mjs'), 'import { value } from "./app.mjs";\nexport const result = value + 1;\n');
  gitIn(seedDir, 'add', '.');
  gitIn(seedDir, 'commit', '-m', 'candidate commit');
  const headSha = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'feature/candidate');

  // Simulate GitHub's initial PR merge snapshot (base0 + headSha), which stays stale after base advances.
  gitIn(seedDir, 'checkout', '--detach', base0);
  gitIn(seedDir, 'merge', '--no-ff', headSha, '-m', 'initial pr merge');
  const merged0 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', `${merged0}:refs/pull/49/merge`);

  // Advance remote base branch cleanly (compatible change, no conflict).
  gitIn(seedDir, 'checkout', baseRef);
  writeFileSync(path.join(seedDir, 'base-added.txt'), 'from-latest-base\n');
  gitIn(seedDir, 'add', 'base-added.txt');
  gitIn(seedDir, 'commit', '-m', 'advance base compatibly');
  const base1 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', baseRef);

  // Runner checks out github.sha (stale merged0) before prepare runs.
  gitIn(root, 'clone', remoteDir, workDir);
  gitIn(workDir, 'fetch', 'origin', 'refs/pull/49/merge');
  gitIn(workDir, 'checkout', '--detach', merged0);

  const eventFile = path.join(root, 'event.json');
  writeFileSync(eventFile, JSON.stringify({
    pull_request: { number: 49, base: { ref: baseRef, sha: base0 }, head: { sha: headSha } },
  }));
  const prepareOutput = path.join(root, 'prepare-output');
  const verifyOutput = path.join(root, 'verify-output');
  const summaryFile = path.join(root, 'summary');
  const binDir = path.join(root, 'bin');
  execFileSync('mkdir', ['-p', binDir]);
  writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const baseEnv = {
    ...process.env,
    PATH: binDir + path.delimiter + process.env.PATH,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: eventFile,
    GITHUB_SHA: merged0,
    GITHUB_RUN_ID: '4901',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_STEP_SUMMARY: summaryFile,
    RUNNER_TEMP: root,
  };

  // prepare rejects attempt === 1.
  assert.throws(() => execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workDir,
    env: { ...baseEnv, GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: prepareOutput },
    stdio: ['ignore', 'pipe', 'pipe'],
  }), /run_attempt > 1/);

  // 1) Compatible advance: prepare merges latest base1 + headSha locally and verify produces matching receipt.
  execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workDir,
    env: { ...baseEnv, GITHUB_OUTPUT: prepareOutput },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = Object.fromEntries(
    readFileSync(prepareOutput, 'utf8').trim().split('\n').map(line => line.split('=')),
  );
  assert.equal(parsed.base, base1);
  assert.equal(parsed.commit, gitIn(workDir, 'rev-parse', 'HEAD'));
  assert.equal(gitIn(workDir, 'show', '-s', '--format=%P', 'HEAD'), `${base1} ${headSha}`);
  assert.equal(readFileSync(path.join(workDir, 'base-added.txt'), 'utf8'), 'from-latest-base\n');

  execFileSync(process.execPath, [script], {
    cwd: workDir,
    env: { ...baseEnv, CHECKED_OUT_SHA: parsed.commit, MERGED_BASE_SHA: parsed.base, GITHUB_OUTPUT: verifyOutput },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const receipt = JSON.parse(readFileSync(path.join(root, 'delivery-verification.json'), 'utf8'));
  assert.deepEqual([receipt.headSha, receipt.baseSha, receipt.testedSha, receipt.mode, receipt.status],
    [headSha, base1, parsed.commit, 'full', 'passed']);
  assert.equal(readFileSync(verifyOutput, 'utf8'),
    `artifact=delivery-verification-4901-2-${headSha}-${base1}-${parsed.commit}\n`);

  // 2) Base advance merges cleanly but breaks tests on the merged tree.
  gitIn(seedDir, 'checkout', baseRef);
  writeFileSync(path.join(seedDir, 'app.mjs'), 'export const value = 99;\n');
  gitIn(seedDir, 'commit', '-am', 'incompatible behavior on base');
  const base2 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', baseRef);

  gitIn(workDir, 'checkout', '--detach', merged0);
  rmSync(prepareOutput, { force: true });
  rmSync(verifyOutput, { force: true });
  rmSync(path.join(root, 'delivery-verification.json'), { force: true });
  execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workDir,
    env: { ...baseEnv, GITHUB_OUTPUT: prepareOutput },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed2 = Object.fromEntries(
    readFileSync(prepareOutput, 'utf8').trim().split('\n').map(line => line.split('=')),
  );
  assert.equal(parsed2.base, base2);
  assert.equal(gitIn(workDir, 'show', '-s', '--format=%P', 'HEAD'), `${base2} ${headSha}`);
  // Simulate test suite failing because merged app.mjs changed value from 1 to 99.
  writeFileSync(path.join(binDir, 'npm'),
    `#!/bin/sh\nif [ "$*" = "run test:integration" ]; then\n  "${process.execPath}" -e "import('./feature.mjs').then(m => { if (m.result !== 2) process.exit(1); })"\n  exit $?\nfi\nexit 0\n`,
    { mode: 0o755 });
  assert.throws(() => execFileSync(process.execPath, [script], {
    cwd: workDir,
    env: { ...baseEnv, CHECKED_OUT_SHA: parsed2.commit, MERGED_BASE_SHA: parsed2.base, GITHUB_OUTPUT: verifyOutput },
    stdio: ['ignore', 'pipe', 'pipe'],
  }), /test:integration 执行失败/);
  assert.equal(existsSync(path.join(root, 'delivery-verification.json')), false);
  assert.equal(existsSync(verifyOutput), false);

  // 3) Base advance introduces a real Git merge conflict: prepare fails immediately.
  gitIn(seedDir, 'checkout', baseRef);
  writeFileSync(path.join(seedDir, 'shared.txt'), 'conflicting-base-change\n');
  gitIn(seedDir, 'commit', '-am', 'conflicting base commit');
  gitIn(seedDir, 'push', 'origin', baseRef);

  gitIn(workDir, 'checkout', '--detach', merged0);
  rmSync(prepareOutput, { force: true });
  assert.throws(() => execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workDir,
    env: { ...baseEnv, GITHUB_OUTPUT: prepareOutput },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(existsSync(prepareOutput), false);
});

test('runIntegrationSuites 并行执行所选套件、传递入口并发度并在任一套件失败时返回 false', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'run-integration-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const markerA = path.join(dir, 'a.started');
  const markerB = path.join(dir, 'b.started');
  const envOut = path.join(dir, 'env.txt');
  const scriptA = path.join(dir, 'suite-a.mjs');
  const scriptB = path.join(dir, 'suite-b.mjs');
  const scriptFail = path.join(dir, 'suite-fail.mjs');
  writeFileSync(scriptA, `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(markerA)}, '1');
writeFileSync(${JSON.stringify(envOut)}, process.env.XIESHU_ENTRYPOINTS_CONCURRENCY ?? '');
const deadline = Date.now() + 5000;
while (!existsSync(${JSON.stringify(markerB)}) && Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 20));
}
if (!existsSync(${JSON.stringify(markerB)})) process.exit(2);
`);
  writeFileSync(scriptB, `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(markerB)}, '1');
const deadline = Date.now() + 5000;
while (!existsSync(${JSON.stringify(markerA)}) && Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 20));
}
if (!existsSync(${JSON.stringify(markerA)})) process.exit(2);
`);
  writeFileSync(scriptFail, 'process.exit(1);\n');

  const ok = await runIntegrationSuites([scriptA, scriptB], { ...process.env, XIESHU_INTEGRATION_CONCURRENCY: '2' });
  assert.equal(ok, true);
  assert.equal(readFileSync(envOut, 'utf8'), '2');

  const failed = await runIntegrationSuites([scriptFail], { ...process.env, XIESHU_INTEGRATION_CONCURRENCY: '1' });
  assert.equal(failed, false);
});

test('expandMatrixSuites、suiteCommand 与 partitionUnitTests 保持完整覆盖且无遗漏重复', () => {
  assert.deepEqual(expandMatrixSuites({ mode: 'docs', suites: [] }), []);
  assert.deepEqual(expandMatrixSuites({ mode: 'unit-only', suites: [] }), []);
  assert.deepEqual(expandMatrixSuites({ mode: 'full', suites: ['npm run test:integration'] }), [
    'test/integration/read-only-acceptance.mjs',
    'test/integration/issue-continuation.mjs',
    'test/integration/delivery-core-v2.mjs',
    'test/integration/delivery-entrypoints.mjs:1/2',
    'test/integration/delivery-entrypoints.mjs:2/2',
  ]);
  assert.deepEqual(expandMatrixSuites({
    mode: 'selected',
    suites: ['test/integration/delivery-entrypoints.mjs', 'test/integration/read-only-acceptance.mjs'],
  }), [
    'test/integration/delivery-entrypoints.mjs:1/2',
    'test/integration/delivery-entrypoints.mjs:2/2',
    'test/integration/read-only-acceptance.mjs',
  ]);
  assert.deepEqual(suiteCommand('test/integration/delivery-core-v2.mjs'), ['test/integration/delivery-core-v2.mjs']);
  assert.deepEqual(suiteCommand('test/integration/delivery-entrypoints.mjs:2/2'),
    ['test/integration/delivery-entrypoints.mjs', '--shard', '2/2']);

  const allFiles = discoverUnitTests('test');
  assert.ok(allFiles.length >= 50);
  const shards = partitionUnitTests(allFiles, 4);
  assert.equal(shards.length, 4);
  const flattened = shards.flatMap(shard => shard.files);
  assert.equal(flattened.length, allFiles.length);
  assert.deepEqual([...new Set(flattened)].sort(), [...allFiles].sort());
  const loads = shards.map(shard => shard.load);
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 10, `expected balanced shard loads, got ${loads.join(',')}`);
  assert.throws(() => partitionUnitTests(allFiles, 0), /positive integer/);
});

test('plan 与 finalize 子命令在多 runner 分片与跨 runner 重测合并下保持回执一致且失败闭环', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'delivery-verification-fanout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remoteDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const workA = path.join(root, 'work-a');
  const workB = path.join(root, 'work-b');
  const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  gitIn(root, 'init', '--bare', remoteDir);
  gitIn(remoteDir, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  gitIn(root, 'clone', remoteDir, seedDir);
  gitIn(seedDir, 'checkout', '-b', 'main');
  writeFileSync(path.join(seedDir, 'README.md'), 'base\n');
  gitIn(seedDir, 'add', '.');
  gitIn(seedDir, 'commit', '-m', 'base');
  const base0 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'main');

  gitIn(seedDir, 'checkout', '-b', 'feat', base0);
  writeFileSync(path.join(seedDir, 'README.md'), 'docs-update\n');
  gitIn(seedDir, 'add', 'README.md');
  gitIn(seedDir, 'commit', '-m', 'docs update');
  const headSha = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'feat');

  gitIn(seedDir, 'checkout', '--detach', base0);
  gitIn(seedDir, 'merge', '--no-ff', headSha, '-m', 'initial merge');
  const merged0 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', `${merged0}:refs/pull/88/merge`);

  // Advance main so rerun merges onto base1.
  gitIn(seedDir, 'checkout', 'main');
  writeFileSync(path.join(seedDir, 'other.txt'), 'main-advanced\n');
  gitIn(seedDir, 'add', 'other.txt');
  gitIn(seedDir, 'commit', '-m', 'advance main');
  const base1 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'main');

  for (const dir of [workA, workB]) {
    gitIn(root, 'clone', remoteDir, dir);
    gitIn(dir, 'fetch', 'origin', 'refs/pull/88/merge');
    gitIn(dir, 'checkout', '--detach', merged0);
  }

  const eventFile = path.join(root, 'event.json');
  writeFileSync(eventFile, JSON.stringify({
    pull_request: { number: 88, base: { ref: 'main', sha: base0 }, head: { sha: headSha } },
  }));
  const baseEnv = {
    ...process.env,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: eventFile,
    GITHUB_SHA: merged0,
    GITHUB_RUN_ID: '8801',
    GITHUB_REPOSITORY: 'owner/repo',
    RUNNER_TEMP: root,
  };

  // Attempt 1 (docs only): plan produces has_integration=false, finalize accepts INTEGRATION_RESULT=skipped.
  const planOut1 = path.join(root, 'plan-1.out');
  const sum1 = path.join(root, 'sum-1.md');
  execFileSync(process.execPath, [script, 'plan'], {
    cwd: workA,
    env: { ...baseEnv, GITHUB_RUN_ATTEMPT: '1', CHECKED_OUT_SHA: merged0, GITHUB_OUTPUT: planOut1, GITHUB_STEP_SUMMARY: sum1 },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const outputs1 = Object.fromEntries(
    readFileSync(planOut1, 'utf8').trim().split('\n').map(line => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );
  assert.equal(outputs1.mode, 'docs');
  assert.equal(outputs1.has_integration, 'false');
  assert.equal(outputs1.suites_json, '[]');

  assert.throws(() => finalizeVerification({
    ...baseEnv, PREPARE_RESULT: 'success', UNIT_RESULT: 'failure', INTEGRATION_RESULT: 'skipped',
    HAS_INTEGRATION: 'false', RECEIPT_JSON: outputs1.receipt_json,
  }), /全量单测未通过/);
  const fin1 = finalizeVerification({
    ...baseEnv, PREPARE_RESULT: 'success', UNIT_RESULT: 'success', INTEGRATION_RESULT: 'skipped',
    HAS_INTEGRATION: 'false', RECEIPT_JSON: outputs1.receipt_json,
    GITHUB_OUTPUT: path.join(root, 'fin-1.out'), GITHUB_STEP_SUMMARY: sum1,
  });
  assert.equal(fin1.artifact, `delivery-verification-8801-1-${headSha}-${base0}-${merged0}`);

  // Attempt 2: two independent worktrees reproduce the exact same local merge SHA using merge_date & base_sha.
  const prepOutA = path.join(root, 'prep-a.out');
  execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workA,
    env: { ...baseEnv, GITHUB_RUN_ATTEMPT: '2', GITHUB_OUTPUT: prepOutA },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const prepA = Object.fromEntries(
    readFileSync(prepOutA, 'utf8').trim().split('\n').map(line => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );
  assert.equal(prepA.base, base1);
  assert.ok(prepA.merge_date);

  const prepOutB = path.join(root, 'prep-b.out');
  execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workB,
    env: {
      ...baseEnv, GITHUB_RUN_ATTEMPT: '2', GITHUB_OUTPUT: prepOutB,
      RERUN_BASE_SHA: prepA.base, RERUN_MERGE_DATE: prepA.merge_date, EXPECTED_TESTED_SHA: prepA.commit,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(gitIn(workB, 'rev-parse', 'HEAD'), prepA.commit);

  // Mismatched EXPECTED_TESTED_SHA is rejected immediately.
  gitIn(workB, 'checkout', '--detach', merged0);
  assert.throws(() => execFileSync(process.execPath, [script, 'prepare'], {
    cwd: workB,
    env: {
      ...baseEnv, GITHUB_RUN_ATTEMPT: '2',
      RERUN_BASE_SHA: prepA.base, RERUN_MERGE_DATE: prepA.merge_date, EXPECTED_TESTED_SHA: 'f'.repeat(40),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }), /计划阶段的验证提交不一致/);

  // Attempt 2 plan requires full matrix integration; finalize rejects skipped/failed integration and passes on success.
  const planOut2 = path.join(root, 'plan-2.out');
  execFileSync(process.execPath, [script, 'plan'], {
    cwd: workA,
    env: {
      ...baseEnv, GITHUB_RUN_ATTEMPT: '2', CHECKED_OUT_SHA: prepA.commit, MERGED_BASE_SHA: prepA.base,
      GITHUB_OUTPUT: planOut2, GITHUB_STEP_SUMMARY: sum1,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const outputs2 = Object.fromEntries(
    readFileSync(planOut2, 'utf8').trim().split('\n').map(line => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );
  assert.equal(outputs2.mode, 'full');
  assert.equal(outputs2.has_integration, 'true');
  assert.equal(JSON.parse(outputs2.suites_json).length, 5);
  assert.throws(() => finalizeVerification({
    ...baseEnv, PREPARE_RESULT: 'success', UNIT_RESULT: 'success', INTEGRATION_RESULT: 'skipped',
    HAS_INTEGRATION: 'true', RECEIPT_JSON: outputs2.receipt_json,
  }), /集成验证未通过/);
  const fin2 = finalizeVerification({
    ...baseEnv, PREPARE_RESULT: 'success', UNIT_RESULT: 'success', INTEGRATION_RESULT: 'success',
    HAS_INTEGRATION: 'true', RECEIPT_JSON: outputs2.receipt_json,
    GITHUB_OUTPUT: path.join(root, 'fin-2.out'), GITHUB_STEP_SUMMARY: sum1,
  });
  assert.equal(fin2.artifact, `delivery-verification-8801-2-${headSha}-${base1}-${prepA.commit}`);
  const finalReceipt = JSON.parse(readFileSync(path.join(root, 'delivery-verification.json'), 'utf8'));
  assert.deepEqual([finalReceipt.headSha, finalReceipt.baseSha, finalReceipt.testedSha, finalReceipt.mode, finalReceipt.status],
    [headSha, base1, prepA.commit, 'full', 'passed']);
});
