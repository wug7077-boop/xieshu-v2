import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/baseline-4449faf.mjs', import.meta.url));

test('isolated Hook smoke reports every cold, hot and SQLite contention group', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xieshu-baseline-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const trace = path.join(directory, 'inherited-git-trace');
  const registry = path.join(directory, 'inherited-registry.sqlite');
  const { stdout } = await exec(process.execPath, [script, '--smoke', '--hooks-only'], {
    timeout: 60_000,
    env: { ...process.env, TMPDIR: directory, GIT_TRACE: trace, XIESHU_PROJECT_STATE: registry, ORCA_DISPATCH_ID: 'must-be-scrubbed' },
  });
  const report = JSON.parse(stdout);
  assert.equal(report.formatVersion, 1);
  assert.equal(report.baseline, '4449fafa2b2ecc7e3fa64d185321b98f9a6c9486');
  assert.match(report.revision, /^[0-9a-f]{40}$/);
  assert.equal(report.independence, undefined);
  assert.deepEqual(JSON.parse(await readFile(report.reportPath, 'utf8')), report);
  assert.ok(report.reportPath.startsWith(directory + path.sep));
  await assert.rejects(access(trace), { code: 'ENOENT' });
  await assert.rejects(access(registry), { code: 'ENOENT' });

  const { hooks } = report;
  assert.equal(hooks.samples, 1);
  assert.equal(hooks.warmup, 8);
  assert.equal(hooks.journalMode, 'delete');
  assert.equal(hooks.lockHoldMs, 60);
  assert.equal(hooks.percentileMethod, 'nearest-rank');
  const expected = {
    'stop-guard-hook': 'block', 'pretool-guard-hook': 'deny',
    'git-hook-check': 'scope-block', 'clarification-hook': 'inject',
  };
  const hookNames = Object.keys(expected);
  assert.deepEqual(Object.keys(hooks.uncontended), hookNames);

  function oneSample(row) {
    assert.equal(row.n, 1);
    assert.ok(Number.isFinite(row.p50Ms) && row.p50Ms >= 0);
    assert.equal(row.p50Ms, row.p95Ms);
    assert.equal(row.p95Ms, row.p99Ms);
    assert.equal(Object.values(row.outcomes).reduce((total, count) => total + count, 0), 1);
  }

  for (const [name, samples] of Object.entries(hooks.uncontended)) {
    assert.deepEqual(Object.keys(samples), ['cold', 'hot']);
    for (const row of Object.values(samples)) {
      oneSample(row);
      assert.deepEqual(row.outcomes, { [expected[name]]: 1 });
    }
  }
  assert.deepEqual(Object.keys(hooks.contention), ['registry', 'claims']);
  for (const locks of Object.values(hooks.contention)) {
    assert.deepEqual(Object.keys(locks), ['IMMEDIATE', 'EXCLUSIVE']);
    for (const observers of Object.values(locks)) {
      assert.deepEqual(Object.keys(observers), [...hookNames, 'second-writer']);
      for (const row of Object.values(observers)) oneSample(row);
      assert.deepEqual(observers['second-writer'].outcomes, { committed: 1 });
    }
  }
});
