#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Approximate CPU weights (seconds on 4-vCPU CI runner) so LPT bin-packing avoids straggler shards.
// Unlisted test files default to weight 2 and are still guaranteed to be assigned deterministically.
const FILE_WEIGHTS = {
  'test/project-injection-uninstall-shell.test.mjs': 56,
  'test/issue-controller.test.mjs': 50,
  'test/github-initial-publication.test.mjs': 43,
  'test/communication-http.test.mjs': 43,
  'test/project-injection-uninstall-parsing.test.mjs': 39,
  'test/project-injection-authoritative.test.mjs': 29,
  'test/clarification-control.test.mjs': 28,
  'test/project-injection.test.mjs': 27,
  'test/project-git-hooks.test.mjs': 19,
  'test/clarification-hook.test.mjs': 19,
  'test/project-injection-codex-bindings.test.mjs': 19,
  'test/project-injection-uninstall-defaults.test.mjs': 18,
  'test/issue-delegation.test.mjs': 18,
  'test/architecture.test.mjs': 15,
  'test/stop-guard-hook.test.mjs': 15,
  'test/config-inspect.test.mjs': 14,
  'test/github-publish-recovery.test.mjs': 12,
  'test/config-migration.test.mjs': 11,
  'test/pretool-guard-hook.test.mjs': 10,
  'test/precommit-workbench-host.test.mjs': 10,
  'test/readonly-pages-host.test.mjs': 10,
  'test/gate-diagnostics-host.test.mjs': 9,
  'test/communication-issue.test.mjs': 8,
  'test/agent-profiles.test.mjs': 8,
  'test/replay-history.test.mjs': 8,
};

export function discoverUnitTests(dir = 'test') {
  return readdirSync(dir)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `${dir}/${name}`);
}

export function partitionUnitTests(files, totalShards, weights = FILE_WEIGHTS) {
  if (!Number.isSafeInteger(totalShards) || totalShards < 1) {
    throw new Error('totalShards must be a positive integer');
  }
  const bins = Array.from({ length: totalShards }, () => ({ load: 0, files: [] }));
  const ordered = [...files].sort((a, b) => {
    const diff = (weights[b] ?? 2) - (weights[a] ?? 2);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  for (const file of ordered) {
    let best = bins[0];
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].load < best.load) best = bins[i];
    }
    best.files.push(file);
    best.load += weights[file] ?? 2;
  }
  return bins.map(bin => ({ load: bin.load, files: bin.files.sort() }));
}

function main() {
  const shardIndex = Number(process.argv[2]);
  const totalShards = Number(process.argv[3]);
  if (!Number.isSafeInteger(totalShards) || totalShards < 1 ||
      !Number.isSafeInteger(shardIndex) || shardIndex < 1 || shardIndex > totalShards) {
    console.error('Usage: node scripts/run-unit-shard.mjs <shardIndex:1..N> <totalShards>');
    process.exit(2);
  }
  const allFiles = discoverUnitTests('test');
  const shards = partitionUnitTests(allFiles, totalShards);
  const shard = shards[shardIndex - 1];
  console.log(`Unit test shard ${shardIndex}/${totalShards}: ${shard.files.length} files (est. CPU weight ${shard.load}s)`);
  if (!shard.files.length) return;
  const result = spawnSync(process.execPath, ['--test', ...shard.files], { stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
