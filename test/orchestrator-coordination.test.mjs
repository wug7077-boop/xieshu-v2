import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { managedOrca } from '../src/control/orchestrator/adapters/managed-orca.mjs';
import { putSetting } from './fixtures/config-settings.mjs';
import { createDefaultOrchestrator, createOrcaSessionAdapter, handleOrchestratorHttp } from '../src/control/orchestrator/index.mjs';

const repository = 'org/demo';
const proposal = {
  topic: 'index', draftVersion: 3, specSummary: '核对索引设计',
  investigationScope: { objective: '核对文档 A', brief: '核对文档 B' },
};
const parentFlow = 'parent-multi-agent';
const child = { flowType: 'clarification', input: proposal };

function fixture(t, transport = {}) {
  const registry = openProjectStore(':memory:');
  t.after(() => registry.close());
  registry.put({ profile: { repository }, state: 'active' });
  const store = registry.orchestrator;
  const errors = [];
  const adapters = { orca: createOrcaSessionAdapter({ transport }) };
  let now = Date.now();
  const make = () => createDefaultOrchestrator({ store, adapters, now: () => now, onError: error => errors.push(error) });
  let orch = make();
  return {
    registry, store, adapters, errors, get orch() { return orch; },
    start: (flowType, input) => orch.startRun({ flowType, repository, input }).runId,
    restart() { orch = make(); orch.recoverInterruptedRuns(); },
    async tick(count = 1) {
      for (let i = 0; i < count; i++) { await orch.tick(); now += 120_000; }
    },
    async post(pathname, body) {
      let status;
      await handleOrchestratorHttp({
        req: { method: 'POST' }, res: { writeHead(code) { status = code; }, end() {} },
        pathname, query: {}, readJson: async () => body, orchestrator: orch, store,
        grant: { role: 'operator', scopes: [{ repository }] }, actor: 'operator',
      });
      return status;
    },
  };
}

test('只有内核可按子任务实际状态汇聚，HTTP 和调用方自称 kernel 都不能裁决', async t => {
  const f = fixture(t);
  const parent = f.start(parentFlow, { children: [child] });
  await f.tick(2);
  const [join] = f.store.listOpenWaits({ runId: parent });
  const [kid] = join.binding.childRunIds;
  await assert.rejects(f.post('/api/waits/' + join.waitId + '/resolve', { ok: true, resolvedBy: 'kernel' }), { status: 409 });
  assert.throws(() => f.orch.resolveWait(join.waitId, { ok: true }, 'kernel'), { status: 409 });
  const lock = f.store.openWait({ runId: kid, stepId: 'lock', kind: 'resource_lock', binding: { resourceKey: 'busy' } });
  assert.throws(() => f.store.resolveWait(lock.waitId, { released: true }), { status: 409 });
  f.restart();
  await f.tick();
  assert.equal(f.store.getRun(parent).status, 'waiting');
  assert.equal(f.store.latestArtifact(parent, 'multi_agent_summary'), null);
  const [wait] = f.store.listOpenWaits({ runId: kid });
  f.orch.resolveWait(wait.waitId, { ...wait.binding, action: 'reject' });
  await f.tick(4);
  assert.equal(f.store.getRun(parent).status, 'failed');
  assert.equal(f.store.getWait(join.waitId).resolvedBy, 'kernel');
  assert.equal(f.store.latestArtifact(parent, 'multi_agent_summary').payload.items[0].id, kid);
  assert.deepEqual(f.errors, []);
});

test('静态计划、嵌套计划和直接指定父任务都受同一仓库范围约束', async t => {
  const f = fixture(t);
  const foreign = { ...child, repository: 'org/foreign' };
  for (const spec of [foreign, { flowType: parentFlow, input: { children: [foreign] } }]) {
    await assert.rejects(f.post('/api/runs', {
      flowType: parentFlow, repository, input: { children: [child, spec] },
    }), { status: 403, code: 'scope-denied' });
  }
  assert.equal(f.store.listRuns().length, 0);
  const parent = f.start(parentFlow, { children: [{ ...child, repository: 'ORG/DEMO' }] });
  assert.throws(() => f.orch.startRun({ ...foreign, parentRunId: parent }), { status: 403 });
  await f.tick();
  assert.deepEqual(f.store.listRuns({ parentRunId: parent }).map(run => run.repository), [repository]);
});

test('Lead 的动态计划在创建第一个子任务前校验全部后代，越界时父任务明确失败', async t => {
  const children = [child, { flowType: parentFlow, input: { children: [{ ...child, repository: 'org/foreign' }] } }];
  const f = fixture(t, {
    async spawnSession() { return { sessionId: 'lead' }; },
    async observeSession() { return { state: 'done', output: { children } }; },
    async releaseSession() { return { ok: true }; },
  });
  const parent = f.start(parentFlow, {});
  await f.tick(4);
  assert.equal(f.store.getRun(parent).status, 'failed');
  assert.equal(f.store.getRun(parent).error.code, 'scope-denied');
  assert.deepEqual(f.store.listRuns({ parentRunId: parent }), []);
  assert.deepEqual(f.errors, []);
});

function managedFixture(t) {
  const f = fixture(t);
  const prompts = [];
  const path = '/fixture';
  const worktree = { id: 'fixture', path, identity: { key: 'wt2:fixture' }, projectId: 'github:' + repository };
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const host = { prompts, profiles: [], state: 'done', reads: 0 };
  async function command(program, args) {
    if (program === 'git') return 'https://github.com/' + repository + '.git';
    const reply = result => JSON.stringify({ ok: true, result });
    switch (args.slice(0, 2).join(' ')) {
      case 'repo list': return reply({ repos: [{ id: 'repo', path, kind: 'git',
        gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/' + repository } }] });
      case 'worktree show': return reply({ worktree });
      case 'agent launch':
        host.profiles.push(args.slice(args.indexOf('--agent'), args.indexOf('--surface')));
        prompts.push(args[args.indexOf('--prompt') + 1]);
        return reply({ worktreeId: worktree.id, outcome: { kind: 'structured', sessionId }, prompt: { outcome: 'journaled' } });
      case 'agent read':
        host.reads++;
        assert.equal(args[2], 'orca_session_id:' + sessionId);
        return reply({ orcaSessionId: sessionId, state: host.state, entries: [{ kind: 'message', role: 'assistant',
          text: JSON.stringify({ summary: '已核对', findings: [{ id: 'doc', title: '文档', status: 'pass' }] }) }] });
      case 'agent show': return reply({ places: ['fixture'] });
      default: throw new Error('意外宿主调用 ' + args.slice(0, 2).join(' '));
    }
  }
  putSetting(f.registry, 'clarification.enabled', true, { repository });
  f.adapters.orca = managedOrca(f.registry, { command });
  return Object.assign(f, { host });
}

test('Lead uses its own profile or default and never inherits investigation', async t => {
  for (const override of [false, true]) {
    const f = managedFixture(t);
    f.host.state = 'working';
    const scope = 'repository:' + repository;
    f.registry.putAgentProfile({scope, role: 'default', agent: 'claude', model: 'base'});
    f.registry.putAgentProfile({scope, role: 'investigation', agent: 'codex', model: 'facts'});
    if (override) f.registry.putAgentProfile({scope, role: 'lead', agent: 'antigravity', model: 'plan', effort: 'high'});
    const id = f.start(parentFlow, {title: '拆解任务'});
    await f.tick();
    assert.deepEqual(f.host.profiles, [override
      ? ['--agent', 'antigravity', '--model', 'plan', '--effort', 'high']
      : ['--agent', 'claude', '--model', 'base']]);
    await assert.rejects(f.adapters.orca.spawn({
      store: f.store, run: f.store.getRun(id), role: 'unknown', writable: false,
    }), {code: 'unknown-session-role'});
    assert.equal(f.host.profiles.length, 1);
  }
});

async function openProposal(f) {
  const id = f.start('clarification', proposal);
  await f.tick();
  const [wait] = f.store.listOpenWaits({ runId: id });
  const decision = { ...wait.binding, action: 'approve', decisionId: 'decision-1' };
  return { id, wait, decision };
}

test('调查卡绑定主题、版本和完整范围，批准后只向独立只读子任务派发所示简报', async t => {
  const f = managedFixture(t);
  f.registry.putAgentProfile({scope: 'global', role: 'investigation', agent: 'codex', model: 'facts', effort: 'high'});
  const { id, wait, decision } = await openProposal(f);
  assert.equal(wait.binding.draftVersion, 3);
  assert.match(wait.binding.scopeDigest, /^[a-f0-9]{64}$/);
  assert.ok(wait.card.summary.includes(proposal.investigationScope.brief));
  const route = '/api/waits/' + wait.waitId + '/resolve';
  for (const wrong of [{ topic: 'other' }, { draftVersion: 2 }, { draftVersion: undefined },
    { scopeDigest: '0'.repeat(64) }, { action: 'reject', topic: 'other' }]) {
    await assert.rejects(f.post(route, { ...decision, ...wrong }), { status: 409 });
  }
  assert.equal(f.store.getWait(wait.waitId).status, 'open');
  assert.equal(await f.post(route, decision), 200);
  await f.tick();
  f.restart();
  await f.tick(5);
  const [kid] = f.store.listRuns({ parentRunId: id });
  assert.equal(kid.status, 'completed');
  assert.equal(f.store.listAgentSessions(kid.runId)[0].role, 'researcher');
  assert.equal(f.store.listAgentSessions(id).length, 0);
  assert.deepEqual(f.host.profiles, [['--agent', 'codex', '--model', 'facts', '--effort', 'high']]);
  assert.equal(f.host.prompts.length, 1);
  assert.ok(f.host.prompts[0].includes('\n' + proposal.investigationScope.brief + '\n'));
  assert.equal(f.store.latestArtifact(id, 'investigation_findings').payload.items[0].id, 'doc');
  assert.equal(f.store.getRun(id).status, 'completed');
  assert.deepEqual(f.errors, []);
});

for (const change of ['关闭项目开关', '替换简报']) {
  test('批准后' + change + '，恢复调度也不得派发', async t => {
    const f = managedFixture(t);
    const { id, wait, decision } = await openProposal(f);
    f.orch.resolveWait(wait.waitId, decision);
    if (change === '关闭项目开关') putSetting(f.registry, 'clarification.enabled', false, { repository });
    else {
      const { context } = f.store.getRun(id);
      context.investigationScope.brief = '新范围';
      f.store.updateRun(id, { context });
    }
    f.restart();
    await f.tick(6);
    assert.equal(f.host.prompts.length, 0);
    assert.equal(f.store.getRun(id).status, 'failed');
    assert.deepEqual(f.errors, []);
  });
}

const worktreePath = '/fixture/coder';
const delivery = 'single-pr-delivery';
const lockKey = 'worktree:' + worktreePath;

for (const failure of ['拒绝停止', '缺少停止能力', '停止回执不明', '停止回执错绑']) {
  test(failure + '时原写者保留锁，重启后只回读，确认停止才唤醒下一位写者', async t => {
    const launches = [];
    let stops = 0;
    let stopped = false;
    const f = fixture(t, {
      async spawnSession({ runId }) { launches.push(runId); return { sessionId: runId, worktreePath }; },
      async observeSession() { return { state: stopped ? 'stopped' : 'working' }; },
      ...(failure !== '缺少停止能力' && {
        async releaseSession() {
          stops++;
          if (failure === '拒绝停止') throw new Error('stop unavailable');
          return failure === '停止回执错绑' ? { ok: true, sessionId: 'other-session' } : { ok: false };
        },
      }),
    });
    const id = f.start(delivery, { worktreePath });
    await f.tick();
    assert.equal(await f.post('/api/runs/' + id + '/cancel', {}), 202);
    assert.equal(f.store.getLock(lockKey).ownerRunId, id);
    await f.tick();
    assert.equal(f.store.getRun(id).status, 'cancelling');
    assert.equal(f.store.getRun(id).error.code, 'session-release-unconfirmed');
    assert.equal(f.store.listAgentSessions(id)[0].status, 'active');
    assert.ok(f.errors.length);
    f.restart();
    const other = f.start(delivery, { worktreePath });
    await f.tick(3);
    assert.deepEqual(launches, [id]);
    assert.equal(f.store.listOpenWaits({ runId: other })[0].kind, 'resource_lock');
    assert.equal(f.store.getLock(lockKey).ownerSessionId, id);
    stopped = true;
    await f.tick(2);
    assert.equal(f.store.getRun(id).status, 'cancelled');
    assert.equal(f.store.listAgentSessions(id)[0].status, 'released');
    assert.equal(f.store.getLock(lockKey).ownerRunId, other);
    assert.deepEqual(launches, [id, other]);
    assert.equal(stops, failure === '缺少停止能力' ? 0 : 1);
  });
}

test('启动中取消，迟到的写会话仍由原锁保护，直到宿主确认停止', async t => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let stopped = false;
  const f = fixture(t, {
    async spawnSession() { entered.resolve(); await gate.promise; return { sessionId: 'late', worktreePath }; },
    async releaseSession() { throw new Error('lost receipt'); },
    async observeSession() { return { state: stopped ? 'stopped' : 'working' }; },
  });
  const id = f.start(delivery, { worktreePath });
  const tick = f.tick();
  await entered.promise;
  f.orch.cancelRun(id);
  const before = f.store.getLock(lockKey);
  gate.resolve();
  await tick;
  assert.equal(before?.ownerRunId, id);
  assert.equal(f.store.getLock(lockKey).ownerSessionId, 'late');
  assert.equal(f.store.getRun(id).status, 'cancelling');
  stopped = true;
  await f.tick();
  assert.equal(f.store.getRun(id).status, 'cancelled');
  assert.equal(f.store.getLock(lockKey), null);
});

test('默认 Orca 取消沿用原会话回读，子会话未结束时父子均待回收', async t => {
  const f = managedFixture(t);
  f.host.state = 'working';
  const { id, wait, decision } = await openProposal(f);
  f.orch.resolveWait(wait.waitId, decision);
  await f.tick(2);
  const [kid] = f.store.listRuns({ parentRunId: id });
  const before = f.host.reads;
  const result = f.orch.cancelRun(id);
  assert.deepEqual(new Set(result.cancellingRunIds), new Set([id, kid.runId]));
  await f.tick(2);
  assert.ok(f.host.reads > before);
  assert.equal(f.store.getRun(id).status, 'cancelling');
  assert.equal(f.store.listAgentSessions(kid.runId)[0].status, 'active');
  f.host.state = 'done';
  f.restart();
  await f.tick(3);
  assert.equal(f.store.getRun(id).status, 'cancelled');
  assert.equal(f.store.getRun(kid.runId).status, 'cancelled');
  assert.equal(f.store.listAgentSessions(kid.runId)[0].status, 'released');
  assert.equal(f.host.prompts.length, 1);
});

test('写会话启动回执丢失后取消，按原操作键找回写者，确认前不解锁也不重发', async t => {
  const launches = [];
  let visible = false;
  let state = 'working';
  const f = fixture(t, {
    async findSessionByOpKey(key) {
      if (visible && key === launches[0]) return { sessionId: 'recovered', worktreePath };
    },
    async spawnSession({ opKey }) { launches.push(opKey); throw new Error('lost launch receipt'); },
    async observeSession({ sessionId }) { assert.equal(sessionId, 'recovered'); return { state }; },
  });
  const id = f.start(delivery, { worktreePath });
  await f.tick();
  f.orch.cancelRun(id);
  f.restart();
  await f.tick();
  assert.equal(f.store.getRun(id).status, 'cancelling');
  assert.equal(f.store.getLock(lockKey).ownerRunId, id);
  visible = true;
  await f.tick();
  assert.equal(f.store.getLock(lockKey).ownerSessionId, 'recovered');
  state = 'done';
  await f.tick();
  assert.equal(f.store.getRun(id).status, 'cancelled');
  assert.equal(f.store.getLock(lockKey), null);
  assert.deepEqual(launches, ['open:' + id]);
});

test('原操作键在停止写入前持久化，成功回执返回前不放行原工作树', async t => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const f = fixture(t, {
    async spawnSession() { return { sessionId: 'writer', worktreePath }; },
    async releaseSession({ opKey, sessionId }) {
      entered.resolve(opKey);
      await gate.promise;
      return { ok: true, sessionId };
    },
  });
  const id = f.start(delivery, { worktreePath });
  await f.tick();
  f.orch.cancelRun(id);
  const tick = f.tick();
  const opKey = await entered.promise;
  const [session] = f.store.listAgentSessions(id);
  const stepId = 'release:' + session.handleId;
  assert.equal(f.store.getStep(id, stepId).pendingOpKey, opKey);
  assert.equal(f.store.getLock(lockKey).ownerSessionId, 'writer');
  assert.equal(f.store.getRun(id).status, 'cancelling');
  gate.resolve();
  await tick;
  assert.equal(f.store.getStep(id, stepId).pendingOpKey, null);
  assert.equal(f.store.getRun(id).status, 'cancelled');
  assert.equal(f.store.getLock(lockKey), null);
  assert.deepEqual(f.errors, []);
});

test('业务失败也须等写者退出，恢复时保留最初的失败原因', async t => {
  let stopped = false;
  const f = fixture(t, {
    async spawnSession() { return { sessionId: 'writer', worktreePath }; },
    async observeSession() {
      if (stopped) return { state: 'stopped' };
      throw Object.assign(new Error('original failure'), { retryable: false });
    },
  });
  const id = f.start(delivery, { worktreePath });
  await f.tick(2);
  assert.equal(f.store.getRun(id).status, 'cancelling');
  assert.equal(f.store.getLock(lockKey).ownerRunId, id);
  stopped = true;
  f.restart();
  await f.tick();
  assert.equal(f.store.getRun(id).status, 'failed');
  assert.equal(f.store.getRun(id).error.message, 'original failure');
  assert.equal(f.store.getLock(lockKey), null);
});
