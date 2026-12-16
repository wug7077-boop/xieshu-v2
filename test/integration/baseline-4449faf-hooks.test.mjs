import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/baseline-4449faf.mjs', import.meta.url));

async function delayLockNotifications(directory, windowsToDelay) {
  // Deliver the selected lock notifications only once the worker has committed.
  const preload = path.join(directory, 'late-observer.mjs');
  await writeFile(preload, `
    import { Worker } from 'node:worker_threads';

    const emit = Worker.prototype.emit;
    const held = new WeakMap();
    let remaining = ${windowsToDelay};
    Worker.prototype.emit = function (event, message, ...args) {
      if (event === 'message' && message?.state === 'locked' && remaining > 0) {
        remaining--;
        held.set(this, message);
        return true;
      }
      if (event === 'message' && message?.state === 'committed' && held.has(this)) {
        emit.call(this, event, held.get(this));
        held.delete(this);
        setImmediate(() => emit.call(this, event, message, ...args));
        return true;
      }
      return emit.call(this, event, message, ...args);
    };
  `);
  return pathToFileURL(preload).href;
}

test('isolated Hook smoke reports every cold, hot and SQLite contention group from a special-character checkout', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xieshu-baseline-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const product = path.join(directory, 'revision#280?hooks');
  await exec('git', ['clone', '--quiet', '--local', root, product]);
  const revision = (await exec('git',['-C',root,'rev-parse','HEAD'])).stdout.trim();
  await exec('git',['-C',product,'checkout','--quiet','--detach',revision]);
  // Node resolves installed dependencies in the parent of this clean checkout.
  await symlink(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), 'dir');
  const trace = path.join(directory, 'inherited-git-trace');
  const registry = path.join(directory, 'inherited-registry.sqlite');
  const preload = await delayLockNotifications(directory, 1);
  const { stdout } = await exec(process.execPath, ['--import', preload, script, '--smoke', '--hooks-only', '--product', product], {
    timeout: 60_000,
    env: { ...process.env, TMPDIR: directory, GIT_TRACE: trace, XIESHU_PROJECT_STATE: registry, ORCA_DISPATCH_ID: 'must-be-scrubbed' },
  });
  const report = JSON.parse(stdout);
  assert.equal(report.dirty, false);
  assert.equal(report.formatVersion, 1);
  assert.equal(report.baseline, '4449fafa2b2ecc7e3fa64d185321b98f9a6c9486');
  assert.match(report.revision, /^[0-9a-f]{40}$/);
  assert.equal(report.revision, revision);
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
  assert.ok(hooks.contention.registry.IMMEDIATE['stop-guard-hook'].missedOverlap >= 1);
  for (const locks of Object.values(hooks.contention)) {
    assert.deepEqual(Object.keys(locks), ['IMMEDIATE', 'EXCLUSIVE']);
    for (const observers of Object.values(locks)) {
      assert.deepEqual(Object.keys(observers), [...hookNames, 'second-writer']);
      for (const row of Object.values(observers)) {
        oneSample(row);
        assert.equal(row.overlapped, hooks.samples);
        assert.ok(Number.isSafeInteger(row.missedOverlap) && row.missedOverlap >= 0);
      }
      assert.deepEqual(observers['second-writer'].outcomes, { committed: 1 });
    }
  }
});

test('a contention observer that always starts after release exhausts its overlap retries', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xieshu-baseline-missed-lock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const preload = await delayLockNotifications(directory, Infinity);
  const args = ['--import', preload, script, '--smoke', '--hooks-only', '--allow-dirty'];
  await assert.rejects(exec(process.execPath, args, {
    timeout: 60_000,
    env: { ...process.env, TMPDIR: directory },
  }), error => {
    assert.equal(error.code, 1, error.stderr);
    assert.match(error.stderr, /contention overlap retries exhausted/);
    assert.equal(error.stdout, '');
    return true;
  });
});
