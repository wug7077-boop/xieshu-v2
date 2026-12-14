import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const continuation = 'test/integration/issue-continuation.mjs';
const readOnly = 'test/integration/read-only-acceptance.mjs';
const deliveryCore = 'test/integration/delivery-core-v2.mjs';
const entrypoints = 'test/integration/delivery-entrypoints.mjs';
const suites = new Set([readOnly, continuation, deliveryCore, entrypoints]);

// Statically isolated UI / DSH / workbench packages (enforced by check:architecture).
// Kept as an explicit allowlist so any newly added shared package fails closed to full integration.
const isolatedPackages = new Set([
  'agent-profiles',
  'ci-panorama',
  'communication',
  'container-config',
  'daemon-client',
  'document-governance',
  'experiment-runner',
  'experiment-workbench',
  'gate-diagnostics',
  'investigations',
  'issue-observer',
  'precommit-workbench',
  'project-admin',
  'project-console',
  'workbench-shell',
  'worktrees',
]);

const nonIntegrationExact = new Set([
  '.dependency-cruiser.cjs',
  '.github/workflows/experiment.yml',
  '.github/workflows/experiment-archive.yml',
  'bin/clarification-hook.mjs',
  'bin/experiment.mjs',
  'bin/im-connector.mjs',
  'bin/pretool-guard-hook.mjs',
  'bin/product-flows.mjs',
  'bin/stop-guard-hook.mjs',
  'bin/workbench.mjs',
  'packages/experiment-records/cordis.patch.yml',
  'scripts/baseline-4449faf-hooks.mjs',
  'scripts/baseline-4449faf-intake.mjs',
  'scripts/baseline-4449faf.mjs',
  'scripts/benchmark-hook-cold-start.mjs',
  'scripts/check-architecture.mjs',
  'scripts/generate-architecture-html.mjs',
  'scripts/generate-governance-overview.mjs',
  'scripts/hook-closure-baseline.json',
  'scripts/hook-closure.mjs',
  'src/agents/orca-model-catalog.mjs',
  'src/control/gate-diagnostics.mjs',
  'src/control/gate-publication-evidence.mjs',
  'src/control/requirement-clarification.mjs',
  'src/control/session-hook-config.mjs',
  'src/control/session-hook-runtime.mjs',
  'test/fixtures/clarification-control.mjs',
  'test/fixtures/clarification-recover.mjs',
  'test/fixtures/communication-page.mjs',
  'test/fixtures/config-archive.mjs',
  'test/fixtures/hook-db-lock.mjs',
  'test/fixtures/project-injection.mjs',
  'test/fixtures/replay-provenance.md',
  'test/fixtures/stop-latency-budget.mjs',
  'test/fixtures/structured-session.mjs',
  'test/fixtures/workbench-control.mjs',
  'test/integration/baseline-4449faf-hooks.test.mjs',
  'test/integration/baseline-4449faf-independence.test.mjs',
  'test/integration/delivery-core-v2-experiment-fixture.mjs',
  'test/integration/delivery-core-v2-experiment.mjs',
  'test/integration/writer-contention-transport.mjs',
  'test/integration/writer-contention.mjs',
]);

function isDocPath(file) {
  return file === 'README.md' ||
    file === 'AGENTS.md' ||
    /^docs\/.*\.md$/.test(file) ||
    /^docs\/explanation\/design\/[^/]+\.html$/.test(file) ||
    file === 'docs/explanation/design/architecture-model.json' ||
    file.startsWith('.scratch/');
}

function isNonIntegrationPath(file) {
  if (nonIntegrationExact.has(file)) return true;
  if (/^test\/[^/]+\.test\.mjs$/.test(file)) return true;
  if (/^test\/fixtures\/[^/]+\.json$/.test(file)) return true;
  if (file.startsWith('packages/')) {
    const pkg = file.split('/')[1];
    if (isolatedPackages.has(pkg)) return true;
    if (pkg === 'experiment-records' && file.startsWith('packages/experiment-records/client/')) return true;
  }
  if (file.startsWith('src/adapters/channels/') || file.startsWith('src/lab/')) return true;
  return /^src\/(control|domain)\/(?:clarification|stop-guard|pretool-guard|agent-profiles|document-audit|document-governance|investigation)(?:-.*)?\.mjs$/.test(file) ||
    /^src\/control\/(?:container-config|config-(?:inspect|migration|metadata|schema)|im-)(?:.*)\.mjs$/.test(file);
}

export function selectIntegration(event, attempt, files) {
  const full = reason => ({ mode: 'full', reason, suites: ['npm run test:integration'] });
  if (event === 'merge_group') return full('合并队列组合版本');
  if (attempt > 1) return full('重新执行 PR 验证');
  if (!files.length) return full('没有可用于选择测试的路径');
  const selected = new Set();
  let onlyDocs = true;
  for (const file of files) {
    if (isDocPath(file)) continue;
    onlyDocs = false;
    if (isNonIntegrationPath(file)) continue;
    if (suites.has(file)) selected.add(file);
    else if (file === 'test/integration/delivery-core-v2-recovery.mjs') selected.add(deliveryCore);
    else if (file === 'test/integration/issue-intake-transport.mjs') {
      selected.add(readOnly);
      selected.add(entrypoints);
    } else if (
      file === 'test/integration/issue-intake.mjs' ||
      file === 'test/integration/slice-collection.mjs' ||
      file === 'test/integration/slice-collection-transport.mjs' ||
      file === 'test/integration/slice-pr-delivery.mjs' ||
      file === 'test/integration/slice-pr-delivery-fixture.mjs' ||
      file === 'test/integration/slice-pr-delivery-gh.cjs'
    ) {
      selected.add(entrypoints);
    } else if (/^src\/(control|domain)\/issue-continuation(?:-.*)?\.mjs$/.test(file)) {
      selected.add(continuation);
      selected.add(deliveryCore);
      selected.add(readOnly);
    } else if (
      file === 'src/control/communication-hook.mjs' ||
      file === 'src/control/communication-hook-runtime.mjs' ||
      file === 'bin/communication-hook.mjs' ||
      file === 'src/engine/issue-continuation.ts'
    ) {
      selected.add(continuation);
    } else if (
      file === 'src/control/communication-http.mjs' ||
      file === 'src/control/communication-cli.mjs' ||
      file === 'src/control/communication-drive.mjs' ||
      file === 'src/control/communication-native-turn.mjs' ||
      file === 'src/control/communication-schedule-guard.mjs' ||
      file === 'src/control/issue-worker-mail.mjs'
    ) {
      selected.add(continuation);
      selected.add(deliveryCore);
      selected.add(readOnly);
    } else if (file === 'test/fixtures/config-settings.mjs') {
      selected.add(continuation);
    } else if (file.startsWith('src/business/acceptance/')) {
      selected.add(readOnly);
      selected.add(continuation);
      selected.add(deliveryCore);
    } else if (file === 'src/engine/issue-non-delivery.ts') {
      selected.add(readOnly);
      selected.add(continuation);
    } else if (
      file === 'src/engine/parallel-slices.ts' ||
      file === 'src/engine/slice-pr-delivery.ts' ||
      file === 'src/domain/slice-delivery.mjs' ||
      /^src\/control\/(?:run-slices|run-slice-pr-delivery|slice-pr)/.test(file)
    ) {
      selected.add(entrypoints);
      selected.add(deliveryCore);
    } else if (
      file === 'packages/experiment-records/src/live-slice-collection.mjs' ||
      file === 'packages/experiment-records/src/live-slice-pr-delivery.mjs'
    ) {
      selected.add(entrypoints);
    } else return full('包含共享代码、配置或未映射的变更');
  }
  if (selected.size) return { mode: 'selected', reason: '变更命中集成用例', suites: [...selected].sort() };
  if (onlyDocs) return { mode: 'docs', reason: '仅说明文档或设计快照，基础检查已覆盖本轮必跑项', suites: [] };
  return { mode: 'unit-only', reason: '仅涉及独立工作台、单测或非交付集成模块，基础检查与全量单测已覆盖', suites: [] };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
const gitWithEnv = (env, ...args) => execFileSync('git', args, { encoding: 'utf8', env }).trimEnd();

const hex = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

export function expandMatrixSuites(selection) {
  if (!selection || !Array.isArray(selection.suites) || !selection.suites.length) return [];
  if (selection.mode === 'full') {
    return [
      readOnly,
      continuation,
      deliveryCore,
      `${entrypoints}:1/2`,
      `${entrypoints}:2/2`,
    ];
  }
  const expanded = [];
  for (const suite of selection.suites) {
    if (suite === entrypoints) {
      expanded.push(`${entrypoints}:1/2`, `${entrypoints}:2/2`);
    } else {
      expanded.push(suite);
    }
  }
  return expanded;
}

function gitAuthArgs(env) {
  if (!env.GITHUB_TOKEN) return [];
  const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const auth = Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`, 'utf8').toString('base64');
  return ['-c', `http.${server}/.extraheader=AUTHORIZATION: basic ${auth}`];
}

export function prepareRerunMerge(env) {
  const event = env.GITHUB_EVENT_NAME;
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (event !== 'pull_request' || !Number.isSafeInteger(attempt) || attempt <= 1) {
    throw new Error('仅在 pull_request 重测（run_attempt > 1）时执行本地合并');
  }
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const baseRef = payload.pull_request?.base?.ref;
  const headSha = payload.pull_request?.head?.sha;
  if (typeof baseRef !== 'string' || !baseRef.length || !hex(headSha)) {
    throw new Error('缺少重测所需的目标分支或候选 SHA');
  }
  const pinnedBaseSha = env.RERUN_BASE_SHA || '';
  if (pinnedBaseSha && !hex(pinnedBaseSha)) {
    throw new Error('指定的重测目标分支 SHA 格式无效');
  }
  git('check-ref-format', 'refs/heads/' + baseRef);
  const authArgs = gitAuthArgs(env);
  if (git('rev-parse', '--is-shallow-repository') === 'true') {
    git(...authArgs, 'fetch', '--no-tags', '--unshallow', 'origin');
  }
  git(...authArgs, 'fetch', '--no-tags', 'origin', 'refs/heads/' + baseRef);
  let baseSha;
  if (pinnedBaseSha) {
    try {
      baseSha = git('rev-parse', '--verify', pinnedBaseSha + '^{commit}');
    } catch {
      git(...authArgs, 'fetch', '--no-tags', 'origin', pinnedBaseSha);
      baseSha = git('rev-parse', '--verify', pinnedBaseSha + '^{commit}');
    }
    if (baseSha !== pinnedBaseSha) {
      throw new Error('无法定位指定的重测目标分支提交');
    }
  } else {
    baseSha = git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
  }
  git(...authArgs, 'fetch', '--no-tags', 'origin', headSha);
  git('rev-parse', '--verify', headSha + '^{commit}');
  git('checkout', '--detach', baseSha);
  const mergeDate = env.RERUN_MERGE_DATE || `${Math.floor(Date.now() / 1000)} +0000`;
  gitWithEnv(
    { ...env, GIT_AUTHOR_DATE: mergeDate, GIT_COMMITTER_DATE: mergeDate },
    '-c', 'user.name=xieshu-ci', '-c', 'user.email=xieshu-ci@users.noreply.github.com',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null',
    'merge', '--no-ff', '--no-edit', '-m', 'Xieshu rerun verification merge', headSha,
  );
  const testedSha = git('rev-parse', 'HEAD');
  const parents = git('show', '-s', '--format=%P', testedSha).split(' ');
  if (parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha) {
    throw new Error('重测本地合并结果与最新目标分支或批准的候选版本不符');
  }
  if (env.EXPECTED_TESTED_SHA) {
    if (!hex(env.EXPECTED_TESTED_SHA) || testedSha !== env.EXPECTED_TESTED_SHA) {
      throw new Error('重测本地合并结果与计划阶段的验证提交不一致');
    }
  }
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `base=${baseSha}\ncommit=${testedSha}\nmerge_date=${mergeDate}\n`);
  }
  return { baseSha, headSha, testedSha, mergeDate };
}

function isAncestor(ancestor, descendant) {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'ignore' }).status === 0;
}

function verificationInput(event, payload, eventSha, testedSha, attempt, mergedBaseSha = '') {
  let headSha, baseSha;
  if (event === 'pull_request') {
    headSha = payload.pull_request?.head?.sha;
    baseSha = payload.pull_request?.base?.sha;
  } else if (event === 'merge_group') {
    headSha = payload.merge_group?.head_sha;
    baseSha = payload.merge_group?.base_sha;
  } else throw new Error('不支持的验证事件 ' + event);
  if (![headSha, baseSha, eventSha, testedSha].every(hex)) {
    throw new Error('缺少验证所需的完整 SHA');
  }
  const freshPull = event === 'pull_request' && attempt > 1;
  if (git('rev-parse', 'HEAD') !== testedSha || (!freshPull && testedSha !== eventSha)) {
    throw new Error('实际检出的提交与指定验证版本不符');
  }
  if (event === 'pull_request') {
    const parents = git('show', '-s', '--format=%P', testedSha).split(' ');
    if (
      parents.length !== 2 ||
      parents[1] !== headSha ||
      (!freshPull && parents[0] !== baseSha && !isAncestor(baseSha, parents[0]))
    ) {
      throw new Error('PR 合并快照与目标分支或批准的候选版本不符');
    }
    if (freshPull && mergedBaseSha) {
      if (!hex(mergedBaseSha) || parents[0] !== mergedBaseSha) {
        throw new Error('PR 重测合并快照与最新目标分支不符');
      }
    }
    // GitHub's initial PR merge ref can advance ahead of a stale webhook pull_request.base.sha,
    // and a rerun merges the pinned candidate onto the latest remote target branch in the runner.
    baseSha = parents[0];
  } else {
    if (headSha !== testedSha) throw new Error('合并队列版本与检出不符');
    git('merge-base', '--is-ancestor', baseSha, testedSha);
  }
  return { headSha, baseSha, testedSha };
}

function run(command, args, env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' 执行失败：' + (result.status ?? result.signal));
}

function buildPlan(env) {
  const event = env.GITHUB_EVENT_NAME;
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !/^\d+$/.test(env.GITHUB_RUN_ID ?? '')) throw new Error('缺少 Actions 运行标识');
  const versions = verificationInput(event, payload, env.GITHUB_SHA, env.CHECKED_OUT_SHA, attempt, env.MERGED_BASE_SHA);
  // Treat renames as delete + add, so moving product code under docs cannot mask its original path.
  const files = git('diff', '--no-renames', '--name-only', '-z', versions.baseSha, versions.testedSha).split('\0').filter(Boolean);
  const selection = selectIntegration(event, attempt, files);
  const receipt = { repository: env.GITHUB_REPOSITORY, event, runId: env.GITHUB_RUN_ID, attempt, ...versions, ...selection };
  const artifact = ['delivery-verification', receipt.runId, attempt, versions.headSha, versions.baseSha, versions.testedSha].join('-');
  const matrixSuites = expandMatrixSuites(selection);
  return { versions, selection, receipt, artifact, matrixSuites };
}

export function planVerification(env) {
  const { versions, selection, receipt, artifact, matrixSuites } = buildPlan(env);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY,
      `### 交付验证计划\n\n候选 \`${versions.headSha}\`，目标 \`${versions.baseSha}\`，实际检出 \`${versions.testedSha}\`。\n\n${selection.reason}。集成用例：${selection.suites.join('、') || '本次不适用'}。\n`);
  }
  if (env.GITHUB_OUTPUT) {
    const lines = [
      `head_sha=${versions.headSha}`,
      `base_sha=${versions.baseSha}`,
      `tested_sha=${versions.testedSha}`,
      `mode=${selection.mode}`,
      `artifact=${artifact}`,
      `has_integration=${matrixSuites.length > 0 ? 'true' : 'false'}`,
      `suites_json=${JSON.stringify(matrixSuites)}`,
      `receipt_json=${JSON.stringify(receipt)}`,
    ];
    appendFileSync(env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  }
  return { versions, selection, receipt, artifact, matrixSuites };
}

export function finalizeVerification(env) {
  if (env.PREPARE_RESULT !== 'success') {
    throw new Error('前置准备或架构检查未通过：' + (env.PREPARE_RESULT || 'unknown'));
  }
  let receipt;
  try {
    receipt = JSON.parse(env.RECEIPT_JSON || '');
  } catch {
    throw new Error('缺少或无法解析验证计划回执');
  }
  if (!receipt || typeof receipt !== 'object' ||
      !/^\d+$/.test(String(receipt.runId ?? '')) ||
      !Number.isSafeInteger(receipt.attempt) || receipt.attempt < 1 ||
      ![receipt.headSha, receipt.baseSha, receipt.testedSha].every(hex) ||
      !Array.isArray(receipt.suites)) {
    throw new Error('验证计划回执字段不完整');
  }
  if (env.UNIT_RESULT !== 'success') {
    throw new Error('全量单测未通过：' + (env.UNIT_RESULT || 'unknown'));
  }
  const needsIntegration = receipt.suites.length > 0;
  if (env.HAS_INTEGRATION && (env.HAS_INTEGRATION === 'true') !== needsIntegration) {
    throw new Error('集成验证标记与计划回执不一致');
  }
  const integrationResult = env.INTEGRATION_RESULT || '';
  if (needsIntegration) {
    if (integrationResult !== 'success') {
      throw new Error('集成验证未通过：' + (integrationResult || 'unknown'));
    }
  } else if (integrationResult !== 'skipped' && integrationResult !== 'success') {
    throw new Error('集成验证状态异常：' + (integrationResult || 'unknown'));
  }
  const artifact = ['delivery-verification', receipt.runId, receipt.attempt, receipt.headSha, receipt.baseSha, receipt.testedSha].join('-');
  writeFileSync(path.join(env.RUNNER_TEMP, 'delivery-verification.json'), JSON.stringify({
    ...receipt, status: 'passed', basicChecks: ['npm run check:architecture', 'npm test'],
  }, null, 2) + '\n');
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, 'artifact=' + artifact + '\n');
  }
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY,
      `### 交付验证\n\n候选 \`${receipt.headSha}\`，目标 \`${receipt.baseSha}\`，实际检出 \`${receipt.testedSha}\`。\n\n${receipt.reason}。集成用例：${receipt.suites.join('、') || '本次不适用'}。\n\n本轮所选检查全部通过。\n`);
  }
  return { receipt, artifact };
}

function verify(env) {
  const { versions, selection, receipt, artifact } = buildPlan(env);
  appendFileSync(env.GITHUB_STEP_SUMMARY,
    `### 交付验证\n\n候选 \`${versions.headSha}\`，目标 \`${versions.baseSha}\`，实际检出 \`${versions.testedSha}\`。\n\n${selection.reason}。集成用例：${selection.suites.join('、') || '本次不适用'}。\n`);
  if (selection.suites.length) {
    run('npm', ['run', 'experiment:setup'], env);
    const cli = path.join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'experiment-tools', 'temporal');
    const testEnv = { ...env, TEMPORAL_CLI: cli };
    if (selection.mode === 'full') run('npm', ['run', 'test:integration'], testEnv);
    else if (selection.suites.length > 1) run(process.execPath, ['scripts/run-integration.mjs', ...selection.suites], testEnv);
    else run(process.execPath, [selection.suites[0]], testEnv);
  }
  writeFileSync(path.join(env.RUNNER_TEMP, 'delivery-verification.json'), JSON.stringify({
    ...receipt, status: 'passed', basicChecks: ['npm run check:architecture', 'npm test'],
  }, null, 2) + '\n');
  appendFileSync(env.GITHUB_OUTPUT, 'artifact=' + artifact + '\n');
  appendFileSync(env.GITHUB_STEP_SUMMARY, '\n本轮所选检查全部通过。\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === 'prepare') prepareRerunMerge(process.env);
  else if (process.argv[2] === 'plan') planVerification(process.env);
  else if (process.argv[2] === 'finalize') finalizeVerification(process.env);
  else if (process.argv[2] === undefined) verify(process.env);
  else throw new Error('不支持的验证子命令 ' + process.argv[2]);
}
