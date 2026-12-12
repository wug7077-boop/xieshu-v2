import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { runCommunicationHook } from '../src/control/communication-hook.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { openPage } from './fixtures/communication-page.mjs';

async function fixture(t, onAnswer) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'parallel-hook-'));
  const session = randomUUID();
  const repository = 'acme/demo';
  const env = {XIESHU_COMMUNICATION_HOME: home, ORCA_AGENT_SESSION_ID: session};
  const store = openProjectStore(path.join(home, 'registry.sqlite'));
  store.put({state: 'active', profile: {repository}});
  const service = communicationService(store);
  const {threadId} = service.bind({repository, issue: 412, session});
  const server = await listenCommunication(onAnswer ? {...service, answer(...args) {
    onAnswer(service, ...args);
    return service.answer(...args);
  }} : service, {port: 0});
  t.after(async () => { await server.close(); store.close(); await rm(home, {recursive: true, force: true}); });
  const scope = {repository, threadId, api: server.url, env};
  grantAccess(store, {role: 'agent', session, ...scope});
  grantAccess(store, {role: 'workbench', ...scope});
  const web = communicationClient(server.url, {token: machineCredential('workbench', undefined, env).token});
  const hook = (eventName, turn_id, body) => runCommunicationHook({agent: 'codex', eventName, env,
    payload: {session_id: 'native', turn_id, cwd: home, ...body}});
  const ask = (operationKey, extra = {}) => service.request(threadId, {kind: 'choice', operationKey, question: '选哪项？',
    options: ['甲', '乙'], ...extra}, {role: 'agent', session}).request;
  return {store, service, threadId, repository, web, hook, ask};
}

test('定稿前主会话选择题、真人留言和可见回复自动归档，任务对话刷新后闭合', async t => {
  const {service, threadId, repository, web, hook, ask} = await fixture(t);
  const first = ask('first');
  const page = await openPage([
    [/^api\/service$/, () => ({body: service.service()})],
    [/^api\/threads\?/, () => ({body: {threads: service.threads({repository})}})],
    [new RegExp('^api/threads/' + threadId + '$'), () => ({body: service.view(threadId)})],
  ], {search: '?thread=' + threadId});
  const timeline = page.node('timeline');
  assert.ok(timeline.querySelector('form.answer'));
  const start = await hook('SessionStart');
  assert.match(start.delivery.context, /选哪项.*甲.*乙.*communication answer.*工作台入口/s);
  for (let i = 0; i < 2; i++) await hook('UserPromptSubmit', 'choice', {prompt: '乙'});
  await page.tick();
  assert.equal(timeline.querySelector('form.answer'), null);
  assert.match(timeline.textContent, /答复已保存.*用户 · 主会话.*选择「乙」/s);
  await assert.rejects(web.answer(threadId, first.requestId, {operationKey: 'late', answer: {option: '甲'}}),
    {status: 409, code: 'request-not-open'});
  for (let i = 0; i < 2; i++) await hook('Stop', 'choice', {last_assistant_message: '采用乙'});
  await page.tick();
  assert.match(timeline.textContent, /已回传结果.*采用乙/s);
  ask('second');
  ask('third');
  await hook('UserPromptSubmit', 'ambiguous', {prompt: '甲'});
  await hook('Stop', 'ambiguous', {last_assistant_message: '请明确是哪一题'});
  await hook('UserPromptSubmit', 'mail', {prompt: '──── From: WORKER (worker_done) ────\n乙'});
  await hook('Stop', 'mail', {last_assistant_message: '内部回执'});
  const view = await web.view(threadId);
  assert.deepEqual(view.requests.map(r => r.state), ['resolved', 'open', 'open']);
  assert.deepEqual(view.events.filter(e => e.message).map(e => [e.message.text, e.message.replyTo]),
    [['采用乙', 2], ['甲', null], ['请明确是哪一题', 6]]);
});

test('工作台在 Hook 读题后抢先答复，Hook 回读首次结果，重试不会把落选答复改记成留言', async t => {
  const {threadId, web, hook, ask} = await fixture(t, (service, id, requestId) => {
    service.answer(id, requestId, {operationKey: 'workbench-first', answer: {option: '甲'}},
      {role: 'user', entry: 'workbench'});
  });
  ask('race');
  for (let i = 0; i < 2; i++) {
    const {delivery} = await hook('UserPromptSubmit', 'race', {prompt: '乙'});
    assert.deepEqual(delivery?.openRequests, []);
    assert.match(delivery.context, /选择「甲」/);
  }
  const view = await web.view(threadId);
  assert.deepEqual(view.events.map(event => event.type), ['input.requested', 'input.resolved']);
  assert.equal(view.requests[0].resolution.actor.entry, 'workbench');
});

for (const kind of ['issue-approval', 'investigation-decision']) {
  test('主会话直答失效选项时，同轮显示关闭原因、其余未读和待答 · ' + kind, async t => {
    let attempts = 0;
    const {store, repository, threadId, web, hook, ask} = await fixture(t, () => attempts++);
    const replace = (decisionId, revision, previous) => {
      if (kind === 'issue-approval') {
        store.putIssueApprovalDecision({decisionId, revision, repository, issue: 412, card: {title: decisionId},
          source: {type: 'test'}, decidedAt: new Date().toISOString()}, previous);
      } else {
        const topic = 'recover', epoch = 1;
        store.putInvestigationDecision({decisionId, revision, binding: {repository, topic, epoch}});
        store.putClarificationTopic({repository, topic, epoch, tree: {path: '/recover', identity: {key: 'wt2:recover'}},
          previewDecisionId: decisionId});
      }
    };
    replace('old', 'a'.repeat(64), null);
    const stale = ask('old-choice', {target: {kind, id: 'old'}});
    const other = ask('other', {question: '另一题', options: ['保留', '删除']});
    await web.message(threadId, {operationKey: 'note', text: '同期未读留言'});
    replace('new', 'b'.repeat(64), 'old');
    const submit = () => hook('UserPromptSubmit', 'stale', {prompt: '乙'});
    const {delivery, output, unavailable} = await submit();
    assert.equal(unavailable, undefined);
    const context = output.hookSpecificOutput.additionalContext;
    assert.equal(context, delivery.context);
    assert.ok(context.includes(stale.requestId));
    assert.match(context, /同期未读留言.*已关闭.*正式记录已失效.*答复未受理.*另一题/s);
    assert.deepEqual(delivery.openRequests.map(r => r.requestId), [other.requestId]);
    await submit();
    ask('new-choice');
    await submit();
    await hook('Stop', 'stale', {last_assistant_message: '旧选项已失效'});
    const view = await web.view(threadId);
    assert.equal(attempts, 1);
    assert.deepEqual(view.requests.map(r => r.state), ['closed', 'open', 'open']);
    assert.equal(view.requests[0].closure.reason, 'target-invalid');
    assert.deepEqual(view.events.map(e => e.type),
      ['input.requested', 'input.requested', 'message.recorded', 'input.closed', 'input.requested']);
  });
}

test('主会话和工作台回读同一份待裁决提醒，阶段推进后不再提示旧候选', async t => {
  const {store, web, hook, threadId} = await fixture(t);
  const thread = store.communicationThread(threadId);
  store.putCommunicationThread({...thread, continuation: {intakeRunId: 'original-run'}});
  const snapshot = async (phase, sha) => {
    store.putThreadDriveSnapshot(threadId, {intakeRunId: 'original-run', engineVersion: 'v2', observedAt: Date.now(),
      delivery: {state: 'active', phase, pr: 17, sha}});
    return (await hook('SessionStart')).delivery.context;
  };
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const risk = await snapshot('awaiting-review-risk-decision', a);
  assert.match(risk, /审查停损.*等待维护者裁决.*工作台入口/s);
  assert.ok(risk.includes(a));
  assert.deepEqual((await web.view(threadId)).driveState.waiting, {kind: 'review-risk-decision', sha: a});
  const merge = await snapshot('awaiting-approval', b);
  assert.match(merge, /等待人工合并批准.*PR #17/);
  assert.ok(merge.includes(b) && !merge.includes(a));
  assert.deepEqual((await web.view(threadId)).driveState.waiting, {kind: 'merge-approval', pr: 17, sha: b});
  assert.doesNotMatch(await snapshot('checking-ci', b), /等待人工合并批准|审查停损/);
  assert.deepEqual((await web.view(threadId)).events, []);
});
