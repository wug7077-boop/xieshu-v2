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
  return {store, service, threadId, repository, web, hook, ask, session, env, api: server.url, http: server.server};
}

const unavailable = () => Object.assign(new Error('模拟回执丢失'), {status: 503, code: 'control-end-unavailable'});

const prediction = 'Do not call any tools and do not continue the task. Write the message the user is most likely to send you next, ' +
  'worded the way they write to you: a short, direct request of at most 20 words. Prefer a concrete next step that follows from your last reply. ' +
  'Reply with only that message, no quotes or preamble. Reply NO_PREDICTION only if the user has said they are done.';

test('Codex 预测及重放只登记本机轮次，不取走首次投递摘要，也不替内部来信放行 Stop', async t => {
  const {hook, web, threadId, http} = await fixture(t);
  await web.message(threadId, {operationKey: 'pending', text: '待办留言'});
  assert.match((await hook('SessionStart')).output.hookSpecificOutput.additionalContext, /待办留言/);
  const traffic = [];
  http.on('request', req => traffic.push(req.url));
  for (const end of ['Stop', 'Interrupt']) {
    for (const event of ['UserPromptSubmit', 'UserPromptSubmit', end, end]) {
      const body = event === 'UserPromptSubmit' ? {prompt: prediction} : {last_assistant_message: '下一步呢？'};
      assert.deepEqual(await hook(event, 'prediction-' + end, body), {output: {}});
    }
  }
  assert.deepEqual(traffic, []);
  const mail = await hook('UserPromptSubmit', 'mail', {prompt: '──── From: WORKER (worker_done) ────\n已办结'});
  assert.match(mail.delivery.context, /待办留言/);
  assert.deepEqual(mail.output, {});
  assert.equal((await hook('Stop', 'mail')).output.decision, 'block');
  const {events, driveState} = await web.view(threadId);
  assert.deepEqual(events.map(e => e.message.text), ['待办留言']);
  assert.deepEqual(driveState.pending.map(item => item.id), ['user-message:1']);
});

test('Codex 预测与真人答题交错，真人回复只关联原答复，相似原文和 Claude 同文照常归档', async t => {
  const {hook, web, threadId, ask, env} = await fixture(t);
  ask('choice');
  await hook('UserPromptSubmit', 'choice', {prompt: '乙'});
  await hook('UserPromptSubmit', 'prediction', {prompt: prediction});
  await hook('Stop', 'prediction', {last_assistant_message: '预测内容'});
  await hook('Stop', 'choice', {last_assistant_message: '按乙处理'});
  await hook('UserPromptSubmit', 'quote', {prompt: prediction + ' 请解释。'});
  await hook('Stop', 'quote', {last_assistant_message: 'NO_PREDICTION'});
  await hook('UserPromptSubmit', 'keyword', {prompt: 'NO_PREDICTION'});
  await hook('UserPromptSubmit', 'english', {prompt: 'Run the checks.'});
  await runCommunicationHook({agent: 'claude', eventName: 'UserPromptSubmit', env,
    payload: {session_id: 'claude', turn_id: 'human', prompt: prediction}});
  const {events} = await web.view(threadId);
  assert.equal(events[1].resolution.answer.option, '乙');
  assert.deepEqual(events.slice(2).map(e => [e.message.text, e.message.replyTo]), [
    ['按乙处理', 2], [prediction + ' 请解释。', null], ['NO_PREDICTION', 4],
    ['NO_PREDICTION', null], ['Run the checks.', null], [prediction, null],
  ]);
});

test('Codex 预测不能豁免匿名、未知、重用轮次的 Stop 或整个会话的 SessionEnd', async t => {
  const {hook, web, threadId} = await fixture(t);
  await web.message(threadId, {operationKey: 'pending', text: '待办留言'});
  await hook('UserPromptSubmit', undefined, {prompt: prediction});
  assert.equal((await hook('Stop')).output.decision, 'block');
  await hook('UserPromptSubmit', 'prediction', {prompt: prediction});
  for (const id of [undefined, 'unknown']) assert.equal((await hook('Stop', id)).output.decision, 'block');
  await hook('UserPromptSubmit', 'shared', {prompt: prediction});
  await hook('UserPromptSubmit', 'shared', {prompt: '真人留言'});
  assert.equal((await hook('Stop', 'shared')).output.decision, 'block');
  await hook('SessionEnd', 'prediction');
  const {events} = await web.view(threadId);
  assert.deepEqual(events.map(e => e.message?.text ?? e.stoppage.reason), ['待办留言', '真人留言', 'native-exit']);
});

function assertPending(result) {
  const context = result.output.hookSpecificOutput?.additionalContext;
  assert.match(context ?? '', /同期未读留言.*选哪项.*communication ack.*communication answer.*工作台入口/s);
  assert.equal(result.delivery.context, context);
  assert.equal(result.delivery.openRequests.length, 1);
  return context;
}

async function failFirstPreRead(t, prompt) {
  const fixtureData = await fixture(t);
  const {service, threadId, web, hook, ask, session, http} = fixtureData;
  const seed = await web.message(threadId, {operationKey: 'read', text: '旧记录'});
  service.confirmRead(threadId, seed.sequence, {role: 'agent', session});
  const question = ask('question');
  await web.message(threadId, {operationKey: 'note', text: '同期未读留言'});
  const events = service.events;
  let failed = false;
  t.mock.method(service, 'events', (id, query, actor) => {
    if (!failed && query.after === 0) {
      failed = true;
      throw unavailable();
    }
    return events(id, query, actor);
  });
  const writes = [];
  http.on('request', req => {
    if (req.headers['x-xieshu-entry'] === 'main-agent') writes.push(req.method);
  });
  const submit = () => hook('UserPromptSubmit', 'retry', {prompt});
  const stop = () => hook('Stop', 'retry', {last_assistant_message: '可见回复'});
  const first = await submit();
  assert.equal(failed, true);
  assert.equal(first.reason, 'control-end-unavailable');
  assert.deepEqual(writes, []);
  return {...fixtureData, first, submit, stop, question, writes};
}

// 固定一份 after=0 的快照，在结果返回前插入改绑、中断或另一份同轮提交。
async function holdRead(t, service, submit, {fail = false} = {}) {
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  const events = service.events;
  let held = false;
  t.mock.method(service, 'events', async (id, query, actor) => {
    const snapshot = events(id, query, actor);
    if (!held && query.after === 0) {
      held = true;
      reading.resolve(true);
      await resume.promise;
      if (fail) throw unavailable();
    }
    return snapshot;
  });
  const pending = submit();
  assert.equal(await Promise.race([reading.promise, pending]), true);
  return () => {
    resume.resolve();
    return pending;
  };
}

for (const [kind, prompt] of [['留言', '归档测试留言'], ['选项', '乙']]) {
  test('归档预读 503 保留首读与未提交提示，同轮并发重投仅写一次并关联回复 · ' + kind, async t => {
    const {service, threadId, web, first, submit, stop, writes} = await failFirstPreRead(t, prompt);
    const context = assertPending(first);
    assert.doesNotMatch(context, /回执尚未确认/);
    assert.match(context, /归档前.*未提交/);
    // 两个 Hook 都读到尚无回执的同一份快照，不能依靠先写入的事件排除重复写。
    const readEvents = service.events, both = Promise.withResolvers();
    let reads = 0;
    t.mock.method(service, 'events', async (...args) => {
      const result = readEvents(...args);
      if (args[1].after === 0) {
        if (++reads === 2) both.resolve();
        await both.promise;
      }
      return result;
    });
    await Promise.all([submit(), submit()]);
    assert.equal(reads, 2);
    await submit();
    await stop();
    await stop();
    assert.deepEqual(writes, [kind === '选项' ? 'PUT' : 'POST']);
    const {events, requests} = await web.view(threadId);
    assert.equal(requests[0].state, kind === '选项' ? 'resolved' : 'open');
    assert.deepEqual(events.slice(3).map(e => [e.type, e.message?.text ?? e.resolution.answer.option, e.message?.replyTo]),
      [[kind === '选项' ? 'input.resolved' : 'message.recorded', prompt, kind === '选项' ? undefined : null],
        ['message.recorded', '可见回复', 4]]);
    assert.equal(events[4].operationKey, events[3].operationKey.replace('native-user-', 'native-assistant-'));
  });
}

test('归档预读失败后原选项已闭合，重投不改作留言也不回答同文新题', async t => {
  const {threadId, web, ask, question, submit, stop, writes} = await failFirstPreRead(t, '乙');
  await web.answer(threadId, question.requestId, {operationKey: 'web-first', answer: {option: '甲'}});
  const next = ask('next');
  const {delivery} = await submit();
  assert.match(delivery.context, /选择「甲」/);
  assert.deepEqual(delivery.openRequests.map(r => r.requestId), [next.requestId]);
  await submit();
  await stop();
  assert.deepEqual(writes, []);
  const view = await web.view(threadId);
  assert.deepEqual(view.requests.map(r => r.state), ['resolved', 'open']);
  assert.deepEqual(view.events.slice(3).map(e => e.type), ['input.resolved', 'input.requested']);
});

test('归档预读失败时是留言，重投遇到同文新选项仍为留言，早到的具名 Stop 不代写', async t => {
  const {threadId, web, ask, submit, stop, writes} = await failFirstPreRead(t, '丙');
  await stop();
  assert.deepEqual(writes, []);
  ask('new', {options: ['丙', '丁']});
  await submit();
  await stop();
  const view = await web.view(threadId);
  assert.deepEqual(view.requests.map(r => r.state), ['open', 'open']);
  assert.deepEqual(view.events.slice(4).map(e => [e.message.text, e.message.replyTo]), [['丙', null], ['可见回复', 5]]);
  assert.deepEqual(writes, ['POST']);
});

test('归档预读失败后改绑，旧轮次不能在新线程写入、答题或关联回复', async t => {
  const {service, store, repository, threadId, session, api, env, submit, stop, writes, web, question} =
    await failFirstPreRead(t, '乙');
  await web.answer(threadId, question.requestId, {operationKey: 'finish', answer: {option: '甲'}});
  store.putOperation(repository, {id: threadId + '-intake', type: 'issueTaskIntake', state: 'done'});
  const next = service.bind({repository, issue: 413, session});
  grantAccess(store, {...next, role: 'agent', session, api, env});
  service.request(next.threadId, {kind: 'choice', operationKey: 'new', question: '新事项', options: ['甲', '乙']},
    {role: 'agent', session});
  await submit();
  await stop();
  assert.deepEqual(writes, []);
  assert.equal(store.communicationEvents(threadId).length, 4);
  assert.deepEqual(store.communicationEvents(next.threadId).map(e => e.type), ['input.requested']);
});

test('归档预读前首读仍在途时改绑，同轮并发提交也只属于最初查到的线程', async t => {
  const {service, store, repository, threadId, session, api, env, hook} = await fixture(t);
  const post = t.mock.method(service, 'message');
  const submit = () => hook('UserPromptSubmit', 'switch', {prompt: '只属于旧事项'});
  const finish = await holdRead(t, service, submit);
  store.putOperation(repository, {id: threadId + '-intake', type: 'issueTaskIntake', state: 'done'});
  const next = service.bind({repository, issue: 413, session});
  grantAccess(store, {...next, role: 'agent', session, api, env});
  await submit();
  await finish();
  await hook('Stop', 'switch', {last_assistant_message: '旧轮次回复'});
  assert.equal(post.mock.callCount(), 0);
  assert.equal(store.communicationEvents(next.threadId).length, 0);
});

test('归档预读恢复期间轮次已中断，过期查询不能再取得写入资格', async t => {
  const {service, threadId, web, hook, submit, stop, writes} = await failFirstPreRead(t, '乙');
  const finish = await holdRead(t, service, submit);
  await hook('Interrupt', 'retry');
  await finish();
  await submit();
  await stop();
  assert.deepEqual(writes, []);
  assert.equal((await web.view(threadId)).requests[0].state, 'open');
});

test('归档预读报错前同轮已发出 PUT，沿原键只读核对晚到的答复，不再提示未提交', async t => {
  const {service, threadId, web, submit, stop} = await failFirstPreRead(t, '乙');
  const answer = service.answer;
  let commit;
  const put = t.mock.method(service, 'answer', (...args) => {
    commit = () => answer(...args);
    throw unavailable();
  });
  const finish = await holdRead(t, service, submit, {fail: true});
  const sent = await submit();
  for (const result of [sent, await finish(), await submit()]) {
    assert.match(assertPending(result), /归档回执.*未确认.*不要重/);
  }
  await stop();
  assert.equal(put.mock.callCount(), 1);
  const accepted = commit();
  await stop();
  await submit();
  assert.equal(put.mock.callCount(), 1);
  const {events: history} = await web.view(threadId);
  assert.deepEqual(history.slice(3).map(e => e.type), ['input.resolved', 'message.recorded']);
  assert.equal(history[4].message.replyTo, accepted.sequence);
});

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
