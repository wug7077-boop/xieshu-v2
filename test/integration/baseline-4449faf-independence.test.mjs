import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/baseline-4449faf.mjs', import.meta.url));

test('independence report agrees with the actual S11 task entry evidence', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xieshu-baseline-independence-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { stdout } = await exec(process.execPath, [script, '--independence-only'], {
    timeout: 330_000, env: { ...process.env, TMPDIR: directory },
  });
  const report = JSON.parse(stdout);
  assert.equal(report.hooks, undefined);
  const { independence } = report;
  assert.equal(independence.status, 'passed');
  assert.equal(independence.network, 'private-loopback');
  assert.equal(independence.workbenchPort, 4328);
  assert.equal(independence.listener, 'absent-before-and-after');
  assert.equal(independence.entry, 'npm run task -- --issue 17');
  assert.equal(independence.revision, report.revision);
  assert.equal(independence.kernel, 'xieshu-daemon');
  assert.deepEqual(independence.adapters, ['Orca fixture', 'GitHub fixture', 'local Git remote']);
  const evidence = JSON.parse(await readFile(path.join(independence.evidenceDir, 'report.json'), 'utf8'));
  assert.equal(evidence.controllerCommit, report.revision);
  assert.equal(evidence.phaseAfterPublication, 'checking-ci');
  for (const key of ['creates', 'sessions', 'reviews', 'createPullRequests', 'checks']) {
    assert.equal(independence[key], 1);
    assert.equal(independence[key], evidence[key]);
  }
});
