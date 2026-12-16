#!/usr/bin/env node
/**
 * Pure-Node micro-orchestrator experiment runner (zero Temporal CLI required).
 * Runs deterministic kernel scenarios in-process and writes manifest.json + report.html.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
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
const base = await commit(values.base ?? candidate + '^');
const stamp = new Date().toISOString();
const id = stamp.replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
const common = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
const out = path.resolve(values.out ?? path.join(common, 'experiments', id));
await mkdir(out, { recursive: true });

const startedAt = Date.now();
const testFiles = [
  'test/orchestrator-kernel.test.mjs',
  'test/orchestrator-e2e.test.mjs',
  'test/orchestrator-p0.test.mjs',
  'test/orchestration-board.test.mjs',
];

let status = 'completed';
let summary = '';
try {
  const { stdout } = await exec(process.execPath, ['--test', ...testFiles], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  summary = stdout.trim();
} catch (error) {
  status = 'failed';
  summary = [error.stdout, error.stderr, error.message].filter(Boolean).join('\n');
  process.exitCode = 1;
}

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
  scenarioSet: [
    'single-pr-delivery-lifecycle-and-merge-crash-recovery',
    'review-3-round-circuit-breaker-and-risk-acceptance',
    'invalid-ci-malformed-review-failed-run-and-default-daemon-recovery',
    'parent-multi-agent-parallel-and-cascade-cancel',
    'deploy-verify-env-lock-and-saga-rollback',
    'orchestration-board-custom-flow-and-isolation',
  ],
  sides: {
    candidate: {
      revision: candidate,
      status,
      summary,
      scenarios: {},
    },
  },
  comparisons: {},
};

const json = JSON.stringify(manifest, null, 2) + '\n';
for (const [name, body] of [['manifest.json', json], ['report.html', renderReport(manifest)]]) {
  await writeFile(path.join(out, name + '.tmp'), body);
  await rename(path.join(out, name + '.tmp'), path.join(out, name));
}
console.log(JSON.stringify({ id, status, out, durationMs: manifest.durationMs }));
