// TEMPORAL_CLI=/path/to/temporal node test/integration/issue-intake.mjs /path/to/new-evidence-dir --experiment
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { readWorktreeWriter } from '../../src/agents/writer-claims.mjs';
import { issueTaskId, taskApprovalFile } from '../../src/domain/issue-task.mjs';
import { buildMergeApprovalRecord } from '../../src/domain/merge-approval.mjs';
import { projectDigest } from '../../src/domain/project.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { registerIssueTask } from '../../src/control/run-issue-task.mjs';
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
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      if (error.cause?.code !== 9 || !error.cause.details?.includes('no poller seen for task queue recently')) throw error;
    }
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
const offlinePorts = [4328, 4330];
async function assertDeliveryPortsOffline() {
  await Promise.all(offlinePorts.map(async port => {
    const socket = createConnection({host: '127.0.0.1', port});
    try { await assert.rejects(once(socket, 'connect'), {code: 'ECONNREFUSED'}, `Expected no listener on loopback port ${port}`); }
    finally { socket.destroy(); }
  }));
}

async function setProjectConfig(project, artifact, field, value) {
  const view = await project(artifact + '-before.json', 'config', 'show', '--repository', repository, '--json');
  return project(artifact + '.json', 'config', 'set', '--repository', repository,
    '--expected-revision', String(view.revision), '--operation-key', artifact, field + '=' + value);
}

async function checkVersionedDelivery({client, launch, project, registry, revision, env}) {
  assert.ok(!env.XIESHU_DELIVERY_ENGINE, 'The managed v2 trial exercises the default engine');
  await assertDeliveryPortsOffline();
  const {REVIEW_REPORT_SUBJECT} = await import('../../src/domain/issue-review.mjs');
  await writeFile(path.join(root, 'issue-body.md'), '## Problem Statement\nUse the versioned delivery core\n## Implementation Decisions\nChange example.mjs only\n## Testing Decisions\n- AC1: publish the verified candidate\n## Solution\nUse the existing adapter');
  await rm(path.join(root, 'hold-response'));
  const recoveryTrial = process.env.XIESHU_REVIEW_RECOVERY_TRIAL;
  if (recoveryTrial === 'plugin-toggle') {
    await setProjectConfig(project, 'review-config-initial', 'review.dispatchEnabled', true);
  }
  const preload = path.join(root, 'review-reservation-fault.mjs');
  const busyMarker = path.join(root, 'review-reservation-busy');
  await writeFile(preload, `import { DatabaseSync } from 'node:sqlite';
import { existsSync, writeFileSync } from 'node:fs';
const original = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const marker = ${JSON.stringify(busyMarker)};
  if (sql === 'BEGIN IMMEDIATE' && new Error().stack.includes('at reserve (') &&
      new Error().stack.includes('/issue-delegation.mjs:') && !existsSync(marker)) {
    writeFileSync(marker, 'busy');
    throw Object.assign(new Error('Injected busy at review reservation BEGIN IMMEDIATE'), {errcode: 5});
  }
  return original.call(this, sql);
};
`);
  const child = launch(17, 'v2-first.log', {...env,
    ...(!recoveryTrial && {NODE_OPTIONS: [env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ')})});
  const store = openProjectStore(registry);
  try {
    const threadId = issueTaskId(repository, 17);
    const workflowId = threadId + '-intake';
    const reservation = await until('original v2 Run reservation', () => {
      const row = store.operation(repository, workflowId);
      return row?.runId && row;
    });
    assert.equal(reservation.engineVersion, 'v2');
    assert.equal(reservation.intakeRequest.engineVersion, 'v2');
    const handle = client.workflow.getHandle(workflowId, reservation.runId);
    await until('writer workspace', async () => (await trace()).some(row => row.action === 'tree-and-session-created'));
    await writeFile(path.join(root, 'report-candidate'), '');
    if (recoveryTrial === 'paused') {
      await until('recovered substage is blocked while paused', async () => {
        const state = await handle.query('state');
        return state.verdict === 'read-unavailable' && state.reason === 'delivery-project-paused';
      });
      assert.equal((await trace()).filter(row => row.action === 'review-start').length, 0);
      assert.equal(store.get(repository).state, 'paused');
      store.put({...store.get(repository), state: 'active'});
    }
    if (recoveryTrial === 'plugin-toggle') {
      await until('review dispatch backs off while the plugin is disabled', async () => {
        const state = await handle.query('state');
        return state.verdict === 'wait' && state.reason === 'review-disabled';
      });
      assert.ok((await trace()).some(row => row.action === 'review-plugin-disabled-before-launch'));
      assert.ok(!(await trace()).some(row => row.action === 'review-start'));
      const [delegation] = store.issueDelegations(threadId);
      const {operation} = await readWorktreeWriter(delegation.target.path, {repository, workspaceIdentity: delegation.target.identity});
      assert.equal(operation.operationId, delegation.operationId);
      assert.equal(operation.launchState, 'reserved');
      const settings = await setProjectConfig(project, 'review-config-restored', 'review.dispatchEnabled', true);
      assert.equal(settings.effective.review.dispatchEnabled, true);
    }
    const review = await until('original v2 review assignment', () => store.issueDelegations(threadId)
      .find(record => record.assignee && record.deliveryGateKey));
    const {runId, taskId, dispatchId, sessionId} = review.assignee;
    const sha = review.scope.baseSha;
    const firstTree = (await trace()).find(row => row.action === 'review-tree');
    if (recoveryTrial === 'stale-head') {
      assert.notEqual(sha, firstTree.sha);
      assert.ok(!(await trace()).some(row => row.action === 'review-start' && row.sha === firstTree.sha));
    }
    const inbox = [];
    if (!recoveryTrial) {
      assert.equal(await readFile(busyMarker, 'utf8'), 'busy');
      assert.ok(store.transitionEvents(threadId, reservation.runId).some(row =>
        row.payload.state.verdict === 'read-unavailable' && row.payload.state.reason === 'review-reservation-unavailable'));
      assert.equal(store.gateIntents({instanceId: reservation.runId, stage: 'pre-publish', targetSha: sha})
        .filter(intent => intent.gateId === 'review-dispatch').length, 1);
      // A runtime failure alone must never satisfy the offline review gate or cause a second dispatch.
      const from = 'orca_session_id:' + sessionId;
      inbox.push({id: 'v2-review-alert', sequence: 1, run_id: runId, to_handle: 'run:' + runId,
        from_handle: from, sender_pane_key: null, type: 'escalation', subject: 'Worker stopped on an error without reporting',
        payload: JSON.stringify({taskId, dispatchId, handle: from, sessionId, turnOutcome: 'failure', failureKind: 'providerResponseFailed'})});
      await writeFile(path.join(root, 'review-inbox.json'), JSON.stringify(inbox));
      await until('offline review still pending after an escalation', async () => {
        if (!(await trace()).some(row => row.action === 'review-alert-only')) return false;
        const state = await handle.query('state');
        return state.verdict === 'wait' && state.reason === 'review-pending';
      });
      assert.ok(!(await trace()).some(row => row.action === 'create-pr'));
      assert.ok(!store.communicationEvents(threadId).some(event => ['worker.alerted', 'review.reported'].includes(event.type)));
    }
    if (recoveryTrial === 'unsent') await writeFile(path.join(root, 'review-ci-pass'), sha);
    await writeFile(path.join(root, 'review-inbox.json'), JSON.stringify([...inbox, {
      id: 'v2-review-mail', sequence: inbox.length + 1, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + sessionId, type: 'worker_done', subject: REVIEW_REPORT_SUBJECT,
      payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      body: JSON.stringify({delegationId: review.operationId, sessionId, sha, findings: [],
        checks: [{criterion: 'AC1', result: 'passed', evidence: sha + ':example.mjs'}]}),
    }]));
    const published = await until('publication with 4330 unavailable', async () => {
      const state = await handle.query('state');
      return state.publicationConfirmed && state.pr === 37 &&
        (recoveryTrial !== 'unsent' || state.phase === 'awaiting-approval') && state;
    });
    assert.equal(published.sha, sha);
    assert.equal(store.threadDriveSnapshot(threadId), null);
    assert.equal(store.transitionEvents(threadId, reservation.runId).length, published.publishedSequence);
    const merge = recoveryTrial === 'unsent' && await holdMergeBeforeWrite({handle, store, threadId, published, env});
    await killGroup(child);
    if (merge) await rm(path.join(root, 'hold-merge-read'));

    launch(17, 'v2-resumed.log');
    const resumed = await until('same v2 Run resumed after worker exit', () => cliBinding('v2-resumed.log', row => row.engineVersion === 'v2'));
    assert.equal(resumed.runId, reservation.runId);
    if (merge) {
      await until('automatic recovery after pre-merge outage', async () => (await handle.describe()).status.name === 'COMPLETED');
      const result = await handle.result();
      assert.equal(result.phase, 'merged');
      assert.equal(result.continuation.runId, reservation.runId);
      assert.equal(result.mergeSha, 'e'.repeat(40));
      assert.equal(result.sha, sha);
      assert.equal(result.pr, 37);
      const confirmed = store.gateIntent(merge.operationKey);
      assert.equal(confirmed.state, 'confirmed');
      assert.equal(confirmed.receipt.mergeSha, result.mergeSha);
    }
    const runs = await executions(client);
    assert.deepEqual(runs, [{id: workflowId, runId: reservation.runId, type: 'deliveryCoreV2'}]);
    const history = await handle.fetchHistory();
    const activities = history.events.flatMap(event => event.activityTaskScheduledEventAttributes?.activityType?.name ?? []);
    assert.ok(activities.includes('watchGate') || activities.includes('evaluateGate'));
    assert.ok(!activities.includes('watchIssueContinuation'));
    const ledger = await trace();
    assert.equal(ledger.filter(row => row.action === 'create-pr').length, 1);
    assert.equal(ledger.filter(row => row.action === 'review-tree').length, recoveryTrial === 'stale-head' ? 2 : 1);
    assert.equal(ledger.filter(row => row.action === 'review-start').length, 1);
    if (recoveryTrial === 'unsent') {
      assert.deepEqual(ledger.filter(row => /^review-(tree|start)(-unsent)?$/.test(row.action))
        .map(row => [row.action, row.sha]), [
        ['review-tree-unsent', sha], ['review-tree', sha], ['review-start-unsent', sha], ['review-start', sha],
      ]);
      assert.equal(store.issueDelegations(threadId).length, 1);
      assert.equal(store.operation(repository, workflowId).runId, reservation.runId);
      const intents = store.gateIntents({instanceId: reservation.runId, stage: 'pre-publish', targetSha: sha})
        .filter(intent => intent.gateId === 'review-dispatch');
      assert.equal(intents.length, 1);
      assert.equal(intents[0].state, 'confirmed');
      assert.equal(intents[0].operationKey, review.deliveryGateKey);
      assert.equal(intents[0].receipt.operationId, review.operationId);
      const retries = store.transitionEvents(threadId, reservation.runId).map(row => row.payload.state)
        .filter(state => state.verdict === 'read-unavailable').map(state => state.reason);
      assert.ok(retries.includes('review-tree refused before dispatch'));
      assert.ok(retries.includes('review-start refused before dispatch'));
      const mergeCalls = history.events.filter(event => {
        const attrs = event.activityTaskScheduledEventAttributes;
        return ['dispatchGateOnce', 'reconcileGateByOriginalKey'].includes(attrs?.activityType.name) &&
          decodeInput(attrs.input).gate.id === 'merge-candidate';
      });
      assert.deepEqual(mergeCalls.map(({activityTaskScheduledEventAttributes: attrs}) =>
        [attrs.activityType.name, decodeInput(attrs.input, 1)]), [
        ['dispatchGateOnce', merge.operationKey], ['dispatchGateOnce', merge.operationKey],
      ]);
      assert.ok(history.events.some(event => event.timerFiredEventAttributes &&
        Number(event.timerFiredEventAttributes.startedEventId) > Number(mergeCalls[0].eventId) &&
        Number(event.eventId) < Number(mergeCalls[1].eventId)));
      assert.equal(ledger.filter(row => row.action === 'rerun-post').length, 1);
      assert.deepEqual(ledger.filter(row => row.action === 'merge-put'), [{action: 'merge-put', sha}]);
      const {Worker} = await import('@temporalio/worker');
      await Worker.runReplayHistory({workflowsPath: path.join(control, 'src/engine/delivery-core-v2.ts')}, history, workflowId);
    }
    await assertDeliveryPortsOffline();
    const report = {status: 'passed', controllerCommit: revision, engineVersion: 'v2', runId: reservation.runId,
      offlinePorts,
      pr: 37, sha, reviewRecovery: recoveryTrial || 'reservation-busy', transitionCount: store.transitionEvents(threadId, reservation.runId).length,
      ...(merge && {mergeRecovery: {operationKey: merge.operationKey, phase: 'merged', reruns: 1, puts: 1, replay: 'passed'}}),
      communicationApi: env.XIESHU_COMMUNICATION_API};
    await Promise.all([json('report.json', report), json('delivery-history.json', history), json('transport.json', ledger)]);
    console.log(JSON.stringify(report));
  } finally { store.close(); }
}

const decodeInput = (container, index = 0) => JSON.parse(Buffer.from(container.payloads[index].data).toString());

async function holdMergeBeforeWrite({handle, store, threadId, published, env}) {
  const {runId, pr, sha} = published;
  const approval = {repository, pr, sha, decisionId: 'recovery-approval', source: 'local trial'};
  await writeFile(taskApprovalFile(env.XIESHU_STATE_DIR, threadId),
    JSON.stringify(buildMergeApprovalRecord({workflowId: threadId, ...approval})), {flag: 'wx'});
  assert.equal((await handle.executeUpdate('approve', {args: [approval]})).status, 'accepted');
  const waiting = await until('merge preflight backoff', async () => {
    const state = await handle.query('state');
    return state.gateId === 'merge-candidate' && state.verdict !== 'pass' && state;
  });
  assert.equal(waiting.verdict, 'read-unavailable');
  assert.equal(waiting.reason, '合并前核对暂不可用，尚未发送合并请求');
  const intents = store.gateIntents({instanceId: runId, stage: 'pre-merge', targetSha: sha});
  const rerun = intents.find(intent => intent.gateId === 'verification-rerun');
  assert.equal(rerun.state, 'confirmed');
  assert.equal(rerun.receipt.expectedAttempt, 2);
  const merge = intents.find(intent => intent.gateId === 'merge-candidate');
  assert.equal(merge.state, 'failed');
  assert.equal(merge.error.reason, waiting.reason);
  const ledger = await trace();
  assert.ok(ledger.some(row => row.action === 'merge-read-offline'));
  assert.ok(!ledger.some(row => row.action === 'merge-put'));
  return merge;
}

async function checkTaskConversation(registry, threadId, sessionId, env) {
  const {communicationService} = await import('../../src/control/communication.mjs');
  const {authenticate, machineCredential} = await import('../../src/control/communication-access.mjs');
  const store = openProjectStore(registry, {readOnly: true});
  try {
    const service = communicationService(store);
    const [thread] = service.threads({repository});
    assert.equal(thread.threadId, threadId);
    assert.equal(thread.sessionId, sessionId);
    const {token} = machineCredential('agent', sessionId, env);
    const grant = authenticate({authorization: 'Bearer ' + token, 'x-xieshu-session': sessionId},
      key => store.communicationGrant(key));
    assert.deepEqual(grant.scopes, [{repository, threadId}]);
    const {events} = service.view(threadId);
    assert.equal(events.length, 1);
    assert.equal(events[0].actor.role, 'control');
    assert.match(events[0].message.text, /任务对话已接入/);
    return {thread, event: events[0]};
  } finally { store.close(); }
}

async function runManagedIntakeExperiment({client, launch, registry, revision, env, workers, attached, ref, advancedHead, initialHead, denied}) {
  const threadId = issueTaskId(repository, 17);
  const id = threadId + '-intake';
  const runId = attached[0].runId;
  assert.ok(runId);
  assert.ok(attached.every(row => row.engineVersion === 'v2' && row.runId === runId && row.registration === id));
  const registration = {id, runId, type: 'deliveryCoreV2'};
  const handle = client.workflow.getHandle(id, runId);
  const waitState = (label, predicate) => until(label, async () => {
    const observed = await handle.query('state');
    return predicate(observed) && observed;
  });
  await waitState('original workspace receipt pending', row => row.phase === 'awaiting-worktree-reconciliation');
  await until('first readback returned pending before restart', async () => {
    const {events} = await handle.fetchHistory();
    const schedule = events.find(event => event.activityTaskScheduledEventAttributes?.activityType.name === 'recoverIssueWorkspace');
    const result = events.find(event => schedule && String(event.activityTaskCompletedEventAttributes?.scheduledEventId) === String(schedule.eventId));
    return result && decodeInput(result.activityTaskCompletedEventAttributes.result).status === 'pending' &&
      events.some(event => event.timerStartedEventAttributes && Number(event.eventId) > Number(result.eventId));
  });
  await Promise.all(workers.map(killGroup));
  await rm(path.join(root, 'hold-response'));
  launch(17, 'restarted.log');
  const beforeCandidate = await waitState('task conversation and candidate discovery', row => row.phase === 'discovering-candidate');
  assert.equal(beforeCandidate.runId, runId);
  const sessionId = ref.launch.outcome.sessionId;
  const conversation = await checkTaskConversation(registry, threadId, sessionId, env);
  const store = openProjectStore(registry, {readOnly: true});
  try {
    const reservation = store.operation(repository, id);
    assert.equal(reservation.engineVersion, 'v2');
    assert.equal(reservation.runId, runId);
    assert.equal(store.communicationThread(threadId).continuation.intakeRunId, runId);
  } finally { store.close(); }

  launch(17, 'repeated.log');
  const duplicateBinding = await until('the repeated CLI returning the original registration',
    () => cliBinding('repeated.log', row => row.registration === id && row.runId === runId && row.engineVersion === 'v2'));
  await until('one registration Run', async () => {
    const runs = await executions(client);
    if (!runs.length) return false;
    assert.deepEqual(runs, [registration]);
    return true;
  });

  await writeFile(path.join(root, 'report-candidate'), '');
  const published = await waitState('publication and PR readback', row => row.publicationConfirmed && row.phase === 'checking-ci');
  assert.equal(published.pr, 37);
  assert.equal(published.sha, advancedHead);
  assert.equal(published.target.baseSha, initialHead);
  const history = await handle.fetchHistory();
  const start = history.events[0].workflowExecutionStartedEventAttributes;
  assert.equal(start.workflowType.name, 'deliveryCoreV2');
  assert.equal(start.originalExecutionRunId, runId);
  assert.ok(!start.parentWorkflowExecution);
  assert.ok(history.events.every(event => !event.startChildWorkflowExecutionInitiatedEventAttributes));
  const request = decodeInput(start.input);
  assert.equal(request.issue, 17);
  assert.equal(request.repository, repository);
  assert.equal(request.engineVersion, 'v2');
  assert.equal(request.workflowId, threadId);
  assert.match(request.issueCard.revision, /^[a-f0-9]{64}$/);
  assert.ok(ref.prompt.includes(request.issueCard.revision));
  assert.match(ref.prompt, /published PR targets the original issue/);

  const transport = await trace();
  assert.equal(transport.filter(row => row.action === 'create-request').length, 1);
  assert.equal(transport.filter(row => row.action === 'tree-and-session-created').length, 1);
  assert.equal(transport.filter(row => row.action === 'git-push').length, 1);
  assert.deepEqual(transport.filter(row => row.action === 'create-pr'),
    [{action: 'create-pr', pr: 37, sha: advancedHead, closes: ['Closes #17']}]);
  assert.ok(transport.some(row => row.action === 'read-pr' && row.pr === 37 && row.sha === advancedHead));
  const report = {status: 'passed', controllerCommit: revision, repository, issue: 17, rejected: denied, registration,
    concurrentRegistrations: attached, duplicateBinding, phase: beforeCandidate.phase, phaseAfterPublication: published.phase,
    workspaceIdentity: ref.worktree.identity.key, branch: published.target.branch, sessionId, initialHead, advancedHead,
    creates: 1, sessions: 1, pr: published.pr, candidateSha: published.sha, createPullRequests: 1};
  await Promise.all([json('report.json', report), json('history.json', history), json('state.json', published),
    json('transport.json', transport), json('task-conversation.json', conversation)]);
  console.log(JSON.stringify(report));
}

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
  const v2ReviewTrial = process.env.XIESHU_ISSUE_CORE_V2_TRIAL === '1';
  const revisionTrial = process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'revision';
  const hookPreflightTrial = process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'hook-preflight';
  const preCreateRecoveryTrial = process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'pre-create-recovery';
  const profileValue = {repository, baseBranch: 'main', workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: ['example.mjs']};
  await writeFile(profile, JSON.stringify(profileValue));
  // 试验自带登记库：显示名的命名结果经真实 CLI 路径落库，也不会写到操作员的登记库。
  const registry = path.join(root, 'managed.sqlite');
  const store = openProjectStore(registry);
  try { store.put({profile: profileValue, state: 'active', repositoryId: 17, workflowBlob: 'fixture-ci', onboardPlan: 'fixture-onboard'}); }
  finally { store.close(); }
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
    ORCA_AGENT_SESSION_ID: '00000000-0000-4000-8000-000000000043',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    TEMPORAL_ADDRESS: address, XIESHU_STATE_DIR: path.join(root, 'state'), ORCA_CLI_COMMAND: path.join(bin, 'orca'), ISSUE_TRIAL_DIR: root, ISSUE_TRIAL_GIT: execFileSync('which', ['git'], {encoding:'utf8'}).trim(),
    XIESHU_COMMUNICATION_HOME: path.join(root, 'task-conversation-grants'),
    XIESHU_COMMUNICATION_API: 'http://127.0.0.1:4330',
    XIESHU_PROJECT_STATE: registry,
    XIESHU_MANUAL_CONTINUATION: '1', PILOT_WORKFLOW_ID: issueTaskId(repository, 17),
    ...(v2ReviewTrial && {XIESHU_ISSUE_REVIEW_TRIAL: '1'}) };
  delete env.XIESHU_DELIVERY_ENGINE;
  if (!v2ReviewTrial && !revisionTrial && !hookPreflightTrial && !preCreateRecoveryTrial) env.XIESHU_ISSUE_INTAKE_EXPERIMENT = '1';
  const launch = (issue, log, workerEnv = env) => start('npm', ['run', '--silent', 'task', '--', '--issue', String(issue), profile],
    { cwd: control, env: workerEnv }, log);
  async function project(log, ...args) {
    const process = start('npm', ['run', '--silent', 'project', '--', ...args], {cwd: control, env}, log);
    const result = await process.done;
    const text = await readFile(path.join(output, log), 'utf8');
    assert.equal(result.code, 0, text);
    return JSON.parse(text);
  }

  const revision = process.env.XIESHU_EXPERIMENT_REVISION ?? await git(control, 'rev-parse', 'HEAD');
  assert.match(revision, /^[a-f0-9]{40}$/);
  if (v2ReviewTrial) return checkVersionedDelivery({client, launch, project, registry, revision, env});
  if (revisionTrial) return runRevisionTrial({launch, project, client, revision, registry});
  if (hookPreflightTrial) return runHookPreflightTrial({launch, project, client, checkout, registry, revision, profileValue, env});
  if (preCreateRecoveryTrial) return runPreCreateRecoveryTrial({launch, client, registry, revision, env});
  const empty = launch('', 'empty.log');
  await until('the empty issue refusal', () => empty.exitCode !== null, 30_000);
  assert.notEqual(empty.exitCode, 0);
  const denied = [{ issue: '', exitCode: empty.exitCode }];
  for (const bad of [404, 18, 19, 20]) {
    const request = launch(bad, 'issue-' + bad + '.log');
    await until('refusal for issue ' + bad, () => request.exitCode !== null, 30_000);
    assert.notEqual(request.exitCode, 0);
    denied.push({ issue: bad, exitCode: request.exitCode });
  }
  assert.equal((await trace()).filter(row => row.action === 'create-request').length, 0);
  assert.deepEqual((await trace()).filter(row => row.action === 'read-issue').map(row => row.number), [404, 18, 19, 20]);
  const preview = await project('preview-missing.json', 'issue-preview', repository, '17');
  assert.equal(preview.status, 'needs-attention');
  assert.match(preview.reason, /缺少.*目标.*范围.*验收条件/);
  const enabled = await project('policy-required.json', 'issue-policy', repository, 'required');
  assert.equal(enabled.issuePolicy, 'required');
  const incomplete = launch(17, 'incomplete.log');
  await until('the incomplete issue refusal', () => incomplete.exitCode !== null, 30_000);
  assert.notEqual(incomplete.exitCode, 0);
  assert.match(await readFile(path.join(output, 'incomplete.log'), 'utf8'), /缺少.*目标.*范围.*验收条件/);
  assert.deepEqual(await executions(client), []);
  assert.equal((await trace()).filter(row => row.action === 'create-request' || row.action === 'agent-launch-request').length, 0);
  const registryReadback = openProjectStore(registry, {readOnly: true});
  try { assert.deepEqual(registryReadback.operations(repository), []); }
  finally { registryReadback.close(); }
  await writeFile(path.join(root, 'issue-body.md'), '## Problem Statement\nKeep the original intake\n## Implementation Decisions\nChange example.mjs only\n## Testing Decisions\n- AC1: published PR targets the original issue\n## Solution\nUse the existing adapter');
  const ready = await project('preview-ready.json', 'issue-preview', repository, '17');
  assert.equal(ready.status, 'ready');
  assert.deepEqual(Object.keys(ready.card.acceptanceItems), ['AC1']);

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
  return runManagedIntakeExperiment({client, launch, registry, revision, env,
    workers: [first, concurrent], attached, ref, advancedHead, initialHead, denied});
}

async function runPreCreateRecoveryTrial({launch, client, registry, revision, env}) {
  const workflowId = issueTaskId(repository, 17);
  const id = workflowId + '-intake';
  await writeFile(path.join(root, 'issue-body.md'),
    '## 目标\n验证冻结计划后建树前 repo list 暂态失败自动恢复\n## 范围\nexample.mjs\n## 验收条件\n- AC1: 原 Run 无人工介入复用原计划恢复建树');
  await rm(path.join(root, 'hold-response'));
  await writeFile(path.join(root, 'arm-precreate-repo-list-fault'), '');

  const worker = launch(17, 'pre-create-recovery.log');
  const attached = await until('pre-create trial v2 registration',
    () => cliBinding('pre-create-recovery.log', row => row.registration === id && row.engineVersion === 'v2'));
  const handle = client.workflow.getHandle(id, attached.runId);

  const degraded = await until('pre-create transient read-unavailable state', async () => {
    const state = await handle.query('state');
    return state.phase === 'launching' && state.verdict === 'read-unavailable' && state;
  });
  assert.match(degraded.reason ?? '', /Fixture transient repo list failure after plan/);

  // Do NOT restart or signal recheckIssueWorktree: the same Run must recover automatically after backoff.
  const recovered = await until('automatic recovery to discovering-candidate without human intervention', async () => {
    const state = await handle.query('state');
    return state.phase === 'discovering-candidate' && state;
  });
  assert.equal(recovered.runId, attached.runId);
  assert.equal(recovered.verdict, undefined);

  const history = await handle.fetchHistory();
  const scheduled = new Map();
  const planResults = [];
  const launchInputs = [];
  const launchResults = [];
  const recoverSchedules = [];
  for (const event of history.events) {
    const schedule = event.activityTaskScheduledEventAttributes;
    if (schedule) {
      const name = schedule.activityType?.name;
      scheduled.set(String(event.eventId), name);
      if (name === 'launchIssueWorkspace') launchInputs.push(decodeInput(schedule.input));
      if (name === 'recoverIssueWorkspace') recoverSchedules.push(event);
    }
    const completed = event.activityTaskCompletedEventAttributes;
    if (completed) {
      const name = scheduled.get(String(completed.scheduledEventId));
      if (name === 'planIssueWorkspace') planResults.push(decodeInput(completed.result));
      if (name === 'launchIssueWorkspace') launchResults.push(decodeInput(completed.result));
    }
  }
  assert.equal(planResults.length, 1, 'planIssueWorkspace must run once and stay frozen');
  assert.equal(launchInputs.length, 2, 'launchIssueWorkspace must run twice (initial pre-create failure + auto retry)');
  assert.equal(recoverSchedules.length, 0, 'pre-create transient read failure must not enter recoverIssueWorkspace');
  assert.deepEqual(launchInputs[0], planResults[0]);
  assert.deepEqual(launchInputs[1], planResults[0]);
  assert.equal(launchInputs[0].operationId, launchInputs[1].operationId);
  assert.equal(launchResults[0].status, 'pending');
  assert.equal(launchResults[0].preCreateReadUnavailable, true);
  assert.equal(launchResults[0].preCreateReadStage, 'orca-repo-list');
  assert.equal(launchResults[1].status, 'bound');
  assert.ok(history.events.some(event => event.timerFiredEventAttributes),
    'recovery must be driven by the automatic backoff timer');

  const ledger = await trace();
  assert.equal(ledger.filter(row => row.action === 'repo-list-transient-failure').length, 1);
  assert.equal(ledger.filter(row => row.action === 'create-request').length, 1);
  assert.equal(ledger.filter(row => row.action === 'agent-launch-request').length, 1);
  assert.equal(ledger.filter(row => row.action === 'tree-and-session-created').length, 1);

  const ref = JSON.parse(await readFile(path.join(root, 'external-receipt.json'), 'utf8'));
  await checkTaskConversation(registry, workflowId, ref.launch.outcome.sessionId, env);
  assert.deepEqual(await executions(client), [{id, runId: attached.runId, type: 'deliveryCoreV2'}]);

  await killGroup(worker);
  const report = {
    status: 'passed', controllerCommit: revision, workflowId, runId: attached.runId,
    operationId: planResults[0].operationId, preCreateRecovery: 'auto-backoff',
    planCalls: planResults.length, launchCalls: launchInputs.length, recoverCalls: recoverSchedules.length,
    creates: 1, agentLaunches: 1,
  };
  await Promise.all([json('report.json', report), json('history.json', history), json('transport.json', ledger)]);
  console.log(JSON.stringify(report));
}

async function runHookPreflightTrial({launch, project, client, checkout, registry, revision, profileValue, env}) {
  const workflowId = issueTaskId(repository, 17);
  const id = workflowId + '-intake';
  await writeFile(path.join(root, 'issue-body.md'), '## 目标\n验证首启\n## 范围\n候选文件\n## 验收条件\nAC1: 建树成功');
  const preview = await project('hook-issue-preview.json', 'issue-preview', repository, '17');
  assert.equal(preview.status, 'ready');
  const install = log => project(log, 'git-hooks', 'install', repository);
  const {hooksPath} = await install('hook-install.json');
  const allowlist = path.join(root, 'allowlist.txt');
  await writeFile(allowlist, 'example.mjs\nchecks/\n');
  await project('hook-allowlist.json', 'path-allowlist', repository, 'on', allowlist);
  await mkdir(env.XIESHU_STATE_DIR, {mode: 0o700});
  const binding = {workflowId, issue: 17, repository, baseBranch: 'main', profileDigest: projectDigest(profileValue),
    controllerHost: os.hostname(), stateRoot: await realpath(env.XIESHU_STATE_DIR)};
  // Stop after the reservation is written and before any request reaches Temporal.
  const unsent = new Error('fixture: stopped before Temporal start');
  const beforeStart = {workflow: {
    getHandle: () => ({describe: async () => { throw new WorkflowNotFoundError('missing', id); }}),
    start: () => { throw unsent; },
  }};
  const run = async (program, args, cwd) => execFileSync(program === 'git' ? env.ISSUE_TRIAL_GIT : env.ORCA_CLI_COMMAND,
    args, {cwd, env, encoding: 'utf8'});
  await assert.rejects(registerIssueTask(beforeStart, binding, profileValue, {
    filename: registry, address: env.TEMPORAL_ADDRESS, health: async () => ({checks: []}), run,
    readIssue: async () => ({observed: {title: preview.card.title}, card: preview.card}),
  }), error => error === unsent);
  const readReservation = () => {
    const store = openProjectStore(registry, {readOnly: true});
    try { return store.operation(repository, id); }
    finally { store.close(); }
  };
  const frozen = readReservation();
  assert.ok(frozen.managed.pathPolicy.allowlist.includes('checks/'));
  assert.equal(frozen.runId, undefined);

  await writeFile(path.join(hooksPath, 'src/agents/git-hook-check.mjs'), '// old hook closure\n');
  const refused = launch(17, 'hook-refused.log');
  await until('hook preflight refusal before Workflow start', () => refused.exitCode !== null, 30_000);
  assert.equal((await refused.done).code, 1);
  assert.match(await readFile(path.join(output, 'hook-refused.log'), 'utf8'), /先运行 .*git-hooks install.*重装/);
  assert.deepEqual(readReservation(), frozen);
  assert.deepEqual(await executions(client), []);
  assert.deepEqual((await trace()).filter(row => ['create-request', 'agent-launch-request'].includes(row.action)), []);
  assert.equal((await git(checkout, 'worktree', 'list', '--porcelain')).split('\n').filter(line => line.startsWith('worktree ')).length, 1);

  await install('hook-reinstalled.json');
  await rm(path.join(root, 'hold-response'));
  launch(17, 'hook-restarted.log');
  const started = await until('the same issue registers after hook reinstall',
    () => cliBinding('hook-restarted.log', row => row.registration === id));
  const handle = client.workflow.getHandle(id, started.runId);
  await until('successful worktree binding after hook reinstall', async () =>
    (await handle.query('state')).phase === 'discovering-candidate');
  const history = await handle.fetchHistory();
  const activities = history.events.flatMap(event => event.activityTaskScheduledEventAttributes?.activityType.name ?? []);
  assert.equal(activities.filter(name => name === 'launchIssueWorkspace').length, 1);
  assert.ok(!activities.includes('recoverIssueWorkspace'));
  assert.equal((await trace()).filter(row => row.action === 'create-request').length, 1);
  assert.deepEqual(readReservation().managed.pathPolicy, frozen.managed.pathPolicy);
  const report = {status: 'passed', controllerCommit: revision, workflowId, runId: started.runId, hookPreflight: 'refused-before-start'};
  await Promise.all([json('report.json', report), json('history.json', history)]);
  console.log(JSON.stringify(report));
}

async function runRevisionTrial({launch, project, client, revision, registry}) {
  const body = criterion =>
    '## Problem Statement\nKeep the original intake\n## Implementation Decisions\nChange example.mjs only\n' +
    '## Testing Decisions\n- AC1: ' + criterion + '\n## Solution\nUse the existing adapter';
  const operationId = issueTaskId(repository, 17) + '-intake';
  const noSideEffects = async () => {
    const store = openProjectStore(registry, {readOnly: true});
    try { assert.deepEqual(store.operations(repository), []); }
    finally { store.close(); }
    assert.deepEqual(await executions(client), []);
    const rows = await trace();
    assert.deepEqual(rows.filter(row => ['create-request', 'tree-and-session-created', 'agent-launch-request'].includes(row.action)), []);
  };

  const originalCriterion = '失败';
  const revisedCriterion = '告警';
  const newerCriterion = '已更新验收';
  const originalBody = body(originalCriterion);
  await writeFile(path.join(root, 'issue-body.md'), originalBody);
  const policy = await project('revision-policy-off.json', 'issue-policy', repository, 'off');
  assert.equal(policy.issuePolicy, 'off');
  const setRevisionAdmission = async (artifact, enabled) => {
    const result = await setProjectConfig(project, artifact, 'admission.requireApprovedRevision', enabled);
    assert.equal(result.effective.admission.requireApprovedRevision, enabled);
  };
  await setRevisionAdmission('revision-config-on', true);

  const missing = launch(17, 'revision-missing-approval.log');
  await until('missing approval refusal', () => missing.exitCode !== null, 30_000);
  assert.notEqual(missing.exitCode, 0);
  assert.match(await readFile(path.join(output, 'revision-missing-approval.log'), 'utf8'), /缺少批准/);
  assert.equal(await project('revision-readback-missing.json', 'issue-readback', repository, '17'), null);
  await noSideEffects();

  const originalPreview = await project('revision-preview-original.json', 'issue-preview', repository, '17');
  assert.equal(originalPreview.status, 'ready');
  const originalApproval = await project('revision-approval-original.json', 'issue-approve', repository, '17', originalPreview.card.revision, 'revision-original');
  assert.equal(originalApproval.revision, originalPreview.card.revision);
  assert.equal(originalApproval.revision, createHash('sha256')
    .update(JSON.stringify({title: 'Verify existing issue binding', body: originalBody})).digest('hex'));
  const bodyWithoutAcceptance = '## Problem Statement\nKeep the original intake\n## Implementation Decisions\nChange example.mjs only\n## Solution\nUse the existing adapter';
  await writeFile(path.join(root, 'issue-body.md'), bodyWithoutAcceptance);
  const missingAcceptance = await project('revision-diff-missing-acceptance.json', 'issue-diff', repository, '17');
  const missingAcceptanceRevision = createHash('sha256')
    .update(JSON.stringify({title: 'Verify existing issue binding', body: bodyWithoutAcceptance})).digest('hex');
  assert.equal(missingAcceptance.status, 'needs-attention');
  assert.equal(missingAcceptance.approval.revision, originalApproval.revision);
  assert.equal(missingAcceptance.current.revision, missingAcceptanceRevision);
  assert.match(missingAcceptance.current.reason, /缺少.*验收条件/);
  assert.deepEqual(missingAcceptance.differences.filter(row =>
    ['acceptance', 'acceptanceItems.AC1', 'revision'].includes(row.field)), [
    {field: 'acceptance', approved: originalPreview.card.acceptance, current: null},
    {field: 'acceptanceItems.AC1', approved: '失败', current: null},
    {field: 'revision', approved: originalApproval.revision, current: missingAcceptanceRevision},
  ]);
  assert.equal(typeof missingAcceptance.guidance, 'string');
  assert.match(missingAcceptance.guidance, /补全|修复|添加/);
  assert.match(missingAcceptance.guidance, /重新预览/);
  const approvalInstruction = missingAcceptance.guidance.split('\n').find(line => line.includes('issue-approve'));
  assert.ok(approvalInstruction);
  assert.match(approvalInstruction, /issue-approve .*"\$reviewed_revision" "\$decision_id"/);
  assert.doesNotMatch(approvalInstruction, new RegExp(missingAcceptanceRevision));
  const brokenStart = launch(17, 'revision-missing-acceptance-start.log');
  await until('missing-acceptance ordinary CLI refusal', () => brokenStart.exitCode !== null, 30_000);
  assert.notEqual(brokenStart.exitCode, 0);
  const cliDiagnosis = await readFile(path.join(output, 'revision-missing-acceptance-start.log'), 'utf8');
  assert.ok(cliDiagnosis.includes(`当前 revision=${missingAcceptanceRevision}，已批准 revision=${originalApproval.revision}`));
  assert.match(cliDiagnosis, /缺少.*验收条件/);
  assert.match(cliDiagnosis, /acceptanceItems\.AC1: "失败" -> null/);
  assert.match(cliDiagnosis, /请修复工单正文或方案引用，再重新预览/);
  assert.ok(cliDiagnosis.includes(`issue-preview ${repository} 17`));
  const cliApprovalInstruction = cliDiagnosis.split('\n').find(line => line.includes('issue-approve'));
  assert.ok(cliApprovalInstruction);
  assert.match(cliApprovalInstruction, /issue-approve .*"\$reviewed_revision" "\$decision_id"/);
  assert.doesNotMatch(cliApprovalInstruction, new RegExp(missingAcceptanceRevision));
  assert.deepEqual(await project('revision-readback-after-missing-acceptance.json', 'issue-readback', repository, '17'), originalApproval);
  await noSideEffects();

  await writeFile(path.join(root, 'issue-body.md'), body(revisedCriterion));
  const revisedPreview = await project('revision-preview-revised-ac1.json', 'issue-preview', repository, '17');
  assert.equal(revisedPreview.status, 'ready');
  const difference = await project('revision-diff-stale.json', 'issue-diff', repository, '17');
  assert.equal(difference.status, 'changed');
  assert.deepEqual(difference.differences, [
    {field: 'acceptance', approved: originalPreview.card.acceptance, current: revisedPreview.card.acceptance},
    {field: 'acceptanceItems.AC1', approved: '失败', current: '告警'},
    {field: 'revision', approved: originalPreview.card.revision, current: revisedPreview.card.revision},
  ]);
  const stale = launch(17, 'revision-stale-approval.log');
  await until('stale approval refusal', () => stale.exitCode !== null, 30_000);
  assert.notEqual(stale.exitCode, 0);
  assert.match(await readFile(path.join(output, 'revision-stale-approval.log'), 'utf8'), /工单定稿核对失败/);
  await noSideEffects();

  const approvedPreview = revisedPreview;
  assert.equal(approvedPreview.status, 'ready');
  const approval = await project('revision-approval-current.json', 'issue-approve', repository, '17', approvedPreview.card.revision, 'revision-current');
  assert.equal(approval.revision, approvedPreview.card.revision);
  assert.deepEqual(await project('revision-readback-approved.json', 'issue-readback', repository, '17'), approval);
  assert.equal(approvedPreview.card.acceptanceItems.AC1, '告警');

  const first = launch(17, 'revision-first.log');
  await until('revision trial worktree and session', async () => (await trace()).some(row => row.action === 'tree-and-session-created'));
  const originalBinding = await until('revision trial registration binding',
    () => cliBinding('revision-first.log', row => row.registration === operationId));
  const intake = (await executions(client)).find(row => row.id === operationId && row.type === 'deliveryCoreV2');
  assert.ok(intake, 'the pinned issue card should be present in the real intake Workflow');
  const intakeHistory = await client.workflow.getHandle(intake.id, intake.runId).fetchHistory();
  const intakeInput = JSON.parse(Buffer.from(intakeHistory.events[0].workflowExecutionStartedEventAttributes.input.payloads[0].data).toString());
  assert.equal(intakeInput.issueCard.revision, approvedPreview.card.revision);
  assert.deepEqual(intakeInput.issueCard, approvedPreview.card);

  await killGroup(first);
  await writeFile(path.join(root, 'issue-body.md'), body(newerCriterion));
  const newerPreview = await project('revision-preview-newer.json', 'issue-preview', repository, '17');
  const newerApproval = await project('revision-approval-newer.json', 'issue-approve', repository, '17', newerPreview.card.revision, 'revision-newer');
  assert.notEqual(newerApproval.revision, approval.revision);
  await setRevisionAdmission('revision-config-off', false);
  await setRevisionAdmission('revision-config-reenabled', true);

  await rm(path.join(root, 'hold-response'));
  launch(17, 'revision-resumed.log');
  const resumed = await until('resumed original registration binding',
    () => cliBinding('revision-resumed.log', row => row.registration === operationId));
  assert.equal(resumed.workflowId, originalBinding.workflowId);
  const resumedIntake = (await executions(client)).find(row => row.id === operationId && row.type === 'deliveryCoreV2');
  assert.ok(resumedIntake);
  assert.equal(resumedIntake.runId, intake.runId);
  const reservationStore = openProjectStore(registry, {readOnly: true});
  let reservation;
  try { reservation = reservationStore.operation(repository, operationId); }
  finally { reservationStore.close(); }
  assert.equal(reservation.state, 'reserved');
  assert.deepEqual(reservation.intakeRequest.issueCard, approvedPreview.card);
  const resumedHistory = await client.workflow.getHandle(intake.id, resumedIntake.runId).fetchHistory();
  const eventOne = resumedHistory.events[0];
  assert.equal(decodeInput(eventOne.workflowExecutionStartedEventAttributes.input).issueCard.revision,
    approvedPreview.card.revision);
  const ref = JSON.parse(await readFile(path.join(root, 'external-receipt.json'), 'utf8'));
  assert.ok(ref.prompt.includes(approvedPreview.card.revision));
  assert.ok(ref.prompt.includes('AC1: 告警'));
  assert.doesNotMatch(ref.prompt, /AC1: 已更新验收/);
  const rows = await trace();
  assert.equal(rows.filter(row => row.action === 'create-request').length, 1);
  assert.equal(rows.filter(row => row.action === 'tree-and-session-created').length, 1);
  const evidence = {status: 'passed', controllerCommit: revision, repository, issue: 17,
    issuePolicy: 'off', repositoryPlugin: 'enabled', deniedBeforeReservation: ['缺少批准', 'AC1 失败→告警'],
    noSideEffectsOnDenial: true, approvedRevision: approval.revision, newerRevision: newerApproval.revision,
    reservation: {id: operationId, state: reservation.state, issueRevision: reservation.intakeRequest.issueCard.revision},
    workflowId: intake.id, runId: intake.runId, resumedRunId: resumedIntake.runId,
    event1: eventOne, originalRevisionRetainedAfterApprovalAndPluginToggle: true,
    creates: rows.filter(row => row.action === 'create-request').length,
    sessions: rows.filter(row => row.action === 'tree-and-session-created').length};
  await json('revision-original-brief.json', {revision: approvedPreview.card.revision, prompt: ref.prompt});
  await json('revision-intake-input.json', intakeInput);
  await json('revision-reservation.json', reservation);
  await json('revision-event-1.json', eventOne);
  await json('transport.json', rows);
  await json('report.json', evidence);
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
