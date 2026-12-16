#!/usr/bin/env node
/**
 * 快速静态门禁总入口（npm run check:gates）：
 * 按 docs/code-governance.json 的 check:gates 编排顺序串行执行本仓快速静态检查，
 * 零入侵采集每项耗时与退出码，原子写出标准 .xieshu/reports/gate-report.json。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  parseCodeGovernanceManifest,
  parseGateReport,
  SCHEMA_VERSION,
} from '../src/domain/code-governance.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_MANIFEST_PATH = 'docs/code-governance.json';
const DEFAULT_OUTPUT_PATH = '.xieshu/reports/gate-report.json';
const DEFAULT_REPOSITORY = 'wug7077-boop/xieshu-v2';
const SHA40_RE = /^[a-f0-9]{40}$/;

function readGitHead(cwd) {
  try {
    const out = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return SHA40_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

function summarizeOutputTail(stdout, stderr, maxChars = 600) {
  const combined = [stderr?.trim(), stdout?.trim()].filter(Boolean).join('\n').trim();
  if (!combined) return '门禁命令返回非零退出码';
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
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

function resolveGateCommand(gate) {
  if (gate.command) return gate.command;
  if (gate.script) return gate.script === 'test' ? 'npm test' : `npm run ${gate.script}`;
  return null;
}

export function runCheckGates({
  rootDir = DEFAULT_ROOT,
  manifestPath = DEFAULT_MANIFEST_PATH,
  orchestratorId = 'check:gates',
  gateIds,
  mode = 'local',
  repository = DEFAULT_REPOSITORY,
  commitSha,
  outputPath = DEFAULT_OUTPUT_PATH,
  githubOutput = false,
  timeoutMs = 120_000,
  env = process.env,
} = {}) {
  const cwd = path.resolve(rootDir);
  const absManifest = path.resolve(cwd, manifestPath);
  const manifest = parseCodeGovernanceManifest(readFileSync(absManifest, 'utf8'));

  const resolvedSha = (commitSha || env.XIESHU_COMMIT_SHA || '').trim() || readGitHead(cwd);
  if (!resolvedSha || !SHA40_RE.test(resolvedSha)) {
    throw new Error('无法解析有效的 40 位 Git commitSha，请确认工作树已有提交或显式传入 --commit-sha');
  }

  const allGates = new Map([...manifest.gates, ...manifest.extraGates].map(g => [g.id, g]));
  let selectedIds;
  if (Array.isArray(gateIds) && gateIds.length > 0) {
    selectedIds = gateIds;
  } else {
    const orch = manifest.orchestrators.find(o => o.id === orchestratorId);
    if (!orch || orch.gates.length === 0) {
      throw new Error(`治理清单缺少编排器 "${orchestratorId}" 或其 gates 为空`);
    }
    selectedIds = orch.gates;
  }

  const results = [];
  for (const id of selectedIds) {
    const gate = allGates.get(id);
    if (!gate) {
      throw new Error(`编排器 "${orchestratorId}" 引用了未登记门禁 "${id}"`);
    }
    const cmd = resolveGateCommand(gate);
    if (!cmd) {
      throw new Error(`快速静态门禁 "${id}" 缺少可执行命令或脚本`);
    }
    const start = performance.now();
    const child = spawnSync('/bin/sh', ['-c', cmd], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    const durationMs = Math.max(0, Math.round(performance.now() - start));

    if (child.error) {
      results.push({
        id: gate.id,
        status: 'error',
        durationMs,
        violations: [{ code: 'execution-error', message: child.error.message }],
        skipped: false,
        command: cmd,
        ...(gate.script && { script: gate.script }),
        ...(gate.anchor && { anchor: gate.anchor }),
      });
    } else if (child.status === 0) {
      results.push({
        id: gate.id,
        status: 'pass',
        durationMs,
        violations: [],
        skipped: false,
        command: cmd,
        ...(gate.script && { script: gate.script }),
        ...(gate.anchor && { anchor: gate.anchor }),
      });
    } else {
      results.push({
        id: gate.id,
        status: 'fail',
        durationMs,
        violations: [{
          code: 'exit-nonzero',
          message: `exit=${child.status ?? 'signal'}: ${summarizeOutputTail(child.stdout, child.stderr)}`,
        }],
        skipped: false,
        command: cmd,
        ...(gate.script && { script: gate.script }),
        ...(gate.anchor && { anchor: gate.anchor }),
      });
    }
  }

  const rawReport = {
    schemaVersion: SCHEMA_VERSION,
    commitSha: resolvedSha,
    ...(repository && { repository }),
    generatedAt: new Date().toISOString(),
    mode,
    gates: results,
  };
  const parsedReport = parseGateReport(rawReport);
  const absOut = path.resolve(cwd, outputPath);
  atomicWriteJson(absOut, rawReport);

  if (githubOutput && env.GITHUB_OUTPUT) {
    const compactGates = JSON.stringify(results);
    appendFileSync(env.GITHUB_OUTPUT, `static_gates_json=${compactGates}\nreport_path=${absOut}\n`);
  }

  const hasFailures = results.some(r => r.status === 'fail' || r.status === 'error');
  return {
    ok: !hasFailures,
    reportPath: absOut,
    report: parsedReport,
  };
}

function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      mode: { type: 'string' },
      output: { type: 'string' },
      repository: { type: 'string' },
      'commit-sha': { type: 'string' },
      'manifest-path': { type: 'string' },
      gate: { type: 'string', multiple: true },
      'github-output': { type: 'boolean' },
      json: { type: 'boolean' },
      cwd: { type: 'string' },
    },
  });

  const result = runCheckGates({
    rootDir: values.cwd ?? DEFAULT_ROOT,
    manifestPath: values['manifest-path'] ?? DEFAULT_MANIFEST_PATH,
    gateIds: values.gate,
    mode: values.mode ?? 'local',
    repository: values.repository ?? process.env.GITHUB_REPOSITORY ?? DEFAULT_REPOSITORY,
    commitSha: values['commit-sha'],
    outputPath: values.output ?? DEFAULT_OUTPUT_PATH,
    githubOutput: Boolean(values['github-output']),
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const entry of result.report.gates) {
      const icon = entry.status === 'pass' ? 'PASS' : entry.status.toUpperCase();
      console.log(`[${icon}] ${entry.id} (${entry.durationMs}ms)`);
      for (const v of entry.violations) {
        console.error(`  - ${v.message}`);
      }
    }
    const passed = result.report.gates.filter(g => g.status === 'pass').length;
    const summary = `快速静态门禁${result.ok ? '全部通过' : '存在失败'}（${passed}/${result.report.gates.length}，SHA ${result.report.commitSha.slice(0, 12)}，报告：${result.reportPath}）。`;
    if (result.ok) console.log(summary);
    else console.error(summary);
  }

  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
