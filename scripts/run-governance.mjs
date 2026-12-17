// 本机完整验收。静态入口独立保留，单测已包含内核加固套件。
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { runCheckGates } from './check-gates.mjs';
import { collectZeroDepRepoSnapshot } from './check-code-governance.mjs';

const { XIESHU_GATE_REPORT: output, XIESHU_GATE_RUN_ID: runId, XIESHU_REPOSITORY: repository,
  XIESHU_WORKTREE_DIGEST: worktreeDigest, ...env } = process.env;
if (!output || !runId || !repository || !worktreeDigest) throw new Error('请运行 xieshu governance run-gates --timing local-ci');
const { commitSha, planDigest, gatePlan } = collectZeroDepRepoSnapshot();
const { report } = runCheckGates({ repository, commitSha, env });
const gates = report.gates.map(g => ({ ...g, scope: gatePlan.scopes[g.id] }));

async function suite(ids, args) {
  const upstream = gates.find(g => g.status !== 'pass' && gatePlan.needs[ids[0]].includes(g.id));
  const start = performance.now();
  const passed = !upstream && await new Promise((resolve, reject) => {
    const proc = spawn('npm', args, { env, stdio: 'inherit' });
    proc.once('error', reject);
    proc.once('close', code => resolve(code === 0));
  });
  return ids.map(id => ({
    id, scope: gatePlan.scopes[id], durationMs: Math.round(performance.now() - start),
    skipped: Boolean(upstream), ...(upstream && { skipReason: 'blocked:' + upstream.id }),
    status: upstream ? 'skipped' : passed ? 'pass' : 'fail',
    violations: passed || upstream ? [] : [{ code: 'suite-failed', message: 'npm ' + args.join(' ') + ' 未通过' }],
  }));
}
const suites = await Promise.all([
  suite(['test', 'xieshu.orchestrator-hardening'], ['test']),
  suite(['test:integration'], ['run', 'test:integration']),
]);
gates.push(...suites.flat());
writeFileSync(output, JSON.stringify({ ...report, generatedAt: new Date().toISOString(), gates,
  execution: { version: 1, timing: 'local-ci', runId, attempt: 1, testedSha: commitSha, worktreeDigest, planDigest } }));
if (gates.some(g => g.status !== 'pass')) process.exitCode = 1;
