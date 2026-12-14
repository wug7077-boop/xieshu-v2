#!/usr/bin/env node
import { spawn } from 'node:child_process';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SUITES = [
  'test/integration/delivery-entrypoints.mjs',
  'test/integration/delivery-core-v2.mjs',
  'test/integration/issue-continuation.mjs',
  'test/integration/read-only-acceptance.mjs',
];

function parsePositiveInt(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function suiteCommand(spec) {
  const match = /^(.+\.mjs):(\d+\/\d+)$/.exec(spec);
  return match ? [match[1], '--shard', match[2]] : [spec];
}

function runOne(suite, env, active) {
  const startedAt = Date.now();
  return new Promise(resolve => {
    const detached = process.platform !== 'win32';
    const child = spawn(process.execPath, suiteCommand(suite), {
      env,
      detached,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    active.add(child);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const finish = (code, signal, error) => {
      active.delete(child);
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      const ok = !error && code === 0;
      const status = ok ? 'PASS' : 'FAIL';
      const detail = error ? error.message : signal ? `signal ${signal}` : `exit ${code}`;
      const header = `\n=== [${status}] ${suite} (${elapsedSec}s${ok ? '' : `, ${detail}`}) ===\n`;
      process.stdout.write(header);
      if (output) process.stdout.write(output.endsWith('\n') ? output : output + '\n');
      resolve({ suite, ok, code, signal, error, elapsedMs: Date.now() - startedAt });
    };
    child.once('error', error => finish(null, null, error));
    child.once('close', (code, signal) => finish(code, signal, null));
  });
}

function terminateChildren(active, signal = 'SIGTERM') {
  for (const child of active) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    const target = process.platform !== 'win32' ? -child.pid : child.pid;
    try { process.kill(target, signal); } catch {}
  }
}

export async function runIntegrationSuites(suites = DEFAULT_SUITES, env = process.env) {
  const queue = [...suites];
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const maxConcurrency = parsePositiveInt(env.XIESHU_INTEGRATION_CONCURRENCY) ?? Math.min(3, Math.max(2, cpus));
  const concurrency = Math.min(queue.length, maxConcurrency);
  const entrypointsConcurrency = parsePositiveInt(env.XIESHU_ENTRYPOINTS_CONCURRENCY) ??
    (queue.length > 1 ? Math.max(2, Math.min(3, maxConcurrency)) : Math.min(4, Math.max(2, cpus)));
  const childEnv = { ...env, XIESHU_ENTRYPOINTS_CONCURRENCY: String(entrypointsConcurrency) };
  const active = new Set();
  const results = [];
  const startedAt = Date.now();

  const onSignal = signal => {
    terminateChildren(active, signal);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  try {
    console.log(`Running ${queue.length} integration suite(s) with concurrency ${concurrency}...`);
    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const suite = queue.shift();
        results.push(await runOne(suite, childEnv, active));
      }
    });
    await Promise.all(workers);
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    terminateChildren(active, 'SIGTERM');
  }

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const failed = results.filter(item => !item.ok);
  console.log(`\nIntegration summary (${totalSec}s): ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length) {
    console.error('Failed integration suites: ' + failed.map(item => item.suite).join(', '));
    return false;
  }
  return true;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const suites = args.length ? args : DEFAULT_SUITES;
  const ok = await runIntegrationSuites(suites);
  if (!ok) process.exitCode = 1;
}
