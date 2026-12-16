import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { createDefaultOrchestrator, createOrcaSessionAdapter } from '../src/control/orchestrator/index.mjs';

const repository = 'org/progress';
const investigation = { flowType: 'clarification', input: { topic: 'draft', investigationScope: { brief: 'check facts' } } };

function fixture(t, transport = {}, options = {}) {
  const registry = openProjectStore(':memory:');
  t.after(() => registry.close());
  const store = registry.orchestrator;
  const launches = [], errors = [];
  const orca = createOrcaSessionAdapter({ transport: {
    async spawnSession({ runId }) { launches.push(runId); return { sessionId: runId }; },
    async releaseSession() { return { ok: true }; },
    ...transport,
  } });
  let now = Date.now();
  const adapters = { orca };
  const make = () => createDefaultOrchestrator({ store, adapters, now: () => now,
    onError: error => errors.push(error), ...options });
  let scheduler = make();
  return {
    registry, store, adapters, launches, errors, get scheduler() { return scheduler; },
    restart() { scheduler = make(); scheduler.recoverInterruptedRuns(); },
    start(spec = investigation) { return scheduler.startRun({ repository, ...spec }).runId; },
    async tick(count = 1) { for (let i = 0; i < count; i++) { await scheduler.tick(); now += 60_000; } },
    approve(id) {
      const [wait] = store.listOpenWaits({ runId: id, kind: 'approval' });
      scheduler.resolveWait(wait.waitId, { ...wait.binding, action: 'approve', decisionId: id });
    },
  };
}

for (const [name, findings] of Object.entries({
  absent: undefined, object: {}, blank: [{}], primitive: ['ok'], missingStatus: [{ title: 'check' }],
  invalidStatus: [{ title: 'check', status: 'unknown' }], empty: [], valid: [{ title: 'check', status: 'fail' }],
})) {
  test('调查结论必须明确给出清单和逐项状态 ' + name, async t => {
    const f = fixture(t, { async observeSession() { return { state: 'done', output: { findings } }; } });
    const id = f.start();
    await f.tick();
    f.approve(id);
    await f.tick(6);
    const report = f.store.latestArtifact(id, 'investigation_findings');
    if (name === 'valid' || name === 'empty') {
      assert.equal(f.store.getRun(id).status, 'completed');
      assert.deepEqual(report.payload.items.map(item => item.status), findings.map(item => item.status));
    } else {
      assert.equal(f.store.getRun(id).status, 'failed');
      assert.equal(report, null);
      const [child] = f.store.listRuns({ parentRunId: id });
      assert.equal(child.error.code, 'invalid-investigation-result');
    }
    assert.deepEqual(f.errors, []);
  });
}

test('派发事务失败后撤销已建子任务，重启也不重复执行或遗留运行中步骤', async t => {
  const f = fixture(t);
  const id = f.start({ flowType: 'parent-multi-agent', input: { children: [investigation, { flowType: 'missing' }] } });
  await f.tick();
  assert.equal(f.store.getRun(id).status, 'failed');
  assert.equal(f.store.getStep(id, 'fork_children').status, 'failed');
  assert.equal(f.store.getRun(id).error.code, 'unknown-flow-type');
  f.restart();
  await f.tick(3);
  assert.deepEqual(f.store.listRuns({ parentRunId: id }), []);
  assert.equal(f.store.readEventsAfter(0, { runId: id }).filter(e => e.eventType === 'run.failed').length, 1);
  assert.equal(f.errors.length, 1);
});

test('产物提交异常保留原操作键，撤销半成品并释放无会话锁', async t => {
  const flow = {
    type: 'bad-artifact', version: 1,
    initialPlan: () => ({ steps: [{ stepId: 'record', label: 'record' }] }),
    executeStep(step, run, { store }) {
      store.upsertStep({ ...step, pendingOpKey: 'original' });
      store.acquireLock('fixture', run.runId);
      return { status: 'completed' };
    },
    onTransition() {
      return { recordArtifacts: [{ name: 'first', kind: 'data', payload: {} },
        { name: 'broken', kind: 'checklist', payload: { items: [{}] } }] };
    },
  };
  const f = fixture(t, {}, { extraFlows: [flow] });
  const id = f.start({ flowType: flow.type });
  await f.tick(2);
  assert.equal(f.store.getRun(id).status, 'failed');
  assert.equal(f.store.getStep(id, 'record').pendingOpKey, 'original');
  assert.equal(f.store.getStep(id, 'record').status, 'failed');
  assert.deepEqual(f.store.listArtifacts(id), []);
  assert.deepEqual(f.store.listLocks(), []);
});

test('同轮派发先预留 Agent 名额，重建调度后只观察原会话，完成后释放名额', async t => {
  let done = false;
  const f = fixture(t, {
    async observeSession() { return done ? { state: 'done', output: { findings: [] } } : { state: 'working' }; },
  }, { maxConcurrentAgents: 1 });
  const ids = [f.start(), f.start(), f.start()];
  await f.tick();
  for (const id of ids) f.approve(id);
  await f.tick(2);
  assert.equal(f.launches.length, 1);
  f.restart();
  await f.tick(2);
  assert.equal(f.launches.length, 1);
  done = true;
  await f.tick(10);
  assert.equal(new Set(f.launches).size, 3);
  assert.equal(f.launches.length, 3);
  assert.ok(ids.every(id => f.store.getRun(id).status === 'completed'));
  assert.deepEqual(f.errors, []);
});

test('慢观察只占一个运行名额，其他轮次仍可推进独立任务且不重复观察', async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let reads = 0;
  const f = fixture(t, {
    async observeSession() { reads++; entered.resolve(); await gate.promise; return { state: 'working' }; },
  }, { maxConcurrentRuns: 2 });
  f.start({ flowType: 'parent-multi-agent', priority: 100 });
  const busy = f.tick();
  await entered.promise;
  try {
    const id = f.start({ flowType: 'clarification' });
    await f.tick(2);
    assert.equal(f.store.getRun(id).status, 'completed');
    assert.equal(f.scheduler.stats().inFlightRuns, 1);
    assert.equal(reads, 1);
  } finally { gate.resolve(); await busy; }
});

for (const [role, spec] of [
  ['lead', { flowType: 'parent-multi-agent' }],
  ['researcher', investigation],
  ['coder', { flowType: 'single-pr-delivery', input: { worktreePath: '/fixture/writer' } }],
]) {
  test(role + ' 阻塞时在子任务和父任务各记录一次上报，恢复不重复', async t => {
    const f = fixture(t, { async observeSession() { return { state: 'stuck', reason: 'no answer' }; } });
    const id = f.start({ flowType: 'parent-multi-agent', input: { children: [spec] } });
    await f.tick(2);
    const [kid] = f.store.listRuns({ parentRunId: id });
    if (role === 'researcher') f.approve(kid.runId);
    await f.tick(5);
    f.restart();
    await f.tick(2);
    const events = f.store.runTreeView(id).events;
    const own = events.filter(e => e.eventType === 'run.escalated');
    const parent = events.filter(e => e.eventType === 'child.escalated');
    assert.equal(own.length, 1);
    assert.equal(parent.length, 1);
    assert.equal(parent[0].data.childRunId, own[0].runId);
    assert.equal(f.store.getRun(own[0].runId).parentRunId, parent[0].runId);
    assert.equal(parent[0].data.reason, 'no answer');
    assert.equal(parent[0].data.role, role);
    if (role === 'coder') assert.equal(f.store.getRun(kid.runId).status, 'waiting');
    else assert.equal(f.store.getRun(id).status, 'failed');
    assert.deepEqual(f.errors, []);
  });
}

test('审批开启、裁决和主会话唤醒同事务提交，回滚与恢复均不重复', async t => {
  const f = fixture(t);
  const threadId = 'draft-1';
  f.registry.putCommunicationThread({ repository, threadId, task: 'draft', sessionId: 'main', readSequence: 0 });
  const id = f.start({ ...investigation, threadId });
  await f.tick();
  const events = () => f.registry.communicationEvents(threadId);
  const wakes = () => f.registry.pendingWakeOutbox(threadId);
  const [wait] = f.store.listOpenWaits({ runId: id });
  assert.deepEqual(events().map(e => e.delivery.phase), ['approval-opened']);
  assert.deepEqual(wakes().map(w => [w.sessionId, w.sequence]), [['main', 1]]);
  assert.throws(() => f.registry.transaction(() => {
    f.approve(id);
    assert.equal(wakes().length, 2);
    throw new Error('rollback-probe');
  }), /rollback-probe/);
  assert.equal(f.store.getWait(wait.waitId).status, 'open');
  assert.equal(wakes().length, 1);
  assert.equal(events().length, 1);
  f.scheduler.resolveWait(wait.waitId, { ...wait.binding, action: 'reject' });
  f.restart();
  await f.tick(2);
  assert.deepEqual(events().map(e => e.delivery.phase), ['approval-opened', 'approval-rejected']);
  assert.deepEqual(events().map(e => e.content.waitId), [wait.waitId, wait.waitId]);
  assert.deepEqual(wakes().map(w => w.sequence), [1, 2]);
  assert.equal(new Set(wakes().map(w => w.operationKey)).size, 2);
  assert.deepEqual(f.errors, []);
});

test('跨仓、已释放和缺少绑定的线程不产生唤醒，内部汇聚不通知用户', async t => {
  const f = fixture(t);
  f.registry.putCommunicationThread({ repository: 'other/repo', threadId: 'foreign', task: 'other', sessionId: 'other' });
  f.registry.putCommunicationThread({ repository, threadId: 'closed', task: 'draft', sessionId: 'old', releasedAt: '2026-01-01' });
  f.registry.putCommunicationThread({ repository, threadId: 'active', task: 'local', sessionId: 'main' });
  for (const threadId of ['foreign', 'closed', 'missing']) f.start({ ...investigation, threadId });
  f.start({ flowType: 'parent-multi-agent', threadId: 'active', input: { children: [{ flowType: 'clarification' }] } });
  await f.tick(4);
  assert.deepEqual(f.registry.pendingWakeOutbox(), []);
  assert.deepEqual(f.errors, []);
});

test('已交卷的作者收到返修前也须等待名额，排队期间不重复提交发布步骤', async t => {
  const sent = [];
  let done = false;
  let pushes = 0;
  const github = { async readBaseSha() { return 'b'.repeat(40); }, async pushCandidate() { pushes++; return { rejected: true, reason: 'path' }; } };
  const f = fixture(t, {
    async observeSession({ role }) {
      if (role === 'coder') return { state: 'candidate', sha: 'a'.repeat(40), branch: 'work' };
      return done ? { state: 'done', output: { children: [] } } : { state: 'working' };
    },
    async sendMessage(message) { sent.push(message.opKey); },
  }, { maxConcurrentAgents: 1 });
  f.adapters.github = github;
  const id = f.start({ flowType: 'single-pr-delivery', input: { requireReview: false, worktreePath: '/fixture' } });
  await f.tick(3);
  f.start({ flowType: 'parent-multi-agent', priority: 100 });
  await f.tick(2);
  assert.equal(pushes, 1);
  assert.deepEqual(sent, []);
  done = true;
  await f.tick(3);
  assert.equal(pushes, 1);
  assert.deepEqual(sent, [`feedback:${id}:${'a'.repeat(40)}:path`]);
});

for (const size of [500, 501]) {
  test(`启动恢复不受优先级分页影响，活跃任务 ${size} 个`, async t => {
    const f = fixture(t);
    const id = f.start({ flowType: 'clarification', input: { topic: 'interrupted' } });
    const step = f.store.getStep(id, 'close_topic');
    f.store.upsertStep({ ...step, status: 'running', attempt: 1, pendingOpKey: 'original', pendingOpMeta: { ref: id } });
    f.store.updateRun(id, { status: 'running', currentStep: step.stepId, nextTickAt: null });
    for (let i = 1; i < size; i++) {
      f.store.createRun({ repository, flowType: 'clarification', priority: 1, status: 'waiting', nextTickAt: null });
    }
    assert.equal(f.store.listRuns({ limit: 500 }).length, 500);
    f.restart();
    f.restart();
    const recovered = f.store.getStep(id, step.stepId);
    assert.equal(recovered.status, 'pending');
    assert.equal(recovered.pendingOpKey, 'original');
    assert.deepEqual(recovered.pendingOpMeta, { ref: id });
    const events = f.store.readEventsAfter(0, { runId: id });
    assert.equal(events.filter(event => event.eventType === 'run.recovered').length, 1);
    await f.tick();
    assert.equal(f.store.getRun(id).status, 'completed');
    assert.equal(f.store.listRuns({ status: 'waiting', limit: size }).length, size - 1);
  });
}

test('启动恢复覆盖 501 个中断任务及排在其后的取消任务', t => {
  const f = fixture(t);
  const id = f.start({ flowType: 'clarification', priority: -1 });
  f.store.cancelRunTree(id, { inFlight: new Set([id]) });
  f.store.updateRun(id, { nextTickAt: Number.MAX_SAFE_INTEGER });
  for (let i = 0; i < 501; i++) {
    f.store.createRun({ repository, flowType: 'clarification', status: ['queued', 'running', 'waiting'][i % 3],
      steps: [{ stepId: 'close_topic', label: '结项', status: 'running' }] });
  }
  const before = f.store.latestEventSeq();
  f.restart();
  const events = f.store.readEventsAfter(before, {}, 502);
  assert.equal(new Set(events.filter(event => event.eventType === 'run.recovered').map(event => event.runId)).size, 501);
  assert.equal(f.store.getRun(id).nextTickAt, 0);
  assert.equal(f.store.getRun(id).status, 'cancelling');
});

for (const size of [1000, 1001]) {
  test(`级联取消覆盖低优先级父任务及全部子任务，共 ${size} 个`, async t => {
    const f = fixture(t);
    const children = Array.from({ length: size - 1 }, () => ({ flowType: 'clarification', priority: 1 }));
    const id = f.start({ flowType: 'parent-multi-agent', input: { children } });
    await f.tick();
    const [join] = f.store.listOpenWaits({ runId: id, kind: 'children_join' });
    assert.equal(join.binding.childRunIds.length, size - 1);
    const other = f.start({ flowType: 'clarification' });
    const result = f.scheduler.cancelRun(id);
    assert.deepEqual(new Set(result.cancelledRunIds), new Set([id, ...join.binding.childRunIds]));
    assert.equal(f.store.getRun(id).status, 'cancelled');
    assert.equal(f.store.getWait(join.waitId).status, 'cancelled');
    assert.equal(f.store.getRun(other).status, 'queued');
  });
}
