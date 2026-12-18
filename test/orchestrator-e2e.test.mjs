import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';
import {
  createDefaultOrchestrator,
  createGitHubDeliveryAdapter,
  createOrcaSessionAdapter,
  createOrchestratorRoute,
  singlePrDeliveryFlow,
} from '../src/control/orchestrator/index.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_BASE = '0'.repeat(40);
const SHA_MERGE = '9'.repeat(40);

async function driveUntilSettled(orch, runId, advanceClock, maxTicks = 40) {
  const humanWaits = new Set(['approval', 'review_risk', 'review_protocol_error', 'user_input']);
  for (let i = 0; i < maxTicks; i++) {
    await orch.tick();
    const run = orch._store.getRun(runId);
    if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    if (run.status === 'waiting') {
      const openHuman = orch._store.listOpenWaits({ runId }).some(w => humanWaits.has(w.kind));
      if (openHuman) return run;
    }
    advanceClock(10_000);
  }
  return orch._store.getRun(runId);
}

test('E2E: single-pr-delivery full lifecycle with review rejection, lost merge receipt crash-recovery, and exact-SHA approval', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-orch-pr-'));
  const file = path.join(dir, 'orchestrator.sqlite');
  let store = openOrchestratorStore(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T01:00:00Z');
  const feedbackMessages = [];
  let coderSha = SHA_1;
  let reviewCalls = 0;
  let prCreatedCount = 0;
  let prExists = null;
  let mergePostCalls = 0;
  let mergeAlreadyApplied = false;

  const orcaTransport = {
    async spawnSession({ role, worktreePath }) {
      return {
        sessionId: `${role}-session-1`,
        worktreePath: worktreePath ?? `/tmp/wt-${role}`,
        branch: 'feat/issue-42',
      };
    },
    async sendMessage(msg) {
      feedbackMessages.push(msg);
      coderSha = SHA_2; // Author fixes and commits SHA_2 on the SAME coder session
      return { messageId: 'fb-' + feedbackMessages.length };
    },
    async observeSession({ role }) {
      if (role === 'coder') {
        return { state: 'candidate', sha: coderSha, baseSha: SHA_BASE, branch: 'feat/issue-42', reportId: `rep-${coderSha.slice(0, 6)}` };
      }
      if (role === 'reviewer') {
        reviewCalls++;
        if (reviewCalls === 1) {
          return { state: 'review-done', reportId: 'rev-1', findings: [{ severity: 'blocking', msg: 'handle null' }],
            checks: [{criterion: 'AC1', result: 'fail', evidence: 'null throws'}] };
        }
        return { state: 'review-done', reportId: 'rev-2', findings: [{ severity: 'advisory', msg: 'nice to have' }],
          checks: [{criterion: 'AC1', result: 'pass', evidence: 'null returns 0'}] };
      }
      return { state: 'working' };
    },
  };

  const githubClient = {
    async readBaseSha() { return SHA_BASE; },
    async pushBranch({ sha }) { return { head: sha }; },
    async findOpenPullRequest() { return prExists; },
    async getPullRequest() {
      return prExists ? { ...prExists, merged: mergeAlreadyApplied, mergeSha: mergeAlreadyApplied ? SHA_MERGE : null } : null;
    },
    async createPullRequest({ sha }) {
      prCreatedCount++;
      prExists = { pr: 101, head: sha, state: 'open', url: 'https://github.com/org/repo/pull/101' };
      return prExists;
    },
    async readChecks({ attempt, ...binding }) {
      return { ...binding, status: 'passed', runId: 500, attempt, baseSha: SHA_BASE, checks: [{ name: 'test', status: 'pass' }] };
    },
    async triggerRerun({ expectedAttempt, ...binding }) {
      return { ...binding, runId: 500, attempt: expectedAttempt };
    },
    async mergePullRequest({ sha }) {
      mergePostCalls++;
      if (mergePostCalls === 1) {
        // Simulate server applied the merge, then connection dropped before response arrived!
        mergeAlreadyApplied = true;
        throw Object.assign(new Error('ETIMEDOUT'), { retryable: true });
      }
      return { merged: true, mergeSha: SHA_MERGE, sha };
    },
  };

  const makeOrch = s => Object.assign(createDefaultOrchestrator({
    store: s,
    now: () => clock,
    adapters: {
      orca: createOrcaSessionAdapter({ transport: orcaTransport }),
      github: createGitHubDeliveryAdapter({ client: githubClient }),
    },
  }), { _store: s });

  let orch = makeOrch(store);
  const run = orch.startRun({
    flowType: 'single-pr-delivery',
    repository: 'org/repo',
    externalRef: 'issue:42',
    input: { issue: 42, title: 'Fix auth', worktreePath: '/tmp/wt-issue-42', branch: 'feat/issue-42' },
  });

  // Drive to awaiting_approval (passes review round 1 reject -> round 2 advisory pass -> publish -> CI pass)
  let state = await driveUntilSettled(orch, run.runId, ms => { clock += ms; });
  assert.equal(state.status, 'waiting');
  assert.equal(state.context.sha, SHA_2);
  assert.equal(state.context.pr, 101);
  assert.equal(feedbackMessages.length, 1);
  assert.equal(prCreatedCount, 1);

  const [approvalWait] = store.listOpenWaits({ runId: run.runId, kind: 'approval' });
  assert.ok(approvalWait);
  assert.match(approvalWait.card.summary, /独立审查通过/);

  // Wrong SHA must be rejected with 409!
  assert.throws(
    () => orch.resolveWait(approvalWait.waitId, { action: 'approve', repository: 'org/repo', pr: 101, sha: SHA_1, decisionId: 'dec-bad' }),
    /40 位 SHA 不符/,
  );

  // Exact SHA succeeds -> enters rechecking -> hits simulated timeout on merge -> simulates daemon restart!
  orch.resolveWait(approvalWait.waitId, { action: 'approve', repository: 'org/repo', pr: 101, sha: SHA_2, decisionId: 'dec-ok' }, 'operator');
  for (let i = 0; i < 6; i++) {
    await orch.tick();
    clock += 10_000;
  }
  // Simulate daemon crash & cold SQLite reopen!
  store.close();
  store = openOrchestratorStore(file);
  orch = makeOrch(store);
  orch.recoverInterruptedRuns();

  state = await driveUntilSettled(orch, run.runId, ms => { clock += ms; });
  assert.equal(state.status, 'completed');
  assert.equal(state.context.mergeSha, SHA_MERGE);
  // Critical K2 proof: merge API was called ONLY ONCE; recovery reconciled via GET PR!
  assert.equal(mergePostCalls, 1);
  // All locks released on completion!
  assert.equal(store.listLocks().length, 0);
  // Standard artifacts recorded for dashboard!
  const artifacts = store.listArtifacts(run.rootRunId);
  assert.deepEqual(artifacts.filter(a => a.kind === 'review').map(({payload: p}) =>
    [p.sha, p.status, p.checks[0].evidence]), [[SHA_1, 'fail', 'null throws'], [SHA_2, 'pass', 'null returns 0']]);
  assert.ok(artifacts.some(a => a.kind === 'pr'));
  const [review] = artifacts.find(a => a.name === 'delivery_checklist').payload.items;
  assert.deepEqual([review.sha, review.source, review.status], [SHA_2, 'agent', 'pass']);
});

test('E2E: review 3-round circuit breaker halts for review_risk decision and honors risk acceptance', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-orch-cb-'));
  const store = openOrchestratorStore(path.join(dir, 'orchestrator.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T02:00:00Z');
  let shaSeq = 1;
  const currentSha = () => String(shaSeq).repeat(40);

  const orca = createOrcaSessionAdapter({
    transport: {
      async spawnSession({ role, worktreePath }) { return { sessionId: `${role}-s`, worktreePath: worktreePath ?? '/tmp/wt-cb', branch: 'feat/cb' }; },
      async sendMessage() { shaSeq++; return { messageId: 'm-' + shaSeq }; },
      async observeSession({ role }) {
        if (role === 'coder') return { state: 'candidate', sha: currentSha(), baseSha: SHA_BASE, branch: 'feat/cb', reportId: 'r-' + shaSeq };
        return { state: 'review-done', reportId: 'rev-' + shaSeq, findings: [{ severity: 'blocking', msg: 'still failing' }],
          checks: [{criterion: 'AC1', result: 'fail', evidence: 'fixture exit 1'}] };
      },
    },
  });
  const github = createGitHubDeliveryAdapter({
    client: {
      async readBaseSha() { return SHA_BASE; },
      async pushBranch({ sha }) { return { head: sha }; },
      async findOpenPullRequest() { return null; },
      async createPullRequest({ sha }) { return { pr: 202, head: sha }; },
      async readChecks({ attempt, ...binding }) { return { ...binding, status: 'passed', runId: 1, attempt, baseSha: SHA_BASE, checks: [] }; },
    },
  });

  const orch = Object.assign(createDefaultOrchestrator({ store, now: () => clock, adapters: { orca, github } }), { _store: store });
  const run = orch.startRun({
    flowType: 'single-pr-delivery', repository: 'org/repo',
    input: { title: 'CB test', worktreePath: '/tmp/wt-cb', branch: 'feat/cb', maxReviewRounds: 3 },
  });

  const halted = await driveUntilSettled(orch, run.runId, ms => { clock += ms; });
  assert.equal(halted.status, 'waiting');
  assert.equal(halted.context.reviewRounds, 3);
  const [riskWait] = store.listOpenWaits({ runId: run.runId, kind: 'review_risk' });
  assert.ok(riskWait);

  // Accept risk -> proceeds past review to publishing -> awaiting_approval!
  orch.resolveWait(riskWait.waitId, { action: 'accept', repository: 'org/repo', sha: currentSha(), decisionId: 'risk-1', reason: 'accepted for pilot' }, 'maintainer');
  const next = await driveUntilSettled(orch, run.runId, ms => { clock += ms; });
  assert.equal(next.context.pr, 202);
  const [approval] = store.listOpenWaits({ runId: run.runId, kind: 'approval' });
  assert.match(approval.card.summary, /人工已接受审查风险.*accepted for pilot/);
  assert.doesNotMatch(approval.card.summary, /审查通过|已通过审查/);
  const reviews = store.listArtifacts(run.runId, {kind: 'review'}).map(a => a.payload);
  assert.deepEqual(reviews.map(p => p.status), ['fail', 'fail', 'fail', 'waived']);
  const waiver = reviews.at(-1);
  assert.deepEqual(waiver.checks, reviews.at(-2).checks);
  assert.deepEqual([waiver.sha, waiver.decidedBy, waiver.decisionId], [currentSha(), 'maintainer', 'risk-1']);
  const merged = singlePrDeliveryFlow.onTransition(next, [], [], {
    type: 'step.completed', stepId: 'merging', output: { mergeSha: SHA_MERGE },
  });
  const [review] = merged.recordArtifacts.find(a => a.name === 'delivery_checklist').payload.items;
  assert.deepEqual([review.status,review.source,review.reason,review.decidedBy], ['waived','human','accepted for pilot','maintainer']);
  const changed = singlePrDeliveryFlow.onTransition(next, [], [], {
    type: 'step.completed', stepId: 'checking_ci', output: {verdict: 'drifted', nextSha: SHA_MERGE},
  });
  assert.equal(changed.setContext.riskAcceptance, null);
  assert.equal(changed.addSteps[0].stepId, 'reviewing');
  const stale = singlePrDeliveryFlow.onTransition({...next,context:{...next.context,sha:SHA_MERGE}}, [], [], {
    type: 'wait.resolved', stepId: 'reviewing', wait: store.getWait(riskWait.waitId),
  });
  assert.equal(stale.failRun.reason, 'review-risk-binding-changed');
});

test('E2E: review skips, incomplete third-party evidence and candidate changes cannot assert a verified pass', async () => {
  const delivery = { reviewCard: { acceptanceItems: { AC1: 'a', AC2: 'b' } },
    candidateEvidence: {sha: SHA_1, text: 'private first report'} };
  const run = {runId:'r',repository:'org/repo',context:{sha:SHA_1, requireReview:false, delivery, pr:1}};
  const store = {listAgentSessions:()=>[{role:'reviewer',sessionId:'review'}]};
  const execute = (stepId, orca) => singlePrDeliveryFlow.executeStep({stepId},run,{store,orca,withPool:(_,f)=>f()});
  const skipped = await execute('reviewing');
  assert.equal(skipped.output.reviewArtifact.payload.status, 'waived');
  assert.match((await execute('awaiting_approval')).wait.card.summary, /已跳过独立审查/);
  run.context.requireReview = true;
  run.context.reviewRedispaches = 1;
  const partial = await execute('reviewing', {
    observe: async()=>({state:'review-done', findings:[], checks:[{criterion:'AC1',result:'pass',evidence:'ok'}]}),
    release: async()=>{},
  });
  assert.equal(partial.wait.kind,'review_protocol_error');
  assert.deepEqual(partial.recordArtifacts[0].payload.expectedCriteria,['AC1','AC2']);
  assert.equal(partial.recordArtifacts[0].payload.status,'pending');
  const adapter = createOrcaSessionAdapter({ transport: {
    observeSession: async () => ({state:'review-done',sha:SHA_2,findings:[],
      checks:['AC1','AC2'].map(criterion=>({criterion,result:'pass',evidence:'other SHA'}))}),
  }});
  store.upsertAgentSession = ()=>{};
  const stale = await execute('reviewing', {observe:adapter.observe, release: async()=>{}});
  assert.equal(stale.wait.kind,'review_protocol_error');
  assert.match(stale.wait.binding.reason,/SHA/);
  assert.deepEqual(stale.recordArtifacts[0].payload.checks,[]);
  for (const stepId of ['coding','checking_ci','rechecking']) {
    const trigger = {type:'step.completed',stepId,output:stepId==='coding' ? {sha:SHA_2} : {verdict:'drifted',nextSha:SHA_2}};
    const next = result => singlePrDeliveryFlow.onTransition(run,[],[],{...trigger,result}).setContext.delivery;
    assert.equal(next({}).candidateEvidence, undefined);
    assert.deepEqual(next({candidateEvidence:'second'}), {reviewCard:delivery.reviewCard,candidateEvidence:{sha:SHA_2,text:'second'}});
  }
});

test('E2E: parent-multi-agent parallel collaboration (1 parent + 3 children) & cascade cancellation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-orch-multi-'));
  const store = openOrchestratorStore(path.join(dir, 'orchestrator.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T03:00:00Z');
  const orca = createOrcaSessionAdapter({
    transport: {
      async spawnSession({ role, runId }) { return { sessionId: `${role}-${runId}`, worktreePath: role === 'researcher' ? null : `/tmp/wt-${runId}` }; },
      async observeSession() { return { state: 'done', output: { findings: [{ id: 'F1', title: 'Verified', status: 'pass' }] } }; },
    },
  });

  const orch = Object.assign(createDefaultOrchestrator({ store, now: () => clock, maxConcurrentAgents: 2, adapters: { orca } }), { _store: store });

  // 1 parent forks 3 clarification child runs concurrently!
  const parent = orch.startRun({
    flowType: 'parent-multi-agent', repository: 'org/repo', externalRef: 'issue:500',
    input: {
      title: '3-way parallel analysis',
      policy: 'all',
      children: [
        { flowType: 'clarification', input: { topic: 'backend-api' } },
        { flowType: 'clarification', input: { topic: 'frontend-ui' } },
        { flowType: 'clarification', input: { topic: 'perf-audit' } },
      ],
    },
  });

  const done = await driveUntilSettled(orch, parent.runId, ms => { clock += ms; });
  assert.equal(done.status, 'completed');
  const tree = store.runTreeView(parent.runId);
  assert.equal(tree.runs.length, 4);
  assert.ok(tree.artifacts.some(a => a.name === 'multi_agent_summary' && a.kind === 'checklist'));

  // 2. Cascade cancellation: parent waiting on 2 children that require approval -> cancel parent cancels all 3!
  const parent2 = orch.startRun({
    flowType: 'parent-multi-agent', repository: 'org/repo',
    input: {
      title: 'Cancellable tree',
      children: [
        { flowType: 'clarification', input: { topic: 't1', investigationScope: { objective: 'investigate 1' } } },
        { flowType: 'clarification', input: { topic: 't2', investigationScope: { objective: 'investigate 2' } } },
      ],
    },
  });
  await driveUntilSettled(orch, parent2.runId, ms => { clock += ms; });
  const cancelled = orch.cancelRun(parent2.runId, { actor: 'operator', reason: 'abort-tree' });
  assert.equal(cancelled.cancelledRunIds.length, 3);
  for (const r of store.runTreeView(parent2.runId).runs) {
    assert.equal(r.status, 'cancelled');
  }
});

test('E2E: deploy-verify exclusive env:* lock queuing and Saga rollback compensation on failure', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-orch-dep-'));
  const store = openOrchestratorStore(path.join(dir, 'orchestrator.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  let clock = Date.parse('2026-12-16T04:00:00Z');
  const log = [];
  const deployer = {
    async deploy({ environment, targetSha }) {
      log.push(`deploy:${environment}:${targetSha.slice(0, 4)}`);
      return { ok: true, deployedSha: targetSha, url: `https://${environment}.example.com` };
    },
    async verify({ environment, targetSha }) {
      log.push(`verify:${environment}:${targetSha.slice(0, 4)}`);
      if (targetSha === SHA_2) return { ok: false, reason: 'health-check-500' };
      return { ok: true, items: [{ id: 'V1', title: 'Health 200', status: 'pass', source: 'auto' }] };
    },
    async rollback({ environment, targetSha }) {
      log.push(`rollback:${environment}:${targetSha.slice(0, 4)}`);
      return { ok: true, restoredSha: targetSha };
    },
  };

  const orch = Object.assign(createDefaultOrchestrator({ store, now: () => clock, adapters: { deployer } }), { _store: store });

  const run1 = orch.startRun({
    flowType: 'deploy-verify', repository: 'org/app',
    input: { targetSha: SHA_1, previousSha: SHA_BASE, stagingEnv: 'staging' },
  });
  const run2 = orch.startRun({
    flowType: 'deploy-verify', repository: 'org/app',
    input: { targetSha: SHA_2, previousSha: SHA_1, stagingEnv: 'staging' },
  });

  // First tick: run1 acquires env:org/app:staging lock; run2 parks in resource_lock wait!
  await orch.tick();
  assert.equal(store.listLocks('env:').length, 1);
  assert.equal(store.listLocks('env:')[0].ownerRunId, run1.runId);
  assert.equal(store.listOpenWaits({ runId: run2.runId, kind: 'resource_lock' }).length, 1);

  // Subsequent ticks: run1 completes & releases lock -> run2 auto-wakes, deploys, fails verify, rolls back to SHA_1!
  for (let i = 0; i < 12; i++) {
    await orch.tick();
    clock += 5_000;
  }
  assert.equal(store.getRun(run1.runId).status, 'completed');
  assert.equal(store.getRun(run2.runId).status, 'failed');
  assert.equal(store.getRun(run2.runId).error.rolledBack, true);
  assert.equal(store.listLocks().length, 0);
  assert.deepEqual(log, [
    'deploy:staging:1111',
    'verify:staging:1111',
    'deploy:staging:2222',
    'verify:staging:2222',
    'rollback:staging:1111',
    'verify:staging:1111',
  ]);
});

async function productionApproval(t, { failProduction = false } = {}) {
  const store = openOrchestratorStore(':memory:');
  t.after(() => store.close());
  const calls = [];
  const live = new Map();
  const deployer = {
    async deploy({ environment, targetSha, runId }) {
      calls.push('deploy ' + environment);
      live.set(environment, { deployedSha: targetSha, runId });
      return { ok: true, deployedSha: targetSha };
    },
    async verify({ environment, targetSha }) {
      calls.push('verify ' + environment);
      const deployedSha = live.get(environment).deployedSha;
      return { ok: !(failProduction && environment === 'prod' && targetSha === SHA_1), deployedSha };
    },
    async readDeployment({ environment }) { return live.get(environment); },
    async rollback({ environment, targetSha, expectedRunId, failedSha }) {
      calls.push('rollback ' + environment);
      const current = live.get(environment);
      if (current.runId !== expectedRunId || current.deployedSha !== failedSha) {
        return { ok: false, reason: 'deployment changed' };
      }
      live.set(environment, { deployedSha: targetSha });
      return { ok: true, restoredSha: targetSha };
    },
  };
  let clock = Date.now();
  const orch = createDefaultOrchestrator({ store, now: () => clock, adapters: { deployer } });
  const drive = id => driveUntilSettled({ tick: orch.tick, _store: store }, id, ms => { clock += ms; });
  const start = input => orch.startRun({ flowType: 'deploy-verify', repository: 'org/app', input }).runId;
  const runId = start({ targetSha: SHA_1, previousSha: SHA_BASE, prodEnv: 'prod' });
  assert.equal((await drive(runId)).status, 'waiting');
  const [wait] = store.listOpenWaits({ runId, kind: 'approval' });
  const decide = fields => orch.resolveWait(wait.waitId, { ...wait.binding, decisionId: 'operator-1', ...fields });
  return { store, runId, calls, decide, drive, start, deployer, live };
}

test('E2E: deploy-verify production rejection stops forward steps before compensating staging', async t => {
  const { store, runId, calls, decide, drive } = await productionApproval(t);
  decide({ action: 'reject' });
  const run = await drive(runId);
  assert.deepEqual(calls, ['deploy staging', 'verify staging', 'rollback staging', 'verify staging']);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.reason, 'prod-approval-rejected');
  assert.equal(run.error.rolledBack, true);
  assert.equal(store.listLocks().length, 0);
});

test('E2E: deploy-verify only the bound environment can resolve production approval', async t => {
  const { store, runId, calls, decide, drive } = await productionApproval(t);
  for (const environment of ['qa', undefined, 'PROD']) {
    assert.throws(() => decide({ action: 'approve', environment }), { status: 409, code: 'invalid-wait-resolution' });
  }
  assert.throws(() => decide({ action: 'reject', environment: 'qa' }), { status: 409 });
  assert.equal(store.listOpenWaits({ runId, kind: 'approval' }).length, 1);
  assert.deepEqual(calls, ['deploy staging', 'verify staging']);
  decide({ action: 'approve', environment: 'prod' });
  assert.equal((await drive(runId)).status, 'completed');
  assert.deepEqual(calls, ['deploy staging', 'verify staging', 'deploy prod', 'verify prod']);
});

test('E2E: deploy-verify refuses legacy production decisions without a matching environment after restart', async t => {
  const { store, runId, calls, deployer } = await productionApproval(t);
  // Recreate a pre-upgrade approval, which did not require an environment.
  store.cancelOpenWaits(runId);
  const wait = store.openWait({ runId, stepId: 'approve_prod', kind: 'approval',
    binding: { repository: 'org/app', sha: SHA_1 } });
  store.resolveWait(wait.waitId, { action: 'approve', ...wait.binding, decisionId: 'old' });
  const restarted = createDefaultOrchestrator({ store, adapters: { deployer } });
  for (let i = 0; i < 5; i++) await restarted.tick();
  assert.deepEqual(calls, ['deploy staging', 'verify staging']);
  assert.equal(store.getRun(runId).error?.code, 'invalid-production-approval');
  assert.equal(store.listLocks().length, 0);
});

test('E2E: deploy-verify a failed production release cannot overwrite a newer staging deployment', async t => {
  const { store, runId, calls, decide, drive, start, live } = await productionApproval(t, { failProduction: true });
  const newer = start({ targetSha: SHA_2, previousSha: SHA_1 });
  assert.equal((await drive(newer)).status, 'completed');
  decide({ action: 'approve' });
  const run = await drive(runId);
  assert.deepEqual(calls.filter(c => c.startsWith('rollback')), ['rollback prod']);
  assert.equal(live.get('staging').deployedSha, SHA_2);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'rollback-ownership-conflict');
  assert.equal(store.latestArtifact(runId, 'rollback_staging'), null);
  assert.equal(store.listLocks().length, 0);
});

test('E2E: deploy-verify rejection preserves a later release of the same SHA by another run', async t => {
  const { runId, calls, decide, drive, start, live } = await productionApproval(t);
  const newer = start({ targetSha: SHA_1 });
  assert.equal((await drive(newer)).status, 'completed');
  decide({ action: 'reject' });
  const run = await drive(runId);
  assert.equal(run.error.code, 'rollback-ownership-conflict');
  assert.equal(run.error.observedRunId, newer);
  assert.equal(live.get('staging').runId, newer);
  assert.deepEqual(calls, ['deploy staging', 'verify staging', 'deploy staging', 'verify staging']);
});

test('E2E: deploy-verify rollback stops when the staging owner or version cannot be confirmed', async t => {
  for (const scenario of ['missing-reader', 'different-sha']) {
    const { runId, calls, decide, drive, deployer, live } = await productionApproval(t);
    if (scenario === 'missing-reader') delete deployer.readDeployment;
    else live.set('staging', { runId, deployedSha: SHA_2 });
    decide({ action: 'reject' });
    const run = await drive(runId);
    assert.equal(run.error.code, 'rollback-ownership-conflict');
    assert.equal(run.error.observedSha, scenario === 'missing-reader' ? null : SHA_2);
    assert.deepEqual(calls, ['deploy staging', 'verify staging']);
  }
});

test('E2E: deploy-verify a conditional rollback preserves a release changed after readback', async t => {
  const { store, runId, decide, drive, deployer, live } = await productionApproval(t);
  deployer.readDeployment = async ({ environment }) => {
    const observed = live.get(environment);
    live.set(environment, { runId: 'external-release', deployedSha: SHA_2 });
    return observed;
  };
  decide({ action: 'reject' });
  const run = await drive(runId);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.message, 'deployment changed');
  assert.equal(live.get('staging').deployedSha, SHA_2);
  assert.equal(store.latestArtifact(runId, 'rollback_staging'), null);
});

test('E2E: 4330 HTTP /api/runs, /api/waits/:id/resolve, /api/locks, and SSE /api/events', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-orch-http-'));
  const file = path.join(dir, 'registry.sqlite');
  const projectStore = openProjectStore(file);
  t.after(async () => { projectStore.close(); await rm(dir, { recursive: true, force: true }); });

  projectStore.put({ profile: { repository: 'org/http' }, state: 'active' });
  const orch = createDefaultOrchestrator({
    store: projectStore.orchestrator,
    adapters: {
      orca: createOrcaSessionAdapter({
        transport: {
          async spawnSession({ role }) { return { sessionId: `${role}-http` }; },
          async observeSession() { return { state: 'done', output: { findings: [{ id: 'F1', title: 'OK', status: 'pass' }] } }; },
        },
      }),
    },
  });

  const server = await listenCommunication(communicationService(projectStore), {
    port: 0,
    orchestratorRoute: createOrchestratorRoute({ orchestrator: orch, store: projectStore.orchestrator }),
  });
  t.after(() => server.close());

  const grant = grantAccess(projectStore, {
    role: 'operator', api: server.url, env: { XIESHU_COMMUNICATION_HOME: dir }, repository: 'org/http',
  });
  const { token } = JSON.parse(await readFile(grant.file, 'utf8'));
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const created = await fetch(`${server.url}/api/runs`, {
    method: 'POST', headers,
    body: JSON.stringify({
      flowType: 'clarification', repository: 'org/http',
      input: { topic: 'http-topic', investigationScope: { objective: 'check http' } },
    }),
  }).then(r => r.json());
  assert.ok(created.run.runId);

  await orch.tick();
  const tree = await fetch(`${server.url}/api/runs/${created.run.runId}`, { headers }).then(r => r.json());
  const wait = tree.waitsByRun[created.run.runId][0];
  assert.equal(wait.kind, 'approval');

  const resolved = await fetch(`${server.url}/api/waits/${wait.waitId}/resolve`, {
    method: 'POST', headers,
    body: JSON.stringify({ action: 'approve', ...wait.binding, decisionId: 'd-http-1' }),
  }).then(r => r.json());
  assert.equal(resolved.wait.status, 'resolved');

  for (let i = 0; i < 6; i++) await orch.tick();
  const finalTree = await fetch(`${server.url}/api/runs/${created.run.runId}`, { headers }).then(r => r.json());
  assert.equal(finalTree.target.status, 'completed');
  assert.ok(finalTree.events.length >= 4);
});

test('E2E: review rejects a revoked report at release and a legacy waiver without valid findings', async () => {
  const run = {runId:'r', repository:'org/repo', context:{ ...singlePrDeliveryFlow.initialPlan({}).context, sha:SHA_1 }};
  const keys = [];
  const orca = {
    spawn: async ({pendingOpKey}) => {
      keys.push(pendingOpKey);
      return { session:{role:'reviewer',sessionId:'reviewer-'+keys.length} };
    },
    observe:async()=>({state:'review-done',sha:SHA_1,findings:[]}),
    release:async()=>({reviewConflict:{state:'malformed-report',reason:'结论已变化',
      details:{code:'review-protocol-conflict',reportId:'new-message'}}}),
  };
  const store = {listAgentSessions:()=>[],latestArtifact:()=>({payload:{sha:SHA_1,status:'waived',blocking:[]}})};
  const review = () => singlePrDeliveryFlow.executeStep({stepId:'reviewing'},run,{store,orca,withPool:(_,fn)=>fn()});
  const changed = await review();
  assert.equal(changed.wait.kind,'review_protocol_error');
  assert.equal(changed.wait.binding.reportId,'new-message');
  run.context.reviewRounds = 1;
  await review();
  assert.notEqual(keys[0],keys[1]);
  run.context.riskAcceptance = {sha:SHA_1,decisionId:'old',reason:'accepted before upgrade'};
  assert.equal((await review()).wait.kind,'review_protocol_error');
  const calls=[];
  const github={
    readBaseSha:async()=>SHA_2,
    pushCandidate:async()=>{calls.push('push');return {ok:true};},
    ensurePullRequest:async()=>assert.fail('no new PR'),
    prepareMerge:async({pendingOpKey})=>{
      assert.ok(pendingOpKey);
      calls.push('merge-readback');
      return {pending:true};
    },
  };
  const advance=step=>singlePrDeliveryFlow.executeStep(step,run,{store,github,withPool:(_,fn)=>fn()});
  for (const stepId of ['publishing','rechecking','merging']) {
    assert.equal((await advance({stepId})).error.code,'review-protocol-conflict');
  }
  assert.deepEqual(calls,[]);
  run.context.pr=7;
  const merge=await advance({stepId:'merging',pendingOpKey:'merge:r:7:'+SHA_1});
  assert.equal(merge.status,'wait');
  assert.deepEqual(calls,['merge-readback']);
});
