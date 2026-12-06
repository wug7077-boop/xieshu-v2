// TEMPORAL_CLI=/path/to/temporal node test/integration/issue-intake.mjs /path/to/new-evidence-dir --experiment
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client, Connection } from '@temporalio/client';
import { createLiveDeliverySource } from '../../packages/experiment-records/src/live-deliveries.mjs';
import { readWorktreeWriter } from '../../src/agents/writer-claims.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';
import { admitProjectTask } from '../../src/control/project-admission.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { git, gitResult } from './publication-fixture.mjs';

const output = path.resolve(process.argv[2] ?? 'issue-intake-evidence');
await mkdir(output);
const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-intake-'));
const control = fileURLToPath(new URL('../../', import.meta.url));
const processes = new Set();
const repository = 'example/intake-trial';
const intakeExperiment = process.argv[3] === '--experiment';
const blockConversation = process.env.XIESHU_TASK_CONVERSATION_TRIAL === 'blocked';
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
async function checkDelegationEntry({registry, registration, client, input, env, project, restart, dualTrial}) {
  const {communicationService} = await import('../../src/control/communication.mjs');
  const {grantAccess} = await import('../../src/control/communication-access.mjs');
  const {communicationClient, listenCommunication} = await import('../../src/control/communication-http.mjs');
  const {issueDelegationClient} = await import('../../src/control/issue-delegation-client.mjs');
  const store = openProjectStore(registry);
  let listening;
  try {
    const run = async (_program, args, cwd) => execFileSync(env.ORCA_CLI_COMMAND, args, {cwd, env, encoding: 'utf8'});
    const service = communicationService(store, {run});
    const session = input.sessionId;
    const {threadId} = service.bind({repository, issue: 17, session});
    listening = await listenCommunication(service, {port: 0, delegations: issueDelegationClient(store)});
    const grantEnv = {XIESHU_COMMUNICATION_HOME: path.join(root, 'delegation-grants')};
    async function access(role, scope) {
      const {file} = grantAccess(store, {role, repository, api: listening.url, env: grantEnv, ...scope});
      const {token} = JSON.parse(await readFile(file, 'utf8'));
      return communicationClient(listening.url, {token, session: scope?.session});
    }
    const agent = await access('agent', {threadId, issue: 17, session});
    const user = await access('workbench');
    const command = {key: 'candidate', round: 'implementation', kind: 'candidate', objective: 'Implement the fixture task'};
    const waiting = await agent.delegate(threadId, command);
    assert.equal(waiting.status, 'awaiting-choice', JSON.stringify(waiting));
    assert.equal(waiting.defaultCount, 1);
    const reply = await user.answer(threadId, waiting.request.requestId, {operationKey: 'double', answer: {option: '双候选'}});
    const selection = await agent.delegate(threadId, command);
    assert.equal(selection.status, 'extension-unavailable', JSON.stringify(selection));
    assert.equal(selection.decision.ref.eventId, reply.eventId);
    assert.deepEqual((await agent.delegations(threadId)).delegations, []);
    const history = await client.workflow.getHandle(registration.id, registration.runId).fetchHistory();
    const activities = history.events.filter(event =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === 'delegateIssueWork');
    assert.equal(activities.length, 2);
    await json('issue-delegation.json', {registration, statuses: [waiting.status, selection.status],
      decision: selection.decision, activityEventIds: activities.map(event => String(event.eventId)), delegations: 0});
    if (dualTrial) {
      store.putObserverConfig(threadId, {enabled: false});
      return await advanceDualCandidates({agent, user, threadId, command, selection, input, project, restart, registration, client});
    }
  } finally {
    await listening?.close();
    store.close();
  }
}

async function advanceDualCandidates({agent, user, threadId, command, selection, input, project, restart, registration, client}) {
  const {WORKER_REPORT_SUBJECT} = await import('../../src/domain/issue-worker-report.mjs');
  let pluginChanges = 0;
  const switchPlugin = async enabled => {
    const action = enabled ? 'enable' : 'disable';
    const result = await project(`dual-${++pluginChanges}-${action}.json`, 'flow-plugins', action, 'dual-candidate', '--repository', repository);
    assert.equal(result.enabled, enabled);
  };
  const prepare = () => agent.delegate(threadId, command);
  const readRound = async () => (await agent.delegations(threadId)).rounds.find(item => item.round === command.round).dualCandidate;
  const starts = async () => (await trace()).filter(row => row.action === 'candidate-start');
  const hold = path.join(root, 'hold-candidate-b');
  const mailbox = [];
  async function commit(tree, contents, label) {
    await writeFile(path.join(tree, 'example.mjs'), contents);
    await git(tree, 'add', 'example.mjs');
    await git(tree, 'commit', '-m', label);
    return git(tree, 'rev-parse', 'HEAD');
  }
  async function report(item, state, note, sha) {
    const {runId, taskId, dispatchId, sessionId} = item.assignee;
    const sequence = mailbox.length + 1;
    const id = 'candidate-mail-' + sequence;
    const done = state === 'done';
    const native = done && item.slot === 'B';
    const artifact = sha + ':example.mjs';
    const marker = 'XIESHU_CANDIDATE ' + threadId + ' ' + sha;
    mailbox.push({id, sequence, run_id: runId, to_handle: 'run:' + runId, from_handle: 'orca_session_id:' + sessionId,
      type: done ? 'worker_done' : 'escalation', subject: native ? 'Fixture native completion' : WORKER_REPORT_SUBJECT,
      payload: JSON.stringify({taskId, dispatchId, ...(done && {outcome: 'succeeded'}), ...(native && {reportPath: artifact})}),
      body: native ? note + '\n' + marker : JSON.stringify({key: id, delegationId: item.operationId,
        report: {sessionId, state, note, outputs: done ? [{kind: 'artifact', reference: artifact}] : []},
        ...(done && {candidate: marker})})});
    await writeFile(path.join(root, 'candidate-inbox.json'), JSON.stringify(mailbox));
    assert.equal((await agent.collectWorkerReports(threadId, {messageId: id})).received, 1);
  }

  await writeFile(hold, '');
  await switchPlugin(true);
  const started = await prepare();
  assert.equal(started.status, 'dual-candidate', JSON.stringify(started));
  const plan = started.dualCandidate;
  const [a, heldB] = plan.candidates;
  assert.equal(plan.decision.ref.eventId, selection.decision.ref.eventId);
  assert.equal(plan.baseSha, input.baseSha);
  assert.match(plan.acceptance, /AC1: published PR targets the original issue/);
  assert.deepEqual(plan.candidates.map(item => [item.slot, item.status]), [['A', 'assigned'], ['B', 'pending-reconciliation']]);
  for (const item of plan.candidates) assert.equal(await git(item.worktree.path, 'rev-parse', 'HEAD'), plan.baseSha);
  const sourceA = 'export const a = 1;\n';
  const sourceB = 'export const b = 2;\n';
  const shaA = await commit(a.worktree.path, sourceA, 'Independent A');
  await report(a, 'done', 'AC1 核对 A 产物', shaA);
  const partial = await readRound();
  assert.deepEqual(partial.candidates.map(item => item.status), ['done', 'pending-reconciliation']);

  await switchPlugin(false);
  await restart(async () => assert.deepEqual(await readRound(), partial));
  const {dualCandidate: retry} = await prepare();
  assert.deepEqual(retry.candidates[0], partial.candidates[0]);
  assert.equal(retry.candidates[1].status, 'pending-reconciliation');
  assert.equal(retry.candidates[1].operationId, heldB.operationId);
  assert.equal((await starts()).length, 2);
  await rm(hold);
  const {dualCandidate: recovered} = await prepare();
  const b = recovered.candidates[1];
  assert.equal(b.operationId, heldB.operationId);
  assert.equal(b.worktree.id, heldB.worktree.id);
  assert.notEqual(b.assignee.sessionId, a.assignee.sessionId);
  assert.equal(b.status, 'assigned');
  assert.equal((await starts()).length, 2);
  await report(b, 'stuck', 'B 缺少运行证据');
  const blocked = await readRound();
  assert.deepEqual(blocked.candidates.map(item => item.status), ['done', 'stuck']);
  assert.deepEqual(blocked.candidates[1].unfinished, ['B 缺少运行证据']);
  assert.deepEqual((await prepare()).dualCandidate, blocked);
  const selectionA = {kind: 'candidate-selection', key: 'pick-a', round: command.round, sha: shaA, source: 'A'};
  const picked = await agent.delegate(threadId, selectionA);
  assert.equal(picked.status, 'candidate-selected');
  assert.equal(picked.selected.sources[0].operationId, a.operationId);

  const shaB = await commit(b.worktree.path, sourceB, 'Independent B');
  await report(b, 'done', 'AC1 核对 B 产物', shaB);
  const tree = path.join(root, 'issue-tree');
  const shaC = await commit(tree,
    (await git(a.worktree.path, 'show', shaA + ':example.mjs')) + '\n' +
    (await git(b.worktree.path, 'show', shaB + ':example.mjs')) + '\n', 'Integrate A and B');
  const integrated = await agent.delegate(threadId, {...selectionA, key: 'pick-c', sha: shaC, source: 'C'});
  assert.equal(integrated.status, 'candidate-selected');
  assert.deepEqual(integrated.selected.sources.map(item => [item.operationId, item.sha]), [[a.operationId, shaA], [b.operationId, shaB]]);
  assert.deepEqual((await readRound()).selected, integrated.selected);

  const one = await user.message(threadId, {operationKey: 'single-to-double', text: '本轮选择单候选'});
  const second = {...command, round: 'amendment', key: 'amendment'};
  const single = await agent.delegate(threadId, {...second, decision: {count: 1, sequence: one.sequence}});
  assert.equal(single.status, 'assigned');
  assert.equal((await starts()).length, 3);
  await switchPlugin(true);
  const two = await user.message(threadId, {operationKey: 'amend-to-double', text: '本轮改为双候选'});
  const amended = await agent.delegate(threadId, {...second, decision: {count: 2, sequence: two.sequence}});
  assert.equal(amended.status, 'dual-candidate');
  assert.equal(amended.dualCandidate.candidates[0].operationId, single.operationId);
  assert.deepEqual(amended.dualCandidate.candidates.map(item => item.status), ['assigned', 'assigned']);
  const transport = await starts();
  assert.equal(transport.length, 4);
  assert.ok(transport.every(item => item.sha === plan.baseSha));
  assert.equal(new Set(transport.map(item => item.dispatchId)).size, transport.length);
  assert.deepEqual((await executions(client)).map(run => run.type).sort(), ['autoSinglePr', 'issueTaskIntake']);
  const history = await client.workflow.getHandle(registration.id, registration.runId).fetchHistory();
  const activityEventIds = history.events.filter(event =>
    event.activityTaskScheduledEventAttributes?.activityType?.name === 'delegateIssueWork').map(event => String(event.eventId));
  await json('dual-candidate.json', {registration, activityEventIds, blockedBeforeEnable: selection,
    partial, retry, blocked, recovered: b, picked: picked.selected, integrated: await readRound(), amended: amended.dualCandidate, transport});
  return shaC;
}

async function checkReviewEntry({registry, handle, input, advancedHead, ref, env}) {
  const {communicationService} = await import('../../src/control/communication.mjs');
  const {grantAccess} = await import('../../src/control/communication-access.mjs');
  const {communicationClient, listenCommunication} = await import('../../src/control/communication-http.mjs');
  const {issueDelegationClient} = await import('../../src/control/issue-delegation-client.mjs');
  const {setFlowPluginEnabled, setIssueReviewModel} = await import('../../src/control/flow-plugins.mjs');
  const {REVIEW_REPORT_SUBJECT} = await import('../../src/domain/issue-review.mjs');
  const store = openProjectStore(registry);
  let listening;
  const setEnabled = enabled => setFlowPluginEnabled('issue-review', enabled, {repository, filename: registry});
  const setModel = model => setIssueReviewModel(model, {repository, filename: registry});
  const steps = [];
  const noPublication = async () => assert.ok(!(await trace()).some(row => ['git-push', 'create-pr'].includes(row.action)));
  async function waitReview(label, sha, reason, pr = null) {
    const state = await until(label, async () => {
      const status = await handle.query('state');
      assert.notEqual(status.phase, 'reconciliation-required');
      return status.review?.sha === sha && status.review.reason === reason && status;
    });
    assert.equal(state.review.status, reason ? 'awaiting-review' : 'completed');
    if (reason) assert.equal(state.phase, 'awaiting-review');
    assert.equal(state.pr, pr);
    if (pr === null) await noPublication();
    else assert.equal(state.sha, sha);
    steps.push({label, phase: state.phase, pr, ...state.review});
  }
  try {
    const service = communicationService(store, {run: async (_program, args, cwd) =>
      execFileSync(env.ORCA_CLI_COMMAND, args, {cwd, env, encoding: 'utf8'})});
    const session = input.sessionId;
    const {threadId} = service.bind({repository, issue: input.issue, session});
    listening = await listenCommunication(service, {port: 0, delegations: issueDelegationClient(store)});
    const {file} = grantAccess(store, {role: 'agent', repository, threadId, issue: input.issue, session, api: listening.url,
      env: {XIESHU_COMMUNICATION_HOME: path.join(root, 'review-grants')}});
    const {token} = JSON.parse(await readFile(file, 'utf8'));
    const agent = communicationClient(listening.url, {token, session});
    const waitAssigned = sha => until('automatically dispatched Claude for ' + sha, async () => {
      const readback = await agent.delegations(threadId);
      return readback.delegations.find(record => record.scope.baseSha === sha && record.assignee);
    });
    const mailbox = [];
    async function sendConclusion(review, sha, {findings = [], result}) {
      const {runId, taskId, dispatchId, sessionId} = review.assignee;
      const id = 'review-mail-' + (mailbox.length + 1);
      mailbox.push({id, sequence: mailbox.length + 1, run_id: runId, to_handle: 'run:' + runId,
        from_handle: 'orca_session_id:' + sessionId, type: 'worker_done', subject: REVIEW_REPORT_SUBJECT,
        payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
        body: JSON.stringify({delegationId: review.operationId, sessionId, sha, findings,
          checks: [{criterion: 'AC1', result, evidence: sha + ':example.mjs'}]})});
      await writeFile(path.join(root, 'review-inbox.json'), JSON.stringify(mailbox));
      return id;
    }

    async function checkPublished(sha) {
      await until('same published PR checking CI', async () => {
        const state = await handle.query('state');
        assert.notEqual(state.phase, 'reconciliation-required', JSON.stringify(state));
        return state.phase === 'checking-ci' && state.pr === 37 && state.sha === sha &&
          (await trace()).some(row => row.action === 'review-ci' && row.sha === sha && row.status === 'pending');
      });
      steps.push({label: 'original PR checking CI', phase: 'checking-ci', pr: 37, sha});
      await setEnabled(false);
      await writeFile(path.join(root, 'review-ci-pass'), sha);
      await waitReview('disabled during CI', sha, 'disabled', 37);
      await assert.rejects(handle.executeUpdate('approve', {args: [{repository, pr: 37, sha, decisionId: 'published-pending'}]}));
      await setEnabled(true);

      async function waitApproval(label) {
        const state = await until(label, async () => {
          const status = await handle.query('state');
          return status.phase === 'awaiting-approval' && status;
        });
        assert.equal(state.pr, 37);
        assert.equal(state.sha, sha);
        assert.equal(state.attempt, 1);
        assert.equal(state.review.status, 'completed');
        assert.equal(state.review.sha, sha);
        assert.match(state.checkUrl, /actions\/runs\/42$/);
        steps.push({label, phase: state.phase, pr: state.pr, ...state.review});
      }
      await waitApproval('resumed same PR and CI before approval');
      await setEnabled(false);
      await waitReview('disabled while awaiting approval', sha, 'disabled', 37);
      await setEnabled(true);
      await waitApproval('approval available after re-enabling review');
    }

    async function saveReviewEvidence() {
      const readback = await agent.delegations(threadId);
      await json('issue-review.json', {steps, selected: readback.review.selectedSha,
        delegations: readback.delegations.map(({operationId, owner, scope, assignee, reviewReceipt}) =>
          ({operationId, owner, scope, assignee, reviewReceipt})), deployment: 'not invoked'});
    }
    await setEnabled(false);
    await setModel('sonnet');
    await writeFile(path.join(root, 'report-candidate'), '');
    await waitReview('first candidate waiting while dispatch is paused', advancedHead, 'disabled');
    assert.ok(!(await trace()).some(row => row.action === 'review-start'));
    await setEnabled(true);
    const initial = await waitAssigned(advancedHead);
    assert.deepEqual([initial.agent, initial.model, initial.deliveryReview], ['claude', 'sonnet', true]);
    assert.equal(initial.coordinatorSessionId, env.ORCA_AGENT_SESSION_ID);
    assert.notEqual(initial.coordinatorSessionId, session);
    assert.notEqual(initial.assignee.sessionId, session);
    await waitReview('assigned with no conclusion', advancedHead, 'missing-conclusion');
    const firstDiff = await git(ref.worktree.path, 'diff', input.baseSha + '...' + advancedHead);
    assert.match(firstDiff, /^\+export const example = 1;$/mu);

    await setModel('opus');
    await writeFile(path.join(ref.worktree.path, 'example.mjs'), 'export const example = 2;\n');
    await git(ref.worktree.path, 'add', 'example.mjs');
    await git(ref.worktree.path, 'commit', '-m', 'Candidate revised after independent review');
    const sha = await git(ref.worktree.path, 'rev-parse', 'HEAD');
    await writeFile(path.join(root, 'report-candidate'), '');
    const revised = await waitAssigned(sha);
    assert.deepEqual([revised.agent, revised.model, revised.deliveryReview], ['claude', 'opus', true]);
    assert.equal(revised.reviewRequired, true);
    const oldMail = await sendConclusion(initial, advancedHead, {result: '常量取 1，主 Agent 需确认验收期望',
      findings: [{path: 'example.mjs', line: 1, trigger: '消费 example 常量时验收期望为 2',
        impact: '读取到 1', evidence: '固定差异的常量导出', counterevidence: '固定提交不存在覆盖或转换'}]});
    assert.equal((await agent.collectWorkerReports(threadId, {messageId: oldMail})).received, 1);
    const wrongMail = await sendConclusion(revised, advancedHead, {result: '错误地引用旧 SHA'});
    await assert.rejects(agent.collectWorkerReports(threadId, {messageId: wrongMail}), {code: 'wrong-review-sha'});
    await waitReview('old conclusion cannot authorize the revised candidate', sha, 'missing-conclusion');
    await assert.rejects(handle.executeUpdate('approve', {args: [{repository, pr: 37, sha, decisionId: 'still-pending'}]}));
    await setEnabled(false);
    await sendConclusion(revised, sha, {result: '固定提交的常量取 2，无发现'});
    await waitReview('valid conclusion while review is disabled', sha, 'disabled');
    const locked = await handle.query('continuationEvidence');
    assert.deepEqual([locked.phase, locked.sha, locked.reportId], ['awaiting-review', sha, 'candidate-' + sha]);
    await json('review-before-panel-close.json', {locked, history: await handle.fetchHistory()});
    await writeFile(path.join(root, 'delivery-panel-closed'), '');
    await setEnabled(true);
    try {
      await checkPublished(sha);
    } finally {
      await json('review-after-panel-close.json', {state: await handle.query('state'), history: await handle.fetchHistory(),
        transport: (await trace()).filter(row => ['closed-delivery-panel', 'git-push', 'create-pr'].includes(row.action))});
    }
    assert.deepEqual((await trace()).filter(row => row.action === 'closed-delivery-panel'), [],
      'a locked candidate must not be read from the delivery panel before publication');
    const readback = await agent.delegations(threadId);
    assert.equal(readback.review.selectedSha, sha);
    assert.equal(readback.review.status, 'completed');
    assert.deepEqual(readback.delegations.map(item => item.reviewReceipt.conclusion.sha), [advancedHead, sha]);
    assert.deepEqual(readback.delegations[1].reviewReceipt.conclusion.findings, []);
    assert.ok(readback.delegations.every(item => item.scope.kind === 'review' && !item.slot));
    assert.deepEqual(readback.rounds, []);
    const starts = (await trace()).filter(row => row.action === 'review-start');
    assert.deepEqual(starts.map(row => [row.sha, row.agent, row.model]), [[advancedHead, 'claude', 'sonnet'], [sha, 'claude', 'opus']]);
    await saveReviewEvidence();
    return sha;
  } finally {
    await listening?.close();
    store.close();
  }
}

const offlinePorts = [4328, 4330];
async function assertDeliveryPortsOffline() {
  await Promise.all(offlinePorts.map(async port => {
    const socket = createConnection({host: '127.0.0.1', port});
    try { await assert.rejects(once(socket, 'connect'), {code: 'ECONNREFUSED'}, `Expected no listener on loopback port ${port}`); }
    finally { socket.destroy(); }
  }));
}

async function checkVersionedDelivery({client, launch, registry, revision, env}) {
  assert.ok(!env.XIESHU_DELIVERY_ENGINE, 'The managed v2 trial exercises the default engine');
  await assertDeliveryPortsOffline();
  const {setFlowPluginEnabled} = await import('../../src/control/flow-plugins.mjs');
  const {REVIEW_REPORT_SUBJECT} = await import('../../src/domain/issue-review.mjs');
  await setFlowPluginEnabled('issue-review', true, {repository, filename: registry});
  await writeFile(path.join(root, 'issue-body.md'), '## Problem Statement\nUse the versioned delivery core\n## Implementation Decisions\nChange example.mjs only\n## Testing Decisions\n- AC1: publish the verified candidate\n## Solution\nUse the existing adapter');
  await rm(path.join(root, 'hold-response'));
  const recoveryTrial = process.env.XIESHU_REVIEW_RECOVERY_TRIAL;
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
      await setFlowPluginEnabled('issue-review', true, {repository, filename: registry});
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
    if (!recoveryTrial) {
      assert.equal(await readFile(busyMarker, 'utf8'), 'busy');
      assert.ok(store.transitionEvents(threadId, reservation.runId).some(row =>
        row.payload.state.verdict === 'read-unavailable' && row.payload.state.reason === 'review-reservation-unavailable'));
      assert.equal(store.gateIntents({instanceId: reservation.runId, stage: 'pre-publish', targetSha: sha})
        .filter(intent => intent.gateId === 'review-dispatch').length, 1);
    }
    await writeFile(path.join(root, 'review-inbox.json'), JSON.stringify([{
      id: 'v2-review-mail', sequence: 1, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + sessionId, type: 'worker_done', subject: REVIEW_REPORT_SUBJECT,
      payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      body: JSON.stringify({delegationId: review.operationId, sessionId, sha, findings: [],
        checks: [{criterion: 'AC1', result: 'passed', evidence: sha + ':example.mjs'}]}),
    }]));
    const published = await until('publication with 4330 unavailable', async () => {
      const state = await handle.query('state');
      return state.publicationConfirmed && state.pr === 37 && state;
    });
    assert.equal(published.sha, sha);
    assert.equal(store.threadDriveSnapshot(threadId), null);
    assert.equal(store.transitionEvents(threadId, reservation.runId).length, published.publishedSequence);
    await killGroup(child);

    launch(17, 'v2-resumed.log', {...env, XIESHU_DELIVERY_ENGINE: 'v1'});
    const resumed = await until('same v2 Run resumed with the v1 override', () => cliBinding('v2-resumed.log', row => row.engineVersion === 'v2'));
    assert.equal(resumed.runId, reservation.runId);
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
    await assertDeliveryPortsOffline();
    const report = {status: 'passed', controllerCommit: revision, engineVersion: 'v2', runId: reservation.runId,
      startEngineOverride: env.XIESHU_DELIVERY_ENGINE ?? null, resumeEngineOverride: 'v1', offlinePorts,
      pr: 37, sha, reviewRecovery: recoveryTrial || 'reservation-busy', transitionCount: published.publishedSequence,
      communicationApi: env.XIESHU_COMMUNICATION_API};
    await Promise.all([json('report.json', report), json('delivery-history.json', history), json('transport.json', ledger)]);
    console.log(JSON.stringify(report));
  } finally { store.close(); }
}

const decodeInput = container => JSON.parse(Buffer.from(container.payloads[0].data).toString());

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
  const pathTrial = process.env.XIESHU_PATH_POLICY_TRIAL;
  const evidenceMode = process.env.XIESHU_ISSUE_EVIDENCE_TRIAL;
  const evidenceFixture = evidenceMode && await import('./issue-evidence.mjs');
  if (pathTrial) {
    for (const file of ['database/change.sql', 'database/delete.sql', 'database/move.sql', 'backend/main.mjs',
      'frontend/main.mjs', '.github/workflows/pilot.yml']) {
      await mkdir(path.dirname(path.join(checkout, file)), {recursive: true});
      await writeFile(path.join(checkout, file), file + '\n');
    }
    await git(checkout, 'add', '--all');
  }
  if (evidenceFixture) {
    await writeFile(path.join(checkout, 'example.mjs'), evidenceFixture.initialEvidenceSource);
    await git(checkout, 'add', 'example.mjs');
  }
  await git(checkout, 'commit', '--allow-empty', '-m', 'Starting commit');
  const initialHead = await git(checkout, 'rev-parse', 'HEAD');
  await git(root, 'clone', '--bare', checkout, path.join(root, 'remote.git'));
  await git(checkout, 'update-ref', 'refs/remotes/origin/main', initialHead);
  await git(checkout, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  const profile = path.join(root, 'project.json');
  const delegationTrial = process.env.XIESHU_ISSUE_DELEGATION_TRIAL === '1';
  const dualTrial = process.env.XIESHU_DUAL_CANDIDATE_TRIAL === '1';
  const v2Trial = process.env.XIESHU_ISSUE_CORE_V2_TRIAL === '1';
  const reviewTrial = v2Trial || ['1', 'late'].includes(process.env.XIESHU_ISSUE_REVIEW_TRIAL);
  const revisionTrial = process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'revision';
  const managed = intakeExperiment || Boolean(pathTrial || evidenceFixture) || revisionTrial || delegationTrial || dualTrial || reviewTrial || process.env.XIESHU_ISSUE_ADMISSION_TRIAL === 'managed';
  const checksAdmission = managed || process.env.XIESHU_ISSUE_ADMISSION_TRIAL === '1';
  const profileValue = {repository, baseBranch: 'main', workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: ['example.mjs'],
    ...(checksAdmission && !managed && {issueAdmission: 'required'})};
  await writeFile(profile, JSON.stringify(profileValue));
  // 试验自带登记库：显示名的命名结果经真实 CLI 路径落库，也不会写到操作员的登记库。
  const registry = path.join(root, 'managed.sqlite');
  const store = openProjectStore(registry);
  try { if (managed) store.put({profile: profileValue, state: 'active', repositoryId: 17, workflowBlob: 'fixture-ci', onboardPlan: 'fixture-onboard'}); }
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
    ORCA_AGENT_SESSION_ID: reviewTrial || intakeExperiment ? '00000000-0000-4000-8000-000000000043' : '',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    TEMPORAL_ADDRESS: address, XIESHU_STATE_DIR: path.join(root, 'state'), ORCA_CLI_COMMAND: path.join(bin, 'orca'), ISSUE_TRIAL_DIR: root, ISSUE_TRIAL_GIT: execFileSync('which', ['git'], {encoding:'utf8'}).trim(),
    XIESHU_COMMUNICATION_HOME: path.join(root, 'task-conversation-grants'),
    XIESHU_COMMUNICATION_API: 'http://127.0.0.1:4330',
    XIESHU_PROJECT_STATE: registry,
    ...((evidenceFixture || v2Trial || intakeExperiment) && {XIESHU_MANUAL_CONTINUATION: '1'}),
    ...(evidenceFixture && {XIESHU_COMMUNICATION_API: 'http://127.0.0.1:1'}),
    ...(managed && !v2Trial && !intakeExperiment && {XIESHU_DELIVERY_ENGINE: process.env.XIESHU_DELIVERY_ENGINE || 'v1'}),
    ...(v2Trial && {XIESHU_ISSUE_REVIEW_TRIAL: '1', PILOT_WORKFLOW_ID: issueTaskId(repository, 17)}) };
  if (intakeExperiment) {
    const {DEFAULT_DELIVERY_ENGINE} = await import('../../src/control/delivery-engine.mjs');
    assert.equal(DEFAULT_DELIVERY_ENGINE, 'v2');
    delete env.XIESHU_DELIVERY_ENGINE;
    env.XIESHU_ISSUE_INTAKE_EXPERIMENT = '1';
    env.PILOT_WORKFLOW_ID = issueTaskId(repository, 17);
    const {setFlowPluginEnabled} = await import('../../src/control/flow-plugins.mjs');
    await setFlowPluginEnabled('issue-review', true, {repository, filename: registry});
  }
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
  if (v2Trial) return checkVersionedDelivery({client, launch, registry, revision, env});
  if (pathTrial) return runPathTrial({pathTrial, launch, project, client, initialHead, revision, registry, profileValue, address, checkout});
  if (revisionTrial) return runRevisionTrial({launch, project, client, revision, registry, address});
  if (evidenceFixture) return evidenceFixture.runIssueEvidenceTrial({mode: evidenceMode, output, root, repository, initialHead,
    revision, launch, project, client, until, trace, json});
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
  if (intakeExperiment) return runManagedIntakeExperiment({client, launch, registry, revision, env,
    workers: [first, concurrent], attached, ref, advancedHead, initialHead, denied});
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
  if (blockConversation) await writeFile(env.XIESHU_COMMUNICATION_HOME, 'credential directory is blocked');
  const resumeEnv = {...env};
  delete resumeEnv.XIESHU_DELIVERY_ENGINE;
  const restarted = launch(17, 'restarted.log', resumeEnv);
  if (blockConversation) {
    const intake = client.workflow.getHandle(attached[0].registration);
    const blocked = await until('the task conversation awaiting recovery', async () => {
      const state = await intake.query('issueStatus').catch(() => null);
      return state?.phase === 'awaiting-task-conversation' && state;
    });
    assert.match(blocked.reason, /EEXIST|ENOTDIR/);
    assert.equal((await executions(client)).some(run => run.type === 'autoSinglePr'), false);
    const store = openProjectStore(registry, {readOnly: true});
    try { assert.equal(store.communicationThread(attached[0].workflowId), null); }
    finally { store.close(); }
    await rm(env.XIESHU_COMMUNICATION_HOME);
    await intake.signal('recheckIssueWorktree');
  }
  // A missed heartbeat expires the single-attempt launch after the owning Worker dies.
  const child = await until('the bound single-PR Workflow', async () => (await executions(client)).find(run => run.type === 'autoSinglePr'));
  const handle = client.workflow.getHandle(child.id, child.runId);
  const state = await until('the original delivery accepting candidate reads', async () => {
    try { return await handle.query('state'); } catch { return null; }
  });
  assert.equal(state.phase, 'discovering-candidate');
  const repeated = launch(17, 'repeated.log', resumeEnv);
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
  if (managed) {
    const conversation = await checkTaskConversation(registry, child.id, input.sessionId, env);
    await json('task-conversation.json', {...conversation, recoveredAfterBlocking: blockConversation});
  }
  const after = await executions(client);
  assert.equal(after.filter(run => run.type === 'autoSinglePr').length, 1);
  const registration = before.find(run => run.id === startEvent.workflowExecutionStartedEventAttributes.parentWorkflowExecution?.workflowId);
  assert.ok(registration, 'The resumed delivery must be a child of the original registration');
  assert.equal(registration.type, 'issueTaskIntake');
  assert.ok(after.some(run => run.id === registration.id && run.runId === registration.runId));
  assert.ok(after.every(run => run.type !== 'deliveryCoreV2'));
  async function restart(whileOffline) {
    await Promise.all([killGroup(restarted), killGroup(repeated)]);
    await whileOffline();
    launch(17, 'dual-restarted.log');
    await until('the original controller resuming after a partial round',
      () => cliBinding('dual-restarted.log', row => row.workflowId === child.id && row.workspace === input.workspaceIdentity));
  }
  const dualSha = (delegationTrial || dualTrial) && await checkDelegationEntry({registry, registration, client, input, env, project, restart, dualTrial});
  const candidateSha = reviewTrial ? await checkReviewEntry({registry, handle, input, advancedHead, ref, env}) : dualSha || advancedHead;
  if (!reviewTrial) await writeFile(path.join(root, 'report-candidate'), '');
  const expectedPhase = reviewTrial ? 'awaiting-approval' : 'checking-ci';
  const delivered = await until('the original delivery confirming the new PR', async () => {
    const observed = await handle.query('state');
    assert.notEqual(observed.phase, 'reconciliation-required', 'PR binding failed for this real project profile: ' + JSON.stringify(observed));
    return observed.phase === expectedPhase && observed.pr === 37 && observed;
  });
  const history = await handle.fetchHistory();
  if (reviewTrial) {
    assert.equal(delivered.review.status, 'completed');
    assert.equal(delivered.review.sha, candidateSha);
    const activities = history.events.flatMap(event => event.activityTaskScheduledEventAttributes?.activityType?.name ?? []);
    assert.equal(activities.filter(name => name === 'pushInitialCandidate').length, 1);
    assert.equal(activities.filter(name => name === 'publishCandidate').length, 1);
    assert.equal(activities.filter(name => name === 'mergeCandidate').length, 0);
    const reads = new Set(history.events.filter(event =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === 'readIssueReview').map(event => String(event.eventId)));
    const pending = history.events.find(event => {
      const completed = event.activityTaskCompletedEventAttributes;
      return completed && reads.has(String(completed.scheduledEventId)) &&
        JSON.parse(Buffer.from(completed.result.payloads[0].data).toString())?.status === 'awaiting-review';
    });
    assert.ok(pending);
    const view = createLiveDeliverySource({address});
    try {
      const activated = history.events.find(event =>
        event.activityTaskScheduledEventAttributes?.activityType?.name === 'advanceIssueReview');
      const dispatch = await view.event(child.id, String(activated.eventId), child.runId);
      assert.equal(dispatch.fields.reviewSha, advancedHead);
      const event = await view.event(child.id, String(pending.eventId), child.runId);
      assert.equal(event.fields.reviewSha, candidateSha);
      assert.equal(event.fields.reviewStatus, 'awaiting-review');
      assert.equal(event.fields.reviewReason, 'disabled');
      assert.equal(event.fields.conclusion, undefined);
      await json('workbench-review-event.json', event);
    } finally { await view.close(); }
  }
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
  // The experiment also runs this harness against revisions that have no display-name hook.
  const renames = ledger.filter(row => row.action === 'set-display-name');
  const rejectRename = process.env.XIESHU_ISSUE_DISPLAY_NAME_TRIAL === 'reject';
  if (renames.length || process.env.XIESHU_ISSUE_DISPLAY_NAME_TRIAL) {
    assert.deepEqual(renames, [{action: 'set-display-name', identity: input.workspaceIdentity,
      displayName: '#17 Verify existing issue binding', rejected: rejectRename}]);
    assert.equal(ref.worktree.displayName, rejectRename ? child.id : '#17 Verify existing issue binding');
    // 这份夹具也用于不记录命名结果的旧修订：有读取接口时才核对。
    // 命名结果经真实 CLI 落库：开工那次尝试的结果先记下，之后的续办只回读，尝试次数不随续办增加。
    const namingStore = openProjectStore(registry, {readOnly: true});
    if (namingStore.worktreeName) {
      const naming = namingStore.worktreeName(repository, input.workspaceIdentity);
      assert.deepEqual([naming?.identity, naming?.state, naming?.plannedName, naming?.attempts],
        [input.workspaceIdentity, rejectRename ? 'pending' : 'confirmed', '#17 Verify existing issue binding', 1]);
      // 续办回读仍是初始名称时沿用原因：被拒绝的记录不被改写成「尚未应用」。
      if (rejectRename) assert.equal(naming.reason, 'orca-rejected');
      // Worker 树同样落库：这份替身只接受交付树的显示名，Worker 树的命名被拒绝时记下待补原因，派工照常完成；
      // 记录带工单、父树和已确认的角色、槽位与轮次。
      const workers = namingStore.worktreeNames(repository).filter(row => row.source === 'delegation');
      assert.equal(workers.length > 0, Boolean(dualTrial || ledger.some(row => row.action === 'review-start')));
      for (const row of workers) {
        assert.deepEqual([row.state, row.reason, row.attempts, row.issue, row.parentId, row.plannedName],
          ['pending', 'orca-rejected', 1, 17, input.workspaceIdentity, '#17 ' + row.role]);
        assert.ok(row.slot === null ? row.round === null : row.plannedName.endsWith('候选 ' + row.slot) && row.round);
      }
    }
  }
  assert.equal(ledger.filter(row => row.action === 'git-push').length, 1);
  assert.deepEqual(ledger.filter(row => row.action === 'create-pr'), [{ action: 'create-pr', pr: 37, sha: candidateSha, closes: ['Closes #17'] }]);
  assert.equal(delivered.sha, candidateSha);
  const evidence = { status: 'passed', controllerCommit: revision, repository, issue: 17, rejected: denied,
    ...(managed && {startEngineOverride: env.XIESHU_DELIVERY_ENGINE, resumeEngineOverride: null}),
    registration, delivery: child, registrationBeforeInterrupt: before, concurrentRegistrations: attached, duplicateBinding: repeat, phase: state.phase,
    workspaceIdentity: input.workspaceIdentity, branch: input.branch, sessionId: input.sessionId, initialHead, advancedHead,
    creates: 1, sessions: 1, pr: delivered.pr, candidateSha: delivered.sha, createPullRequests: 1, phaseAfterPublication: delivered.phase, initialReadCheckpointEvent: String(initialHistory.events.find(event => event.activityTaskCompletedEventAttributes).eventId), temporalStartEvent: String(startEvent.eventId), precondition: 'native create applied; response held until both original CLI process groups were killed' };
  await Promise.all([json('report.json', evidence), json('parent-history.json', parentHistory), json('delivery-history.json', history), json('transport.json', ledger)]);
  console.log(JSON.stringify(evidence));
}

async function runRevisionTrial({launch, project, client, revision, registry, address}) {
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
  const enabled = await project('revision-plugin-on.json', 'flow-plugins', 'enable', 'issue-revision-admission', '--repository', repository);
  assert.equal(enabled.enabled, true);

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
  const intake = (await executions(client)).find(row => row.id === operationId && row.type === 'issueTaskIntake');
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
  assert.equal((await project('revision-plugin-off.json', 'flow-plugins', 'disable', 'issue-revision-admission', '--repository', repository)).enabled, false);
  assert.equal((await project('revision-plugin-reenabled.json', 'flow-plugins', 'enable', 'issue-revision-admission', '--repository', repository)).enabled, true);

  await rm(path.join(root, 'hold-response'));
  launch(17, 'revision-resumed.log');
  const resumed = await until('resumed original registration binding',
    () => cliBinding('revision-resumed.log', row => row.registration === operationId));
  assert.equal(resumed.workflowId, originalBinding.workflowId);
  const resumedIntake = (await executions(client)).find(row => row.id === operationId && row.type === 'issueTaskIntake');
  assert.ok(resumedIntake);
  assert.equal(resumedIntake.runId, intake.runId);
  const reservationStore = openProjectStore(registry, {readOnly: true});
  let reservation;
  try { reservation = reservationStore.operation(repository, operationId); }
  finally { reservationStore.close(); }
  assert.equal(reservation.state, 'reserved');
  assert.deepEqual(reservation.intakeRequest.issueCard, approvedPreview.card);
  const {createLiveDeliverySource} = await import('../../packages/experiment-records/src/live-deliveries.mjs');
  const view = createLiveDeliverySource({address});
  let eventOne;
  try {
    eventOne = await view.event(intakeInput.workflowId, '1', intake.runId);
    assert.equal(eventOne.fields.issueRevision, approvedPreview.card.revision);
  } finally { await view.close(); }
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

// ordinary: 已配置敏感规则；strict: 启用严格白名单；legacy: 模式引入前的登记；其余为未启用严格白名单的普通工单。
async function runPathTrial({pathTrial, launch, project, client, initialHead, revision, registry, profileValue, address, checkout}) {
  const id = issueTaskId(repository, 17);
  const ordinary = pathTrial === 'ordinary';
  const strict = pathTrial === 'strict';
  const legacy = pathTrial === 'legacy';
  const policyFile = path.join(root, 'control-policy.json');
  const rules = [{id: 'project.database', path: 'database/'}];
  const allowlistFile = path.join(root, 'allowlist.txt');
  const fixed = ['backend/main.mjs', 'test/new.test.mjs'];
  const health = async () => ({checkedAt: new Date().toISOString(), checks: []});
  await writeFile(path.join(root, 'issue-body.md'), '## 目标\n跨模块新增能力\n## 范围\n现有模块及必要的新文件\n## 验收条件\n- AC1: 验证实际 diff');
  let version;
  if (ordinary) {
    await writeFile(policyFile, JSON.stringify({rules}));
    ({version} = await project('policy-version.json', 'path-policy', repository, policyFile));
    const exception = {repository, taskId: id, rule: rules[0].id, version, path: 'database/approved.sql'};
    await writeFile(policyFile, JSON.stringify({rules, exceptions: [exception]}));
    await project('policy-enabled.json', 'path-policy', repository, policyFile);
  }
  if (strict) {
    await writeFile(allowlistFile, fixed.join('\n') + '\n');
    await project('allowlist-on.json', 'path-allowlist', repository, 'on', allowlistFile);
  }
  if (legacy) {
    // 模式引入前的登记没有固定路径门禁，续办时沿用原项目清单逐文件核对。
    const intake = id + '-intake';
    await admitProjectTask(profileValue, {id: intake, workflowId: intake, type: 'issueTaskIntake'}, {filename: registry, address, legacyIntake: true, health});
  }
  // 源仓先经控制端入口安装项目级 Git 钩子：派工登记 writer claim 时写入任务绑定，提交与直推由源仓里的钩子拦截。
  const installed = await project('git-hooks-installed.json', 'git-hooks', 'install', repository);
  assert.equal(installed.status, 'pass');
  assert.ok(installed.hooksPath.startsWith(checkout + path.sep), '钩子须装在试验的临时源仓里：' + installed.hooksPath);
  await rm(path.join(root, 'hold-response'));
  const originalWorker = launch(17, 'delivery.log');
  await until('bound ordinary fixture', async () => (await trace()).some(row => row.action === 'tree-and-session-created'));
  const {worktree, launch: original, prompt} = JSON.parse(await readFile(path.join(root, 'external-receipt.json'), 'utf8'));
  const cwd = worktree.path;
  const handle = client.workflow.getHandle(id);
  const state = (phase, sha) => until(phase + ' (' + (sha ?? 'any SHA') + ')', async () => {
    const result = await handle.query('state').catch(() => null);
    return result?.phase === phase && (sha === undefined || result.sha === sha) && result;
  });
  await state('discovering-candidate');
  const store = openProjectStore(registry, {readOnly:true});
  let pin;
  try { pin = store.operation(repository, id + '-intake').managed.pathPolicy; }
  finally { store.close(); }
  const change = async (file, contents) => {
    await mkdir(path.dirname(path.join(cwd, file)), {recursive: true});
    await writeFile(path.join(cwd, file), contents + '\n');
  };
  const commit = async (...args) => {
    await git(cwd, 'add', '--all');
    await git(cwd, 'commit', ...args);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const report = sha => writeFile(path.join(root, 'report-candidate'), sha);
  const hideReport = () => rm(path.join(root, 'report-candidate'));
  const writes = async () => (await trace()).filter(row => ['git-push', 'create-pr'].includes(row.action));
  const remoteHead = () => git(root, 'ls-remote', '--heads', path.join(root, 'remote.git'), worktree.branch);
  // 门禁管理使用的生产读路径：从真实 Temporal 历史回读所选 Run 启动时固定的路径模式。
  const gateEvidence = async () => {
    const view = createLiveDeliverySource({address});
    try {
      const {runId} = await handle.describe();
      const {pathMode, pathPolicyDigest, publication} = (await view.read(id, runId)).gateEvidence;
      return {pathMode, pathPolicyDigest, publication};
    } finally { await view.close(); }
  };
  // 路径范围的拒绝以普通失败留在历史：门禁管理据此回读被拒的候选与原因。
  const scopeRejections = async () => {
    const view = createLiveDeliverySource({address});
    try {
      const {runId} = await handle.describe();
      return (await view.read(id, runId)).gateEvidence.scopeRejections.map(({activity, candidateSha, reason}) => [activity, candidateSha, reason]);
    } finally { await view.close(); }
  };
  // 各分支都保留原始 Temporal 历史：门禁管理的回读测试与浏览器验收用它做可重复的隔离夹具。
  const finish = async report => {
    await json('delivery-history.json', await handle.fetchHistory());
    return json('report.json', report);
  };
  // 派工登记带任务绑定的 claim：交付角色、建树基准与开工时固定的路径策略；树内直接推送被 pre-push 拒绝且远端零写入。
  // 工作树私有配置与私有目录保持原状，钩子、令牌与路径策略只存在于源仓公共目录。
  const gitDir = await git(cwd, 'rev-parse', '--absolute-git-dir');
  await assert.rejects(readFile(path.join(gitDir, 'config.worktree')), {code: 'ENOENT'});
  await assert.rejects(readFile(path.join(gitDir, 'xieshu-precommit', 'path-policy.json')), {code: 'ENOENT'});
  const claims = new DatabaseSync(path.join(checkout, '.git', 'xieshu-v2', 'writer-claims.sqlite'), {readOnly: true});
  let bound;
  try {
    [bound] = claims.prepare(`SELECT b.role, b.base_sha AS baseSha, b.path_policy AS pathPolicy FROM writer_operations o
      JOIN writer_bindings b ON b.operation_id=o.operation_id WHERE o.workflow_id=? AND o.phase IN ('reserved','attempted','confirmed')`).all(id);
  } finally { claims.close(); }
  assert.equal(bound.role, 'delivery');
  assert.equal(bound.baseSha, initialHead);
  const policy = JSON.parse(bound.pathPolicy);
  assert.equal(policy.taskId, id);
  assert.equal(policy.repository, repository);
  await assert.rejects(git(cwd, 'push', path.join(root, 'remote.git'), 'HEAD:' + worktree.branch), /不接受直接 git push/);
  assert.equal(await remoteHead(), '');
  // 本地门禁先阻断越界提交，HEAD 与暂存区保持不变；绕过后仍由发布门禁拒绝。
  const blockedLocally = async (...args) => {
    await git(cwd, 'add', '--all');
    const [head, staged] = await Promise.all([git(cwd, 'rev-parse', 'HEAD'), git(cwd, 'diff', '--cached', '--name-only')]);
    const {stderr} = await gitResult(cwd, 'commit', ...args).then(() => assert.fail('越界提交应被本地门禁阻断'), error => error);
    assert.match(stderr, /提交已阻断/);
    assert.deepEqual(await Promise.all([git(cwd, 'rev-parse', 'HEAD'), git(cwd, 'diff', '--cached', '--name-only')]), [head, staged]);
    return JSON.parse(stderr.split('\n').find(line => line.startsWith('{')));
  };
  if (legacy) {
    // 旧 Run 沿原范围复验原结果：清单外改动在本地被阻断，绕过后仍在首次推送前被拒。
    assert.equal(pin, undefined);
    assert.match(prompt, /example.mjs/);
    assert.equal(policy.mode, 'strict');
    assert.deepEqual(policy.allowlist, ['example.mjs']);
    await change('new.txt', 'outside old allowlist');
    assert.deepEqual(await blockedLocally('-m', 'Outside legacy scope'),
      {status: 'blocked', taskId: id, version: policy.version, violations: [], outside: ['new.txt']});
    const sha = await commit('--no-verify', '-m', 'Outside legacy scope');
    await report(sha);
    assert.equal((await handle.result()).phase, 'reconciliation-required');
    assert.deepEqual(await writes(), []);
    assert.equal(await remoteHead(), '');
    const evidence = await gateEvidence();
    assert.deepEqual(evidence, {pathMode: null, pathPolicyDigest: null, publication: null});
    assert.deepEqual(await scopeRejections(), [['pushInitialCandidate', sha, '变更路径为空、非法或超出受信任 allowlist']]);
    return finish({status: 'passed', controllerCommit: revision, repository, pathMode: 'legacy', legacyRejected: sha,
      gateEvidence: evidence, delivery: {id, runId: (await handle.describe()).runId}, writes: []});
  }
  assert.equal(policy.digest, pin.digest);
  if (ordinary) assert.equal(pin.version, version);
  assert.doesNotMatch(prompt, /example.mjs/);
  if (strict) {
    assert.equal(pin.mode, 'strict');
    assert.deepEqual(pin.allowlist, fixed);
    assert.ok(prompt.includes('只在当前工作树的允许路径内实施：' + fixed.join('、')));
    assert.ok(prompt.includes('超出范围的改动会在发布前被拒绝'));
  } else {
    assert.equal(pin.mode, 'open');
    assert.equal('allowlist' in pin, false);
    assert.ok(prompt.includes('按工单目标与验收条件实施，PR 按实际 diff 审查'));
  }
  if (!ordinary && !strict) {
    // 严格白名单关闭：旧项目清单之外的一般改动和新增测试文件照常发布，逐文件清单不再拦截。
    await change('backend/main.mjs', 'cross-module backend edit');
    await change('new.txt', 'outside the old allowlist');
    await change('test/new.test.mjs', 'test("added", () => {});');
    const sha = await commit('-m', 'Ordinary edits and a new test outside the old allowlist');
    assert.equal(await git(cwd, 'diff', '--name-only', initialHead, sha), 'backend/main.mjs\nnew.txt\ntest/new.test.mjs');
    await report(sha);
    const delivered = await state('checking-ci', sha);
    assert.equal(delivered.pr, 37);
    await until('ordinary candidate pushed', async () => await remoteHead() === sha + '\t' + worktree.branch);
    const published = await writes();
    assert.deepEqual(published.filter(row => row.action === 'create-pr'), [{action: 'create-pr', pr: 37, sha, closes: ['Closes #17']}]);
    assert.equal(published.filter(row => row.action === 'git-push').length, 1);
    const evidence = await gateEvidence();
    assert.equal(evidence.pathMode, 'open');
    assert.equal(evidence.pathPolicyDigest, pin.digest);
    assert.equal(evidence.publication?.activity, 'confirmCreatedPublication');
    return finish({status: 'passed', controllerCommit: revision, repository, pathMode: pin.mode, initialHead, published: sha,
      pr: delivered.pr, gateEvidence: evidence, delivery: {id, runId: (await handle.describe()).runId}, writes: published});
  }
  if (strict) {
    // 清单内的改动照常发布，再由夹具的评审拒绝进入返修。
    await change('backend/main.mjs', 'cross-module backend edit');
    await change('test/new.test.mjs', 'test("added", () => {});');
    const inside = await commit('-m', 'Changes inside the allowlist fixed at registration');
    await writeFile(path.join(root, 'review-rejected'), inside);
    await report(inside);
    const reviewed = await state('awaiting-repair-candidate', inside);
    assert.equal(reviewed.pr, 37);
    const published = await writes();
    assert.deepEqual(published.filter(row => row.action === 'create-pr'), [{action: 'create-pr', pr: 37, sha: inside, closes: ['Closes #17']}]);
    assert.equal(published.filter(row => row.action === 'git-push').length, 1);
    // 运行中改写项目清单并重启 Worker：已开工的工单仍按开工时固定的清单核对，清单外的返修在推送前被拒。
    await writeFile(allowlistFile, 'frontend/main.mjs\n');
    await project('allowlist-edited.json', 'path-allowlist', repository, 'on', allowlistFile);
    await killGroup(originalWorker);
    launch(17, 'resumed-delivery.log');
    await until('worker attached to the original delivery', () => cliBinding('resumed-delivery.log', row => row.workspace === worktree.identity.key));
    await hideReport();
    await change('frontend/main.mjs', 'repair outside the allowlist fixed at registration');
    assert.deepEqual((await blockedLocally('-m', 'Repair outside the fixed allowlist')).outside, ['frontend/main.mjs']);
    const outside = await commit('--no-verify', '-m', 'Repair outside the fixed allowlist');
    await report(outside);
    assert.equal((await handle.result()).phase, 'reconciliation-required');
    assert.deepEqual(await writes(), published);
    assert.equal(await remoteHead(), inside + '\t' + worktree.branch);
    // 改写后的清单只用于之后登记的工单。
    const intake = issueTaskId(repository, 21) + '-intake';
    const later = await admitProjectTask(profileValue, {id: intake, workflowId: intake, type: 'issueTaskIntake'}, {filename: registry, address, health});
    assert.equal(later.pathPolicy.mode, 'strict');
    assert.deepEqual(later.pathPolicy.allowlist, ['frontend/main.mjs']);
    const reread = openProjectStore(registry, {readOnly: true});
    try { assert.deepEqual(reread.operation(repository, id + '-intake').managed.pathPolicy, pin); }
    finally { reread.close(); }
    const evidence = await gateEvidence();
    // 所选 Run 的当前候选是被拒的返修：回读不到它的发布记录，只回读到拒绝它的活动与原因。
    assert.deepEqual(evidence, {pathMode: 'strict', pathPolicyDigest: pin.digest, publication: null});
    assert.deepEqual(await scopeRejections(), [['publishCandidate', outside, '变更路径为空、非法或超出开工时固定的路径白名单']]);
    return finish({status: 'passed', controllerCommit: revision, repository, pathMode: 'strict', allowlist: fixed,
      editedAllowlist: later.pathPolicy.allowlist, initialHead, published: inside, rejected: outside, pr: reviewed.pr,
      gateEvidence: evidence, delivery: {id, runId: (await handle.describe()).runId}, writes: published});
  }
  for (const part of ['跨模块新增能力', 'AC1: 验证实际 diff', '本次启动标记', 'XIESHU_CANDIDATE ' + id + ' <完整SHA>']) {
    assert.ok(prompt.includes(part));
  }
  // Change project settings while the task is running. The hook still loads the reservation.
  await project('policy-off.json', 'path-policy', repository, 'off');
  await killGroup(originalWorker);
  launch(17, 'resumed-delivery.log');
  await until('worker attached to the original delivery', () => cliBinding('resumed-delivery.log', row => row.workspace === worktree.identity.key));
  // 运行中关闭项目规则不改写已开工的绑定：claim 里的路径策略仍是开工时固定的版本，源仓钩子继续生效。
  const hook = await project('hook.json', 'git-hooks', 'status', repository);
  assert.equal(hook.status, 'pass');
  assert.deepEqual(policy, pin);

  await change('staged-diff.txt', 'trailing whitespace \n<<<<<<< HEAD\n=======\n>>>>>>> other');
  await assert.rejects(commit('-m', 'Staged diff must still block'), error => {
    assert.match(error.stderr, /trailing whitespace/);
    assert.match(error.stderr, /leftover conflict marker/);
    return true;
  });
  assert.equal(await git(cwd, 'rev-parse', 'HEAD'), initialHead);
  await rm(path.join(cwd, 'staged-diff.txt'));

  await change('path-policy.json', JSON.stringify({rules: []}));
  await change('database/add.sql', 'new sensitive file');
  await change('database/change.sql', 'change sensitive file');
  await rm(path.join(cwd, 'database/delete.sql'));
  await git(cwd, 'mv', 'database/move.sql', 'moved.sql');
  await change('.github/workflows/pilot.yml', 'edit platform workflow');
  await change('database/approved.sql', 'exact project exception');
  const expected = [
    {path: '.github/workflows/pilot.yml', rule: 'platform.github-workflows'},
    ...['add', 'change', 'delete', 'move'].map(name => ({path: 'database/' + name + '.sql', rule: 'project.database'})),
  ];
  await git(cwd, 'add', '--all');
  const firstCommit = await gitResult(cwd, 'commit', '-m', 'Sensitive paths warn and allow the local commit');
  const warning = JSON.parse(firstCommit.stderr.split('\n').find(line => line.startsWith('{')));
  assert.deepEqual(warning, {status: 'warning', taskId: id, version, violations: expected});
  const firstBlocked = await git(cwd, 'rev-parse', 'HEAD');
  assert.match(firstBlocked, /^[a-f0-9]{40}$/);
  assert.notEqual(firstBlocked, initialHead);
  assert.equal(await git(cwd, 'rev-parse', 'HEAD^'), initialHead);
  await report(firstBlocked);
  await state('awaiting-feedback-reconciliation', firstBlocked);
  const receipt = await handle.executeUpdate('reconcileFeedback', {args: [firstBlocked]});
  assert.equal(receipt.status, 'confirmed');
  const firstState = await state('awaiting-repair-candidate', firstBlocked);
  assert.equal(firstState.pr, null);
  assert.deepEqual(firstState.pathGate, {sha: firstBlocked, baseSha: initialHead, version, violations: expected});
  assert.equal(firstState.feedback, receipt.messageId);
  const firstPublication = {writes: await writes(), remoteRef: await remoteHead()};
  assert.deepEqual(firstPublication, {writes: [], remoteRef: ''});

  await hideReport();
  await git(cwd, 'revert', '--no-edit', firstBlocked);
  await change('new.txt', 'unrelated but ordinary edit');
  const reverted = await commit('-m', 'Ordinary net diff above reverted sensitive commit');
  assert.equal(await git(cwd, 'diff', '--name-only', initialHead, reverted), 'new.txt');
  await report(reverted);
  await state('awaiting-feedback-reconciliation', reverted);
  assert.equal((await handle.executeUpdate('reconcileFeedback', {args: [reverted]})).status, 'confirmed');
  const revertedState = await state('awaiting-repair-candidate', reverted);
  assert.deepEqual(revertedState.pathGate.violations, firstState.pathGate.violations);
  assert.deepEqual(await writes(), []);
  assert.equal(await remoteHead(), '');

  await hideReport();
  await git(cwd, 'reset', '--hard', initialHead);
  await change('backend/main.mjs', 'cross-module backend edit');
  await change('frontend/main.mjs', 'cross-module frontend edit');
  await change('new.txt', 'outside the old allowlist');
  await change('unrelated.txt', 'left to PR review');
  await change('database/approved.sql', 'exact project exception');
  const accepted = await commit('-m', 'Cross-module implementation with ordinary extraneous edit');
  await writeFile(path.join(root, 'review-rejected'), accepted);
  await report(accepted);
  const reviewed = await state('awaiting-repair-candidate', accepted);
  assert.equal(reviewed.pr, 37);
  assert.equal(await remoteHead(), accepted + '\t' + worktree.branch);
  const published = await writes();
  assert.deepEqual(published.filter(row => row.action === 'create-pr'), [{action: 'create-pr', pr: 37, sha: accepted, closes: ['Closes #17']}]);
  assert.equal(published.filter(row => row.action === 'git-push').length, 1);

  await hideReport();
  await change('database/change.sql', 'sensitive repair');
  const blockedRepair = await commit('-m', 'Sensitive repair commits locally and remains subject to the publication gate');
  await report(blockedRepair);
  const repairState = await state('awaiting-repair-candidate', blockedRepair);
  assert.equal(repairState.pr, 37);
  assert.deepEqual(repairState.pathGate.violations, [{path: 'database/change.sql', rule: 'project.database'}]);
  assert.equal(await remoteHead(), accepted + '\t' + worktree.branch);
  assert.deepEqual(await writes(), published);

  await hideReport();
  await git(cwd, 'reset', '--hard', accepted);
  await rm(path.join(cwd, 'unrelated.txt'));
  const repaired = await commit('-m', 'Address the simulated review on the original PR');
  await report(repaired);
  await state('checking-ci', repaired);
  await until('repair pushed to the same PR branch', async () => await remoteHead() === repaired + '\t' + worktree.branch);
  const repairedWrites = await writes();
  assert.equal(repairedWrites.filter(row => row.action === 'git-push').length, 2);
  assert.equal(repairedWrites.filter(row => row.action === 'create-pr').length, 1);

  const ledger = await trace();
  const feedback = ledger.filter(row => row.action === 'feedback');
  assert.equal(feedback.length, 4);
  assert.ok(feedback.every(row => row.sessionId === original.outcome.sessionId));
  assert.equal(firstState.feedback, feedback[0].id);
  assert.equal(revertedState.feedback, feedback[1].id);
  assert.equal(reviewed.feedback, feedback[2].id);
  assert.equal(repairState.feedback, feedback[3].id);
  assert.doesNotMatch(feedback[0].body, /^pr:/m);
  assert.ok(feedback[0].body.split('\n').includes('sha: ' + firstBlocked));
  const pathGate = feedback[0].body.split('\n').find(line => line.startsWith('pathGate: '));
  assert.deepEqual(JSON.parse(pathGate.slice('pathGate: '.length)), firstState.pathGate);
  // 夹具把人工评审退回映射成一次失败的必需 CI：同一候选只发一条反馈，带 PR 与检查链接。
  assert.match(feedback[2].body, /GitHub Actions Fixture required CI · attempt 1 · failure/);
  assert.match(feedback[2].body, /^pr: 37$/m);
  const history = await handle.fetchHistory();
  const execution = await handle.describe();
  await Promise.all([
    json('report.json', {status: 'passed', controllerCommit: revision, repository, version, initialHead,
      firstBlocked, firstCommit: {...firstCommit, sha: firstBlocked, warning}, firstPublication,
      reverted, accepted, blockedRepair, repaired, pr: reviewed.pr, delivery: {id, runId: execution.runId},
      feedback: feedback.map(({id, sessionId}) => ({id, sessionId}))}),
    json('delivery-history.json', history), json('transport.json', ledger), json('original-brief.json', {prompt}),
  ]);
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
