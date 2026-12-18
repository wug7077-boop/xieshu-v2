import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { createGitHubDeliveryAdapter } from '../src/control/orchestrator/adapters/github-delivery.mjs';
import { createOrcaSessionAdapter } from '../src/control/orchestrator/adapters/orca-session.mjs';
import { startXieshuDaemon } from '../src/control/orchestrator/daemon.mjs';
import { createDefaultOrchestrator } from '../src/control/orchestrator/index.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { envLockKey, worktreeLockKey } from '../src/platform/contracts/orchestration.mjs';

const SHA_PREV = '1'.repeat(40);
const SHA_NEW = '2'.repeat(40);
const SHA_NEW2 = '3'.repeat(40);
const SHA_BASE = 'b'.repeat(40);

async function driveUntil(orch, runId, pred, advanceClock, maxTicks = 40) {
  for (let i = 0; i < maxTicks; i++) {
    await orch.tick();
    const run = orch._store.getRun(runId);
    if (pred(run)) return run;
    advanceClock(6_000);
  }
  return orch._store.getRun(runId);
}

test('[B1][B8] multi-step Saga rollback runs rollback_prod -> rollback_staging AND acquires env lock on staging rollback', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b1-saga-'));
  const store = openOrchestratorStore(path.join(dir, 'orch.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T05:00:00Z');
  const rollbacks = [];
  const lockSnapshotsAtRollback = [];
  const deployments = new Map();
  const deployer = {
    async deploy({ environment, targetSha, runId }) {
      deployments.set(environment, { runId, deployedSha: targetSha });
      return { ok: true, deployedSha: targetSha, url: `https://${environment}.example` };
    },
    async readDeployment({ environment }) { return deployments.get(environment); },
    async verify({ environment, targetSha }) {
      if (environment === 'prod' && targetSha === SHA_NEW) return { ok: false, reason: 'prod-smoke-failed', items: [{ id: 'P1', title: 'prod health', status: 'fail', source: 'auto' }] };
      return { ok: true, items: [{ id: 'S1', title: 'staging ok', status: 'pass', source: 'auto' }] };
    },
    async rollback({ environment, targetSha }) {
      rollbacks.push(environment);
      lockSnapshotsAtRollback.push({ environment, lock: store.getLock(envLockKey('org/app', environment)) });
      deployments.set(environment, { deployedSha: targetSha });
      return { ok: true, restoredSha: targetSha };
    },
  };

  const orch = Object.assign(createDefaultOrchestrator({ store, now: () => clock, adapters: { deployer } }), { _store: store });
  const run = orch.startRun({
    flowType: 'deploy-verify', repository: 'org/app',
    input: { targetSha: SHA_NEW, previousSha: SHA_PREV, stagingEnv: 'staging', prodEnv: 'prod' },
  });

  // Drive to approve_prod wait.
  await driveUntil(orch, run.runId, r => store.listOpenWaits({ runId: r.runId, kind: 'approval' }).length > 0, ms => { clock += ms; });
  assert.equal(store.getLock(envLockKey('org/app', 'staging')), null, 'staging lock released after verify_staging');

  const [approval] = store.listOpenWaits({ runId: run.runId, kind: 'approval' });
  orch.resolveWait(approval.waitId, { action: 'approve', repository: 'org/app', sha: SHA_NEW, environment: 'prod', decisionId: 'prod-ok' }, 'operator');

  const finalRun = await driveUntil(orch, run.runId, r => ['completed', 'failed'].includes(r.status), ms => { clock += ms; });
  assert.equal(finalRun.status, 'failed');
  assert.equal(finalRun.error?.rolledBack, true);
  assert.deepEqual(rollbacks, ['prod', 'staging']);
  // Verify staging rollback re-acquired the exclusive staging lock before invoking deployer.rollback!
  assert.equal(lockSnapshotsAtRollback[1].lock?.ownerRunId, run.runId);
  assert.equal(store.listLocks().length, 0, 'all env locks cleaned up after rollback');
});

test('[B2][B8] read-only reviewer release preserves coder worktree lock; dead reviewer redispatch clears opKey; approval rejection wakes coder', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b2-b8-'));
  const store = openOrchestratorStore(path.join(dir, 'orch.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T05:10:00Z');
  const spawnOpKeys = [];
  const sentFeedback = [];
  let reviewerCount = 0;
  let coderSha = SHA_NEW;
  let coderReportId = 'rep-1';

  const orca = createOrcaSessionAdapter({
    transport: {
      async spawnSession({ opKey, role, worktreePath }) {
        spawnOpKeys.push({ role, opKey });
        if (role === 'reviewer') reviewerCount++;
        return { sessionId: `${role}-${role === 'reviewer' ? reviewerCount : 1}`, worktreePath, branch: 'feat/x' };
      },
      async observeSession({ sessionId, role }) {
        if (role === 'coder') return { state: 'candidate', sha: coderSha, baseSha: SHA_BASE, branch: 'feat/x', reportId: coderReportId };
        if (sessionId === 'reviewer-1') return { state: 'stopped', reason: 'crash-1' };
        return { state: 'review-done', reportId: 'rev-ok', findings: [] };
      },
      async sendMessage(msg) {
        sentFeedback.push(msg);
        if (msg.opKey.includes('approval-reject')) {
          coderSha = SHA_NEW2;
          coderReportId = 'rep-2';
        }
        return { ok: true };
      },
      async releaseSession() { return { ok: true }; },
    },
  });

  const github = createGitHubDeliveryAdapter({
    client: {
      async readBaseSha() { return SHA_BASE; },
      async pushBranch({ sha }) { return { head: sha }; },
      async findOpenPullRequest() { return null; },
      async getPullRequest({ pr }) { return { pr, state: 'open', head: coderSha, url: `https://gh/pr/${pr}` }; },
      async createPullRequest() { return { pr: 77, head: coderSha, url: 'https://gh/pr/77' }; },
      async readChecks({ attempt, ...binding }) { return { ...binding, status: 'passed', runId: 9, attempt, baseSha: SHA_BASE, checks: [] }; },
      async triggerRerun({ expectedAttempt, ...binding }) { return { ...binding, runId: 9, attempt: expectedAttempt }; },
      async mergePullRequest() { return { merged: true, mergeSha: '9'.repeat(40) }; },
    },
  });

  const orch = Object.assign(createDefaultOrchestrator({ store, now: () => clock, adapters: { orca, github } }), { _store: store });
  const run = orch.startRun({
    flowType: 'single-pr-delivery', repository: 'org/app',
    input: { title: 'Lock + redispatch + reject', worktreePath: '/tmp/wt-b2', branch: 'feat/x' },
  });

  await driveUntil(orch, run.runId, r => store.listOpenWaits({ runId: r.runId, kind: 'approval' }).length > 0, ms => { clock += ms; });

  // [B2] Coder worktree lock MUST still be held after reviewer-1 and reviewer-2 were released!
  const wtLock = store.getLock(worktreeLockKey('/tmp/wt-b2'));
  assert.ok(wtLock, 'coder exclusive worktree lock must survive read-only reviewer release');
  assert.equal(wtLock.ownerSessionId, 'coder-1');

  // [B8] Dead reviewer-1 redispatch must have used fresh opKey (:1) rather than reusing (:0)!
  const reviewerKeys = spawnOpKeys.filter(k => k.role === 'reviewer').map(k => k.opKey);
  assert.equal(reviewerKeys.length, 2);
  assert.notEqual(reviewerKeys[0], reviewerKeys[1]);
  assert.match(reviewerKeys[1], /:1$/);

  // [B8] Human rejection at approval must send feedback to coder so coder produces SHA_NEW2!
  const [wait1] = store.listOpenWaits({ runId: run.runId, kind: 'approval' });
  orch.resolveWait(wait1.waitId, { action: 'reject', reason: 'needs-fix' }, 'operator');
  await driveUntil(orch, run.runId, r => store.listOpenWaits({ runId: r.runId, kind: 'approval' }).some(w => w.binding?.sha === SHA_NEW2), ms => { clock += ms; });
  assert.ok(sentFeedback.some(m => m.opKey.includes('approval-reject')), 'approval rejection feedback sent to coder');
});

test('[B3][B6] parked waiting runs never starve runnable runs, and approval wait expiration cleanly marks expired without 409 loop', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b3-b6-'));
  const store = openOrchestratorStore(path.join(dir, 'orch.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T05:20:00Z');
  const expiredTransitions = [];
  const resolvedTransitions = [];
  const waitFlow = {
    type: 'wait-test',
    version: 1,
    initialPlan(input) {
      return {
        context: { expiresAt: input.expiresAt ?? null, fast: Boolean(input.fast) },
        steps: [{ stepId: 's1', label: 'S1', kind: 'wait', dependsOn: [] }],
      };
    },
    async executeStep(_step, run) {
      if (run.context.fast) return { status: 'completed', output: { ok: true } };
      return {
        status: 'wait',
        wait: {
          kind: 'approval',
          binding: { repository: run.repository, sha: SHA_NEW },
          expiresAt: run.context.expiresAt,
        },
      };
    },
    onTransition(_run, _steps, _arts, trigger) {
      if (trigger.type === 'wait.expired') {
        expiredTransitions.push(trigger.wait.waitId);
        return { failRun: { reason: 'approval-expired' } };
      }
      if (trigger.type === 'wait.resolved') {
        resolvedTransitions.push(trigger.wait.waitId);
      }
      if (trigger.type === 'step.completed') return { completeRun: { summary: 'done' } };
      return {};
    },
  };

  const orch = Object.assign(createDefaultOrchestrator({
    store, now: () => clock, maxConcurrentRuns: 4, extraFlows: [waitFlow],
  }), { _store: store });

  // Park 6 runs (> maxConcurrentRuns = 4) in indefinite approval wait.
  const parked = [];
  for (let i = 0; i < 6; i++) {
    parked.push(orch.startRun({ flowType: 'wait-test', repository: 'org/app', input: {} }));
  }
  await orch.tick();
  await orch.tick();
  assert.equal(parked.every(r => store.getRun(r.runId).status === 'waiting'), true);
  assert.equal(store.claimRunnableRuns(clock, 4).length, 0, 'parked waiting runs without timer must NOT be claimed');

  // Now submit a fast runnable run -> must NOT be starved!
  const fastRun = orch.startRun({ flowType: 'wait-test', repository: 'org/app', input: { fast: true } });
  await orch.tick();
  assert.equal(store.getRun(fastRun.runId).status, 'completed');

  // [B6] Expiring approval wait must cleanly transition to 'expired' once without throwing 409 or double-firing wait.resolved!
  const expiringRun = orch.startRun({ flowType: 'wait-test', repository: 'org/app', input: { expiresAt: clock + 5_000 } });
  await orch.tick();
  clock += 6_000;
  await orch.tick();
  await orch.tick();
  assert.equal(store.getRun(expiringRun.runId).status, 'failed');
  assert.equal(expiredTransitions.length, 1);
  assert.equal(resolvedTransitions.length, 0);
  const waits = store.runTreeView(expiringRun.runId).waitsByRun[expiringRun.runId];
  assert.equal(waits[0].status, 'expired');
});

test('[B4][B5][B15] lock-wait race recovery, mid-spawn cancel zero-leak, and stop() awaits in-flight processRun', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b4-b5-b15-'));
  const store = openOrchestratorStore(path.join(dir, 'orch.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let releaseSpawnGate;
  const releasedTransportSessions = [];
  const orca = createOrcaSessionAdapter({
    transport: {
      async spawnSession({ worktreePath }) {
        await new Promise(resolve => { releaseSpawnGate = resolve; });
        return { sessionId: 'sess-aborted', worktreePath, branch: 'feat/aborted' };
      },
      async observeSession() { return { state: 'working' }; },
      async sendMessage() { return { ok: true }; },
      async releaseSession(arg) { releasedTransportSessions.push(arg.sessionId); return { ok: true }; },
    },
  });

  const orch = createDefaultOrchestrator({ store, adapters: { orca } });
  const run = orch.startRun({
    flowType: 'single-pr-delivery', repository: 'org/app',
    input: { worktreePath: '/tmp/wt-b5', branch: 'feat/aborted' },
  });

  // Start tick without awaiting so spawnSession pauses at releaseSpawnGate.
  const tickPromise = orch.tick();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(store.getLock(worktreeLockKey('/tmp/wt-b5'))?.ownerRunId, run.runId);

  // Cancel run mid-spawn and immediately call stop() while in-flight.
  orch.cancelRun(run.runId, { actor: 'operator', reason: 'abort-mid-spawn' });
  let stopDone = false;
  const stopPromise = orch.stop().then(() => { stopDone = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(stopDone, false, '[B15] stop() must wait for in-flight processRun before resolving');

  releaseSpawnGate();
  await Promise.all([tickPromise, stopPromise]);
  assert.equal(stopDone, true);
  assert.equal(store.listLocks().length, 0, '[B5] cancelled mid-spawn run must not leak resource_locks');
  assert.equal(store.countActiveAgentSessions(), 0, '[B5] cancelled mid-spawn run must not leak agent slots');
  assert.ok(releasedTransportSessions.includes('sess-aborted'), '[B5] transport session must be released');

  // [B4] Orphaned resource_lock wait reconciled by recoverInterruptedRuns() when lock is already free.
  const run2 = orch.startRun({
    flowType: 'single-pr-delivery', repository: 'org/app',
    input: { worktreePath: '/tmp/wt-b4', branch: 'feat/b4' },
  });
  store.openWait({
    runId: run2.runId, stepId: 'opening', kind: 'resource_lock',
    binding: { resourceKey: worktreeLockKey('/tmp/wt-b4'), holderRunId: 'gone' },
  });
  store.updateRun(run2.runId, { status: 'waiting', nextTickAt: null });
  orch.recoverInterruptedRuns();
  assert.equal(store.listOpenWaits({ runId: run2.runId, kind: 'resource_lock' }).length, 0);
  assert.equal(store.getRun(run2.runId).status, 'running');
});

test('[B7] early join (policy=any) cascade-cancels remaining live siblings', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b7-join-'));
  const store = openOrchestratorStore(path.join(dir, 'orch.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T05:30:00Z');
  const childFlow = {
    type: 'race-child',
    version: 1,
    initialPlan(input) {
      return { context: { finishFast: Boolean(input.finishFast) }, steps: [{ stepId: 'work', label: 'W', kind: 'action', dependsOn: [] }] };
    },
    async executeStep(_step, run) {
      if (run.context.finishFast) return { status: 'completed', output: { winner: true } };
      return { status: 'wait', keepAttempt: true, retryAfterMs: 60_000 };
    },
    onTransition(_run, _steps, _arts, trigger) {
      if (trigger.type === 'step.completed') return { completeRun: { summary: 'won' } };
      return {};
    },
  };

  const orch = Object.assign(createDefaultOrchestrator({ store, now: () => clock, extraFlows: [childFlow] }), { _store: store });
  const parent = orch.startRun({
    flowType: 'parent-multi-agent', repository: 'org/app',
    input: {
      title: 'Race any',
      policy: 'any',
      children: [
        { flowType: 'race-child', input: { finishFast: true } },
        { flowType: 'race-child', input: { finishFast: false } },
      ],
    },
  });

  const finished = await driveUntil(orch, parent.runId, r => ['completed', 'failed'].includes(r.status), ms => { clock += ms; });
  assert.equal(finished.status, 'completed');
  const children = store.listRuns({ rootRunId: parent.runId }).filter(r => r.parentRunId === parent.runId);
  assert.equal(children.length, 2);
  assert.equal(children.filter(c => c.status === 'completed').length, 1);
  assert.equal(children.filter(c => c.status === 'cancelled').length, 1, 'slower sibling must be cascade-cancelled');
});

test('[B9][B10][B11][B12] HTTP auth, cross-repo isolation, actor integrity, path redaction, SSE shutdown, and code-governance wiring on 4330', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b9-b12-'));
  const statePath = path.join(dir, 'registry.sqlite');
  const envA = { ...process.env, XIESHU_COMMUNICATION_HOME: path.join(dir, 'creds-a') };
  const envG = { ...process.env, XIESHU_COMMUNICATION_HOME: path.join(dir, 'creds-g') };

  const daemon = await startXieshuDaemon({ filename: statePath, port: 0, startScheduler: false, startWakeLoop: false });
  let daemonClosed = false;
  t.after(async () => {
    if (!daemonClosed) await daemon.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  // Register two projects (repo-a, repo-b) to verify cross-repo isolation & code-governance route.
  daemon.store.save({ repository: 'org/repo-a', baseBranch: 'main', state: 'active', profile: { repository: 'org/repo-a', baseBranch: 'main' } });
  daemon.store.save({ repository: 'org/repo-b', baseBranch: 'main', state: 'active', profile: { repository: 'org/repo-b', baseBranch: 'main' } });
  daemon.store.putCommunicationThread({
    threadId: 'thread-a1', repository: 'org/repo-a', issue: 1, sessionId: '11111111-1111-4111-8111-111111111111', status: 'active',
  });

  grantAccess(daemon.store, { role: 'operator', repository: 'org/repo-a', api: daemon.url, env: envA });
  grantAccess(daemon.store, { role: 'operator', repository: 'global', api: daemon.url, env: envG });
  grantAccess(daemon.store, { role: 'workbench', repository: 'global', api: daemon.url, env: envG });
  grantAccess(daemon.store, {
    role: 'agent', repository: 'org/repo-a', threadId: 'thread-a1', session: '11111111-1111-4111-8111-111111111111', api: daemon.url, env: envA,
  });

  const opAToken = machineCredential('operator', undefined, envA).token;
  const opGlobalToken = machineCredential('operator', undefined, envG).token;
  const wbGlobalToken = machineCredential('workbench', undefined, envG).token;
  const agentAToken = machineCredential('agent', '11111111-1111-4111-8111-111111111111', envA).token;

  const agentSession = '11111111-1111-4111-8111-111111111111';
  const req = (pathname, { method = 'GET', token, body, session } = {}) => fetch(`${daemon.url}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(session ? { 'x-xieshu-session': session } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  // [B12] Code Governance route from parallel dev line (#473-#478) must be wired on xieshu-daemon (NOT 503!).
  const cgRes = await req('/v1/code-governance/bindings?repository=org/repo-a', { token: opAToken });
  assert.notEqual(cgRes.status, 503, 'xieshu-daemon must mount codeGovernance routes on 4330');
  assert.equal(cgRes.status, 200);

  // [B9] Agent cannot POST /api/runs.
  const agentStart = await req('/api/runs', {
    method: 'POST', token: agentAToken, session: agentSession,
    body: { flowType: 'clarification', repository: 'org/repo-a', input: { topic: 'hijack' } },
  });
  assert.equal(agentStart.status, 403);

  // Create run in repo-b (with local worktree path & lock) and two runs in repo-a (different threadIds).
  const runB = (await (await req('/api/runs', {
    method: 'POST', token: opGlobalToken,
    body: { flowType: 'single-pr-delivery', repository: 'org/repo-b', input: { worktreePath: '/secret/home/wt-b', cwd: '/secret/cwd' } },
  })).json()).run;
  daemon.store.orchestrator.acquireLock(worktreeLockKey('/secret/home/wt-b'), runB.runId, { meta: { worktreePath: '/secret/home/wt-b' } });

  // [B9] Operator scoped to repo-a CANNOT attach child run to repo-b parentRunId!
  const xRepoChild = await req('/api/runs', {
    method: 'POST', token: opAToken,
    body: { flowType: 'clarification', repository: 'org/repo-a', parentRunId: runB.runId, input: { topic: 'exfil' } },
  });
  assert.equal(xRepoChild.status, 403);

  // [B9] Agent scoped to thread-a1 can read thread-a1 run, but NOT thread-a2 run in same repo!
  const runA1 = (await (await req('/api/runs', {
    method: 'POST', token: opAToken,
    body: { flowType: 'clarification', repository: 'org/repo-a', threadId: 'thread-a1', input: { topic: 't1' } },
  })).json()).run;
  const runA2 = (await (await req('/api/runs', {
    method: 'POST', token: opAToken,
    body: { flowType: 'clarification', repository: 'org/repo-a', threadId: 'thread-a2', input: { topic: 't2' } },
  })).json()).run;
  const agentListRes = await req('/api/runs', { token: agentAToken, session: agentSession });
  assert.equal(agentListRes.status, 200);
  const agentList = await agentListRes.json();
  assert.deepEqual(agentList.runs.map(r => r.runId), [runA1.runId]);
  assert.equal((await req(`/api/runs/${runA2.runId}`, { token: agentAToken, session: agentSession })).status, 403);

  // [B11] Workbench responses redact local absolute filesystem paths!
  const sha = 'b'.repeat(40);
  const original = daemon.store.orchestrator.getRun(runB.runId);
  daemon.store.orchestrator.updateRun(runB.runId, {context:{...original.context, sha,
    delivery:{reviewCard:{acceptance:'private-issue'},candidateEvidence:{sha,text:'private-report'}},
    riskAcceptance:{sha,reason:'人工保留该风险',decisionId:'risk-b'}}});
  const legacy = daemon.store.orchestrator.openWait({runId:runB.runId,kind:'approval',stepId:'awaiting_approval',
    binding:{sha,repository:runB.repository,pr:5},
    card:{title:'合并批准',summary:'已通过审查与首轮 CI',actions:[{id:'approve',label:'批准'}]}});
  const wbView = await (await req(`/api/runs/${runB.runId}`, { token: wbGlobalToken })).json();
  const wbList = await (await req('/api/runs', {token:wbGlobalToken})).json();
  for (const response of [wbView, wbList]) {
    assert.doesNotMatch(JSON.stringify(response), /private-issue|private-report/);
    const waits = response.openWaits ?? response.waitsByRun[runB.runId];
    const card = waits.find(w=>w.waitId===legacy.waitId).card;
    assert.equal(card.reviewStatus,'waived');
    assert.match(card.summary,/人工保留该风险/);
  }
  assert.equal(daemon.store.orchestrator.getWait(legacy.waitId).card.summary, '已通过审查与首轮 CI');
  assert.equal(wbView.target.context.worktreePath, undefined);
  assert.equal(wbView.target.context.cwd, undefined);
  assert.ok(!wbView.locks[0].resourceKey.includes('/secret/home'));
  assert.match(wbView.locks[0].resourceKey, /^worktree:wt-b#[a-f0-9]{8}$/);

  // [A4] Malformed % path returns 400 (not 500).
  const badPath = await req('/api/runs/%E0%A4%A', { token: opGlobalToken });
  assert.equal(badPath.status, 400);

  // [B9] Cancel ignores forged body.actor!
  await req(`/api/runs/${runA1.runId}/cancel`, {
    method: 'POST', token: opAToken,
    body: { actor: 'forged-admin', reason: 'done' },
  });
  assert.notEqual(daemon.store.orchestrator.getRun(runA1.runId).error?.actor, 'forged-admin');

  // [B10] Active SSE /api/events client must NOT hang daemon.close()!
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${daemon.url}/api/events`, {
    headers: { authorization: `Bearer ${wbGlobalToken}` },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  // Close daemon while SSE stream is open — must finish promptly (<2s)!
  const closeStart = Date.now();
  await daemon.close();
  daemonClosed = true;
  sseAbort.abort();
  assert.ok(Date.now() - closeStart < 2_000, 'daemon.close() must terminate active SSE streams promptly');
});

test('[B16] wake-gateway preserves backoff on unresolved uncertain batch without deferred rows', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-b16-wake-'));
  const storePath = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(storePath);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T05:40:00Z');
  let locateCalls = 0;
  const session = '22222222-2222-4222-8222-222222222222';
  store.put({ profile: { repository: 'org/app' }, state: 'active' });
  const { threadId } = await communicationService(store).bind({ repository: 'org/app', issue: 99, session });
  store.putCommunicationThread({
    ...store.communicationThread(threadId),
    continuation: { intakeRunId: 'run-99', workspaceIdentity: 'wt2:local:app99' },
  });

  const gw = wakeGateway(store, storePath, {
    now: () => clock,
    onError: () => {},
    transport: {
      async senderTerminalHandle() { return 'term-1'; },
      async locate(_repo, _sess, _id, opts) {
        if (opts?.history) locateCalls++;
        return { state: 'idle', workspaceIdentity: 'wt2:local:app99', transcript: [] };
      },
      async receipt() { return null; },
      async send() { throw Object.assign(new Error('ambiguous-drop'), { receipt: { requestId: 'req-b16' } }); },
    },
  });
  gw.submit(threadId, { intakeRunId: 'run-99', operationKey: 'wake-b16', itemIds: ['child:99'] });
  await gw.initializeSender();
  // First poll: sends & fails ambiguously -> moves to uncertain with backoff.
  await gw.poll();
  assert.equal(gw.get(threadId, 'wake-b16').status, 'uncertain');
  // Advance past initial send backoff so reconciliation runs once and finds no receipt.
  clock += 20_000;
  await gw.poll();
  assert.equal(locateCalls, 1);

  // Poll again 1s later (< backoff): MUST skip due to preserved backoff!
  clock += 1_000;
  await gw.poll();
  assert.equal(locateCalls, 1, 'backoff must not be wiped when uncertain batch remains unresolved');

  // After 35s, backoff expires and reconciles again.
  clock += 35_000;
  await gw.poll();
  assert.equal(locateCalls, 2);
});
