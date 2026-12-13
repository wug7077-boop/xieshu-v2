import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';

// Ordered longest-first (LPT) so concurrent execution minimizes tail wall-clock time.
const scenarios = [
  ['slice-pr-delivery.mjs', 'split-repair-lost-feedback', ['split-repair'], {XIESHU_SLICE_LOST_FEEDBACK_TRIAL: '1'}],
  ['slice-pr-delivery.mjs', 'combined-pr', ['combined'], {}],
  ['issue-intake.mjs', 'review-plugin-toggle', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'plugin-toggle'}],
  ['issue-intake.mjs', 'managed-default-v2', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1'}],
  ['issue-intake.mjs', 'review-paused', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'paused'}],
  ['issue-intake.mjs', 'managed-intake-recovery', [], {}],
  ['issue-intake.mjs', 'review-stale-head', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'stale-head'}],
  ['issue-intake.mjs', 'managed-issue-revision', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'revision'}],
  ['issue-intake.mjs', 'managed-hook-preflight', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'hook-preflight'}],
];

const scratch = await mkdtemp(path.join(tmpdir(), 'xieshu-delivery-entrypoints-'));
const baseEnv = {...process.env, XIESHU_ISSUE_CORE_V2_TRIAL: '', XIESHU_REVIEW_RECOVERY_TRIAL: '', XIESHU_ISSUE_ADMISSION_TRIAL: ''};
delete baseEnv.XIESHU_DELIVERY_ENGINE;

const parsedConcurrency = Number(process.env.XIESHU_ENTRYPOINTS_CONCURRENCY);
const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const concurrency = Number.isSafeInteger(parsedConcurrency) && parsedConcurrency > 0
  ? Math.min(scenarios.length, parsedConcurrency)
  : Math.min(scenarios.length, Math.min(4, Math.max(2, cpus)));

const active = new Set();
const terminate = (signal = 'SIGTERM') => {
  for (const child of active) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    const target = process.platform !== 'win32' ? -child.pid : child.pid;
    try { process.kill(target, signal); } catch {}
  }
};
const onSignal = signal => {
  terminate(signal);
  process.exit(signal === 'SIGINT' ? 130 : 143);
};
process.once('SIGTERM', onSignal);
process.once('SIGINT', onSignal);

function runScenario([script, name, args, env]) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32';
    const child = spawn(
      process.execPath,
      [path.join('test/integration', script), path.join(scratch, name), ...args],
      {env: {...baseEnv, ...env}, detached, stdio: ['ignore', 'pipe', 'pipe']},
    );
    active.add(child);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', error => {
      active.delete(child);
      reject(error);
    });
    child.once('close', (code, signal) => {
      active.delete(child);
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (output) process.stdout.write(output.endsWith('\n') ? output : output + '\n');
      if (code !== 0) {
        reject(new Error(`Delivery entrypoint ${name} failed (${elapsedSec}s): ${signal ?? code}`));
      } else {
        resolve({name, elapsedSec});
      }
    });
  });
}

try {
  const queue = [...scenarios];
  const failures = [];
  const workers = Array.from({length: concurrency}, async () => {
    while (queue.length && !failures.length) {
      const next = queue.shift();
      try {
        await runScenario(next);
      } catch (error) {
        failures.push(error);
        terminate('SIGTERM');
      }
    }
  });
  await Promise.all(workers);
  if (failures.length) throw failures[0];
} catch (error) {
  console.error('Evidence directory:', scratch);
  throw error;
} finally {
  process.removeListener('SIGTERM', onSignal);
  process.removeListener('SIGINT', onSignal);
  terminate('SIGTERM');
}
await rm(scratch, {recursive: true, force: true});
