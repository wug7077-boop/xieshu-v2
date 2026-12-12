import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { deliverPending } from '../src/control/communication-hook.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { recordInvestigationPreview } from '../src/control/investigation-events.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { clarification } from '../src/control/requirement-clarification.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { draft, fixture } from './fixtures/clarification-control.mjs';

for (const first of ['workbench', 'main-agent', 'concurrent']) {
  test('定稿前同一调查只批准和派发一次 · ' + first, async t => {
    const f = await fixture(t, {issue: 412});
    await f.toggle(false);
    await f.call('save', {expectedVersion: null, draft});
    const {decisionId, revision, binding, approvalChannel} = await f.call('preview', {...f.preview, runId: null});
    assert.equal(binding.runId, f.native.runId);
    assert.equal(approvalChannel, 'parallel');
    const store = openProjectStore(f.filename);
    const server = await listenCommunication(communicationService(store, {run: f.run}), {port: 0});
    t.after(async () => { await server.close(); store.close(); });
    const {threadId, mainSession} = f;
    const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.filename)};
    const client = (role, session) => {
      grantAccess(store, {role, session, repository: f.repo.name, threadId, env, api: server.url});
      return communicationClient(server.url, {session, token: machineCredential(role, session, env).token});
    };
    const web = client('workbench');
    const agent = client('agent', mainSession);
    const input = {decisionId, revision};
    const context = (await deliverPending(agent, mainSession)).context;
    assert.ok(context.includes(decisionId));
    assert.match(context, /待批准.*工作台审批卡.*原主会话/);
    const card = () => web.approveInvestigation(threadId, input);
    const main = () => f.call('approve', input);
    const [a, b] = first === 'concurrent' ? await Promise.all([card(), main()])
      : first === 'workbench' ? [await card(), await main()] : [await main(), await card()];
    assert.deepEqual(a.source, b.source);
    assert.equal(a.decidedAt, b.decidedAt);
    if (first !== 'concurrent') assert.equal(a.source.type, 'operator-' + first);
    const again = await agent.approveInvestigation(threadId, input, {entry: 'main-agent'});
    assert.deepEqual(again.source, a.source);
    assert.equal(again.dispatch.status, 'awaiting-session');
    const view = await web.view(threadId);
    assert.doesNotMatch((await deliverPending(agent, mainSession)).context, /待批准/);
    assert.equal(view.thread.finalization, undefined);
    assert.equal(view.investigations[0].status, 'approved');
    assert.deepEqual(view.investigations[0].approval, [2]);
    assert.deepEqual(view.investigations[0].dispatches, [3]);
    assert.equal('operator-' + view.events[1].actor.entry, a.source.type);
    assert.deepEqual((await f.review('review', {decisionId})).source, a.source);
    await Promise.all([f.call('dispatch', decisionId), f.call('dispatch', decisionId)]);
    const result = await card();
    assert.equal(result.dispatch.status, 'delivered');
    assert.equal(result.dispatch.operationKey, again.dispatch.operationKey);
    assert.equal(f.state.starts, 1);
    const dispatches = (await agent.view(threadId)).events.filter(e => e.investigationDispatch).map(e => e.investigationDispatch);
    assert.deepEqual(dispatches.filter(d => d.status === 'delivered').map(d => d.delivery.dispatchId), [f.native.dispatchId]);
    assert.ok(dispatches.every(d => d.operationKey === again.dispatch.operationKey));
  });
}

async function approvedBeforeBinding(t) {
  const f = await fixture(t);
  const session = randomUUID();
  const call = (action, input) => f.callAs(action, input, session);
  await call('save', {expectedVersion: null, draft});
  const {threadId, decisionId, revision} = await call('preview', f.preview);
  assert.equal(threadId, null);
  const input = {decisionId, revision};
  const approval = await call('approve', input);
  const store = openProjectStore(f.filename);
  t.after(() => store.close());
  assert.equal(store.investigationDecision(decisionId).wake, undefined);
  const bind = () => communicationService(store).bind({repository: f.repo.name, issue: 412, session}).threadId;
  // 旧版重新预览时只补绑审批卡，缺少批准事件和唤醒待办。
  const linkOldCard = threadId => store.transaction(() => {
    const linked = {...store.investigationDecision(decisionId), threadId};
    store.putInvestigationDecision(linked);
    recordInvestigationPreview(store, linked);
  });
  return {f, store, session, call, input, approval, bind, linkOldCard};
}

test('异会话补绑独立调查后，即使待办尚未生成也只有原会话能在固定 Run 领取', async t => {
  const {f, store, call, input, approval, bind} = await approvedBeforeBinding(t);
  const threadId = bind();
  const {decisionId, revision} = input;
  const linked = await f.call('preview', {...f.preview, thread: threadId});
  assert.deepEqual([linked.threadId, linked.revision], [threadId, revision]);
  const before = store.investigationDecision(decisionId);
  assert.equal(before.wake, undefined);
  await assert.rejects(f.call('dispatch', decisionId), /只有原批准绑定的任务会话/);
  assert.equal(f.state.currentRunReads, 0);
  f.state.currentRun = 'run_other';
  await assert.rejects(call('dispatch', decisionId), /Run 与调查预览固定的原 Run 不符/);
  assert.deepEqual(store.investigationDecision(decisionId), before);
  assert.equal(store.clarificationTopic(f.repo.name, 'recover').pendingDecisionId ?? null, null);
  assert.equal(store.communicationLastSequence(threadId), 1);
  assert.equal(f.state.starts, 0);

  f.state.currentRun = f.native.runId;
  const card = await f.approve(input, threadId);
  assert.deepEqual(card.source, approval.source);
  assert.equal(card.dispatch.status, 'awaiting-session');
  const sent = await call('dispatch', decisionId);
  assert.equal(sent.status, 'delivered');
  assert.equal(sent.operationKey, card.dispatch.operationKey);
  assert.equal(f.state.starts, 1);
});

test('独立调查在回读工作树期间补绑，冻结意图前须重新核对原会话和 Run', async t => {
  const {f, store, session, call, input, bind} = await approvedBeforeBinding(t);
  const {decisionId} = input;
  let threadId;
  const run = async (...args) => {
    if (!threadId) {
      threadId = bind();
      await f.call('preview', {...f.preview, thread: threadId});
    }
    return f.run(...args);
  };
  await assert.rejects(clarification('dispatch', f.repo.name, 'recover', decisionId,
    {filename: f.filename, session, run}), /任务会话已变化/);
  const linked = store.investigationDecision(decisionId);
  assert.deepEqual([linked.threadId, linked.wake, linked.intent], [threadId, undefined, undefined]);
  assert.equal(f.state.starts, 0);
  const first = await call('dispatch', decisionId);
  assert.equal(first.status, 'delivered');
  assert.equal(f.state.currentRunReads, 1);
  const claimed = store.investigationDecision(decisionId);
  assert.equal(claimed.wake.operationKey, first.operationKey);
  assert.ok(claimed.wake.claimedAt);
  const {events, investigations: [bound]} = f.conversation(threadId);
  assert.deepEqual([bound.approval, bound.dispatches], [[2], [3, 4]]);
  assert.deepEqual(events[1].investigationApproval.source, linked.source);
  assert.equal(events[1].investigationApproval.decidedAt, linked.decidedAt);
  const card = await f.approve(input, threadId);
  assert.equal(card.dispatch.operationKey, first.operationKey);
  assert.equal(f.state.starts, 1);
});

for (const legacy of [false, true]) {
  test('独立调查批准后绑定原会话，仅唤醒和派发一次 · ' + (legacy ? '核对旧卡' : '原输入重新预览'), async t => {
    const {f, store, session, call, input, approval, bind, linkOldCard} = await approvedBeforeBinding(t);
    const threadId = bind();
    const {decisionId, revision} = input;
    if (legacy) {
      linkOldCard(threadId);
    } else {
      const linked = await call('preview', f.preview);
      assert.deepEqual([linked.threadId, linked.revision], [threadId, revision]);
      assert.deepEqual(f.conversation(threadId).investigations[0].approval, [2]);
    }
    const check = () => f.approve(input, threadId);
    const [first, retry] = await Promise.all([check(), check()]);
    assert.equal(first.dispatch.status, 'awaiting-session');
    assert.deepEqual(retry, first);
    assert.deepEqual(await call('approve', input), approval);
    await call('preview', f.preview);
    const {events, investigations: [card]} = f.conversation(threadId);
    assert.deepEqual([card.status, card.approval, card.dispatches], ['approved', [2], [3]]);
    assert.deepEqual(events[1].actor, {role: 'user', entry: 'main-agent'});
    assert.deepEqual(events[1].investigationApproval, {...approval, topic: 'recover', previewSequence: 1});
    assert.equal(events[2].investigationDispatch.operationKey, first.dispatch.operationKey);
    const sent = [];
    const gateway = wakeGateway(store, f.filename, {run: f.run, transport: {
      async senderAvailable() { return true; },
      async locate() { return {state: 'idle', workspaceIdentity: f.target.identity.key}; },
      async send(target, mail) { sent.push({target, mail}); return {messageId: 'msg_fixture'}; },
    }, onError(error) { throw error; }});
    await gateway.poll();
    await gateway.poll();
    assert.deepEqual(sent.map(message => message.target), [session]);
    assert.ok(sent[0].mail.body.includes(f.native.runId));
    assert.equal(f.state.starts, 0);
    const delivered = await call('dispatch', decisionId);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.operationKey, first.dispatch.operationKey);
    assert.equal((await check()).dispatch.status, 'delivered');
    await gateway.poll();
    assert.equal(sent.length, 1);
    assert.equal(f.state.starts, 1);
  });
}

for (const pending of [false, true]) {
  test('独立调查派发后补绑，只核对原操作键 · ' + (pending ? '回执不明' : '已送达'), async t => {
    const {f, store, call, input, bind} = await approvedBeforeBinding(t);
    f.state.loseResponse = pending;
    f.state.taskVisible = !pending;
    const original = await call('dispatch', input.decisionId);
    assert.equal(original.status, pending ? 'pending-reconciliation' : 'delivered');
    const threadId = bind();
    await call('preview', f.preview);
    const check = () => f.approve(input, threadId);
    const checked = await check();
    assert.deepEqual([checked.dispatch.status, checked.dispatch.operationKey], [original.status, original.operationKey]);
    assert.equal(f.conversation(threadId).events[1].actor.entry, 'main-agent');
    f.state.taskVisible = true;
    assert.equal((await check()).dispatch.status, 'delivered');
    assert.equal(store.investigationDecision(input.decisionId).wake, undefined);
    assert.equal(f.state.starts, 1);
  });
}

test('独立调查补绑时核对只读权限，已释放的旧卡重试不再唤醒', async t => {
  const {f, store, call, input, approval, bind, linkOldCard} = await approvedBeforeBinding(t);
  const threadId = bind();
  const intake = {id: threadId + '-intake', type: 'issueTaskIntake', state: 'reserved'};
  store.putOperation(f.repo.name, {...intake, intakeRequest: {acceptance: 'read-only'}});
  await assert.rejects(call('preview', f.preview), {status: 403, code: 'capability-required'});
  assert.equal(store.investigationDecision(input.decisionId).threadId, undefined);
  assert.deepEqual(store.communicationEvents(threadId), []);
  linkOldCard(threadId);
  await assert.rejects(call('dispatch', input.decisionId), {status: 403, code: 'capability-required'});
  store.putOperation(f.repo.name, intake);
  store.putCommunicationThread({...store.communicationThread(threadId), releasedAt: new Date().toISOString()});
  assert.deepEqual((await f.approve(input, threadId)).source, approval.source);
  assert.equal(store.communicationLastSequence(threadId), 1);
  assert.deepEqual(store.pendingWakeOutbox(threadId), []);
  assert.equal(store.investigationDecision(input.decisionId).wake, undefined);
  assert.equal(f.state.starts, 0);
});

test('外部来源只在逐事项获授权后可答复与批准，保留实际主体', async t => {
  const f = await fixture(t, {issue: 412});
  await f.call('save', {expectedVersion: null, draft});
  const {decisionId, revision} = await f.call('preview', f.preview);
  const store = openProjectStore(f.filename);
  const service = communicationService(store, {run: f.run});
  const server = await listenCommunication(service, {port: 0});
  t.after(async () => { await server.close(); store.close(); });
  const {threadId} = f;
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(f.filename)};
  const grant = userActions => grantAccess(store, {role: 'source', repository: f.repo.name, threadId, env,
    api: server.url, userActions});
  grant();
  const client = communicationClient(server.url, {token: machineCredential('source', undefined, env).token});
  const {actor} = await client.message(threadId, {operationKey: 'note', text: '来源留言'});
  assert.equal(actor.role, 'source');
  assert.ok(actor.principal);
  const {request} = service.request(threadId, {operationKey: 'ask', question: '描述范围', kind: 'clarification'},
    {role: 'agent', session: f.mainSession});
  const answer = () => client.answer(threadId, request.requestId, {operationKey: 'answer', answer: {text: '仅限本仓'}});
  const approve = () => client.approveInvestigation(threadId, {decisionId, revision});
  await assert.rejects(answer(), {status: 403});
  grant(['answer']);
  const session = randomUUID();
  const other = service.bind({repository: f.repo.name, task: 'external-other', session});
  grantAccess(store, {role: 'source', repository: f.repo.name, threadId: other.threadId, env, api: server.url});
  const next = service.request(other.threadId, {operationKey: 'ask', question: '描述范围', kind: 'clarification'},
    {role: 'agent', session});
  await assert.rejects(client.answer(other.threadId, next.request.requestId,
    {operationKey: 'answer', answer: {text: '越界'}}), {status: 403});
  assert.deepEqual((await answer()).actor, actor);
  await assert.rejects(approve(), {status: 403});
  grant(['answer', 'investigation-approval']);
  const receipt = await approve();
  assert.deepEqual(receipt.source, {type: 'operator-source', principal: actor.principal});
  assert.deepEqual((await f.confirm({decisionId, revision})).source, receipt.source);
  assert.equal((await f.call('dispatch', decisionId)).status, 'delivered');
  assert.equal(f.state.starts, 1);
});

test('只读验收的调查在主会话和工作台均保持只读', async t => {
  const f = await fixture(t, {issue: 412});
  await f.call('save', {expectedVersion: null, draft});
  const preview = await f.call('preview', f.preview);
  const store = openProjectStore(f.filename);
  try {
    store.putOperation(f.repo.name, {id: f.threadId + '-intake', type: 'issueTaskIntake', state: 'reserved',
      intakeRequest: {acceptance: 'read-only'}});
  } finally { store.close(); }
  for (const approve of [f.confirm, f.approve]) {
    await assert.rejects(approve(preview), {status: 403, code: 'capability-required'});
  }
  assert.equal(f.conversation().investigations[0].status, 'pending');
  assert.equal(f.state.starts, 0);
});

test('审批卡回读工作树期间主会话已批准，回读失败仍取回同一版批准回执', async t => {
  const f = await fixture(t, {issue: 412});
  await f.call('save', {expectedVersion: null, draft});
  const {decisionId, revision} = await f.call('preview', f.preview);
  const store = openProjectStore(f.filename);
  t.after(() => store.close());
  const input = {decisionId, revision};
  let winner;
  const service = communicationService(store, {run: async () => {
    winner ??= await f.confirm(input);
    throw new Error('并发批准后原生回读断开');
  }});
  const card = await service.investigationApproval(f.threadId, input, f.operator);
  assert.equal(card.source.type, 'operator-main-agent');
  assert.deepEqual(card.source, winner.source);
  assert.equal(card.decidedAt, winner.decidedAt);
  assert.deepEqual(f.conversation().investigations[0].approval, [2]);
  assert.deepEqual(f.conversation().investigations[0].dispatches, [3]);
});
