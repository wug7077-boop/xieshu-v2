#!/usr/bin/env node
/**
 * 零外部依赖代码治理静态验真与 CI 回执汇聚入口（仅依赖 Node 内置模块与 C0 领域模块 src/domain/code-governance.mjs）。
 * 支持：
 * 1. 本机/CI 静态验真：`node scripts/check-code-governance.mjs [--ci] [--report <path>] [--commit-sha <sha>] [--json]`
 * 2. CI delivery-checks 汇聚并验证：`node scripts/check-code-governance.mjs finalize-ci --output <path>`
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  parseGateReport,
  SCHEMA_VERSION,
  verifyGovernanceCompliance,
} from '../src/domain/code-governance.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_REPOSITORY = 'wug7077-boop/xieshu-v2';
const DEFAULT_TEMPLATE = 'node-js-ts@1';
const DEFAULT_TIER = 'strict';
const DEFAULT_MANIFEST_PATH = 'docs/code-governance.json';
const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i;
const SHA40_RE = /^[a-f0-9]{40}$/;

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function readGitOutput(cwd, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function walkFilesFallback(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFilesFallback(rootDir, full, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(toPosix(path.relative(rootDir, full)));
    }
  }
  return out;
}

export function parseWorkflowSummaryZeroDep(yamlText) {
  if (typeof yamlText !== 'string') return { jobs: {}, raw: '' };
  const lines = yamlText.split(/\r?\n/);
  const jobs = {};
  let inJobs = false;
  let jobsIndent = -1;
  let currentJob = null;
  let jobIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.search(/\S/);

    if (!inJobs) {
      if (/^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (indent <= jobsIndent) {
      inJobs = false;
      currentJob = null;
      if (/^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (jobIndent === -1 || indent === jobIndent) {
      const jobMatch = /^([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/.exec(trimmed);
      if (jobMatch && !['steps', 'runs-on', 'needs', 'if', 'env', 'permissions', 'strategy', 'defaults', 'outputs', 'timeout-minutes', 'concurrency'].includes(jobMatch[1])) {
        jobIndent = indent;
        currentJob = jobMatch[1];
        jobs[currentJob] ??= { steps: [], commands: [] };
        continue;
      }
    }

    if (currentJob && indent > jobIndent) {
      const runMatch = /^(?:-\s*)?run\s*:\s*(.*)$/.exec(trimmed);
      if (!runMatch) continue;
      const rest = runMatch[1].trim();
      let cmd = '';
      if (rest && !['|', '|-', '|+', '>', '>-', '>+'].includes(rest)) {
        cmd = rest.replace(/^['"]|['"]$/g, '');
      } else {
        const block = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const nextLine = lines[j];
          if (!nextLine.trim()) continue;
          const nextIndent = nextLine.search(/\S/);
          if (nextIndent <= indent) break;
          block.push(nextLine.trim());
          i = j;
        }
        cmd = block.join('\n');
      }
      if (cmd) {
        jobs[currentJob].steps.push({ run: cmd });
        jobs[currentJob].commands.push(cmd);
      }
    }
  }

  const events = [...yamlText.matchAll(/^  (pull_request|merge_group):/gm)].map(m => m[1]);
  return { jobs, raw: yamlText, events };
}

export function collectZeroDepRepoSnapshot(rootDir = DEFAULT_ROOT, { commitSha } = {}) {
  const cwd = path.resolve(rootDir);
  let files;
  const gitList = readGitOutput(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (gitList !== null) {
    files = gitList
      .split('\0')
      .filter(Boolean)
      .filter(rel => {
        try {
          return statSync(path.join(cwd, rel)).isFile();
        } catch {
          return false;
        }
      });
  } else {
    files = walkFilesFallback(cwd);
  }
  const fileSet = new Set(files);

  const packageScripts = {};
  if (fileSet.has('package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
      if (pkg?.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
        for (const [name, cmd] of Object.entries(pkg.scripts)) {
          if (typeof cmd === 'string') packageScripts[name] = cmd;
        }
      }
    } catch {
      // Leave packageScripts empty so compliance reports missing anchors cleanly.
    }
  }

  const workflows = {};
  for (const rel of fileSet) {
    if (!WORKFLOW_FILE_RE.test(rel)) continue;
    try {
      const raw = readFileSync(path.join(cwd, rel), 'utf8');
      workflows[rel] = parseWorkflowSummaryZeroDep(raw);
    } catch {
      workflows[rel] = { jobs: {}, raw: '' };
    }
  }

  let resolvedSha = commitSha;
  if (resolvedSha === undefined) {
    const head = readGitOutput(cwd, ['rev-parse', 'HEAD'])?.trim();
    if (head && SHA40_RE.test(head)) resolvedSha = head;
  }

  const planFile = path.join(cwd, 'docs/gate-plan.json');
  const config = {};
  if (existsSync(planFile) && fileSet.has(DEFAULT_MANIFEST_PATH)) {
    const raw = readFileSync(planFile);
    config.gatePlan = JSON.parse(raw);
    config.planDigest = createHash('sha256').update(readFileSync(path.join(cwd, DEFAULT_MANIFEST_PATH)))
      .update('\0').update(raw).digest('hex');
  }
  return {
    ...config,
    files: [...fileSet].sort(),
    packageScripts,
    workflows,
    ...(resolvedSha !== undefined && { commitSha: resolvedSha }),
  };
}

function atomicWriteJson(targetPath, data) {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    renameSync(temp, targetPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function buildPinnedBinding({
  repository = DEFAULT_REPOSITORY,
  template = DEFAULT_TEMPLATE,
  traits = [],
  tier = DEFAULT_TIER,
  protectedPaths = [DEFAULT_MANIFEST_PATH],
  manifestPath = DEFAULT_MANIFEST_PATH,
} = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    repository,
    template,
    traits,
    tier,
    protectedPaths,
    manifestPath,
  };
}

export function verifyRepoCodeGovernance({
  rootDir = DEFAULT_ROOT,
  repository = DEFAULT_REPOSITORY,
  template = DEFAULT_TEMPLATE,
  traits = [],
  tier = DEFAULT_TIER,
  protectedPaths = [DEFAULT_MANIFEST_PATH],
  manifestPath = DEFAULT_MANIFEST_PATH,
  reportPath,
  report,
  expectedExecution, ciTiming,
  mode = 'local',
  commitSha,
  now = new Date().toISOString(),
} = {}) {
  const cwd = path.resolve(rootDir);
  const binding = buildPinnedBinding({ repository, template, traits, tier, protectedPaths, manifestPath });
  const absManifest = path.resolve(cwd, manifestPath);
  const manifestRaw = existsSync(absManifest) ? readFileSync(absManifest, 'utf8') : null;
  const repoSnapshot = collectZeroDepRepoSnapshot(cwd, { commitSha });

  let reportInput = report ?? null;
  let resolvedReportPath = null;
  if (reportInput === null && reportPath) {
    resolvedReportPath = path.resolve(cwd, reportPath);
    if (!existsSync(resolvedReportPath)) {
      throw new Error(`未找到门禁报告文件：${resolvedReportPath}`);
    }
    const raw = readFileSync(resolvedReportPath, 'utf8');
    try {
      reportInput = JSON.parse(raw);
    } catch {
      reportInput = raw;
    }
  }

  const compliance = verifyGovernanceCompliance({
    binding,
    approvedWaivers: [],
    manifest: manifestRaw,
    repoSnapshot,
    report: reportInput, expectedExecution, ciTiming,
    mode,
    now,
  });

  return {
    ...compliance,
    repository: binding.repository,
    manifestPath,
    reportPath: resolvedReportPath,
    commitSha: repoSnapshot.commitSha ?? null,
  };
}

/**
 * CI delivery-checks 零依赖汇聚与验真：
 * 结合 prepare 产出的静态门禁实测项、unit-tests / integration 作业结论与本步静态验真结果，
 * 产出绑定完整 head_sha 的标准 gate-report.json，并经 verifyGovernanceCompliance(--ci) 全量验真。
 */
export function finalizeCiCodeGovernance({
  rootDir = DEFAULT_ROOT,
  env = process.env,
  repository = env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY,
  template = DEFAULT_TEMPLATE,
  traits = [],
  tier = DEFAULT_TIER,
  protectedPaths = [DEFAULT_MANIFEST_PATH],
  manifestPath = DEFAULT_MANIFEST_PATH,
  outputPath,
  now = new Date().toISOString(),
} = {}) {
  const started = performance.now();
  const cwd = path.resolve(rootDir);
  const headSha = (env.HEAD_SHA || '').trim();
  if (!SHA40_RE.test(headSha)) {
    throw new Error(`缺少有效的 40 位 HEAD_SHA：${String(env.HEAD_SHA ?? '')}`);
  }

  let staticGates = [];
  if (env.STATIC_GATES_JSON && env.STATIC_GATES_JSON.trim()) {
    const parsed = JSON.parse(env.STATIC_GATES_JSON);
    if (!Array.isArray(parsed)) {
      throw new Error('STATIC_GATES_JSON 必须是 JSON 数组');
    }
    staticGates = parsed;
  }

  const unitOk = env.UNIT_RESULT === 'success';
  const prepareOk = env.PREPARE_RESULT === 'success';
  const hasIntegration = env.HAS_INTEGRATION === 'true';
  const integrationOk = env.INTEGRATION_RESULT === 'success';

  const receipt = JSON.parse(env.RECEIPT_JSON || 'null');
  const { gatePlan, planDigest } = collectZeroDepRepoSnapshot(cwd);
  const ciTiming = env.GITHUB_EVENT_NAME === 'merge_group' ? 'merge-queue' : 'pr-ci';
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  const testedSha = readGitOutput(cwd, ['rev-parse', 'HEAD'])?.trim();
  if (!receipt || !['pull_request', 'merge_group'].includes(env.GITHUB_EVENT_NAME)
      || receipt.event !== env.GITHUB_EVENT_NAME || receipt.repository !== repository
      || receipt.headSha !== headSha || receipt.testedSha !== testedSha
      || receipt.runId !== env.GITHUB_RUN_ID || receipt.attempt !== attempt
      || !['true', 'false'].includes(env.HAS_INTEGRATION)
      || (ciTiming === 'merge-queue' || attempt > 1) && receipt.mode !== 'full'
      || !Array.isArray(receipt.suites) || (receipt.suites.length > 0) !== hasIntegration
      || (!hasIntegration && (ciTiming !== 'pr-ci' || attempt !== 1 || !['docs', 'unit-only'].includes(receipt.mode)
        || env.INTEGRATION_RESULT !== 'skipped'))) throw new Error('门禁回执与交付计划、作业选集或实际检出不一致');
  const execution = { version: 1, timing: ciTiming, planDigest, baseSha: receipt.baseSha, testedSha,
    runId: env.GITHUB_RUN_ID, attempt, ...(!hasIntegration && { unselected: ['test:integration'] }) };

  const authoritativeCiGates = new Set(['test', 'xieshu.orchestrator-hardening', 'test:integration', 'xieshu.code-governance']);
  const assembledGates = [];
  const seen = new Set();
  for (const entry of staticGates) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
    if (authoritativeCiGates.has(entry.id)) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    assembledGates.push(entry);
  }

  if (!seen.has('test')) {
    seen.add('test');
    assembledGates.push({
      id: 'test',
      status: unitOk ? 'pass' : 'fail',
      durationMs: 0,
      violations: unitOk ? [] : [{ code: 'ci-job-failed', message: `unit-tests 作业未通过：${env.UNIT_RESULT || 'unknown'}` }],
      skipped: false,
      command: 'npm test',
      script: 'test',
      anchor: 'scripts/run-unit-shard.mjs',
    });
  }

  if (!seen.has('xieshu.orchestrator-hardening')) {
    seen.add('xieshu.orchestrator-hardening');
    assembledGates.push({
      id: 'xieshu.orchestrator-hardening',
      status: unitOk ? 'pass' : 'fail',
      durationMs: 0,
      violations: unitOk ? [] : [{ code: 'ci-job-failed', message: `unit-tests（含 orchestrator-hardening）未通过：${env.UNIT_RESULT || 'unknown'}` }],
      skipped: false,
      command: 'node --test test/orchestrator-kernel.test.mjs test/orchestrator-e2e.test.mjs test/orchestrator-hardening.test.mjs',
      anchor: 'test/orchestrator-hardening.test.mjs',
    });
  }

  if (hasIntegration && !seen.has('test:integration')) {
    seen.add('test:integration');
    assembledGates.push({
      id: 'test:integration',
      status: integrationOk ? 'pass' : 'fail',
      durationMs: 0,
      violations: integrationOk ? [] : [{ code: 'ci-job-failed', message: `integration 作业未通过：${env.INTEGRATION_RESULT || 'unknown'}` }],
      skipped: false,
      command: 'npm run test:integration',
      script: 'test:integration',
      anchor: 'scripts/run-integration.mjs',
    });
  }

  const probeReport = {
    schemaVersion: SCHEMA_VERSION,
    commitSha: headSha,
    repository,
    generatedAt: now,
    mode: 'ci',
    gates: [
      ...assembledGates,
      {
        id: 'xieshu.code-governance',
        status: 'pass',
        durationMs: 0,
        violations: [],
        skipped: false,
        command: 'npm run check:governance',
        script: 'check:governance',
        anchor: 'scripts/check-code-governance.mjs',
      },
    ],
  };

  probeReport.execution = execution;
  for (const gate of probeReport.gates) gate.scope = gatePlan.scopes[gate.id];
  const preliminary = verifyRepoCodeGovernance({
    rootDir: cwd,
    repository,
    template,
    traits,
    tier,
    protectedPaths,
    manifestPath,
    report: probeReport,
    mode: 'ci',
    expectedExecution: execution, ciTiming,
    commitSha: headSha,
    now,
  });

  const govDurationMs = Math.max(0, Math.round(performance.now() - started));
  const govPassed = prepareOk && preliminary.ok && preliminary.summary.ciVerified;
  const finalReport = {
    schemaVersion: SCHEMA_VERSION,
    commitSha: headSha,
    repository,
    generatedAt: now,
    mode: 'ci',
    gates: [
      ...assembledGates,
      {
        id: 'xieshu.code-governance',
        status: govPassed ? 'pass' : 'fail',
        durationMs: govDurationMs,
        violations: govPassed
          ? []
          : (preliminary.violations.length > 0
              ? preliminary.violations.map(v => ({ code: v.code, message: v.message }))
              : [{ code: 'ci-prepare-failed', message: `prepare 作业未通过：${env.PREPARE_RESULT || 'unknown'}` }]),
        skipped: false,
        command: 'npm run check:governance',
        script: 'check:governance',
        anchor: 'scripts/check-code-governance.mjs',
      },
    ],
  };

  finalReport.execution = execution;
  for (const gate of finalReport.gates) gate.scope = gatePlan.scopes[gate.id];
  const parsedReport = parseGateReport(finalReport);
  const resolvedOut = outputPath
    ? path.resolve(cwd, outputPath)
    : env.RUNNER_TEMP
      ? path.join(env.RUNNER_TEMP, 'gate-report.json')
      : path.resolve(cwd, '.xieshu/reports/gate-report.json');
  atomicWriteJson(resolvedOut, finalReport);

  const verification = verifyRepoCodeGovernance({
    rootDir: cwd,
    repository,
    template,
    traits,
    tier,
    protectedPaths,
    manifestPath,
    report: parsedReport,
    mode: 'ci',
    expectedExecution: execution, ciTiming,
    commitSha: headSha,
    now,
  });

  const runId = env.GITHUB_RUN_ID;
  const artifact = `gate-report-main-${runId}-${attempt}`;

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `artifact=${artifact}\nreport_path=${resolvedOut}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const passedCount = parsedReport.gates.filter(g => g.status === 'pass').length;
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### 代码治理静态验真\n\n仓库 \`${repository}\`，候选 \`${headSha}\`，模板 \`${template}\`（\`${tier}\` 档）。\n\n门禁项通过：${passedCount}/${parsedReport.gates.length}，CI 验真：\`${verification.summary.ciVerified}\`，违规：${verification.violations.length}。\n`,
    );
  }

  return {
    ok: prepareOk && verification.ok && verification.summary.ciVerified,
    artifact,
    reportPath: resolvedOut,
    report: parsedReport,
    verification,
  };
}

function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      ci: { type: 'boolean' },
      json: { type: 'boolean' },
      mode: { type: 'string' },
      report: { type: 'string' },
      output: { type: 'string' },
      repository: { type: 'string' },
      template: { type: 'string' },
      traits: { type: 'string' },
      tier: { type: 'string' },
      'commit-sha': { type: 'string' },
      'manifest-path': { type: 'string' },
      cwd: { type: 'string' },
    },
  });

  const sub = positionals[0];
  const rootDir = values.cwd ? path.resolve(values.cwd) : DEFAULT_ROOT;
  const traits = values.traits ? values.traits.split(',').map(s => s.trim()).filter(Boolean) : [];

  if (sub === 'finalize-ci') {
    const result = finalizeCiCodeGovernance({
      rootDir,
      repository: values.repository,
      template: values.template,
      traits,
      tier: values.tier,
      manifestPath: values['manifest-path'],
      outputPath: values.output,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(`CI 代码治理验真通过（SHA ${result.report.commitSha}，${result.report.gates.length} 项门禁全绿，Artifact：${result.artifact}）。`);
    } else {
      for (const v of result.verification.violations) {
        console.error(`[${v.code}] ${v.message}`);
      }
      console.error(`CI 代码治理验真失败：共 ${result.verification.violations.length} 项违规。`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const mode = values.ci ? 'ci' : (values.mode ?? 'local');
  const result = verifyRepoCodeGovernance({
    rootDir,
    repository: values.repository,
    template: values.template,
    traits,
    tier: values.tier,
    manifestPath: values['manifest-path'],
    reportPath: values.report,
    ciTiming: process.env.GITHUB_EVENT_NAME === 'merge_group' ? 'merge-queue' : 'pr-ci',
    expectedExecution: mode === 'ci' ? { runId: process.env.GITHUB_RUN_ID,
      attempt: Number(process.env.GITHUB_RUN_ATTEMPT), baseSha: process.env.BASE_SHA,
      testedSha: process.env.TESTED_SHA } : undefined,
    mode,
    commitSha: values['commit-sha'],
  });

  const ok = mode === 'ci' ? (result.ok && result.summary.ciVerified) : result.ok;
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (ok) {
    console.log(`代码治理静态验真通过（模板 ${result.template} / ${result.tier} 档，已登记 ${result.summary.registeredGates.length} 项门禁，0 违规）。`);
  } else {
    for (const v of result.violations) {
      console.error(`[${v.code}] ${v.message}`);
    }
    console.error(`代码治理静态验真失败：共 ${result.violations.length} 项违规。`);
  }
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
