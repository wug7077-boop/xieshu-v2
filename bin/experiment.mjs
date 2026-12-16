#!/usr/bin/env node
/**
 * Pure-Node micro-orchestrator experiment runner (zero Temporal CLI required).
 * Runs deterministic kernel scenarios in-process and writes manifest.json + report.html.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { run } from 'node:test';
import { kernelScenarios, passedKernelScenario } from '../src/lab/kernel-scenarios.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { renderReport } from '../src/lab/report.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({
  options: {
    base: { type: 'string' },
    candidate: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean' },
  },
});

if (values.help) {
  console.log('npm run experiment -- [--base <git-ref>] [--candidate <git-ref>] [--out <new-directory>]\n在纯 Node 微编排内核上运行确定性交付/协作/部署场景试验并输出 manifest.json + report.html。');
  process.exit(0);
}

const git = async (...args) => (await exec('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');

const controller = await commit('HEAD');
const candidate = await commit(values.candidate ?? 'HEAD');
if (candidate !== controller) throw new Error('候选必须是当前检出的 HEAD，不能将本次试验记到其他提交');
const base = await commit(values.base ?? candidate + '^');
const stamp = new Date().toISOString();
const id = stamp.replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
const out = path.resolve(values.out ?? path.join(common, 'experiments', id));
await mkdir(out, { recursive: true });

const startedAt = Date.now();
const tests = [];
const files = [...new Set(Object.values(kernelScenarios).map(spec => path.join(root, spec.file)))];
let successful = false;
for await (const { type, data } of run({ files, cwd: root })) {
  if (type === 'test:summary' && !data.file) successful = data.success;
  if (type !== 'test:pass' && type !== 'test:fail') continue;
  // Node reports a synthetic file-level pass when a file registers no tests.
  if (type === 'test:pass' && data.name === data.file) continue;
  const status = data.skip || data.todo ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed';
  const file = path.relative(root, data.file);
  tests.push({ file, name: data.name, status, error: data.details.error?.message });
}

const scenarios = {};
for (const [scenario, { file, prefix = '' }] of Object.entries(kernelScenarios)) {
  const matched = tests.filter(test => test.file === file && test.name.startsWith(prefix));
  const row = { scenario, file, tests: matched.map(({ name, status, error }) => ({ name, status, error })) };
  scenarios[scenario] = { ...row, verdict: passedKernelScenario(scenario, row) ? 'passed' : 'failed' };
}
const status = successful && Object.values(scenarios).every(row => row.verdict === 'passed') ? 'passed' : 'failed';
if (status !== 'passed') process.exitCode = 1;
const summary = tests.map(test => [test.status, test.name, test.error].filter(Boolean).join(' ')).join('\n');
const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
const repositoryUrl = GITHUB_REPOSITORY && 'https://github.com/' + GITHUB_REPOSITORY;
const actionsUrl = repositoryUrl && GITHUB_RUN_ID && GITHUB_RUN_ATTEMPT
  ? repositoryUrl + '/actions/runs/' + GITHUB_RUN_ID + '/attempts/' + GITHUB_RUN_ATTEMPT : undefined;

const manifest = {
  formatVersion: 2,
  id,
  startedAt: stamp,
  finishedAt: new Date().toISOString(),
  durationMs: Date.now() - startedAt,
  status,
  experimentCommit: controller,
  workflow: 'micro-orchestrator-kernel',
  environment: 'local-sqlite-micro-orchestrator',
  node: process.version,
  revisions: { base, candidate },
  baseSelection: process.env.XIESHU_BASE_SELECTION,
  repositoryUrl,
  actionsUrl,
  scenarioSet: Object.keys(scenarios),
  sides: { candidate: { commit: candidate, status, summary, scenarios } },
  comparisons: {},
};

const json = JSON.stringify(manifest, null, 2) + '\n';
for (const [name, body] of [['manifest.json', json], ['report.html', renderReport(manifest)]]) {
  await writeFile(path.join(out, name + '.tmp'), body);
  await rename(path.join(out, name + '.tmp'), path.join(out, name));
}
console.log(JSON.stringify({ id, status, out, durationMs: manifest.durationMs }));
