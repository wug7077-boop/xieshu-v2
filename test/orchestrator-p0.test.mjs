import { test } from 'node:test';
import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evaluateReviewOutcome } from '../src/domain/orchestrator-kernel.mjs';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';
import { managedGitHub } from '../src/control/orchestrator/adapters/managed-github.mjs';
import { startXieshuDaemon } from '../src/control/orchestrator/daemon.mjs';
import { createDefaultOrchestrator, createOrcaSessionAdapter, singlePrDeliveryFlow } from '../src/control/orchestrator/index.mjs';

const repository = 'demo/fixture';
const sha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const run = { runId: 'fixture', repository, context: { sha, baseSha, pr: 1, requireReview: true } };
const withPool = (_, fn) => fn();

for (const stepId of ['checking_ci', 'rechecking']) {
  test(stepId + ' only accepts explicit CI success', async () => {
    const step = { stepId, pendingOpKey: 'rerun:fixture:1:' + sha + ':2',
      pendingOpMeta: { triggered: true, runId: 91, baseSha, attempt: 2 } };
    const approved = { ...run, context: { ...run.context, ciRunId: 91, ciAttempt: 1,
      approval: { action: 'approve', decisionId: 'fixture', repository, pr: 1, sha } } };
    for (const status of ['unknown', undefined, 'stale', 'cancelled', 'passed', 'pending', 'failed', null]) {
      const result = await singlePrDeliveryFlow.executeStep(step, stepId === 'rechecking' ? approved : run, {
        store: { listAgentSessions: () => [] }, withPool, orca: { send: async () => {} },
        github: { readChecks: async () => status === null ? null : { status } },
      });
      if (status === 'pending') assert.equal(result.status, 'wait');
      else if (status === 'passed') assert.equal(result.output.verdict, 'passed');
      else if (status === 'failed') assert.equal(result.output.verdict, 'reject-to-author');
      else assert.equal(result.error?.code, 'invalid-ci-status', String(status));
    }
  });
}

test('malformed review evidence uses the bounded redispatch and risk wait', async () => {
  const session = { sessionId: 'review', role: 'reviewer', status: 'active' };
  const store = { listAgentSessions: () => [session], upsertAgentSession() {}, transaction: fn => fn() };
  for (const findings of [{ severity: 'blocking' }, 'bad', undefined, null, [null], [42], [{ severity: 'bogus' }]]) {
    const orca = createOrcaSessionAdapter({ transport: {
      observeSession: async () => ({ state: 'review-done', findings }),
    } });
    const execute = reviewRedispaches => singlePrDeliveryFlow.executeStep({ stepId: 'reviewing' },
      { ...run, context: { ...run.context, reviewRedispaches } }, { store, orca, withPool });
    assert.equal((await execute(0)).setContext?.reviewRedispaches, 1);
    assert.equal((await execute(1)).wait?.kind, 'review_risk');
    assert.throws(() => evaluateReviewOutcome({ round: 1, findings }), /findings/);
  }
});

test('unhandled step failure terminates once and frees locks', async t => {
  const store = openOrchestratorStore(':memory:');
  t.after(() => store.close());
  const orca = { spawn: async ({ run }) => {
    store.acquireLock('worktree:/fixture', run.runId);
    throw Object.assign(new Error('permanent'), { retryable: false, code: 'fixture-error' });
  } };
  const scheduler = createDefaultOrchestrator({ store, adapters: { orca } });
  const { runId } = scheduler.startRun({ flowType: singlePrDeliveryFlow.type, repository });
  for (let i = 0; i < 3; i++) await scheduler.tick();
  assert.equal(store.getRun(runId).status, 'failed');
  assert.equal(store.getRun(runId).error.code, 'fixture-error');
  assert.equal(store.listLocks().length, 0);
  assert.equal(store.runTreeView(runId).events.filter(e => e.eventType === 'run.failed').length, 1);
});

test('restart closes a previously stranded failed step without leaking scheduling capacity', async t => {
  const store = openOrchestratorStore(':memory:');
  t.after(() => store.close());
  const scheduler = createDefaultOrchestrator({ store });
  const { runId } = scheduler.startRun({ flowType: singlePrDeliveryFlow.type, repository });
  store.upsertStep({ ...store.getStep(runId, 'opening'), status: 'failed', error: { message: 'persisted failure' } });
  store.updateRun(runId, { status: 'running', nextTickAt: 0 });
  await scheduler.tick();
  assert.equal(store.getRun(runId).status, 'failed');
  assert.equal(store.getRun(runId).error.message, 'persisted failure');
  assert.equal(scheduler.stats().inFlightRuns, 0);
});

test('approval for an earlier candidate cannot be assigned to a new SHA', () => {
  const binding = { repository, pr: 1, sha: baseSha };
  const wait = { kind: 'approval', binding, resolution: { ...binding, action: 'approve', decisionId: 'old' } };
  const result = singlePrDeliveryFlow.onTransition(run, [], [], { type: 'wait.resolved', wait });
  assert.equal(result.failRun?.reason, 'approval-binding-changed');
});

test('daemon default single PR path checks registration before any host writes', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-daemon-default-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const daemon = await startXieshuDaemon({ filename: path.join(dir, 'db'), port: 0, startScheduler: false });
  t.after(() => daemon.close());
  const { runId } = daemon.orchestrator.startRun({ flowType: singlePrDeliveryFlow.type, repository, input: { issue: 7 } });
  await daemon.orchestrator.tick();
  assert.equal(daemon.store.orchestrator.getStep(runId, 'opening').error?.code, 'project-not-active');
  assert.equal(daemon.store.orchestrator.getRun(runId).status, 'failed');
});

test('default daemon drives a registered issue via host boundaries and reconciles lost receipts', async t => {
  const repository = 'Demo/Fixture';
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-daemon-boundaries-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const coder = '11111111-1111-4111-8111-111111111111';
  const reviewer = '22222222-2222-4222-8222-222222222222';
  const profile = { repository, baseBranch: 'main', workflow: 'check.yml', job: 'delivery-checks', allowedPaths: ['src/'] };
  const tree = { id: 'fixture', path: dir, identity: { key: 'wt2:fixture' }, projectId: 'github:' + repository, head: sha };
  const writes = [];
  const proof = { repository, headSha: sha, pr: 7, runId: 91, attempt: 1, baseSha: 'c'.repeat(40) };
  let mergePreflights = 0;
  let plan, daemon, runId;
  const current = () => daemon.store.orchestrator.getRun(runId);
  const step = () => daemon.store.orchestrator.getStep(runId, current().currentStep);
  const hostServices = {
    async readIssue(profile, number, {mode}) {
      assert.equal(mode, 'required');
      return {observed: {title: 'Fixture'}, card: {revision: 'fixture'}};
    },
    readRef: async () => baseSha,
    async command(program, args) {
      const reply = result => JSON.stringify({ ok: true, result });
      if (program === 'git') return args[0] === 'remote' ? 'https://github.com/' + repository + '.git'
        : args.includes('HEAD') ? sha : baseSha;
      switch (args.slice(0, 2).join(' ')) {
        case 'repo list': return reply({ repos: [{ id: 'repo', path: dir, kind: 'git',
          gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repository } }] });
        case 'worktree show': return reply({ worktree: tree });
        case 'agent launch':
          assert.match(step().pendingOpKey, /^review:/);
          assert.deepEqual(args.slice(args.indexOf('--agent'), args.indexOf('--surface')),
            ['--agent', 'codex', '--model', 'review-model', '--effort', 'high']);
          writes.push('review');
          return reply({ worktreeId: tree.id, outcome: { kind: 'structured', sessionId: reviewer }, prompt: { outcome: 'journaled' } });
        case 'agent read': {
          const id = args[2].split(':')[1];
          const text = id === coder ? 'XIESHU_CANDIDATE ' + plan.workflowId + ' ' + sha :
            JSON.stringify({ sha, checks: [{ criterion: 'AC1', result: 'pass', evidence: 'fixture' }], findings: [] });
          return reply({ orcaSessionId: id, state: 'done', entries: [{ kind: 'message', role: 'assistant', text }] });
        }
        default: assert.fail('unexpected command ' + args.slice(0, 2));
      }
    },
    async prepareTree(input, { recover, binding }) {
      plan = input;
      assert.equal(plan.displayName, undefined);
      assert.deepEqual([plan.agent, plan.model, plan.effort], ['claude', 'code-model', 'medium']);
      assert.match(step().pendingOpKey, /^open:/);
      assert.equal(binding(baseSha).pathPolicy.digest, current().context.pathPolicy.digest);
      tree.branch = 'refs/heads/' + input.branch;
      if (!recover) {
        writes.push('opening');
        throw new Error('lost opening receipt');
      }
      return { result: { worktree: tree, launch: { outcome: { sessionId: coder } } } };
    },
    activitiesFor(resolve) {
      const local = resolve();
      function lose(action) {
        local.markWrite(action);
        assert.ok(step().pendingOpKey);
        writes.push(action);
        throw new Error('lost ' + action);
      }
      return {
        pushInitialCandidate: () => lose('push'),
        reconcileInitialPush: () => ({ status: 'confirmed' }),
        publishCandidate: () => lose('create-pr'),
        reconcileInitialPublication: () => ({ status: 'confirmed', head: sha, pr: 7 }),
        inspectCandidate: () => ({ status: 'passed', verification: proof }),
        requestVerificationRerun(input, decision, pr, candidate, verification) {
          assert.equal(input.repository, repository);
          assert.equal(decision.repository, repository);
          assert.equal(local.approvalEvidence(decision), 'confirmed');
          assert.equal(local.approvalEvidence({ ...decision, sha: baseSha }), 'conflict');
          assert.deepEqual(verification, proof);
          assert.equal(step().pendingOpMeta.attempt, 2);
          assert.equal(step().pendingOpMeta.runId, proof.runId);
          lose('rerun');
        },
        reconcileVerificationRequest: () => ({ status: 'confirmed', runId: 91, expectedAttempt: 2 }),
        inspectVerificationRerun: () => ({ status: 'passed', verification: { ...proof, attempt: 2, baseSha } }),
        mergeCandidate() {
          assert.equal(step().pendingOpKey == null, true);
          if (++mergePreflights === 1) throw new Error('lost read before PUT');
          lose('merge');
        },
        reconcileMerge: () => ({ status: 'confirmed', mergeSha: 'f'.repeat(40) }),
      };
    },
  };
  const options = { filename: path.join(dir, 'db'), port: 0, startScheduler: false, hostServices };
  daemon = await startXieshuDaemon(options);
  t.after(() => daemon.close());
  daemon.store.save({ profile, state: 'active', repositoryId: 19, workflowBlob: 'f'.repeat(40) });
  daemon.store.putAgentProfile({scope: 'global', role: 'delivery', agent: 'claude', model: 'code-model', effort: 'medium'});
  daemon.store.putAgentProfile({scope: 'global', role: 'review', agent: 'codex', model: 'review-model', effort: 'high'});
  ({ runId } = daemon.orchestrator.startRun({ flowType: singlePrDeliveryFlow.type, repository,
    input: { issue: 7 }, externalRef: 'issue:7' }));
  putSetting(daemon.store, 'orca.worktreeDisplayName', false);
  putSetting(daemon.store, 'review.dispatchEnabled', false, {repository});
  let paused = false;
  let restarted = false;
  for (let i = 0; i < 28; i++) {
    await daemon.orchestrator.tick();
    const store = daemon.store.orchestrator;
    if (current().status === 'completed') break;
    assert.notEqual(current().status, 'failed', JSON.stringify(current().error));
    const wait = store.listOpenWaits({ runId })[0];
    if (wait) {
      assert.equal(wait.kind, 'approval');
      daemon.orchestrator.resolveWait(wait.waitId, { ...wait.binding, decisionId: 'operator-1', action: 'approve' });
    } else if (current().status === 'waiting') {
      if (current().context.reviewPaused) {
        assert.equal(writes.includes('review'), false);
        assert.equal(current().context.sha, sha);
        if (!paused) {
          paused = true;
          // Rehydrate the historical context saved by a disabled managed dispatcher.
          store.updateRun(runId, {context: {...current().context, requireReview: false}});
        } else {
          assert.equal(current().context.requireReview, true);
          putSetting(daemon.store, 'review.dispatchEnabled', true, {repository});
        }
      } else assert.match(step().error?.message ?? 'lost delay', /^lost /);
      store.upsertStep({ ...step(), nextRetryAt: 0 });
      store.updateRun(runId, { nextTickAt: 0 });
      if (!restarted && step().pendingOpMeta?.sent === 'create-pr') {
        await daemon.close();
        daemon = await startXieshuDaemon(options);
        restarted = true;
      }
    }
  }
  assert.equal(current().status, 'completed', JSON.stringify(step()?.error));
  assert.equal(paused, true);
  assert.equal(current().context.reviewPaused, false);
  assert.equal(restarted, true);
  assert.equal(mergePreflights, 2);
  assert.deepEqual(writes, ['opening', 'review', 'push', 'create-pr', 'rerun', 'merge']);
});

test('managed delivery rejects crossed rerun proofs and reconciles pending writes without resending', async () => {
  const approval = { action: 'approve', decisionId: 'operator', repository, pr: 1, sha };
  const verification = { repository, pr: 1, headSha: sha, baseSha, runId: 91, attempt: 1 };
  const profile = { repository, baseBranch: 'main', workflow: 'check.yml', job: 'delivery-checks', allowedPaths: ['src/'] };
  const project = { profile, state: 'active', repositoryId: 19, workflowBlob: 'f'.repeat(40) };
  const session = { handleId: 'worker', workspaceKey: 'isolated', worktreePath: '/fixture', branch: 'topic' };
  const registry = { get: () => project, orchestrator: {
    listAgentSessions: () => [session],
    latestResolvedWait: () => ({ kind: 'approval', resolution: approval }),
  } };
  const candidate = { ...run, context: { ...run.context, ...session, coderHandleId: 'worker', baseBranch: 'main',
    delivery: { profile, managed: project }, pathPolicy: { mode: 'strict', digest: sha }, approval, verification } };
  let proof, observed, refReads = 0, writes = 0;
  const github = managedGitHub(registry, {
    readRef() { refReads++; return 'c'.repeat(40); },
    activitiesFor: () => ({
      inspectVerificationRerun: () => ({ status: 'passed', verification: proof }),
      requestVerificationRerun: () => writes++,
      reconcileVerificationRequest: () => observed,
      mergeCandidate: () => writes++,
      reconcileMerge: () => observed,
    }),
  });
  const rerun = github.forRun(candidate, { stepId: 'rechecking' });
  const expected = { ciRunId: 91, expectedAttempt: 2, baseSha, pendingOpKey: 'rerun:fixture:1:' + sha + ':2' };
  const conflict = { code: 'delivery-binding-conflict', retryable: false };
  observed = { status: 'pending' };
  assert.equal((await rerun.triggerRerun(expected)).pending, true);
  observed = { status: 'confirmed', runId: 92, expectedAttempt: 2 };
  await assert.rejects(rerun.triggerRerun(expected), conflict);
  for (const change of [{ runId: 92 }, { attempt: 3 }, { baseSha: sha }, { pr: 7 }]) {
    proof = { ...verification, attempt: 2, ...change };
    await assert.rejects(rerun.readChecks({ runId: 91, attempt: 2, baseSha }), conflict);
  }
  const merge = github.forRun(candidate, { stepId: 'merging' });
  const pending = { baseSha, pendingOpKey: 'merge:fixture:1:' + sha };
  observed = { status: 'pending' };
  assert.equal((await merge.prepareMerge(pending)).pending, true);
  observed = { status: 'confirmed', mergeSha: 'e'.repeat(40), head: baseSha };
  await assert.rejects(merge.prepareMerge(pending), conflict);
  observed.head = sha;
  assert.equal((await merge.prepareMerge(pending)).mergeSha, observed.mergeSha);
  assert.equal(refReads, 0);
  assert.equal((await merge.prepareMerge({ baseSha })).blocked, true);
  assert.equal(refReads, 1);
  assert.equal(writes, 0);
});
