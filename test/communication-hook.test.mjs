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
  return {store, service, threadId, repository, web, hook, ask, session, env, api: server.url};
}

const unavailable = () => Object.assign(new Error('模拟回执丢失'), {status: 503, code: 'control-end-unavailable'});

function assertPending(result) {
  const context = result.output.hookSpecificOutput?.additionalContext;
  assert.match(context ?? '', /同期未读留言.*选哪项.*communication ack.*communication answer.*工作台入口/s);
  assert.equal(result.delivery.context, context);
  assert.equal(result.delivery.openRequests.length, 1);
  return context;
}

test('普通输入超过 20000 字符明确被拒，同轮保留未读、待答和办理指引，不重发也不归档回复', async t => {
  const {service, threadId, web, hook, ask} = await fixture(t);
  ask('question');
  await web.message(threadId, {operationKey: 'note', text: '同期未读留言'});
  const post = t.mock.method(service, 'message');
  assertPending(await hook('UserPromptSubmit', 'limit', {prompt: 'x'.repeat(20000)}));
  await hook('SessionStart');
  const submit = () => hook('UserPromptSubmit', 'rejected', {prompt: 'x'.repeat(20001)});
  const rejected = await submit();
  assert.equal(rejected.reason, 'invalid-text');
  assert.match(assertPending(rejected), /未归档.*invalid-text/);
  assert.equal(rejected.unavailable, undefined);
  await submit();
  await hook('Stop', 'rejected', {last_assistant_message: '不应自动回传'});
  assert.equal(post.mock.callCount(), 2);
  assertPending(await hook('UserPromptSubmit', 'short', {prompt: '正常短消息'}));
  const {events} = await web.view(threadId);
  assert.deepEqual(events.filter(e => e.message).map(e => e.message.text.length), [6, 20000, 5]);
});

test('普通输入超时只沿原键回读，晚到后 Stop 关联原输入，重复 Hook 不重发', async t => {
  const {service, threadId, web, hook, ask, session} = await fixture(t);
  ask('question');
  await web.message(threadId, {operationKey: 'note', text: '同期未读留言'});
  const delayed = Promise.withResolvers();
  const message = service.message;
  const keys = [];
  let commit;
  t.mock.method(service, 'message', (id, body, actor) => {
    if (actor.role !== 'user') return message(id, body, actor);
    keys.push(body.operationKey);
    if (commit) throw unavailable();
    commit = () => message(id, body, actor);
    return delayed.promise;
  });
  const submit = () => hook('UserPromptSubmit', 'delayed', {prompt: '等待原回执'});
  const stop = () => hook('Stop', 'delayed', {last_assistant_message: '只回传一次'});
  const first = await submit();
  const retry = await submit();
  await stop();
  assert.equal((await web.view(threadId)).events.length, 2);
  const input = commit();
  delayed.resolve(input);
  service.confirmRead(threadId, input.sequence, {role: 'agent', session});
  await stop();
  await submit();
  await stop();
  assert.deepEqual(keys, [input.operationKey]);
  for (const result of [first, retry]) assert.match(assertPending(result), /归档回执.*未确认.*不要重/);
  const {events} = await web.view(threadId);
  assert.deepEqual(events.slice(2).map(e => [e.message.text, e.message.replyTo]),
    [['等待原回执', null], ['只回传一次', input.sequence]]);
  assert.equal(events[3].operationKey, input.operationKey.replace('native-user-', 'native-assistant-'));
});

test('同轮并发 Hook 只提交一次，不能把同键的 Agent 留言当作用户回执', async t => {
  const {service, threadId, web, hook, session} = await fixture(t);
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const message = service.message;
  let attempts = 0;
  t.mock.method(service, 'message', async (id, body, actor) => {
    if (actor.role !== 'user') return message(id, body, actor);
    if (++attempts > 1) throw unavailable();
    started.resolve(body.operationKey);
    await ready.promise;
    return message(id, body, actor);
  });
  const submit = () => hook('UserPromptSubmit', 'in-flight', {prompt: '仅写一次'});
  const first = submit();
  const operationKey = await started.promise;
  const second = await submit();
  message(threadId, {operationKey, text: '同键干扰'}, {role: 'agent', session});
  const stop = () => hook('Stop', 'in-flight', {last_assistant_message: '实际回复'});
  await stop();
  ready.resolve();
  await first;
  await stop();
  assert.equal(attempts, 1);
  assert.match(second.output.hookSpecificOutput?.additionalContext ?? '', /归档回执.*未确认/);
  const {events} = await web.view(threadId);
  assert.deepEqual(events.map(e => [e.message.text, e.message.replyTo]),
    [['同键干扰', null], ['仅写一次', null], ['实际回复', 2]]);
});

test('直答已落账但回执丢失时只读核对原答复，不误作普通留言', async t => {
  const {service, threadId, web, hook, ask} = await fixture(t);
  ask('question');
  const answer = service.answer;
  const put = t.mock.method(service, 'answer', (...args) => {
    answer(...args);
    throw unavailable();
  });
  const submit = () => hook('UserPromptSubmit', 'choice', {prompt: '乙'});
  const result = await submit();
  assert.match(result.output.hookSpecificOutput?.additionalContext ?? '', /选择「乙」/);
  assert.deepEqual(result.delivery.openRequests, []);
  await submit();
  await hook('Stop', 'choice', {last_assistant_message: '按乙办理'});
  const {events} = await web.view(threadId);
  assert.equal(put.mock.callCount(), 1);
  assert.deepEqual(events.map(e => e.type), ['input.requested', 'input.resolved', 'message.recorded']);
  assert.equal(events[2].message.replyTo, events[1].sequence);
});

test('普通输入已受理但刷新失败时保留首次回读，Stop 仍能回传', async t => {
  const {service, threadId, web, hook, ask} = await fixture(t);
  ask('question');
  await web.message(threadId, {operationKey: 'note', text: '同期未读留言'});
  const threads = service.threads;
  t.mock.method(service, 'threads', (...args) => {
    if (service.view(threadId).events.length > 2) throw unavailable();
    return threads(...args);
  });
  const result = await hook('UserPromptSubmit', 'refresh', {prompt: '已受理的输入'});
  assert.match(assertPending(result), /已归档.*刷新/);
  await hook('Stop', 'refresh', {last_assistant_message: '实际回传'});
  assert.equal((await web.view(threadId)).events.at(-1).message.replyTo, 3);
});

test('回执不明后会话改绑，即使新事项有同键同会话事件也不关联或重发', async t => {
  const {service, threadId, store, repository, hook, session, env, api} = await fixture(t);
  let original;
  const message = service.message;
  const post = t.mock.method(service, 'message', (id, body, actor) => {
    if (id !== threadId) return message(id, body, actor);
    original = {body, actor};
    throw unavailable();
  });
  const submit = () => hook('UserPromptSubmit', 'unknown', {prompt: '旧事项的独立输入'});
  await submit();
  store.putOperation(repository, {id: threadId + '-intake', type: 'issueTaskIntake', state: 'done'});
  const next = service.bind({repository, issue: 413, session});
  grantAccess(store, {...next, role: 'agent', session, api, env});
  message(next.threadId, original.body, original.actor);
  await submit();
  await hook('Stop', 'unknown', {last_assistant_message: '旧事项的结论'});
  assert.equal(post.mock.callCount(), 1);
  assert.equal(store.communicationEvents(threadId).length, 0);
  assert.equal(store.communicationEvents(next.threadId).length, 1);
});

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
