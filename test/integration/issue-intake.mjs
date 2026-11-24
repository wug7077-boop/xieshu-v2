// TEMPORAL_CLI=/path/to/temporal node test/integration/issue-intake.mjs /path/to/new-evidence-dir
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { git } from './publication-fixture.mjs';

const output = path.resolve(process.argv[2] ?? 'issue-intake-evidence');
await mkdir(output);
const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-intake-'));
const control = fileURLToPath(new URL('../../', import.meta.url));
const processes = new Set();
const repository = 'example/intake-trial';
let connection;
let passed = false;

async function until(what, probe, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(250);
  }
  throw Error('Timed out waiting for ' + what);
}

function start(program, args, options, log) {
  const fd = openSync(path.join(output, log), 'a');
  try {
    const child = spawn(program, args, { ...options, detached: true, stdio: ['ignore', fd, fd] });
    child.done = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    processes.add(child);
    return child;
  } finally {
    closeSync(fd);
  }
}

async function killGroup(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  await child.done;
  processes.delete(child);
}

// The outer experiment watchdog can cancel this harness while a held launch is still running.
async function interrupt() {
  await Promise.allSettled([...processes].map(killGroup));
  process.exit(143);
}
process.once('SIGTERM', interrupt);
process.once('SIGINT', interrupt);

async function cliBinding(log, matches) {
  const stdout = await readFile(path.join(output, log), 'utf8');
  return stdout.split('\n').filter(line => line.startsWith('{"workflowId":') && line.endsWith('}'))
    .map(line => JSON.parse(line)).find(matches);
}

async function executions(client) {
  const rows = [];
  for await (const row of client.workflow.list()) rows.push({ id: row.workflowId, runId: row.runId, type: row.type });
  return rows;
}

async function json(file, data) {
  await writeFile(path.join(output, file), JSON.stringify(data, null, 2) + '\n');
}

const trace = () => readFile(path.join(root, 'transport.jsonl'), 'utf8').then(s => s.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
async function trial() {
  const checkout = path.join(root, 'base');
  const bin = path.join(root, 'bin');
  await Promise.all([mkdir(checkout), mkdir(bin)]);
  await git(checkout, 'init', '-b', 'main');
  await git(checkout, 'config', 'user.name', 'Issue trial');
  await git(checkout, 'config', 'user.email', 'trial@example.invalid');
  await git(checkout, 'commit', '--allow-empty', '-m', 'Starting commit');
  const initialHead = await git(checkout, 'rev-parse', 'HEAD');
  await git(root, 'clone', '--bare', checkout, path.join(root, 'remote.git'));
  await git(checkout, 'update-ref', 'refs/remotes/origin/main', initialHead);
  await git(checkout, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  const profile = path.join(root, 'project.json');
  const managed = process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'managed';
  const checksAdmission = managed || process.env.XIESHU_ISSUE_ADMISSION_TRIAL === '1';
  const profileValue = {repository, baseBranch: 'main', workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: ['example.mjs'],
    ...(checksAdmission && !managed && {issueAdmission: 'required'})};
  await writeFile(profile, JSON.stringify(profileValue));
  const registry = path.join(root, 'managed.sqlite');
  if (managed) {
    const store = openProjectStore(registry);
    try { store.put({profile: profileValue, state: 'active', repositoryId: 17, workflowBlob: 'fixture-ci', onboardPlan: 'fixture-onboard'}); }
    finally { store.close(); }
  }
  await Promise.all(['gh', 'orca', 'git'].map(async name => {
    const file = path.join(bin, name);
    await copyFile(new URL('./issue-intake-transport.mjs', import.meta.url), file);
    await chmod(file, 0o755);
  }));
  await writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(root, 'transport.jsonl'), '');
  await writeFile(path.join(root, 'hold-response'), '');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const address = '127.0.0.1:' + port;
  start(process.env.TEMPORAL_CLI ?? 'temporal', ['server', 'start-dev', '--headless', '--port', String(port)], {}, 'temporal.log');
  connection = await Connection.connect({ address, connectTimeout: '30s' });
  const client = new Client({ connection });
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    TEMPORAL_ADDRESS: address, XIESHU_STATE_DIR: path.join(root, 'state'), ORCA_CLI_COMMAND: path.join(bin, 'orca'), ISSUE_TRIAL_DIR: root, ISSUE_TRIAL_GIT: execFileSync('which', ['git'], {encoding:'utf8'}).trim(),
    ...(managed && {XIESHU_PROJECT_STATE: registry}) };
  const launch = (issue, log) => start('npm', ['run', '--silent', 'task', '--', '--issue', String(issue), profile], { cwd: control, env }, log);
  async function project(log, ...args) {
    const process = start('npm', ['run', '--silent', 'project', '--', ...args], {cwd: control, env}, log);
    assert.equal((await process.done).code, 0);
    return JSON.parse(await readFile(path.join(output, log), 'utf8'));
  }

  const revision = process.env.XIESHU_EXPERIMENT_REVISION ?? await git(control, 'rev-parse', 'HEAD');
  assert.match(revision, /^[a-f0-9]{40}$/);
  const empty = launch('', 'empty.log');
  await until('the empty issue refusal', () => empty.exitCode !== null, 30_000);
  assert.notEqual(empty.exitCode, 0);
  const legacyUsage = 'TEMPORAL_ADDRESS=host:port npm run task -- <workflow-id> <orca-launch-receipt.json> [project.json] [issue-number]';
  if ((await readFile(path.join(output, 'empty.log'), 'utf8')).includes('Error: ' + legacyUsage)) {
    // Positively identify the old entrypoint by invoking the same valid request on it.
    const baseline = launch(17, 'unavailable.log');
    await until('the old task entrypoint refusal', () => baseline.exitCode !== null, 30_000);
    assert.notEqual(baseline.exitCode, 0);
    assert.ok((await readFile(path.join(output, 'unavailable.log'), 'utf8')).includes('Error: ' + legacyUsage));
    assert.deepEqual(await trace(), []);
    assert.deepEqual(await executions(client), []);
    await json('transport.json', []);
    const evidence = {status: 'unsupported', controllerCommit: revision, repository, issue: 17, exitCode: baseline.exitCode, creates: 0, sessions: 0, reason: 'task 接口要求已有 Orca 回执，工单尚不能发起登记'};
    await json('report.json', evidence);
    console.log(JSON.stringify(evidence));
    return;
  }
  const denied = [{ issue: '', exitCode: empty.exitCode }];
  for (const bad of [404, 18, 19, 20]) {
    const request = launch(bad, 'issue-' + bad + '.log');
    await until('refusal for issue ' + bad, () => request.exitCode !== null, 30_000);
    assert.notEqual(request.exitCode, 0);
    denied.push({ issue: bad, exitCode: request.exitCode });
  }
  assert.equal((await trace()).filter(row => row.action === 'create-request').length, 0);
  assert.deepEqual((await trace()).filter(row => row.action === 'read-issue').map(row => row.number), [404, 18, 19, 20]);
  if (checksAdmission) {
    if (managed) {
      const preview = await project('preview-missing.json', 'issue-preview', repository, '17');
      assert.equal(preview.status, 'needs-attention');
      assert.match(preview.reason, /缺少.*目标.*范围.*验收条件/);
      const enabled = await project('policy-required.json', 'issue-policy', repository, 'required');
      assert.equal(enabled.issuePolicy, 'required');
    }
    const incomplete = launch(17, 'incomplete.log');
    await until('the incomplete issue refusal', () => incomplete.exitCode !== null, 30_000);
    assert.notEqual(incomplete.exitCode, 0);
    assert.match(await readFile(path.join(output, 'incomplete.log'), 'utf8'), /缺少.*目标.*范围.*验收条件/);
    assert.deepEqual(await executions(client), []);
    assert.equal((await trace()).filter(row => row.action === 'create-request' || row.action === 'agent-launch-request').length, 0);
    if (managed) {
      const store = openProjectStore(registry, {readOnly:true});
      try { assert.deepEqual(store.operations(repository), []); }
      finally { store.close(); }
    }
    await writeFile(path.join(root, 'issue-body.md'), '## Problem Statement\nKeep the original intake\n## Implementation Decisions\nChange example.mjs only\n## Testing Decisions\n- AC1: published PR targets the original issue\n## Solution\nUse the existing adapter');
    if (managed) {
      const preview = await project('preview-ready.json', 'issue-preview', repository, '17');
      assert.equal(preview.status, 'ready');
      assert.deepEqual(Object.keys(preview.card.acceptanceItems), ['AC1']);
    }
  }
  const first = launch(17, 'first.log');
  const concurrent = launch(17, 'concurrent.log');
  // Both OS processes start before a response can reach either Worker.
  await until('a single externally committed worktree', async () => (await trace()).some(row => row.action === 'tree-and-session-created'));
  const ref = JSON.parse(await readFile(path.join(root, 'external-receipt.json'), 'utf8'));
  const advancedHead = await until('candidate worktree advance', async () => {
    const head = await git(ref.worktree.path, 'rev-parse', 'HEAD');
    return head !== initialHead && head;
  });
  const attached = await Promise.all(['first.log', 'concurrent.log'].map(log =>
    until('registration reported by ' + log, () => cliBinding(log, row => Boolean(row.registration)))));
  assert.equal(attached[0].registration, attached[1].registration);
  const before = await executions(client);
  await Promise.all([killGroup(first), killGroup(concurrent)]);
  if (managed) {
    const disabled = await project('policy-off.json', 'issue-policy', repository, 'off');
    assert.equal(disabled.issuePolicy, 'off');
    const paused = await project('project-paused.json', 'pause', repository);
    assert.equal(paused.state, 'paused');
  }
  if (checksAdmission) await writeFile(path.join(root, 'issue-body.md'), 'Edited after registration. This version lacks the required sections.');
  if (process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'resume-legacy') {
    const priorProfile = JSON.parse(await readFile(profile, 'utf8'));
    await writeFile(profile, JSON.stringify({...priorProfile, issueAdmission: 'required'}));
  }
  await rm(path.join(root, 'hold-response'));
  launch(17, 'restarted.log');
  // A missed heartbeat expires the single-attempt launch after the owning Worker dies.
  const child = await until('the bound single-PR Workflow', async () => (await executions(client)).find(run => run.type === 'autoSinglePr'));
  const handle = client.workflow.getHandle(child.id, child.runId);
  const state = await until('the original delivery accepting candidate reads', async () => {
    try { return await handle.query('state'); } catch { return null; }
  });
  assert.equal(state.phase, 'discovering-candidate');
  launch(17, 'repeated.log');
  const repeat = await until('the repeated CLI returning the existing binding',
    () => cliBinding('repeated.log', row => row.workflowId === child.id && row.workspace === ref.worktree.identity.key));
  // Wait until the restarted delivery actually observes its session through the real Activity.
  const initialHistory = await until('readCandidate completion', async () => {
    const history = await handle.fetchHistory();
    return history.events.some(event => event.activityTaskCompletedEventAttributes) && history;
  });
  const startEvent = initialHistory.events[0];
  const input = JSON.parse(Buffer.from(startEvent.workflowExecutionStartedEventAttributes.input.payloads[0].data).toString());
  assert.equal(input.workflowId, child.id);
  assert.equal(input.issue, 17);
  assert.equal(input.repository, repository);
  assert.equal(input.baseSha, initialHead);
  assert.equal(input.workspaceIdentity, ref.worktree.identity.key);
  assert.equal(input.sessionId, ref.launch.outcome.sessionId);
  const after = await executions(client);
  assert.equal(after.filter(run => run.type === 'autoSinglePr').length, 1);
  const registration = before.find(run => run.id === startEvent.workflowExecutionStartedEventAttributes.parentWorkflowExecution?.workflowId);
  assert.ok(registration, 'The resumed delivery must be a child of the original registration');
  assert.ok(after.some(run => run.id === registration.id && run.runId === registration.runId));
  await writeFile(path.join(root, 'report-candidate'), '');
  const delivered = await until('the original delivery confirming the new PR', async () => {
    const observed = await handle.query('state');
    assert.notEqual(observed.phase, 'reconciliation-required', 'PR binding failed for this real project profile: ' + JSON.stringify(observed));
    return observed.phase === 'checking-ci' && observed.pr === 37 && observed;
  });
  const history = await handle.fetchHistory();
  const parentHistory = await client.workflow.getHandle(registration.id, registration.runId).fetchHistory();
  if (checksAdmission) {
    const registrationInput = JSON.parse(Buffer.from(parentHistory.events[0].workflowExecutionStartedEventAttributes.input.payloads[0].data).toString());
    assert.match(registrationInput.issueCard.revision, /^[a-f0-9]{64}$/);
    assert.match(ref.prompt, /Keep the original intake/);
    assert.match(ref.prompt, /published PR targets the original issue/);
    assert.ok(ref.prompt.includes(registrationInput.issueCard.revision));
    assert.doesNotMatch(ref.prompt, /Edited after registration/);
    if (managed) {
      const preview = JSON.parse(await readFile(path.join(output, 'preview-ready.json'), 'utf8'));
      assert.deepEqual(registrationInput.issueCard, preview.card);
    }
    await json('issue-card.json', registrationInput.issueCard);
    await json('original-brief.json', {prompt: ref.prompt});
    const {createLiveDeliverySource} = await import('../../packages/experiment-records/src/live-deliveries.mjs');
    const view = createLiveDeliverySource({address});
    try {
      const event = await view.event(child.id, '1', registration.runId);
      assert.equal(event.fields.issueRevision, registrationInput.issueCard.revision);
      await json('workbench-event-1.json', event);
    } finally { await view.close(); }
  }
  const ledger = await trace();
  assert.equal(ledger.filter(row => row.action === 'create-request').length, 1);
  assert.equal(ledger.filter(row => row.action === 'tree-and-session-created').length, 1);
  assert.equal(ledger.filter(row => row.action === 'git-push').length, 1);
  assert.deepEqual(ledger.filter(row => row.action === 'create-pr'), [{ action: 'create-pr', pr: 37, sha: advancedHead, closes: ['Closes #17'] }]);
  assert.equal(delivered.sha, advancedHead);
  const evidence = { status: 'passed', controllerCommit: revision, repository, issue: 17, rejected: denied,
    registration, delivery: child, registrationBeforeInterrupt: before, concurrentRegistrations: attached, duplicateBinding: repeat, phase: state.phase,
    workspaceIdentity: input.workspaceIdentity, branch: input.branch, sessionId: input.sessionId, initialHead, advancedHead,
    creates: 1, sessions: 1, pr: delivered.pr, candidateSha: delivered.sha, createPullRequests: 1, phaseAfterPublication: delivered.phase, initialReadCheckpointEvent: String(initialHistory.events.find(event => event.activityTaskCompletedEventAttributes).eventId), temporalStartEvent: String(startEvent.eventId), precondition: 'native create applied; response held until both original CLI process groups were killed' };
  await Promise.all([json('report.json', evidence), json('parent-history.json', parentHistory), json('delivery-history.json', history), json('transport.json', ledger)]);
  console.log(JSON.stringify(evidence));
}

try {
  await trial();
  passed = true;
} finally {
  await connection?.close();
  for (const child of processes) await killGroup(child);
  if (passed) await rm(root, { recursive: true, force: true });
  else await appendFile(path.join(output, 'failure.txt'), 'Trial worktree and transport ledger: ' + root + '\n');
}
