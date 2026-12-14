import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';

// Ordered longest-first (LPT) so concurrent execution and sharding minimize tail wall-clock time.
const scenarios = [
  ['issue-intake.mjs', 'review-unsent', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'unsent'}, 72],
  ['slice-pr-delivery.mjs', 'split-repair-lost-feedback', ['split-repair'], {XIESHU_SLICE_LOST_FEEDBACK_TRIAL: '1'}, 67],
  ['slice-pr-delivery.mjs', 'combined-pr', ['combined'], {}, 55],
  ['issue-intake.mjs', 'review-plugin-toggle', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'plugin-toggle'}, 36],
  ['issue-intake.mjs', 'managed-default-v2', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1'}, 35],
  ['issue-intake.mjs', 'review-paused', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'paused'}, 34],
  ['issue-intake.mjs', 'managed-intake-recovery', [], {}, 30],
  ['issue-intake.mjs', 'review-stale-head', [], {XIESHU_ISSUE_CORE_V2_TRIAL: '1', XIESHU_REVIEW_RECOVERY_TRIAL: 'stale-head'}, 13],
  ['issue-intake.mjs', 'managed-issue-revision', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'revision'}, 12],
  ['issue-intake.mjs', 'managed-pre-create-recovery', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'pre-create-recovery'}, 12],
  ['issue-intake.mjs', 'managed-hook-preflight', [], {XIESHU_ISSUE_ADMISSION_TRIAL: 'hook-preflight'}, 7],
];

function selectShard(allScenarios) {
  const shardFlagIndex = process.argv.indexOf('--shard');
  const raw = shardFlagIndex >= 0 ? process.argv[shardFlagIndex + 1] : process.env.XIESHU_ENTRYPOINTS_SHARD;
  if (!raw) return allScenarios;
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  const index = match ? Number(match[1]) : NaN;
  const total = match ? Number(match[2]) : NaN;
  if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(index) || index < 1 || index > total) {
    throw new Error(`Invalid delivery-entrypoints shard: ${raw}`);
  }
  const bins = Array.from({length: total}, () => ({load: 0, items: []}));
  for (const item of allScenarios) {
    let best = bins[0];
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].load < best.load) best = bins[i];
    }
    best.items.push(item);
    best.load += item[4];
  }
  return bins[index - 1].items;
}

const selectedScenarios = selectShard(scenarios);
const scratch = await mkdtemp(path.join(tmpdir(), 'xieshu-delivery-entrypoints-'));
const baseEnv = {...process.env, XIESHU_ISSUE_CORE_V2_TRIAL: '', XIESHU_REVIEW_RECOVERY_TRIAL: '', XIESHU_ISSUE_ADMISSION_TRIAL: ''};
delete baseEnv.XIESHU_DELIVERY_ENGINE;

const parsedConcurrency = Number(process.env.XIESHU_ENTRYPOINTS_CONCURRENCY);
const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const concurrency = Number.isSafeInteger(parsedConcurrency) && parsedConcurrency > 0
  ? Math.min(selectedScenarios.length, parsedConcurrency)
  : Math.min(selectedScenarios.length, Math.min(4, Math.max(2, cpus)));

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
  const queue = [...selectedScenarios];
  const failures = [];
  const workers = Array.from({length: Math.max(1, concurrency)}, async () => {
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
