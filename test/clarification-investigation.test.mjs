import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { deliverPending } from '../src/control/communication-hook.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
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
