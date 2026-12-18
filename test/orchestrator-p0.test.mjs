import { test } from 'node:test';
import { reviewHost } from './fixtures/review-host.mjs';
import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { evaluateReviewOutcome } from '../src/domain/orchestrator-kernel.mjs';
import { issueCard } from '../src/domain/issue-card.mjs';
import { managedOrca } from '../src/control/orchestrator/adapters/managed-orca.mjs';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { managedGitHub } from '../src/control/orchestrator/adapters/managed-github.mjs';
import { startXieshuDaemon } from '../src/control/orchestrator/daemon.mjs';
import { createDefaultOrchestrator, createOrcaSessionAdapter, handleOrchestratorHttp, singlePrDeliveryFlow } from '../src/control/orchestrator/index.mjs';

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

test('malformed review evidence uses bounded redispatch and a protocol wait', async () => {
  const session = { sessionId: 'review', role: 'reviewer', status: 'active' };
  const store = { listAgentSessions: () => [session], upsertAgentSession() {}, transaction: fn => fn() };
  for (const findings of [{ severity: 'blocking' }, 'bad', undefined, null, [null], [42], [{ severity: 'bogus' }]]) {
    const orca = createOrcaSessionAdapter({ transport: {
      observeSession: async () => ({ state: 'review-done', findings }),
    } });
    const execute = reviewRedispaches => singlePrDeliveryFlow.executeStep({ stepId: 'reviewing' },
      { ...run, context: { ...run.context, reviewRedispaches } }, { store, orca, withPool });
    assert.equal((await execute(0)).setContext?.reviewFailureStreak, 1);
    assert.equal((await execute(1)).wait?.kind, 'review_protocol_error');
    assert.throws(() => evaluateReviewOutcome({ round: 1, findings }), /findings/);
  }
});

test('受管普通工单按冻结验收项核对，遗漏、重复、伪造或隐瞒失败进入补派和协议故障等待', async () => {
  const card = issueCard(repository, 7, { title: '核对导出', body:
    '## 目标\n导出\n## 范围\n导出模块\n## 验收条件\nAC2: 保留表头\nAC7: 不重复' });
  const first = { criterion: 'AC2', result: 'pass', evidence: 'headers.test.mjs' };
  const second = { criterion: 'AC7', result: 'pass', evidence: 'rows.test.mjs' };
  const blocking = { path: 'export.mjs', line: 7, severity: 'blocking', trigger: '导出两次',
    impact: '重复行', evidence: 'rows.test.mjs', counterevidence: '缺少去重' };
  const sessionId = '22222222-2222-4222-8222-222222222222';
  async function review(checks, { findings = [], attempt = 0, reviewCard = card, candidate = sha } = {}) {
    const current = { ...run, context: { ...run.context, delivery: { reviewCard },
      reviewRounds: 0, maxReviewRounds: 3, reviewRedispaches: attempt } };
    let reviewer = { sessionId, runId: run.runId, handleId: 'review', role: 'reviewer', status: 'active',
      worktreePath:'/fixture/review', workspaceKey:'wt2:review' };
    const store = { getRun: () => current, getStep: () => null, listAgentSessions: () => [reviewer],
      upsertStep() {}, appendEvent() {}, releaseLock() {},
      upsertAgentSession: session => { reviewer = session; }, transaction: fn => fn() };
    const binding = {path:reviewer.worktreePath,identity:reviewer.workspaceKey};
    const plan = {sha, repository, opKey:'review:fixture:'+sha+':0:0'};
    const resourceBinding = () => ({resourceKey:binding.identity,state:'active',data:{
      operationKey:plan.opKey,sessionId,review:{runId:run.runId,plan,binding}}});
    const orca = managedOrca({ orchestrator: store,resourceBinding,readonlyWorkspaceIntact:()=>true }, {
      reviewTrees:{verifyReviewTree:async()=>binding}, async command(program, args) {
      assert.deepEqual(args.slice(0, 2), ['agent', 'read']);
      const text = JSON.stringify({ sha: candidate, checks, findings });
      return JSON.stringify({ ok: true, result: { orcaSessionId: sessionId, state: 'done',
        entries: [{ kind: 'message', role: 'assistant', text }] } });
    } });
    return singlePrDeliveryFlow.executeStep({ stepId: 'reviewing' }, current, { store, orca, withPool });
  }
  for (const checks of [[first], [first, first], [first, second, first],
    [first, { ...second, criterion: 'AC9' }], [first, { ...second, result: 'fail' }],
    [first, { ...second, result: 'unknown' }], [first, { ...second, result: 'ok' }],
    [first, { ...second, evidence: ' ' }]]) {
    assert.equal((await review(checks)).setContext?.reviewFailureStreak, 1, JSON.stringify(checks));
    assert.equal((await review(checks, { attempt: 1 })).wait?.kind, 'review_protocol_error');
  }
  assert.equal((await review([first, second], { candidate: baseSha })).setContext?.reviewFailureStreak, 1);
  const failed = [first, { ...second, result: 'fail' }];
  assert.equal((await review(failed, { findings: [{ ...blocking, severity: 'advisory' }] })).setContext?.reviewFailureStreak, 1);
  assert.equal((await review(failed, { findings: [blocking] })).output?.verdict, 'reject-to-author');
  assert.equal((await review([second, first])).output?.verdict, 'pass');
  const plain = { acceptance: '保留表头\n且不重复', acceptanceItems: {} };
  assert.equal((await review([first], { reviewCard: plain })).setContext?.reviewFailureStreak, 1);
  assert.equal((await review([{ ...first, criterion: 'AC1' }], { reviewCard: plain })).output?.verdict, 'pass');
  assert.equal((await review([first], { reviewCard: null })).output?.verdict, 'pass');
  const many = Array.from({ length: 31 }, (_, i) => ({ ...first, criterion: 'AC' + (i + 1) }));
  const large = { acceptanceItems: Object.fromEntries(many.map(item => [item.criterion, '核对'])) };
  assert.equal((await review(many, { reviewCard: large })).output?.verdict, 'pass');
  assert.equal((await review(many.slice(1), { reviewCard: large })).setContext?.reviewFailureStreak, 1);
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

test('审查不沿用旧 SHA 的作者回报，启动回执不明时用原简报回读旧会话', async t => {
  const registry = openProjectStore(':memory:');
  t.after(() => registry.close());
  const root = await mkdtemp(path.join(tmpdir(),'review-recovery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  registry.put({ profile: { repository,baseBranch:'main',workflow:'check.yml',job:'test',allowedPaths:['src/'] }, state: 'active' });
  const store = registry.orchestrator;
  const scheduler = createDefaultOrchestrator({ store });
  const { runId } = scheduler.startRun({ flowType: singlePrDeliveryFlow.type, repository, input: { issue: 7 } });
  const delivery = { workflowId:'task-7', candidateEvidence: { sha: baseSha, text: '上次已验证' },
    reviewCard: issueCard(repository, 7, { title: '历史', body: '## 目标\n导出\n## 范围\n导出器\n## 验收条件\n保留表头' }) };
  const coder = store.upsertAgentSession({runId,sessionId:'coder',role:'coder',workspaceKey:'wt2:author',worktreePath:'/fixture'});
  store.updateRun(runId, { status: 'running', currentStep: 'reviewing', context: { ...run.context, issue:7,
    coderHandleId:coder.handleId, worktreePath:coder.worktreePath, delivery } });
  const tree = { id: 'tree', projectId: 'github:' + repository, identity: { key: 'key' }, head: sha, path: '/fixture' };
  const sessionId = '22222222-2222-4222-8222-222222222222';
  let launches = 0;
  let launchedPrompt;
  let reads = 0;
  const review = () => store.getStep(runId,'reviewing').pendingOpMeta.sessionLaunch;
  const orca = managedOrca(registry, { reviewTrees:reviewHost(root), async command(program, args) {
    const ok = result => JSON.stringify({ ok: true, result });
    switch (args.slice(0, 2).join(' ')) {
      case 'worktree show': return ok({ worktree: tree });
      case 'agent launch': {
        launches++;
        launchedPrompt = args[args.indexOf('--prompt') + 1];
        throw Object.assign(new Error('Command failed: ' + args.join(' ')), { code: 'ETIMEDOUT', retryable: true });
      }
      case 'agent list':
        return ok({ agents: [{ kind: 'chat', agent:review().profile.agent, worktreeId:review().binding.id, orcaSessionId: sessionId }] });
      case 'agent show': return ok({orcaSessionId:sessionId,places:[{worktreeId:review().binding.id}]});
      case 'agent read':
        if (++reads === 1) return 'PRIVATE_JOURNAL_CONTENT...';
        if (reads === 2) return JSON.stringify({ ok: false, error: {
          code: 'daemon_unavailable', message: 'PRIVATE_JOURNAL_CONTENT', data: { operationId: 'original', effectsApplied: true },
        } });
        return ok({ orcaSessionId: sessionId,kind:'chat',agent:review().profile.agent,
          entries: [{ kind:'message',role: 'user', text: '旧版原始简报' }] });
      default: assert.fail('unexpected host call');
    }
  } });
  const spawn = () => orca.spawn({ store, run: store.getRun(runId), role: 'reviewer', writable: false,
    worktreePath: tree.path, brief: '独立审查', pendingOpKey: 'review:' + runId });
  await assert.rejects(spawn(), error => {
    assert.equal(error.code, 'ETIMEDOUT');
    assert.equal(error.retryable, true);
    assert.doesNotMatch(error.message, /--prompt|保留表头|导出器/);
    return true;
  });
  assert.doesNotMatch(launchedPrompt, /上次已验证/);
  assert.match(launchedPrompt, /全文按 AC1 核对/);
  const step = store.getStep(runId, 'reviewing');
  step.pendingOpMeta.sessionLaunch.prompt = '旧版原始简报';
  store.upsertStep(step);
  for (const attempt of [1, 2]) {
    await assert.rejects(spawn(), error => {
      assert.doesNotMatch(error.message, /PRIVATE|JOURNAL/);
      if (attempt === 2) {
        assert.equal(error.nativeCode, 'daemon_unavailable');
        assert.equal(error.operationId, 'original');
        assert.equal(error.effectsApplied, true);
      }
      return true;
    });
    assert.equal(store.getStep(runId, 'reviewing').pendingOpKey, step.pendingOpKey);
  }
  assert.equal((await spawn()).session.sessionId, sessionId);
  assert.equal(launches, 1);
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
  const observed = { title: 'Fixture', body: [
    '## 目标', '只修复导出', '## 范围', '只含导出器', '## 排除', '不改数据库',
    '## 验收条件', 'AC1: 表头完整', '```text', 'AC3: 反例', '```', 'AC7: 不重复',
  ].join('\n') };
  const card = issueCard(repository, 7, observed);
  let reads = 0;
  const proof = { repository, headSha: sha, pr: 7, runId: 91, attempt: 1, baseSha: 'c'.repeat(40) };
  let mergePreflights = 0;
  let plan, daemon, runId, reviewPrompt;
  const current = () => daemon.store.orchestrator.getRun(runId);
  const step = () => daemon.store.orchestrator.getStep(runId, current().currentStep);
  const review = () => step().pendingOpMeta.sessionLaunch.binding;
  const hostServices = {
    reviewTrees:reviewHost(dir),
    async readIssue(profile, number, {mode}) {
      assert.equal(mode, 'required');
      assert.equal(++reads, 1);
      return {observed, card};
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
          assert.deepEqual(current().context.delivery.reviewCard, card);
          assert.deepEqual(current().context.delivery.candidateEvidence.sha, sha);
          assert.equal(current().context.delivery.candidateEvidence.text.length, 12_000);
          assert.match(args[args.indexOf('--prompt') + 1], /仅供核对，不能替代独立审查[\s\S]*作者私有回报[\s\S]*回报已截断/);
          assert.doesNotMatch(args[args.indexOf('--prompt') + 1], /不展示尾部|XIESHU_CANDIDATE/);
          for (const item of [card.revision, card.goal, card.scope, card.excluded, card.acceptance, 'AC1、AC7']) {
            assert.ok(args[args.indexOf('--prompt') + 1].includes(item), item);
          }
          assert.deepEqual(args.slice(args.indexOf('--agent'), args.indexOf('--surface')),
            ['--agent', 'codex', '--model', 'review-model', '--effort', 'high']);
          writes.push('review');
          reviewPrompt = args[args.indexOf('--prompt') + 1];
          throw new Error('Command failed: ' + args.join(' '));
        case 'agent list':
          return reply({ agents: [{ kind: 'chat', agent:'codex', worktreeId:review().id, orcaSessionId: reviewer }] });
        case 'agent show': return reply({orcaSessionId:reviewer,places:[{worktreeId:review().id}]});
        case 'agent read': {
          const id = args[2].split(':')[1];
          const text = id === coder ? '作者私有回报\n' + 'x'.repeat(12000) + '不展示尾部\r\nXIESHU_CANDIDATE ' + plan.workflowId + ' ' + sha + '\n' :
            JSON.stringify({ sha, checks: ['AC7', 'AC1'].map(criterion => ({ criterion, result: 'pass', evidence: 'fixture' })), findings: [] });
          return reply({ orcaSessionId: id, state: 'done',kind:'chat',agent:'codex', entries: [
            ...(id === reviewer ? [{ kind: 'message', role: 'user', text: reviewPrompt }] : []),
            { kind: 'message', role: 'assistant', text },
          ] });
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
      } else if (step().stepId === 'reviewing' && step().pendingOpMeta?.sessionLaunch) {
        assert.equal(step().pendingOpMeta.sessionLaunch.prompt, reviewPrompt);
        assert.match(reviewPrompt, /工作台可见/);
        assert.match(step().error.message, /Orca 会话启动回执/);
        let view;
        await handleOrchestratorHttp({ req: { method: 'GET' }, res: { writeHead() {}, end(json) { view = json; } },
          pathname: '/api/runs/' + runId, query: {}, store,
          grant: { role: 'workbench', scopes: [{ repository: repository.toLowerCase() }] } });
        assert.doesNotMatch(view, /--prompt|作者私有回报|只含导出器|不改数据库/);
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
