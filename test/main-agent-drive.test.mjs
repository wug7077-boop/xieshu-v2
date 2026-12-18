import assert from 'node:assert/strict';
import test from 'node:test';
import { mainAgentDrive, DRIVE_SNAPSHOT_TTL_MS } from '../src/domain/main-agent-drive.mjs';

const now = 1_800_000_000_000;
const agent = {role: 'agent', session: 'main'};
const user = {role: 'user', entry: 'workbench'};
const thread = {sessionId: agent.session, readSequence: 0};
const message = {type: 'message.recorded', actor: user, sequence: 1};
const answer = {type: 'input.resolved', actor: user, sequence: 2, resolution: {requestId: 'ask'}};
const report = {type: 'worker.reported', actor: {role: 'worker'}, sequence: 3,
  report: {delegationId: 'worker-1', state: 'done'}};
const snapshot = (phase, data = {}) => ({observedAt: now, delivery: {state: 'active', phase}, ...data});
const drive = facts => mainAgentDrive({thread, now, ...facts});

test('明确待办优先于一般人工和外部等待，核收与已读分别清理待办', () => {
  const events = [message, answer, report];
  const facts = {events, requests: [{state: 'open', requestId: 'other'}], snapshot: snapshot('checking-ci')};
  assert.deepEqual(drive(facts).pending.map(item => item.id), ['user-message:1', 'user-answer:2', 'worker-report:3']);
  assert.equal(drive(facts).state, 'RUNNABLE');
  assert.deepEqual(drive({...facts, thread: {...thread, readSequence: 3}}).pending.map(item => item.id), ['worker-report:3']);
  const received = {type: 'worker.received', actor: agent, sequence: 4, reception: {reportSequence: 3}};
  assert.equal(drive({...facts, thread: {...thread, readSequence: 2}, events: [...events, received]}).state, 'WAITING_HUMAN');
  const native = {...message, actor: {...user, entry: 'main-agent'}};
  const reply = {type: 'message.recorded', actor: agent, sequence: 4, message: {replyTo: 1}};
  assert.equal(drive({events: [native, reply]}).reason, '没有可办理的待办');
  assert.equal(drive({events: [message, reply]}).state, 'RUNNABLE');
  const foreignReply = {...reply, actor: {...agent, session: 'foreign'}};
  assert.equal(drive({events: [native, foreignReply]}).state, 'RUNNABLE');
});

test('调查预览、已批准、待核对、派发和调查结果各走自己的交接点', () => {
  const investigation = {id: 'decision', topic: 'topic'};
  for (const [status, state] of [['pending', 'WAITING_HUMAN'], ['approved', 'RUNNABLE'], ['reconciling', 'RUNNABLE'],
    ['dispatched', 'WAITING_EXTERNAL'], ['recorded', 'WAITING_HUMAN'], ['stale', 'WAITING_HUMAN']]) {
    assert.equal(drive({investigations: [{...investigation, status}]}).state, state, status);
  }
  assert.match(drive({investigations: [{...investigation, status: 'reconciling'}]}).pending[0].reason, /核对/);
});

test('待认领和已认领未结项续办优先；办结、旧快照和操作端模式按各自证据处理', () => {
  const ready = {id: 'delivery:verify:sha', next: '核对候选'};
  const claimed = {id: 'reply:ask', claim: {operationKey: 'claim'}, answerSequence: 2};
  const projection = (data, phase = 'awaiting-approval') => drive({snapshot: snapshot(phase, data)});
  const data = {ready: [ready], tracking: {mode: 'active', items: [claimed]}};
  assert.deepEqual(projection(data).pending.map(item => [item.itemId, item.claim?.operationKey]),
    [[ready.id, undefined], [claimed.id, 'claim']]);
  assert.deepEqual(projection({...data, observedAt: now - DRIVE_SNAPSHOT_TTL_MS - 1}).pending.map(item => item.itemId), [claimed.id]);
  assert.equal(projection({...data, tracking: {mode: 'active', items: [{...ready, result: true}, {...claimed, result: true}]}}).reason,
    '等待当前候选的人工合并批准');
  assert.deepEqual(projection({...data, tracking: {mode: 'paused', items: [claimed]}}).pending.map(item => item.itemId), [claimed.id]);
  assert.equal(projection({...data, tracking: {mode: 'closed', items: [claimed]}}).state, 'WAITING_HUMAN');
  assert.equal(drive({events: [message], snapshot: snapshot('checking-ci', {tracking: {mode: 'paused'}})}).state, 'RUNNABLE');
  assert.equal(projection({tracking: {mode: 'active', items: []}, observedAt: now - DRIVE_SNAPSHOT_TTL_MS - 1}, 'checking-ci').state,
    'WAITING_HUMAN');
});

test('Worker、独立审查、CI 和子交付均须有外部运行证据', () => {
  for (const [phase, reason] of [['discovering-candidate', /Worker/], ['awaiting-repair-candidate', /Worker/],
    ['awaiting-review', /审查/], ['checking-ci', /CI/], ['rechecking-for-merge', /CI/], ['publishing', /发布/]]) {
    const view = drive({snapshot: snapshot(phase)});
    assert.equal(view.state, 'WAITING_EXTERNAL', phase);
    assert.match(view.reason, reason);
  }
  assert.equal(drive({delegations: [{id: 'worker-1', kind: 'code'}]}).state, 'WAITING_EXTERNAL');
  assert.match(drive({delegations: [{id: 'review-1', kind: 'review'}]}).reason, /审查/);
  assert.match(drive({snapshot: snapshot(null, {children: [{state: 'active', issue: 42}]})}).reason, /#42/);
  assert.equal(drive({snapshot: snapshot('checking-ci', {observedAt: now + 1})}).state, 'WAITING_HUMAN');
  assert.equal(drive({snapshot: snapshot('some-unrecognized-phase')}).state, 'WAITING_HUMAN');
});

test('显式阻塞覆盖先前待办，继后的真实用户留言或答复解除阻塞', () => {
  const pause = {type: 'agent.paused', actor: agent, sequence: 4, pause: {reason: '需要测试环境'}};
  assert.equal(drive({events: [message, report, pause]}).reason, pause.pause.reason);
  assert.equal(drive({events: [pause, {...message, sequence: 5}]}).state, 'RUNNABLE');
  assert.equal(drive({events: [pause, {...answer, sequence: 5}]}).state, 'RUNNABLE');
  assert.equal(drive({events: [pause, {...message, sequence: 5, actor: {role: 'source'}}]}).reason, pause.pause.reason);
  assert.equal(drive({awaitingFinalization: true}).reason, '等待 E 工单定稿');
  assert.equal(drive({requests: [{state: 'open', requestId: 'ask'}]}).reason, '等待用户答复');
});

test('本事项终态优先，历史告警仅在原工作仍未推进时高亮', () => {
  const events = [message, {type: 'agent.stopped', sequence: 2, at: '2026-12-01T00:00:00Z', stoppage: {
    reason: 'block-limit', pending: [{id: 'user-message:1'}],
  }}];
  assert.equal(drive({events}).agentStopped.sequence, 2);
  assert.equal(drive({events: [...events, {...answer, sequence: 3}]}).agentStopped.sequence, 2);
  assert.equal(drive({events, thread: {...thread, readSequence: 1}}).agentStopped, null);
  assert.equal(drive({events, terminal: 'cancelled'}).state, 'TERMINAL');
  assert.equal(drive({events, thread: {...thread, mergedDelivery: {pr: 8}}}).phase, 'merged');
  assert.equal(drive({events, snapshot: snapshot('checking-ci', {terminal: 'closed'})}).state, 'TERMINAL');
});

test('TD-01b AC4: awaiting-review-risk-decision 在无更优先待办时投影为 WAITING_HUMAN', () => {
  const sha = 'a'.repeat(40);
  const view = drive({snapshot: {observedAt: now, engineVersion: 'v2', delivery: {state: 'active', phase: 'awaiting-review-risk-decision', sha}}});
  assert.equal(view.state, 'WAITING_HUMAN');
  assert.equal(view.phase, 'awaiting-review-risk-decision');
  assert.equal(view.reason, '审查停损候选等待维护者裁决，可接受风险、打回返修或取消交付');
  assert.deepEqual(view.waiting, {kind: 'review-risk-decision', sha});

  // 就绪续办待办仍优先于 WAITING_HUMAN 停靠。
  const runnable = drive({
    snapshot: {
      observedAt: now,
      engineVersion: 'v2',
      delivery: {state: 'active', phase: 'awaiting-review-risk-decision', sha},
      ready: [{id: 'delivery:cb', next: '通知维护者审查超限'}],
      tracking: {mode: 'active', items: []},
    },
  });
  assert.equal(runnable.state, 'RUNNABLE');
  assert.equal(runnable.pending[0].itemId, 'delivery:cb');
});
