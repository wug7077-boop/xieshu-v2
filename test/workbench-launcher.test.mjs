import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import ExperimentRunner from '../packages/experiment-runner/src/index.mjs';
import { createLocalExperiment } from '../packages/experiment-runner/src/local-experiment.mjs';

const execFile = promisify(execFileCallback);

test('precommit dump-config passes the control endpoint and credential path to DSH', async t => {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'xieshu-dump-config-'));
  t.after(() => rm(bin, {recursive: true, force: true}));
  await writeFile(path.join(bin, 'dsh'), `#!/usr/bin/env node
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const [option, profile, mode] = process.argv.slice(2);
if (option !== '--profile' || mode !== '--dump-config') process.exit(2);
console.log(readFileSync(join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml'), 'utf8'));
`, {mode: 0o700});
  const api = 'http://127.0.0.1:54330';
  const credentialFile = path.join(bin, 'workbench.json');
  const token = 'launcher-test-placeholder';
  await writeFile(credentialFile, JSON.stringify({api, token}));
  const {stdout} = await execFile(process.execPath, ['bin/workbench.mjs', '--profile', 'precommit', '--dump-config'], {
    cwd: new URL('../', import.meta.url),
    env: {...process.env, PATH: bin + path.delimiter + process.env.PATH,
      XIESHU_COMMUNICATION_API: api, XIESHU_WORKBENCH_CREDENTIAL: credentialFile},
  });
  const plugin = JSON.parse(stdout).find(entry => entry.id === 'xieshu-v2-precommit-workbench');
  assert.equal(plugin.config.api, api);
  assert.equal(plugin.config.credentialFile, credentialFile);
  assert.ok(!stdout.includes(token));
});

test('observe dump-config forwards custom XIESHU_PROJECT_STATE to experiment-records statePath', async t => {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'xieshu-dump-state-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(path.join(bin, 'dsh'), `#!/usr/bin/env node
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const [option, profile, mode] = process.argv.slice(2);
if (option !== '--profile' || mode !== '--dump-config') process.exit(2);
console.log(readFileSync(join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml'), 'utf8'));
`, { mode: 0o700 });
  const customState = path.join(bin, 'custom-registry.sqlite');
  const { stdout: withState } = await execFile(process.execPath, ['bin/workbench.mjs', '--profile', 'observe', '--dump-config'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, XIESHU_PROJECT_STATE: customState },
  });
  const recordsWithState = JSON.parse(withState).find(entry => entry.id === 'xieshu-v2-experiment-records');
  assert.equal(recordsWithState.config.statePath, customState);

  const envWithoutState = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
  delete envWithoutState.XIESHU_PROJECT_STATE;
  const { stdout: withoutState } = await execFile(process.execPath, ['bin/workbench.mjs', '--profile', 'observe', '--dump-config'], {
    cwd: new URL('../', import.meta.url),
    env: envWithoutState,
  });
  const recordsWithoutState = JSON.parse(withoutState).find(entry => entry.id === 'xieshu-v2-experiment-records');
  assert.equal(recordsWithoutState.config.statePath, path.join(os.homedir(), '.local/state/xieshu/projects/registry.sqlite'));
});

test('AC3: workbench launcher unbinds from governance-worker and document-governance profile includes repo-governance', async t => {
  const launcherSource = await readFile(new URL('../bin/workbench.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(launcherSource, /startGovernanceWorker|governance-worker-process/);

  const bin = await mkdtemp(path.join(os.tmpdir(), 'xieshu-dump-docgov-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(path.join(bin, 'dsh'), `#!/usr/bin/env node
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const [option, profile, mode] = process.argv.slice(2);
if (option !== '--profile' || mode !== '--dump-config') process.exit(2);
console.log(readFileSync(join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml'), 'utf8'));
`, { mode: 0o700 });

  const { stdout } = await execFile(process.execPath, ['bin/workbench.mjs', '--profile', 'document-governance', '--dump-config'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
  });
  const patch = JSON.parse(stdout);
  assert.ok(patch.some(entry => entry.id === 'xieshu-v2-document-governance'));
  assert.ok(patch.some(entry => entry.id === 'xieshu-v2-repo-governance'));
});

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
    import { existsSync } from 'node:fs';
    import { randomUUID } from 'node:crypto';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== '--out') process.exit(9);
    const out = args[1];
    let count = 0;
    try { count = Number(await readFile(${JSON.stringify(countFile)}, 'utf8')); } catch {}
    count++;
    await writeFile(${JSON.stringify(countFile)}, String(count));
    while (existsSync('hold-run')) await new Promise(resolve => setTimeout(resolve, 10));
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


test('unloading during preparation prevents a stale launcher from spawning the CLI', async t => {
  const { repository, countFile } = await createFixtureRepository(t);
  const ctx = new Context();
  try {
    const fiber = await ctx.plugin(ExperimentRunner, { repository });
    const service = ctx.get('experimentRunner');
    const starting = service.start();
    const refused = assert.rejects(starting, { status: 404 });
    await fiber.dispose();
    await refused;
    assert.equal(ctx.get('experimentRunner'), undefined);
    await assert.rejects(service.start(), { status: 404 });
    await assert.rejects(readFile(countFile), { code: 'ENOENT' });
  } finally {
    await ctx.fiber.dispose();
  }
});

test('disposal drains an accepted CLI and a reloaded service shares it until its manifest is ready', async t => {
  const { repository, countFile } = await createFixtureRepository(t);
  const gate = path.join(repository, 'hold-run');
  await writeFile(gate, '');
  const ctx = new Context();
  try {
    const fiber = await ctx.plugin(ExperimentRunner, { repository });
    const original = ctx.get('experimentRunner');
    assert.equal((await original.start()).state, 'running');
    let disposed = false;
    const completion = fiber.dispose().then(() => { disposed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposed, false);
    assert.equal(ctx.get('experimentRunner'), undefined);
    await assert.rejects(original.start(), { status: 404 });

    await ctx.plugin(ExperimentRunner, { repository });
    const replacement = ctx.get('experimentRunner');
    assert.equal((await replacement.start()).state, 'running');
    await rm(gate);
    await completion;
    assert.match(replacement.status().runId, /^fixture-1-/);
    assert.equal(replacement.status().state, 'passed');
    assert.equal(await readFile(countFile, 'utf8'), '1');
    assert.equal((await replacement.start()).state, 'running');
    assert.match((await waitForStatus(replacement, 'failed')).runId, /^fixture-2-/);
  } finally {
    await rm(gate, { force: true });
    await ctx.fiber.dispose();
  }
});
