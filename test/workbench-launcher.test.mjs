import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLocalExperiment } from '../packages/experiment-records/src/local-experiment.mjs';

const execFile = promisify(execFileCallback);

async function waitForStatus(launcher, expected) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = launcher.status();
    if (value.state === expected) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`launcher did not reach ${expected}: ${JSON.stringify(launcher.status())}`);
}

async function createFixtureRepository(t) {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'local-experiment-repo-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  await execFile('git', ['init', '--quiet'], { cwd: repository });
  await mkdir(path.join(repository, 'bin'));
  const countFile = path.join(repository, 'launch-count');
  await writeFile(path.join(repository, 'bin', 'experiment.mjs'), `
    import { mkdir, readFile, writeFile } from 'node:fs/promises';
    import { randomUUID } from 'node:crypto';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== '--out') process.exit(9);
    const out = args[1];
    let count = 0;
    try { count = Number(await readFile(${JSON.stringify(countFile)}, 'utf8')); } catch {}
    count++;
    await writeFile(${JSON.stringify(countFile)}, String(count));
    await mkdir(path.dirname(out), { recursive: true });
    await mkdir(out, { recursive: false });
    const status = count === 2 ? 'failed' : 'passed';
    await writeFile(out + '/manifest.json', JSON.stringify({ id: 'fixture-' + count + '-' + randomUUID(), status }));
    process.exitCode = status === 'passed' ? 0 : 1;
  `);
  return { repository, countFile };
}

test('uses the configured checkout, serializes one active run, and permits a new run after pass or failure', async t => {
  const { repository, countFile } = await createFixtureRepository(t);
  const launcher = createLocalExperiment(repository);
  assert.deepEqual(launcher.status(), { state: 'idle' });

  const firstStart = launcher.start();
  const overlappingStart = await launcher.start();
  assert.equal(overlappingStart.state, 'running');
  const first = await waitForStatus(launcher, 'passed');
  await firstStart;
  assert.match(first.runId, /^fixture-1-/);

  const secondStart = await launcher.start();
  assert.equal((await secondStart).state, 'running');
  const second = await waitForStatus(launcher, 'failed');
  assert.match(second.runId, /^fixture-2-/);
  assert.match(second.message, /npm run experiment/);

  const thirdStart = await launcher.start();
  assert.equal((await thirdStart).state, 'running');
  const third = await waitForStatus(launcher, 'passed');
  assert.match(third.runId, /^fixture-3-/);
  assert.notEqual(first.runId, second.runId);
  assert.notEqual(second.runId, third.runId);
  assert.equal(await readFile(countFile, 'utf8'), '3');
  assert.deepEqual(JSON.parse(JSON.stringify(launcher.status())), third);
});

test('allows browsing a trusted temporary repository that has no experiment CLI', async t => {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'local-experiment-no-cli-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  await execFile('git', ['init', '--quiet'], { cwd: repository });
  const launcher = createLocalExperiment(repository);
  assert.deepEqual(launcher.status(), { state: 'idle' });
  const result = await launcher.start();
  assert.equal(result.state, 'failed');
  assert.match(result.message, /暂时不能启动本地试验/);
  assert.equal(result.runId, undefined);
});

test('requires an absolute trusted repository path', () => {
  assert.throws(() => createLocalExperiment('relative/repository'), /absolute path/);
});
