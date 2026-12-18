import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openProjectStore } from '../src/control/project-store.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { openPage } from './fixtures/communication-page.mjs';

const THREAD = 'issue-7-51b27da18999bff38e618463';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AT = '2026-11-28T00:00:00.000Z';
const agent = { role: 'agent', session: SESSION };
const user = { role: 'user', entry: 'workbench', principal: 'workbench-fixture' };
const thread = extra => ({ threadId: THREAD, repository: 'acme/demo', issue: 7, task: null, sessionId: SESSION,
  boundAt: AT, readSequence: 0, lastSequence: 0, updatedAt: AT, openRequests: 0, unread: 0, ...extra });
// 控制端服务状态：给出入口时正常返回，入口为空时模拟控制端停机。
const defaultWaitingLabels = {'merge-approval': '待合并批准', 'review-risk-decision': '待审查裁决'};
const service = current => [/^api\/service$/, () => {
  const info = current();
  return info.channel
    ? { body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: info.channel, actor: user,
      ...('waitingLabels' in info ? (info.waitingLabels === undefined ? {} : {waitingLabels: info.waitingLabels})
        : {waitingLabels: defaultWaitingLabels}) } }
    : { status: 503, body: { error: '控制端沟通接口未启动或不可达', code: 'control-end-unavailable' } };
}];
const listing = summary => [/^api\/threads\?/, () => ({ body: { threads: [summary] } })];
const messageReceipt = (threadId, body, sequence, { actor = user, duplicate = false } = {}) => ({
  threadId, eventId: `evt-${sequence}`, sequence, type: 'message.recorded', at: AT,
  operationKey: body.operationKey, actor, duplicate,
  message: { text: body.text, replyTo: body.replyTo ?? null, references: [], ...(body.draftItem ? { draftItem: body.draftItem } : {}) },
});
const answerReceipt = (threadId, requestId, body, sequence, { actor = user, duplicate = false, requestSequence = 1 } = {}) => ({
  threadId, eventId: `evt-${sequence}`, sequence, type: 'input.resolved', at: AT,
  operationKey: body.operationKey, actor, duplicate,
  resolution: { requestId, requestSequence, answer: 'option' in body.answer ? { type: 'choice', option: body.answer.option } : { type: 'text', text: body.answer.text } },
});
const renudgeReceipt = (body, { status = 'deferred', itemIds = ['user-message:2'] } = {}) => ({
  operationKey: body.operationKey, status, reason: 'queued', itemIds, claimTimeoutMs: 300_000,
});

// 一条选择题请求从提出到回传结果的线程视图。read 每次递增 lastSequence，让定时刷新触发时间线重建。
function askedView(stage, channel, read = 0) {
  const resolved = stage !== 'open';
  const request = { requestId: 'r1', kind: 'choice', question: '重试次数改成多少？', options: ['3 次', '5 次'], target: null,
    sequence: 1, at: AT, actor: agent, state: resolved ? 'resolved' : 'open', answer: resolved ? { type: 'choice', option: '5 次' } : null,
    resolution: resolved ? { sequence: 2, at: AT, actor: user } : null, closure: null, result: stage === 'result' ? { sequence: 3 } : null, stage };
  const { requestId, kind, question, options, target } = request;
  return { thread: thread({ readSequence: { open: 0, saved: 1, read: 2, result: 2 }[stage], lastSequence: (stage === 'result' ? 3 : resolved ? 2 : 1) + read, openRequests: resolved ? 0 : 1 }),
    channel, references: {}, investigations: [], requests: [request], events: [
      { sequence: 1, type: 'input.requested', at: AT, actor: agent, request: { requestId, kind, question, options, target } },
      ...(resolved ? [{ sequence: 2, type: 'input.resolved', at: AT, actor: user,
        resolution: { requestId, requestSequence: 1, answer: { type: 'choice', option: '5 次' } } }] : []),
      ...(stage === 'result' ? [{ sequence: 3, type: 'message.recorded', at: AT, actor: agent,
        message: { text: '已把重试次数改为 5 次', replyTo: 2, references: [] } }] : []),
    ] };
}

test('页面列出已绑定的事项，留言按工作台用户入口记录并出现在时间线上', async () => {
  let recorded;
  let readSequence = 0;
  const page = await openPage([
    service(() => ({ channel: 'parallel' })), listing(thread({ openRequests: 1, unread: 1 })),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { thread: thread({ lastSequence: recorded ? 1 : 0, readSequence }), channel: 'parallel', requests: [], references: {}, investigations: [],
      events: recorded ? [{ sequence: 1, type: 'message.recorded', at: AT, actor: user, message: { text: recorded.text, replyTo: null, references: [] } }] : [] } })],
    [new RegExp(`^api/threads/${THREAD}/messages$`), body => { recorded = body; return { body: messageReceipt(THREAD, body, 1) }; }],
  ]);
  assert.equal(page.node('channel-pill').textContent, '多端并行（工作台 + 主会话）');
  assert.equal(page.node('thread-count').textContent, '1');
  const [item] = page.node('thread-list').querySelectorAll('button');
  assert.match(item.textContent, /acme\/demo#7.*1 项待答.*1 条待主 Agent 读取/s);
  assert.equal(page.node('thread').hidden, true);
  assert.equal(page.node('send').disabled, true);

  await item.fire('click');
  await page.settle();
  assert.equal(page.node('thread').hidden, false);
  assert.equal(page.node('thread-title').textContent, 'acme/demo#7');
  assert.equal(page.node('send').disabled, false);
  page.node('message-text').value = '进展如何？';
  await page.node('composer').fire('submit');
  await page.settle();
  assert.deepEqual(recorded, { operationKey: 'key-1', expectedPrincipal: user.principal, text: '进展如何？' });
  assert.equal(page.node('message-text').value, '');
  assert.match(page.node('feedback').textContent, /消息已记录/);
  assert.match(page.node('timeline').textContent, /用户 · 工作台#1.*进展如何？/s);
  const messageStatus = () => page.node('event-1').querySelector('.pill')?.textContent;
  assert.equal(messageStatus(), '待主 Agent 读取');
  readSequence = 1;
  await page.tick();
  assert.equal(messageStatus(), '任务主 Agent 已读');
});

test('已释放但未合并的事项在并行和旧配置下均显示只读提示', async () => {
  let channel = 'parallel';
  let posted = false;
  const summary = thread({releasedAt: AT, lastSequence: 1});
  const oldMessage = {sequence: 1, type: 'message.recorded', at: AT, actor: agent,
    message: {text: '已完成的历史记录', replyTo: null, references: []}};
  const page = await openPage([
    service(() => ({channel})), listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, channel, entry: channel,
      requests: [], references: {}, investigations: [], events: [oldMessage]}})],
    [new RegExp(`^api/threads/${THREAD}/messages$`), () => { posted = true; return {body: {sequence: 2}}; }],
  ], {search: `?thread=${THREAD}`});
  for (const entry of ['parallel', 'workbench', 'main-agent']) {
    channel = entry;
    await page.tick();
    assert.equal(page.node('channel-notice').hidden, false);
    assert.equal(page.node('channel-notice').textContent, '本事项已释放主会话，历史仍可查看，留言已关闭。');
    assert.equal(page.node('message-text').disabled, true);
    assert.equal(page.node('send').disabled, true);
    assert.match(page.node('timeline').textContent, /已完成的历史记录/);
    page.node('message-text').value = '新增留言';
    await page.node('composer').fire('submit');
    await page.settle();
  }
  assert.equal(posted, false);
});

test('任务对话高亮异常停止，展示待办与恢复后的消息和当前状态', async () => {
  let driveState = {state: 'RUNNABLE', reason: '有待办'};
  let agentStopped = {sequence: 1, reason: 'block-limit', at: AT};
  const events = [{type: 'agent.stopped', sequence: 1, at: AT, actor: {role: 'control'},
    stoppage: {phase: 'checking-ci', reason: 'block-limit', pending: [{reason: '处理用户留言 #7'}], lastSummary: '前一轮已经回报'}}];
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    [/^api\/threads\?/, () => ({body: {threads: [thread({agentStopped})]}})],
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: thread({lastSequence: events.length}), channel: 'parallel',
      requests: [], references: {}, investigations: [], events, driveState, agentStopped}})],
  ]);
  const item = () => page.node('thread-list').querySelectorAll('button')[0];
  assert.match(item().className, /has-stopped-agent/);
  await item().fire('click');
  await page.settle();
  assert.match(page.node('thread-drive').textContent, /异常已停止.*连续阻断达到上限/);
  assert.match(page.node('timeline').textContent, /主 Agent 异常已停止.*checking-ci.*处理用户留言 #7.*前一轮已经回报/);
  assert.equal(page.node('thread-drive').querySelector('a').href, '#event-1');

  agentStopped = null;
  driveState = {state: 'WAITING_HUMAN', reason: '环境等用户确认'};
  events.push({type: 'agent.paused', sequence: 2, at: AT, actor: agent, pause: {reason: driveState.reason}});
  await page.tick();
  assert.doesNotMatch(item().className, /has-stopped-agent/);
  assert.match(page.node('thread-drive').textContent, /待用户交接.*环境等用户确认/);
  assert.match(page.node('timeline').textContent, /异常已停止.*主 Agent 申报阻塞环境等用户确认/);

  driveState = {state: 'WAITING_EXTERNAL', reason: '等待当前候选的 CI'};
  await page.tick();
  assert.match(page.node('thread-drive').textContent, /等待外部.*等待当前候选的 CI/);
});

const approvalWait = (pr, sha) => ({state: 'WAITING_HUMAN', phase: 'awaiting-approval',
  reason: '等待当前候选的人工合并批准', waiting: {kind: 'merge-approval', pr, sha}});
const reviewRiskWait = sha => ({state: 'WAITING_HUMAN', phase: 'awaiting-review-risk-decision',
  reason: '等待维护者对审查停损候选做风险接受放行或取消拆单', waiting: {kind: 'review-risk-decision', sha}});

test('交付里程碑展示阶段、PR 和完整提交链接', async () => {
  const sha = 'a'.repeat(40);
  const mergeSha = 'b'.repeat(40);
  const phases = [
    ['evaluating-gates', '已发现候选，进入门禁评估', {sha}],
    ['checking-ci', 'PR 已就绪，正在检查 CI', {pr: 21, sha, reviewGatePassedAt: AT}],
    ['awaiting-repair-candidate', '候选已打回，等待返修', {sha}],
    ['awaiting-base-sync', '需同步最新主线', {sha}],
    ['awaiting-review-risk-decision', '审查停损，等待人工裁决', {pr: 21, sha}],
    ['awaiting-approval', '等待人工合并批准', {pr: 21, sha}],
    ['merged', '已合入主线', {pr: 21, sha, mergeSha}],
    ['cancelled', '交付已取消', {}],
    ['closed', '交付已结项', {}],
    ['failed', '交付执行失败', {}],
  ];
  const events = phases.map(([phase, , delivery], index) => ({sequence: index + 1,
    type: 'delivery.changed', at: AT, actor: {role: 'control'}, delivery: {phase, ...delivery}}));
  const summary = thread({lastSequence: events.length});
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, channel: 'parallel',
      requests: [], references: {}, investigations: [], events}})],
  ], {search: `?thread=${THREAD}`});
  for (const [index, [, label]] of phases.entries()) {
    const card = page.node('event-' + (index + 1));
    assert.match(card.textContent, new RegExp(label));
    if (phases[index][2].sha) assert.match(card.textContent, new RegExp(sha));
  }
  const approval = page.node('event-6');
  assert.match(page.node('event-2').textContent, /发布前审查门禁已放行.*审查报告另行收件/);
  assert.doesNotMatch(approval.textContent, /审查门禁已放行/);
  {
    const links = approval.querySelectorAll('a');
    assert.equal(links[0].textContent, 'PR #21');
    assert.equal(links[0].href, 'https://github.com/acme/demo/pull/21');
    const merged = page.node('event-7').querySelectorAll('a');
    assert.equal(merged[1].textContent, '合并提交 · ' + mergeSha);
    assert.equal(merged[1].href, 'https://github.com/acme/demo/commit/' + mergeSha);
  }
});

test('线程列表只为待人工合并批准与审查停损裁决显示对应徽标', async () => {
  const driveStates = [approvalWait(21, 'a'.repeat(40)), reviewRiskWait('b'.repeat(40)),
    {state: 'WAITING_HUMAN', waiting: {kind: 'idle'}}, {state: 'WAITING_EXTERNAL', waiting: {kind: 'delivery'}},
    {...approvalWait(22, 'c'.repeat(40)), state: 'WAITING_EXTERNAL'}, undefined];
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    [/^api\/threads\?/, () => ({body: {threads: driveStates.map((driveState, index) =>
      thread({threadId: `${THREAD}-${index}`, issue: 7 + index, driveState}))}})],
  ]);
  const badges = page.node('thread-list').querySelectorAll('button').map(button =>
    button.querySelectorAll('.pill').map(pill => pill.textContent));
  assert.deepEqual(badges, [['待合并批准'], ['待审查裁决'], [], [], [], []]);
});

test('合并批准头部提示链接到当前 PR 和真实交付，同一原因下更换 PR 或 SHA 也刷新', async () => {
  let driveState = approvalWait(21, 'a'.repeat(40));
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    [/^api\/threads\?/, () => ({body: {threads: [thread({driveState})]}})],
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: thread(), channel: 'parallel',
      requests: [], references: {}, investigations: [], events: [], driveState}})],
  ]);
  await page.node('thread-list').querySelector('button').fire('click');
  await page.settle();
  const header = page.node('thread-drive');
  const assertApproval = (pr, sha) => {
    assert.equal(header.hidden, false);
    assert.match(header.textContent, /待合并批准/);
    assert.equal(header.querySelector('code').textContent, sha);
    const [pull, delivery] = header.querySelectorAll('a');
    assert.equal(pull.textContent, `PR #${pr}`);
    assert.equal(pull.href, `https://github.com/acme/demo/pull/${pr}`);
    assert.equal(delivery.textContent, '真实交付');
    const url = new URL(delivery.href, 'http://127.0.0.1');
    assert.equal(url.pathname, '/xieshu/experiments/deliveries');
    assert.equal(url.searchParams.get('delivery'), THREAD);
    assert.equal(url.searchParams.get('repo'), 'acme/demo');
    assert.equal(header.querySelector('button'), null);
  };
  assertApproval(21, 'a'.repeat(40));
  const pull = header.querySelector('a');
  await page.tick();
  assert.equal(header.querySelector('a'), pull);

  driveState = approvalWait(22, 'a'.repeat(40));
  await page.tick();
  assertApproval(22, 'a'.repeat(40));
  driveState = approvalWait(22, 'b'.repeat(40));
  await page.tick();
  assertApproval(22, 'b'.repeat(40));
});

test('审查停损头部显示候选和裁决原因，恢复外部等待后清除提示', async () => {
  const sha = 'c'.repeat(40);
  let driveState = reviewRiskWait(sha);
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    [/^api\/threads\?/, () => ({body: {threads: [thread({driveState})]}})],
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: thread(), channel: 'parallel',
      requests: [], references: {}, investigations: [], events: [], driveState}})],
  ], {search: `?thread=${THREAD}`});
  const header = page.node('thread-drive');
  assert.equal(header.hidden, false);
  assert.match(header.textContent, /待审查裁决.*审查停损候选.*风险接受放行或取消拆单/s);
  assert.equal(header.querySelector('code').textContent, sha);
  assert.equal(header.querySelector('a'), null);

  driveState = {state: 'WAITING_EXTERNAL', waiting: {kind: 'delivery'}, reason: '等待当前候选的 CI'};
  await page.tick();
  assert.match(header.textContent, /等待外部.*等待当前候选的 CI/);
  assert.equal(header.querySelector('code'), null);
  assert.equal(page.node('thread-list').querySelector('.pill'), null);
});

test('工单显示两个候选的报告、产物和主 Agent 核收，候选交卷不展示用户待答', async () => {
  const sha = 'a'.repeat(40);
  const events = ['done', 'checkpoint'].map((state, index) => ({sequence: index + 1, type: 'worker.reported', at: AT,
    actor: {role: 'worker', session: `worker-${index}`}, report: {state, note: `候选进展 ${index + 1}`,
      slot: index === 0 ? 'A' : 'B', delegationId: `delegation-${index}`,
      source: {messageId: `mail-${index}`, dispatchId: `dispatch-${index}`},
      outputs: [{kind: 'artifact', reference: `reports/${index}.json`, label: '验证记录'}],
      ...(index === 0 && {candidate: {sha}}),
    }}));
  events.push({sequence: 3, type: 'worker.received', at: AT, actor: agent,
    reception: {reportSequence: 1, note: '已核对 A 的证据，B 继续实施'}});
  const summary = thread({lastSequence: 3, openRequests: 0});
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, channel: 'parallel', requests: [], references: {}, investigations: [], events}})],
  ], {search: `?thread=${THREAD}`});
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /Worker 已交卷.*候选 A.*候选 SHA.*阶段进展.*候选 B.*核收报告.*B 继续实施/s);
  assert.match(timeline.textContent, /验证记录 · reports\/0\.json/);
  assert.match(timeline.textContent, /验证记录 · reports\/1\.json/);
  assert.equal(timeline.querySelectorAll('form[data-request]').length, 0);
});

test('答复只提交一次，状态依次显示已保存、已读与已回传结果', async () => {
  let stage = 'open';
  let channel = 'parallel';
  const answers = [];
  const page = await openPage([
    service(() => ({ channel })), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: askedView(stage, channel) })],
    [new RegExp(`^api/threads/${THREAD}/input-requests/r1/answer$`), body => { answers.push(body); return { body: answerReceipt(THREAD, 'r1', body, 2) }; }],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  const pills = () => timeline.querySelectorAll('.pill').map(node => node.textContent);
  const form = () => timeline.querySelector('form');
  const submit = async value => {
    const current = form();
    if (current.querySelector('textarea')) current.querySelector('textarea').value = value;
    else current.querySelectorAll('input').find(radio => radio.value === value).checked = true;
    await current.fire('submit');
    await page.settle();
  };

  assert.match(page.node('thread-meta').textContent, /主 Agent 已读至事件 #0/);
  assert.deepEqual(pills(), ['待答复']);
  assert.deepEqual(form().querySelectorAll('input').map(radio => radio.value), ['3 次', '5 次']);
  await submit('5 次');
  assert.deepEqual(answers, [{ operationKey: 'key-1', expectedPrincipal: user.principal, answer: { option: '5 次' } }]);
  assert.match(page.node('feedback').textContent, /答复已保存。任务主 Agent 读取后会在这里显示。/);

  for (const [next, read, label] of [['saved', 1, '答复已保存'], ['read', 2, '任务主 Agent 已读'], ['result', 2, '已回传结果']]) {
    stage = next;
    await page.context.refresh();
    assert.equal(form(), null);
    assert.deepEqual(pills(), [label, label]);
    assert.match(page.node('thread-meta').textContent, new RegExp(`主 Agent 已读至事件 #${read}\\b`));
  }
  assert.equal(timeline.querySelectorAll('a').find(link => link.href === '#event-3').textContent, '处理结果 #3');

  // 旧入口字段不再锁定工作台，控制端停机仍锁定写入。
  channel = 'main-agent';
  stage = 'open';
  await page.context.refresh();
  assert.ok(form());
  assert.equal(page.node('channel-notice').hidden, true);
  assert.equal(page.node('send').disabled, false);
  channel = undefined;
  await page.context.refresh();
  assert.equal(page.node('channel-pill').textContent, '控制端未启动');
  assert.match(page.node('channel-notice').textContent, /xieshu daemon/);
  assert.equal(page.node('send').disabled, true);
});

test('选择题提交在途时，定时刷新重建仍保留已选选项与在途请求', async () => {
  let reads = 0;
  const answers = [];
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: askedView('open', 'parallel', ++reads)})],
    [new RegExp(`^api/threads/${THREAD}/input-requests/r1/answer$`), body => {
      answers.push(body);
      return {body: answerReceipt(THREAD, 'r1', body, 2)};
    }],
  ], {search: `?thread=${THREAD}`});
  const release = page.holdResponses(url => url.endsWith('/input-requests/r1/answer'));
  const form = () => page.node('timeline').querySelector('form');
  const radios = () => form().querySelectorAll('input');
  assert.deepEqual(radios().map(radio => radio.value), ['3 次', '5 次']);
  radios()[1].checked = true;
  await form().fire('keydown', {ctrlKey: true, key: 'Enter'});
  await page.flush();
  assert.deepEqual(answers, []);
  assert.equal(page.calls.filter(call => call.method === 'PUT').length, 0);
  await page.fireTick();
  await page.flush();
  const checked = radios().filter(radio => radio.checked);
  assert.equal(checked.length, 1);
  assert.equal(checked[0].value, '5 次');
  release();
  await page.settle();
  assert.deepEqual(answers, [{operationKey: 'key-1', expectedPrincipal: user.principal, answer: {option: '5 次'}}]);
});

test('回执不明时同一内容沿用原操作键，被拒的答复移除表单', async () => {
  const outcomes = [new Error('连接中断'), { status: 409, body: { error: '请求已答复，冲突答复不能再次终结请求', code: 'request-not-open' } }];
  const page = await openPage([
    service(() => ({ channel: 'parallel' })), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { ...askedView('open', 'parallel'),
      requests: [{ requestId: 'r1', kind: 'clarification', question: '重试超时设为多少秒？', options: undefined, target: null,
        sequence: 1, at: AT, actor: agent, state: 'open', answer: null, resolution: null, closure: null, result: null, stage: 'open' }] } })],
    [/\/answer$/, () => outcomes.shift()],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  const submit = async () => { await timeline.querySelector('form').fire('submit'); await page.settle(); };

  timeline.querySelector('textarea').value = '30 秒';
  await submit();
  assert.match(page.node('feedback').textContent, /提交结果不明，再次提交同一内容不会重复记录。/);
  assert.equal(timeline.querySelector('textarea').value, '30 秒');
  await submit();
  assert.deepEqual(page.calls.filter(call => call.method === 'PUT').map(call => call.body),
    [
      { operationKey: 'key-1', expectedPrincipal: user.principal, answer: { text: '30 秒' } },
      { operationKey: 'key-1', expectedPrincipal: user.principal, answer: { text: '30 秒' } },
    ]);
  assert.equal(timeline.querySelector('form'), null);
  assert.match(page.node('feedback').textContent, /请求已答复，冲突答复不能再次终结请求。可刷新后查看最新进展。/);
});

test('草稿条目的修改提议保留版本和条目，修订及交付可回到原证据', async () => {
  let channel = 'parallel';
  let releasedAt;
  let proposal;
  const items = [{ id: 'D1', status: 'confirmed', text: '重试三次' }, { id: 'D2', status: 'open', text: '是否提供示例？' }];
  const draft = { version: 1, title: '重试说明', goal: '明确重试行为', boundaries: [], examples: [], items };
  const saved = { sequence: 1, type: 'draft.submitted', threadId: THREAD, at: AT, actor: agent, draft };
  const merge = 'https://github.com/acme/demo/pull/8';
  const revised = () => [saved, { sequence: 2, type: 'message.recorded', at: AT, actor: user,
    message: { ...proposal, references: [] } },
  { ...saved, sequence: 3, draft: { ...draft, version: 2, replyTo: 2,
    items: [{ ...items[0], text: '默认三次、可配置' }, items[1]] } },
  { sequence: 4, type: 'message.recorded', at: AT, actor: agent,
    message: { text: '交付完成', references: [], replyTo: null, delivery: { receipts: [{ kind: 'merge', url: merge }] } } }];
  const page = await openPage([
    service(() => ({ channel })), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { thread: thread({ lastSequence: proposal ? 4 : 1, releasedAt }),
      channel, requests: [], references: {}, investigations: [], events: proposal ? revised() : [saved] } })],
    [/\/messages$/, body => { proposal = body; return { body: messageReceipt(THREAD, body, 2) }; }],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /草稿 v1 · 重试说明.*已定事项.*D1.*未决问题.*D2/s);
  await timeline.querySelector('button').fire('click');
  assert.match(page.node('draft-proposal-label').textContent, /v1 · 条目 D1/);
  assert.equal(page.node('message-text'), page.context.document.activeElement);
  page.node('message-text').value = '请说明可配置';
  await page.node('composer').fire('submit');
  assert.deepEqual(proposal, { operationKey: 'key-1', expectedPrincipal: user.principal, text: '请说明可配置', replyTo: 1, draftItem: 'D1' });
  assert.equal(page.node('draft-proposal').hidden, true);
  assert.match(timeline.textContent, /草稿 v1.*提议修改条目 D1.*草稿 v2.*默认三次、可配置.*交付结果/s);
  assert.deepEqual(timeline.querySelectorAll('a').map(node => node.href), ['#event-1', '#event-2', merge]);
  assert.equal(timeline.querySelectorAll('button').length, 2);
  const oldButton = timeline.querySelector('button');
  releasedAt = AT;
  await page.context.refresh();
  assert.match(timeline.textContent, /草稿 v2.*默认三次、可配置/s);
  assert.equal(timeline.querySelectorAll('button').length, 0);
  await oldButton.fire('click');
  assert.equal(page.node('draft-proposal').hidden, true);
  assert.equal(page.node('send').disabled, true);
  releasedAt = undefined;
  channel = 'main-agent';
  await page.context.refresh();
  assert.equal(timeline.querySelectorAll('button').length, 2);
  assert.equal(page.node('send').disabled, false);
});

const DECISION = 'recover-release-01';
const REVISION = 'a'.repeat(64);
const preview = { sequence: 1, type: 'investigation.previewed', threadId: THREAD, at: AT, actor: agent, investigation: {
  decisionId: DECISION, revision: REVISION, topic: 'recover', objective: '查明现有草稿查询入口', permissions: ['只读固定提交'],
  questions: ['旧格式查询的实现位置在哪里？'], target: { identity: 'wt2:tree', path: '/trees/investigator', head: 'b'.repeat(40) },
  codeBase: 'c'.repeat(40), draft: { path: '.scratch/recover/spec.md', commit: 'd'.repeat(40), blob: 'e'.repeat(40) } } };
const target = { kind: 'investigation-decision', id: DECISION, revision: REVISION };
const followUp = { sequence: 2, type: 'input.requested', threadId: THREAD, at: AT, actor: agent,
  request: { requestId: 'r2', kind: 'choice', question: '旧格式是否保留？', options: ['保留', '不保留'], target } };
const approval = sequence => ({ sequence, type: 'investigation.approved', threadId: THREAD, at: AT, actor: user, investigationApproval: {
  decisionId: DECISION, revision: REVISION, topic: 'recover', previewSequence: 1, source: { type: 'operator-workbench' }, decidedAt: AT } });
const pendingDispatch = { status: 'pending-reconciliation', operationKey: 'investigation-uuid', reason: '模拟原生回读不可用' };
const deliveredDispatch = { status: 'delivered', operationKey: 'investigation-uuid', delivery: { runId: 'run_1', taskId: 'task_1', dispatchId: 'ctx_1' } };
const dispatch = (sequence, receipt) => ({ sequence, type: 'investigation.dispatched', threadId: THREAD, at: AT, actor: { role: 'control' },
  investigationDispatch: { decisionId: DECISION, revision: REVISION, topic: 'recover', previewSequence: 1, ...receipt } });

function investigationView({ channel, status = 'pending', dispatches = [], waitingReason }) {
  const approved = status === 'approved';
  const receipts = dispatches.map((receipt, index) => dispatch(4 + index, receipt));
  const events = [preview, followUp, ...(approved ? [approval(3)] : []), ...receipts];
  return { thread: thread({ lastSequence: events.length, openRequests: 1 }), channel, references: {
      ['investigation-decision:' + DECISION]: { ...target, status: 'current', summary: { topic: 'recover', objective: '查明现有草稿查询入口', status, decidedAt: null } } },
    requests: [{ requestId: 'r2', kind: 'choice', question: '旧格式是否保留？', options: ['保留', '不保留'], target, sequence: 2, at: AT,
      actor: agent, state: 'open', answer: null, resolution: null, closure: null, result: null, stage: 'open' }], events,
    investigations: [{ decisionId: DECISION, revision: REVISION, sequence: 1, status, approval: approved ? [3] : [],
      dispatches: receipts.map(event => event.sequence), waitingReason }] };
}
const details = '/xieshu/investigations/';

test('旧审批卡和批准通知按首次批准来源展示，保留补录人，缺来源时沿用原事件', async () => {
  for (const [source, label] of [
    [{type: 'operator-main-agent'}, '用户 · 主会话'],
    [{type: 'operator-source', principal: 'reviewer-7'}, 'reviewer-7'],
    [undefined, '用户 · 工作台'],
  ]) {
    const view = investigationView({channel: 'parallel', status: 'approved'});
    const event = view.events[2];
    event.investigationApproval.source = source;
    const original = structuredClone(event);
    const page = await openPage([
      service(() => ({channel: 'parallel'})), listing(view.thread),
      [new RegExp('^api/threads/' + THREAD + '$'), () => ({body: view})],
    ], {search: '?thread=' + THREAD});
    const timeline = page.node('timeline');
    assert.ok(timeline.querySelector('.investigation-card').textContent.includes(label + ' · 批准于'));
    const approval = timeline.querySelector('.investigation-approval');
    assert.equal(approval.querySelector('.who').textContent, '用户 · 工作台');
    if (source) assert.match(approval.textContent, /记录人 用户 · 工作台/);
    assert.equal(approval.querySelector('.text').textContent, (source ? label : '') + '批准了调查 ' + DECISION);
    assert.deepEqual(event, original);
  }
});

test('合并或释放后，刷新关闭尚在显示的待答表单和审批卡操作', async () => {
  for (const closed of [{mergedDelivery: {mergeSha: 'a'.repeat(40)}}, {releasedAt: AT}]) {
    const view = investigationView({channel: 'parallel'});
    const page = await openPage([
      service(() => ({channel: 'parallel'})), listing(view.thread),
      [new RegExp(`^api/threads/${THREAD}$`), () => ({body: view})],
    ], {search: `?thread=${THREAD}`});
    const timeline = page.node('timeline');
    assert.ok(timeline.querySelector('form.answer'));
    assert.match(timeline.textContent, /批准调查/);
    Object.assign(view.thread, closed);
    await page.tick();
    assert.equal(page.node('send').disabled, true);
    assert.equal(timeline.querySelector('form.answer'), null);
    assert.doesNotMatch(timeline.textContent, /批准调查/);
    assert.match(timeline.textContent, /旧格式是否保留/);
  }
});

test('已释放事项的调查卡保留详情并隐藏批准和派发核对操作', async () => {
  let status = 'pending';
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(thread({releasedAt: AT})),
    [new RegExp(`^api/threads/${THREAD}$`), () => {
      const view = investigationView({channel: 'parallel', status, dispatches: status === 'approved' ? [pendingDispatch] : []});
      view.thread = {...view.thread, releasedAt: AT, openRequests: 0};
      view.events = view.events.filter(event => event.type !== 'input.requested');
      view.requests = [];
      return {body: view};
    }],
  ], {search: `?thread=${THREAD}`, pages: [details]});
  const timeline = page.node('timeline');
  const buttons = () => timeline.querySelectorAll('button').map(node => node.textContent);
  assert.match(timeline.textContent, /调查详情/);
  assert.match(timeline.textContent, /待批准/);
  assert.ok(!buttons().includes('批准调查'));
  status = 'approved';
  await page.tick();
  assert.match(timeline.textContent, /派发待核对/);
  assert.ok(!buttons().includes('核对派发状态'));
});

test('宿主权限调查卡显示执行方式和权限说明，批准沿原预览版本提交', async () => {
  const body = investigationView({ channel: 'parallel' });
  body.events[0] = { ...preview, investigation: {
    ...preview.investigation, executionMode: 'host-permissions', executionNotice: '可能触及共享状态、凭据及外部服务。',
  } };
  const sends = [];
  const page = await openPage([
    service(() => ({ channel: 'parallel' })), listing(thread({ openRequests: 1 })),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body })],
    [new RegExp(`^api/threads/${THREAD}/investigation-approvals$`), input => {
      sends.push(input);
      return { body: { threadId: THREAD, decisionId: DECISION, revision: REVISION, dispatch: { status: 'awaiting-session' } } };
    }],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /执行方式宿主权限实跑/);
  assert.match(timeline.textContent, /可能触及共享状态、凭据及外部服务/);
  const button = timeline.querySelectorAll('button').find(node => node.textContent === '批准宿主权限实跑');
  assert.ok(button);
  await button.fire('click');
  await page.settle();
  assert.deepEqual(sends, [{ decisionId: DECISION, revision: REVISION, expectedPrincipal: user.principal }]);
});

test('工单定稿前同时开放留言、答复和调查审批，批准后只闭合对应的卡', async () => {
  const sends = [];
  const page = await openPage([
    service(() => ({ channel: 'parallel' })), listing(thread({ openRequests: 1 })),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { ...investigationView({ channel: 'parallel', status: sends.length ? 'approved' : 'pending' }), entry: 'parallel' } })],
    [new RegExp(`^api/threads/${THREAD}/investigation-approvals$`), body => {
      sends.push(body);
      return { body: { threadId: THREAD, decisionId: DECISION, revision: REVISION, source: { type: 'operator-workbench' }, decidedAt: AT, dispatch: { status: 'delivered' } } };
    }],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  const buttons = label => timeline.querySelectorAll('button').filter(node => node.textContent === label);
  assert.equal(page.node('thread').hidden, false);
  assert.equal(page.node('channel-notice').hidden, true);
  assert.equal(page.node('send').disabled, false);
  assert.equal(timeline.querySelectorAll('form.answer').length, 1);
  assert.equal(buttons('批准调查').length, 1);
  await buttons('批准调查')[0].fire('click');
  await page.settle();
  assert.deepEqual(sends, [{ decisionId: DECISION, revision: REVISION, expectedPrincipal: user.principal }]);
  assert.match(timeline.querySelector('.investigation-card').textContent, /已批准.*用户 · 工作台 · 批准于/s);
  assert.equal(buttons('批准调查').length, 0);
  await page.tick();
  assert.equal(page.node('channel-notice').hidden, true);
  assert.equal(page.node('send').disabled, false);
  assert.equal(timeline.querySelectorAll('form.answer').length, 1);
  assert.doesNotMatch(timeline.textContent, /本事项尚未定稿/);
});

test('审批卡直接批准，派发待核对时沿同一决定重试，后续问题回到原审批卡', async () => {
  const sends = [];
  // 第一次点击后已有批准但派发待核对；再点一次沿同一决定核对为已派发。
  const stage = () => sends.length === 0 ? 'pending' : sends.length === 1 ? 'reconcile' : 'delivered';
  const page = await openPage([
    service(() => ({ channel: 'parallel' })), listing(thread({ openRequests: 1 })),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: investigationView({ channel: 'parallel', status: stage() === 'pending' ? 'pending' : 'approved',
      dispatches: [pendingDispatch, deliveredDispatch].slice(0, sends.length) }) })],
    [new RegExp(`^api/threads/${THREAD}/investigation-approvals$`), body => {
      sends.push(body);
      return { body: { threadId: THREAD, decisionId: DECISION, revision: REVISION, source: { type: 'operator-workbench' }, decidedAt: AT,
        dispatch: { status: stage() === 'reconcile' ? 'pending-reconciliation' : 'delivered' } } };
    }],
  ], { search: `?thread=${THREAD}`, hash: '#event-1', pages: [details] });
  const timeline = page.node('timeline');
  const card = () => timeline.querySelector('.investigation-card');
  const buttons = label => timeline.querySelectorAll('button').filter(node => node.textContent === label);

  // 打开带审批卡序号的链接直接定位原审批事件；卡片无需先回读就能批准。
  assert.equal(timeline.querySelector('#event-1').scrolled, true);
  assert.equal(timeline.querySelectorAll('.investigation-card').length, 1);
  // 卡片列出调查目标、范围、问题、目标工作树、代码基准、决定 ID、预览版本与固定草稿。
  assert.match(card().textContent, /任务主 Agent#1.*调查审批 · 查明现有草稿查询入口主题recover执行方式只读允许范围只读固定提交待查问题旧格式查询的实现位置在哪里？/s);
  assert.match(card().textContent, /目标工作树\/trees\/investigator\nwt2:tree代码基准c{40}决定 IDrecover-release-01预览版本a{64}固定草稿\.scratch\/recover\/spec\.md\nd{40}\ne{40}待批准/);
  assert.equal(buttons('批准调查').length, 1);
  assert.deepEqual(card().querySelectorAll('a').map(node => node.href), [
    '#event-2', details + '?repository=acme%2Fdemo&decision=' + DECISION]);
  // 后续问题引用调查决定，点它回到原审批卡。
  assert.equal(timeline.querySelector('#event-2').querySelector('.reference').href, '#event-1');
  assert.match(timeline.textContent, /调查决定 recover-release-01 · 待批准 · recover/s);

  await buttons('批准调查')[0].fire('click');
  await page.settle();
  // 批准沿决定 ID 和预览版本提交，不带操作键；双击或回执不明后的重试是同一份正文。
  assert.deepEqual(sends, [{ decisionId: DECISION, revision: REVISION, expectedPrincipal: user.principal }]);
  assert.match(page.node('feedback').textContent, /已批准，派发待核对。可点「核对派发状态」沿原决定重试/);
  assert.match(card().textContent, /已批准.*派发待核对：模拟原生回读不可用/s);
  assert.equal(buttons('批准调查').length, 0);
  assert.equal(buttons('核对派发状态').length, 1);
  assert.match(timeline.textContent, /用户 · 工作台#3.*批准了调查 recover-release-01.*审批卡 #1.*控制端#4.*派发待核对：模拟原生回读不可用.*操作键 investigation-uuid/s);
  // 锚点只定位一次：批准后时间线重建，不再把滚动位置抢回审批卡。
  assert.equal(timeline.querySelector('#event-1').scrolled, undefined);

  await buttons('核对派发状态')[0].fire('click');
  await page.settle();
  assert.deepEqual(sends[1], sends[0]);
  assert.match(page.node('feedback').textContent, /已批准，调查已沿原决定派发。/);
  assert.equal(buttons('核对派发状态').length, 0);
  assert.equal(timeline.querySelectorAll('a').map(node => node.href).includes(details + '?repository=acme%2Fdemo&decision=' + DECISION), true);
});

test('批准一次后，审批卡自动回读等待原因和原 Run 派发回执', async () => {
  const dispatches = [];
  let waitingReason;
  const routes = [
    service(() => ({ channel: 'parallel' })), listing(thread({ openRequests: 1 })),
    [new RegExp('^api/threads/' + THREAD + '$'), () => ({ body: investigationView({
      channel: 'parallel', status: dispatches.length ? 'approved' : 'pending', dispatches, waitingReason,
    }) })],
    [new RegExp('^api/threads/' + THREAD + '/investigation-approvals$'), () => {
      const waiting = { status: 'awaiting-session' };
      dispatches.push(waiting);
      return { body: { threadId: THREAD, decisionId: DECISION, revision: REVISION, dispatch: waiting } };
    }],
  ];
  const page = await openPage(routes, { search: '?thread=' + THREAD });
  const timeline = page.node('timeline');
  const card = () => timeline.querySelector('.investigation-card');
  await card().querySelector('button').fire('click');
  await page.settle();
  assert.match(page.node('feedback').textContent, /调查已批准.*自动更新/);
  assert.match(card().textContent, /已批准.*正在等待绑定的任务会话在原 Run 派发/s);
  assert.equal(card().querySelector('button'), null);
  assert.doesNotMatch(timeline.textContent, /派发待核对|操作键 undefined|：undefined/);

  waitingReason = '原主会话正在办理其他事项';
  await page.tick();
  assert.match(card().textContent, /原主会话正在办理其他事项/);
  const reopened = await openPage(routes, { search: '?thread=' + THREAD });
  assert.match(reopened.node('timeline').querySelector('.investigation-card').textContent, /已批准.*原主会话正在办理其他事项/s);
  assert.ok(reopened.calls.every(call => call.method === 'GET'));

  dispatches.push(deliveredDispatch);
  waitingReason = undefined;
  await page.tick();
  assert.match(card().textContent, /已派发 · Run run_1 · Task task_1/);
  assert.doesNotMatch(card().textContent, /正在等待|核对派发状态/);
  assert.match(timeline.textContent, /控制端#4.*等待绑定.*控制端#5.*已派发.*ctx_1/s);
  assert.deepEqual(page.calls.filter(call => call.method !== 'GET').map(call => call.body),
    [{ decisionId: DECISION, revision: REVISION, expectedPrincipal: user.principal }]);
});

test('调查详情只回读，清单沿同一决定更新原派发回执和调查记录', async () => {
  let receipt = { status: 'awaiting-session', waitingReason: '原会话正忙', operationKey: 'wake-investigation' };
  let findings = [];
  const row = () => ({ decisionId: DECISION, topic: 'recover', objective: preview.investigation.objective,
    status: 'approved', dispatch: receipt.status, findingsCount: findings.length, decidedAt: AT, threadId: THREAD });
  const page = await openPage([
    [/^api\/repositories$/, () => ({ body: { repositories: ['acme/demo'] } })],
    [/^api\/channel$/, () => ({ body: { channel: 'parallel' } })],
    [/^api\/investigations\/list$/, () => ({ body: [row()] })],
    [/^api\/investigations\/review$/, () => ({ body: { ...row(), revision: REVISION,
      binding: { ...preview.investigation, agent: 'claude', scope: preview.investigation }, approvalChannel: 'main-agent',
      waitingReason: receipt.waitingReason, operationKey: receipt.operationKey, delivery: receipt.delivery, findings, markdown: '', previewSequence: 1 } })],
  ], { search: '?decision=' + DECISION, investigationDetails: true, pages: ['/xieshu/communication/'] });
  const readback = page.node('review-receipts');
  assert.match(page.node('review-list').textContent, /已批准等待绑定会话/);
  assert.match(readback.textContent, /正在等待绑定的任务会话在原 Run 派发.*原会话正忙.*操作键 wake-investigation/s);
  assert.match(page.node('review-conversation').href, /#event-1$/);
  assert.equal(page.node('review-channel').hidden, false);
  const selected = page.node('review-conversation');
  selected.focus();
  receipt.waitingReason = '正在核对原会话';
  await page.tick();
  assert.match(readback.textContent, /正在核对原会话/);
  assert.doesNotMatch(readback.textContent, /原会话正忙/);
  receipt = deliveredDispatch;
  await page.tick();
  assert.match(page.node('review-list').textContent, /已批准已派发/);
  assert.match(readback.textContent, /已派发.*Run run_1 · Task task_1 · Dispatch ctx_1/s);
  assert.doesNotMatch(readback.textContent, /正在等待|原会话正忙/);
  assert.equal(page.context.document.activeElement, selected);
  findings = [{path: 'findings/retry.md', returnToA: false}];
  await page.tick();
  assert.match(page.node('review-list').textContent, /已批准已记录/);
  assert.match(readback.textContent, /已派发.*Run run_1 · Task task_1 · Dispatch ctx_1.*findings\/retry\.md/s);
  const calls = page.calls.length;
  await page.tick();
  assert.equal(page.calls.length, calls);
  assert.ok(page.calls.every(call => ['api/repositories', 'api/channel', 'api/investigations/list', 'api/investigations/review'].includes(call.url)));
});

test('仅有一份待核对调查时定时和重新可见都能回读，送达并记录结果后停止', async () => {
  let receipt = pendingDispatch;
  let findings = [];
  const row = () => ({decisionId: DECISION, topic: 'recover', objective: preview.investigation.objective,
    status: 'approved', dispatch: receipt.status, findingsCount: findings.length, decidedAt: AT, threadId: THREAD});
  const page = await openPage([
    [/^api\/repositories$/, () => ({body: {repositories: ['acme/demo']}})],
    [/^api\/channel$/, () => ({body: {channel: 'parallel'}})],
    [/^api\/investigations\/list$/, () => ({body: [row()]})],
    [/^api\/investigations\/review$/, () => ({body: {...row(), revision: REVISION,
      binding: {...preview.investigation, agent: 'claude', scope: preview.investigation}, approvalChannel: 'parallel',
      operationKey: receipt.operationKey, delivery: receipt.delivery, findings, markdown: '', previewSequence: 1}})],
  ], {search: '?decision=' + DECISION, investigationDetails: true});
  const {document} = page.context;
  const readback = page.node('review-receipts');
  assert.match(readback.textContent, /待核对.*investigation-uuid/s);
  const before = page.calls.length;
  await page.tick();
  assert.deepEqual(page.calls.slice(before).map(call => call.url), ['api/investigations/list']);
  document.visibilityState = 'hidden';
  receipt = deliveredDispatch;
  await page.tick();
  assert.equal(page.calls.length, before + 1);
  document.visibilityState = 'visible';
  await document.fire('visibilitychange');
  assert.match(readback.textContent, /已派发.*Run run_1 · Task task_1 · Dispatch ctx_1/s);
  assert.doesNotMatch(readback.textContent, /待核对/);
  findings = [{path: 'findings/reconciled.md'}];
  await page.tick();
  assert.match(readback.textContent, /findings\/reconciled.md/);
  assert.match(page.node('review-list').textContent, /已批准已记录/);
  const done = page.calls.length;
  await page.tick();
  await document.fire('visibilitychange');
  assert.equal(page.calls.length, done);
  assert.ok(page.calls.slice(before).every(call => /^api\/investigations\/(list|review)$/.test(call.url)));
});

test('待核对清单没有选中项时也持续回读，回执和结果齐备后停止', async () => {
  const row = {decisionId: DECISION, status: 'approved', dispatch: 'pending-reconciliation', findingsCount: 0};
  const page = await openPage([
    [/^api\/repositories$/, () => ({body: {repositories: ['acme/demo']}})],
    [/^api\/channel$/, () => ({body: {channel: 'parallel'}})],
    [/^api\/investigations\/list$/, () => ({body: [{...row}]})],
  ], {investigationDetails: true});
  const before = page.calls.length;
  row.dispatch = 'delivered';
  await page.tick();
  row.findingsCount = 1;
  await page.tick();
  await page.tick();
  assert.deepEqual(page.calls.slice(before).map(call => call.url), ['api/investigations/list', 'api/investigations/list']);
});

test('未绑定对话的调查只提示去主会话批准', async () => {
  const row = {decisionId: DECISION, topic: 'recover', objective: preview.investigation.objective,
    status: 'pending', threadId: null};
  for (const channel of ['parallel', 'main-agent']) {
    const page = await openPage([
      [/^api\/repositories$/, () => ({body: {repositories: ['acme/demo']}})],
      [/^api\/channel$/, () => ({body: {channel}})],
      [/^api\/investigations\/list$/, () => ({body: [row]})],
      [/^api\/investigations\/review$/, () => ({body: {...row, revision: REVISION, markdown: '', findings: [],
        binding: {...preview.investigation, agent: 'claude', scope: preview.investigation}, approvalChannel: 'main-agent'}})],
    ], {search: '?decision=' + DECISION, investigationDetails: true});
    assert.equal(page.node('review-channel').hidden, true);
    assert.match(page.node('review-receipts').textContent, /请在任务主 Agent 会话确认/);
  }
});

test('被拒绝的批准显示控制端给出的原因，失效的预览不能批准，旧配置不锁定有效审批卡', async () => {
  let options = { channel: 'parallel' };
  const replies = [{ status: 409, body: { error: '目标树绑定已改变，请恢复原树或重新回 A 放行', code: 'investigation-rejected' } }];
  const page = await openPage([
    service(() => ({ channel: options.channel })), listing(thread({ openRequests: 1 })),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: investigationView(options) })],
    [new RegExp(`^api/threads/${THREAD}/investigation-approvals$`), () => replies.shift()],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  const card = () => timeline.querySelector('.investigation-card');
  const buttons = label => timeline.querySelectorAll('button').filter(node => node.textContent === label);

  // 这个宿主只装配了任务对话，导航里没有「调查详情」，卡片不提供入口。
  assert.equal(timeline.querySelectorAll('a').some(node => node.textContent === '调查详情'), false);
  await buttons('批准调查')[0].fire('click');
  await page.settle();
  assert.match(page.node('feedback').textContent, /目标树绑定已改变，请恢复原树或重新回 A 放行。可刷新后查看最新进展。/);
  assert.equal(buttons('批准调查').length, 1);

  // 回执不明：保留原卡片，再次点击沿同一决定核对。
  replies.push(new Error('连接中断'));
  await buttons('批准调查')[0].fire('click');
  await page.settle();
  assert.match(page.node('feedback').textContent, /提交结果不明，再次点击沿同一决定核对，不会重复批准或派发。/);
  assert.equal(buttons('批准调查').length, 1);

  // 同一决定换了预览：旧审批卡显示失效，不能再批准，也没有派发可核对。
  options = { channel: 'parallel', status: 'stale' };
  await page.context.refresh();
  assert.match(card().textContent, /已失效.*不能再批准/s);
  assert.equal(buttons('批准调查').length, 0);
  assert.equal(buttons('核对派发状态').length, 0);
  assert.match(timeline.textContent, /调查决定 recover-release-01 · 已失效 · recover/s);

  options = { channel: 'main-agent' };
  await page.context.refresh();
  assert.equal(buttons('批准调查').length, 1);
  assert.doesNotMatch(card().textContent, /工作台管控/);
});

test('认领超时卡展示送达时间、待办和交接命令，手动重发沿原告警幂等', async () => {
  const summary = thread({lastSequence: 2, openRequests: 0});
  const events = [{eventId: 'alert-id', sequence: 2, type: 'claim-overdue', actor: {role: 'control'}, at: AT,
    alert: {wakeKey: 'wake-1', deliveredAt: AT, itemIds: ['user-message:1','user-message:2']}}];
  const posts = [];
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, events, requests: [], references: {},
      channel: 'parallel', investigations: []}})],
    [new RegExp(`^api/threads/${THREAD}/re-nudge$`), body => { posts.push(body); return { body: renudgeReceipt(body) }; }],
  ], {search: `?thread=${THREAD}`});
  const card = () => page.node('timeline').querySelector('.wake-overdue');
  assert.match(card().textContent, /认领超时.*送达时间.*user-message:1.*user-message:2.*communication read.*手动重发一次/);
  events[0].wakeStatus = 'claim-overdue';
  events[0].pendingItemIds = ['user-message:2'];
  await page.tick();
  assert.doesNotMatch(card().textContent, /user-message:1|已接手/);
  assert.match(card().textContent, /user-message:2.*手动重发一次/);
  const submit = card().querySelector('button');
  await submit.fire('click');
  await submit.fire('click');
  assert.deepEqual(posts, [{operationKey: 're-nudge-alert-id', wakeKey: 'wake-1', expectedPrincipal: user.principal}]);
  assert.match(page.node('feedback').textContent, /已登记/);
  summary.releasedAt = AT;
  await page.tick();
  assert.match(card().textContent, /认领超时.*送达时间.*user-message:2/);
  assert.equal(card().querySelector('button'), null);
  events[0].wakeStatus = 'superseded';
  await page.tick();
  assert.match(page.node('timeline').textContent, /已登记手动补发/);
  assert.equal(page.node('timeline').querySelector('button'), null);
});

test('只读实例显示能力，隐藏写操作，认领超时命令带上完整实例坐标', async () => {
  const explicit = 'instance.' + 'd'.repeat(64);
  const summary = thread({threadId: explicit, projectId: 'project:acme/demo', containerId: 'acceptance', instanceId: 'issue:7',
    businessType: 'acceptance', capabilities: ['read-only-workspace', 'communication-thread', 'acceptance-report'],
    mergedDelivery: {mergeSha: 'a'.repeat(40)}, lastSequence: 3});
  const body = {...investigationView({channel: 'parallel'}), thread: summary,
    capabilityLabels: {'read-only-workspace': '只读工作树', 'communication-thread': '任务对话', 'acceptance-report': '验收报告'}};
  body.events[0] = {...preview, threadId: explicit, investigation: {...preview.investigation, executionMode: 'host-permissions'}};
  body.events.push({eventId: 'alert-id', sequence: 3, type: 'claim-overdue', actor: {role: 'control'}, at: AT,
    alert: {wakeKey: 'wake-1', deliveredAt: AT, itemIds: ['user-message:1']}, wakeStatus: 'settled'});
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(summary),
    [new RegExp(`^api/threads/${explicit}$`), () => ({body})],
  ], {search: `?thread=${explicit}`});
  const timeline = page.node('timeline');
  assert.match(page.node('thread-meta').textContent, /只读验收 · 只读工作树、任务对话、验收报告/);
  assert.doesNotMatch(page.node('thread-meta').textContent, /合并/);
  assert.doesNotMatch(timeline.textContent, /批准宿主权限实跑|核对派发状态/);
  assert.equal(timeline.querySelector('code').textContent,
    "npm run project -- communication read acme/demo --issue 7 --project-id 'project:acme/demo' --container 'acceptance' --instance 'issue:7'");
});

test('观察者按 threadId 选择并只保存点击的同工单实例', async () => {
  const explicit = 'instance.' + 'e'.repeat(64);
  const other = {threadId: explicit, repository: 'acme/demo', issue: 7, containerId: 'acceptance', instanceId: 'issue:7'};
  const options = Object.fromEntries([THREAD, explicit].map(id => [id, {enabled: false, agent: null}]));
  const calls = [];
  const runnable = {id: 'claude', name: 'Claude', runnable: true};
  const page = await openPage([
    [/^api\/service$/, () => ({body: {repositories: ['acme/demo']}})],
    [/^api\/threads\?/, () => ({body: {threads: [thread({businessType: 'single-pr'}), other]}})],
    ...[THREAD, explicit].flatMap(id => [
      [new RegExp(`^api/threads/${id}/observer$`), () => ({body: {
        config: options[id], agents: [runnable], selectionStatus: 'available', checks: [],
      }})],
      [new RegExp(`^api/threads/${id}/observer/config$`), body => {
        calls.push([id, body]);
        options[id] = {enabled: body.enabled, agent: runnable};
        return {body: options[id]};
      }],
    ]),
  ], {observer: true, search: `?repo=acme%2Fdemo&issue=7&thread=${explicit}`});
  assert.equal(page.node('issue').value, explicit);
  assert.deepEqual(page.node('issue').children.map(item => item.value), [THREAD, explicit]);
  assert.notEqual(page.node('issue').children[0].textContent, page.node('issue').children[1].textContent);
  page.node('agent').value = runnable.id;
  await page.node('config').fire('submit');
  await page.settle();
  assert.deepEqual(calls, [[explicit, {enabled: true, agentId: runnable.id}]]);
  assert.equal(options[THREAD].enabled, false);
  page.node('issue').value = THREAD;
  await page.node('issue').fire('change');
  await page.settle();
  assert.equal(new URLSearchParams(page.context.location.search).get('thread'), THREAD);
});

test('原生运行告警显示角色、原因与原派发，不能核收、审批或重派', async () => {
  const events = ['providerResponseFailed', 'turnFailed', 'escalation'].map((reason, index) => ({
    sequence: index + 1, type: 'worker.alerted', at: AT, actor: {role: 'control'}, timelineOnly: true,
    alert: {role: index ? 'worker' : 'reviewer', delegationId: 'del-' + index, reason,
      source: {messageId: 'msg-' + index, dispatchId: 'dispatch-' + index, ...(index === 0 && {at: AT})}},
  }));
  const summary = thread({lastSequence: 3});
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, channel: 'parallel',
      requests: [], references: {}, investigations: [], events}})],
  ], {search: `?thread=${THREAD}`});
  assert.match(page.node('event-1').textContent, /独立审查运行告警.*模型服务响应失败.*发生时间.*del-0.*dispatch-0.*msg-0/s);
  assert.match(page.node('event-2').textContent, /Worker 运行告警.*本轮执行失败/s);
  assert.match(page.node('event-3').textContent, /Orca 发出运行告警/);
  assert.doesNotMatch(page.node('timeline').textContent, /Invalid Date|待主 Agent 读取|审查结论已到达/);
  assert.equal(page.node('timeline').querySelectorAll('button').length, 0);
  assert.equal(page.node('timeline').querySelectorAll('form').length, 0);
});

test('独立审查结论兼容渲染新分项严重度计数与历史事件', async () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const events = [
    {
      sequence: 1,
      type: 'review.reported',
      at: AT,
      actor: {role: 'worker', session: 'reviewer-legacy'},
      review: {delegationId: 'del-legacy', sha: shaA, findings: 2},
    },
    {
      sequence: 2,
      type: 'review.reported',
      at: AT,
      actor: {role: 'worker', session: 'reviewer-v3'},
      review: {delegationId: 'del-v3', sha: shaB, findings: 3, blockingFindings: 1, advisoryFindings: 2},
    },
  ];
  const summary = thread({lastSequence: 2, openRequests: 0});
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({
      body: {thread: summary, channel: 'parallel', requests: [], references: {}, investigations: [], events},
    })],
  ], {search: `?thread=${THREAD}`});
  assert.equal(
    page.node('event-1').querySelector('p.text').textContent,
    `委托 del-legacy · 候选 ${shaA} · 2 项发现`,
  );
  assert.equal(
    page.node('event-2').querySelector('p.text').textContent,
    `委托 del-v3 · 候选 ${shaB} · 3 项发现（阻塞 1 / 建议 2）`,
  );
});

test('调查详情自动回读主会话批准来源和派发状态', async () => {
  let approved = false;
  const row = () => ({decisionId: DECISION, threadId: THREAD, topic: 'recover', objective: preview.investigation.objective,
    status: approved ? 'approved' : 'pending', dispatch: approved ? 'awaiting-session' : null});
  const page = await openPage([
    [/^api\/repositories$/, () => ({body: {repositories: ['acme/demo']}})],
    [/^api\/channel$/, () => ({body: {channel: 'parallel'}})],
    [/^api\/investigations\/list$/, () => ({body: [row()]})],
    [/^api\/investigations\/review$/, () => ({body: {...row(), revision: REVISION, markdown: '', findings: [],
      binding: {...preview.investigation, agent: 'claude', scope: preview.investigation}, approvalChannel: 'parallel',
      ...(approved && {source: {type: 'operator-main-agent'}, decidedAt: AT})}})],
  ], {search: '?decision=' + DECISION, investigationDetails: true, pages: ['/xieshu/communication/']});
  const receipts = page.node('review-receipts');
  assert.match(receipts.textContent, /尚未批准.*审批卡.*原主会话/s);
  approved = true;
  await page.tick();
  assert.match(receipts.textContent, /已批准于.*任务主 Agent 会话.*正在等待绑定/s);
  assert.doesNotMatch(receipts.textContent, /尚未批准/);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitForCondition(check, label, maxTicks = 200) {
  for (let i = 0; i < maxTicks; i++) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('等待条件超时: ' + label);
}

test('AC1 写入：A 落库丢回执（断连与 503），中途答复 B，A 仅一条事件与一次唤醒，缺主体保守阻止，确认后可同文新发', { timeout: 10_000 }, async () => {
  const repository = 'acme/demo';
  const session = 'aaaaaaaa-1111-4111-8111-111111111111';
  const actor = { role: 'user', entry: 'workbench', principal: 'workbench-principal-a' };

  for (const [failureKind, detailUnavailable, includeActor] of [
    ['disconnect', false, true],
    ['503', false, true],
    ['503', true, true],
    ['disconnect', true, true],
    ['503', false, false],
  ]) {
    const store = openProjectStore(':memory:');
    try {
      store.put({ profile: { repository }, state: 'active' });
      const service = communicationService(store, { storePath: ':memory:' });
      const { threadId } = service.bind({ repository, task: 'pending-interleave', session });
      const { request } = service.request(threadId, {
        operationKey: 'ask-id', kind: 'clarification', question: '确认吗？',
      }, { role: 'agent', session });
      const messageKeys = [];
      let messageAttempts = 0;
      let blockDetail = false;
      const page = await openPage([
        [/^api\/service$/, () => ({ body: {
          service: 'xieshu-communication', repositories: [repository], channel: 'parallel',
          ...(includeActor && { actor }),
        } })],
        [/^api\/threads\?/, () => ({ body: { threads: [service.view(threadId, actor).thread] } })],
        [new RegExp('^api/threads/' + threadId + '$'), () => (blockDetail
          ? { status: 503, body: { error: '详情读取超时', code: 'control-end-timeout' } }
          : { body: service.view(threadId, actor) })],
        [/\/messages$/, body => {
          const receipt = service.message(threadId, body, actor);
          messageKeys.push(body.operationKey);
          messageAttempts++;
          if (messageAttempts === 1) {
            if (detailUnavailable) blockDetail = true;
            return failureKind === 'disconnect'
              ? new Error('连接中断')
              : { status: 503, body: { error: '控制端响应超时，请核对原操作回执', code: 'control-end-timeout' } };
          }
          return { body: receipt };
        }],
        [/\/answer$/, body => ({ body: service.answer(threadId, request.requestId, body, actor) })],
      ], { search: '?thread=' + threadId });

      const submit = async form => {
        await form.fire('submit');
        await page.settle();
      };
      const draft = page.node('message-text');
      draft.value = 'A';
      await submit(page.node('composer'));
      if (includeActor && !detailUnavailable) {
        // 含受权主体且详情可读时，写后自动回读即可从投影确认 A，草稿清空且无需再次 POST。
        assert.equal(draft.value, '');
        assert.equal(messageKeys.length, 1);
      } else {
        assert.equal(draft.value, 'A');
        assert.match(page.node('feedback').textContent, /待核对|提交结果不明/);
      }

      // 中途办理 B 答复（detailUnavailable 模式下不阻塞 B 的表单提交）。
      const answerForm = page.node('timeline').querySelector('form');
      answerForm.querySelector('textarea').value = 'B';
      await submit(answerForm);
      assert.equal(service.view(threadId, actor).requests[0].answer.text, 'B');

      if (!includeActor) {
        // 缺主体时保守阻止重投并保持待核对，避免跨主体重复记账。
        assert.equal(draft.value, 'A');
        await submit(page.node('composer'));
        assert.deepEqual(messageKeys, ['key-1']);
        assert.equal(draft.value, 'A');
        assert.match(page.node('feedback').textContent, /主体已变化|无法核实/);
        assert.equal(store.communicationEvents(threadId).filter(e => e.type === 'message.recorded').length, 1);
        continue;
      }

      if (draft.value === 'A') {
        // 同主体且详情回读失败后，显式重试沿原键同载荷幂等命中。
        await submit(page.node('composer'));
        assert.deepEqual(messageKeys, ['key-1', 'key-1']);
      }
      blockDetail = false;
      await page.tick();

      const eventsAfterA = store.communicationEvents(threadId).filter(e => e.type === 'message.recorded');
      assert.deepEqual(eventsAfterA.map(e => [e.sequence, e.message.text]), [[2, 'A']]);
      const wakesAfterA = store.pendingWakeOutbox(threadId).filter(row => row.itemIds.some(id => id.startsWith('user-message:')));
      assert.equal(wakesAfterA.length, 1, `failure=${failureKind}, detailUnavailable=${detailUnavailable}`);

      // A 已确认后，用户再次主动输入相同文本 'A' 属于全新留言，生成新键并记录第二条事件。
      assert.equal(draft.value, '');
      draft.value = 'A';
      await submit(page.node('composer'));
      const eventsAfterSecondA = store.communicationEvents(threadId).filter(e => e.type === 'message.recorded');
      assert.equal(eventsAfterSecondA.length, 2);
      assert.notEqual(eventsAfterSecondA[0].operationKey, eventsAfterSecondA[1].operationKey);
    } finally {
      store.close();
    }
  }
});

test('AC1 写入：同主体核实防身份猜测与凭据轮换，未落库丢回执不自动重发，交错答复与催办保键', { timeout: 10_000 }, async () => {
  const repository = 'acme/demo';
  const session = 'bbbbbbbb-1111-4111-8111-111111111111';
  const actor1 = { role: 'user', entry: 'workbench', principal: 'principal-one' };
  const actor2 = { role: 'user', entry: 'workbench', principal: 'principal-two' };
  let currentActor = actor1;

  const store = openProjectStore(':memory:');
  try {
    store.put({ profile: { repository }, state: 'active' });
    const service = communicationService(store, { storePath: ':memory:' });
    const { threadId } = service.bind({ repository, task: 'principal-guard', session });
    const { request } = service.request(threadId, {
      operationKey: 'ask-1', kind: 'clarification', question: '请确认方案',
    }, { role: 'agent', session });
    store.putWakeOutbox({
      threadId, repository, operationKey: 'wake-overdue-1', status: 'claim-overdue', kind: 'message.recorded',
      sessionId: session, sequence: 1, itemIds: ['user-message:1'], overdueKey: 'wake-overdue-1',
    });
    service.recordWakeOverdue(threadId, {
      operationKey: 'wake-overdue-1', deliveredAt: AT, itemIds: ['user-message:1'],
    });

    let failFirstMessage = true;
    const messagePosts = [];
    const renudgePosts = [];
    const page = await openPage([
      [/^api\/service$/, () => ({ body: {
        service: 'xieshu-communication', repositories: [repository], channel: 'parallel', actor: currentActor,
      } })],
      [/^api\/threads\?/, () => ({ body: { threads: [service.view(threadId, currentActor).thread] } })],
      [new RegExp('^api/threads/' + threadId + '$'), () => ({ body: service.view(threadId, currentActor) })],
      [/\/messages$/, body => {
        messagePosts.push({ actor: currentActor, body });
        if (failFirstMessage) {
          failFirstMessage = false;
          // 模拟请求未到达服务端就断连（数据库无该事件）
          return { status: 503, body: { error: '控制端响应超时', code: 'control-end-timeout' } };
        }
        return { body: service.message(threadId, body, currentActor) };
      }],
      [/\/answer$/, body => ({ body: service.answer(threadId, request.requestId, body, currentActor) })],
      [/\/re-nudge$/, body => { renudgePosts.push(body); return { body: renudgeReceipt(body) }; }],
    ], { search: '?thread=' + threadId });

    const draft = page.node('message-text');
    draft.value = '待核对正文';
    await page.node('composer').fire('submit');
    await page.settle();
    assert.equal(messagePosts.length, 1);
    assert.equal(draft.value, '待核对正文');
    assert.match(page.node('feedback').textContent, /待核对/);

    // 另一主体写入了同文甚至同 operationKey 的事件，绝不能误判为 actor1 的操作已确认。
    service.message(threadId, { operationKey: messagePosts[0].body.operationKey, text: '待核对正文' }, actor2);
    await page.tick();
    assert.equal(draft.value, '待核对正文');
    assert.equal(messagePosts.length, 1, '绝不自动补发');

    // 中途点催办和答复，不覆盖未决留言原键。
    const nudgeBtn = page.node('timeline').querySelector('.wake-overdue').querySelector('button');
    assert.ok(nudgeBtn);
    await nudgeBtn.fire('click');
    await page.settle();
    assert.equal(renudgePosts.length, 1);
    assert.match(renudgePosts[0].operationKey, /^re-nudge-/);

    const form = page.node('timeline').querySelector('form.answer');
    form.querySelector('textarea').value = 'B';
    await form.fire('submit');
    await page.settle();

    // 授权主体切换为 actor2 后，尝试显式重试：必须拒绝沿原键重发，保持待核对状态。
    currentActor = actor2;
    await page.tick();
    await page.node('composer').fire('submit');
    await page.settle();
    assert.equal(messagePosts.length, 1, '主体变更时禁止重发');
    assert.match(page.node('feedback').textContent, /主体已变化|无法核实/);
    assert.equal(draft.value, '待核对正文');

    // 恢复原主体 actor1 后显式重试：允许沿原键原载荷完成提交。
    currentActor = actor1;
    await page.tick();
    await page.node('composer').fire('submit');
    await page.settle();
    assert.equal(messagePosts.length, 2);
    assert.equal(messagePosts[1].body.operationKey, messagePosts[0].body.operationKey);
    assert.equal(draft.value, '');
  } finally {
    store.close();
  }
});

test('AC1 写入：两张卡片并发乱序、切事项隔离迟到回执、明确拒绝清理与改稿防换键', { timeout: 10_000 }, async () => {
  const THREAD_B = 'issue-8-51b27da18999bff38e618463';
  const actor = { role: 'user', entry: 'workbench', principal: 'principal-concurrent' };
  const req1 = { requestId: 'r1', kind: 'clarification', question: '问题一', target: null, sequence: 1, at: AT,
    actor: agent, state: 'open', answer: null, resolution: null, closure: null, result: null, stage: 'open' };
  const req2 = { requestId: 'r2', kind: 'clarification', question: '问题二', target: null, sequence: 2, at: AT,
    actor: agent, state: 'open', answer: null, resolution: null, closure: null, result: null, stage: 'open' };
  const views = {
    [THREAD]: {
      thread: thread({ lastSequence: 2, openRequests: 2 }), channel: 'parallel', references: {}, investigations: [],
      requests: [req1, req2], events: [
        { sequence: 1, type: 'input.requested', at: AT, actor: agent, request: { requestId: 'r1', kind: 'clarification', question: '问题一', target: null } },
        { sequence: 2, type: 'input.requested', at: AT, actor: agent, request: { requestId: 'r2', kind: 'clarification', question: '问题二', target: null } },
      ],
    },
    [THREAD_B]: {
      thread: thread({ threadId: THREAD_B, issue: 8, lastSequence: 0 }), channel: 'parallel', references: {},
      investigations: [], requests: [], events: [],
    },
  };

  const gateR1 = deferred();
  const gateR2 = deferred();
  const enteredR1 = deferred();
  const enteredR2 = deferred();
  const gateMsgA = deferred();
  const enteredMsgA = deferred();
  const puts = [];
  const posts = [];
  const page = await openPage([
    [/^api\/service$/, () => ({ body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel', actor } })],
    [/^api\/threads\?/, () => ({ body: { threads: [views[THREAD].thread, views[THREAD_B].thread] } })],
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: views[THREAD] })],
    [new RegExp(`^api/threads/${THREAD_B}$`), () => ({ body: views[THREAD_B] })],
    [new RegExp(`^api/threads/${THREAD}/input-requests/r1/answer$`), async body => {
      puts.push({ id: 'r1', body });
      enteredR1.resolve();
      return gateR1.promise;
    }],
    [new RegExp(`^api/threads/${THREAD}/input-requests/r2/answer$`), async body => {
      puts.push({ id: 'r2', body });
      enteredR2.resolve();
      return gateR2.promise;
    }],
    [new RegExp(`^api/threads/${THREAD}/messages$`), async body => {
      posts.push({ thread: THREAD, body });
      if (posts.length === 1) {
        enteredMsgA.resolve();
        return gateMsgA.promise;
      }
      return { status: 400, body: { error: '明确拒绝：格式非法', code: 'invalid-text' } };
    }],
    [new RegExp(`^api/threads/${THREAD_B}/messages$`), body => {
      posts.push({ thread: THREAD_B, body });
      return { body: messageReceipt(THREAD_B, body, 1, { actor }) };
    }],
  ], { search: `?thread=${THREAD}` });

  // 并发提交卡片 r1（挂起）和 r2（先返回）
  const [form1, form2] = page.node('timeline').querySelectorAll('form.answer');
  form1.querySelector('textarea').value = '答复一';
  form2.querySelector('textarea').value = '答复二';
  const p1 = form1.fire('submit');
  const p2 = form2.fire('submit');
  await Promise.all([enteredR1.promise, enteredR2.promise]);
  assert.equal(puts.length, 2);
  assert.notEqual(puts[0].body.operationKey, puts[1].body.operationKey);

  // r2 先成功返回并完成时间线重建（屏幕只剩 r1 表单且 r1 仍在途禁用）
  req2.state = 'resolved';
  req2.stage = 'saved';
  views[THREAD].events.push({ sequence: 3, type: 'input.resolved', at: AT, actor,
    operationKey: puts[1].body.operationKey, resolution: { requestId: 'r2', requestSequence: 2, answer: { type: 'text', text: '答复二' } } });
  views[THREAD].thread.lastSequence = 3;
  gateR2.resolve({ body: answerReceipt(THREAD, 'r2', puts[1].body, 3, { actor, requestSequence: 2 }) });
  await p2;
  await waitForCondition(() => page.node('timeline').querySelectorAll('form.answer').length === 1, 'r2 完成后重建时间线');
  const inFlightR1 = page.node('timeline').querySelector('form[data-request="r1"]');
  assert.equal(inFlightR1.querySelector('textarea').disabled, true, 'r1 在途时重建后的表单保持禁用');

  // r1 迟到返回 503：屏幕上现存 r1 表单控件必须立即解禁可操作且保留原稿；修改稿件仍禁止换键重投
  gateR1.resolve({ status: 503, body: { error: '超时', code: 'control-end-timeout' } });
  await p1;
  await page.settle();
  const r1Form = page.node('timeline').querySelector('form[data-request="r1"]');
  assert.ok(r1Form);
  assert.equal(r1Form.querySelector('textarea').disabled, false, 'r1 失败后现存输入框可操作');
  assert.equal(r1Form.querySelector('button').disabled, false, 'r1 失败后现存按钮可操作');
  assert.equal(r1Form.querySelector('textarea').value, '答复一', 'r1 原稿保留');
  await page.tick();
  const afterTickR1 = page.node('timeline').querySelector('form[data-request="r1"]');
  assert.equal(afterTickR1.querySelector('textarea').disabled, false, '下一次 tick 后仍可操作');
  assert.equal(afterTickR1.querySelector('button').disabled, false, '下一次 tick 后按钮仍可操作');
  afterTickR1.querySelector('textarea').value = '改过的答复一';
  await afterTickR1.fire('submit');
  await page.settle();
  assert.equal(puts.filter(item => item.id === 'r1').length, 1, '未决答复改稿禁止换键重投');
  assert.match(page.node('feedback').textContent, /待核对/);

  // 在 THREAD 发起留言 A（挂起），切到 THREAD_B：新事项不阻塞、可独立发言，迟到回执不覆盖 THREAD_B 的草稿和提示
  page.node('message-text').value = '留在旧事项的草稿';
  const msgPromise = page.node('composer').fire('submit');
  await enteredMsgA.promise;
  const [, threadBButton] = page.node('thread-list').querySelectorAll('button');
  await threadBButton.fire('click');
  await waitForCondition(() => page.node('thread-title').textContent === 'acme/demo#8', '切换至 THREAD_B');
  assert.equal(page.node('send').disabled, false, '切事项后不被旧事项在途提交阻塞');
  page.node('message-text').value = '新事项留言';
  const msgBPromise = page.node('composer').fire('submit');
  await msgBPromise;
  assert.match(page.node('feedback').textContent, /消息已记录/);

  // 放行旧事项 THREAD 的迟到失败回执：不能覆盖 THREAD_B 的反馈
  gateMsgA.resolve({ status: 503, body: { error: '旧事项超时', code: 'control-end-timeout' } });
  await msgPromise;
  await page.settle();
  assert.equal(page.node('thread-title').textContent, 'acme/demo#8');
  assert.doesNotMatch(page.node('feedback').textContent, /旧事项超时/);

  // 切回 THREAD，发一条明确被 400 拒绝的留言，未决记录被清理，下一次提交生成新键
  const [threadAButton] = page.node('thread-list').querySelectorAll('button');
  await threadAButton.fire('click');
  await page.settle();
  page.node('message-text').value = '会被拒绝';
  await page.node('composer').fire('submit');
  await page.settle();
  assert.match(page.node('feedback').textContent, /明确拒绝/);
  page.node('message-text').value = '会被拒绝';
  await page.node('composer').fire('submit');
  await page.settle();
  const rejectedKeys = posts.filter(item => item.thread === THREAD && item.body.text === '会被拒绝').map(item => item.body.operationKey);
  assert.equal(rejectedKeys.length, 2);
  assert.notEqual(rejectedKeys[0], rejectedKeys[1], '4xx 明确拒绝后下次提交使用新键');
});

test('AC1 读取：连续五次慢请求推进读点，连点手动与恢复可见最多补一次，失败后恢复', { timeout: 10_000 }, async () => {
  let readSequence = 0;
  const detailGates = [];
  let failNextService = false;
  let serviceCalls = 0;

  const page = await openPage([
    [/^api\/service$/, () => {
      serviceCalls++;
      if (failNextService) {
        failNextService = false;
        return new Error('临时断连');
      }
      return { body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel' } };
    }],
    [/^api\/threads\?/, () => ({ body: { threads: [thread({ readSequence })] } })],
    [new RegExp(`^api/threads/${THREAD}$`), () => {
      if (detailGates.length) {
        const entry = detailGates.shift();
        entry.entered.resolve();
        return entry.gate.promise;
      }
      return { body: { thread: thread({ readSequence, lastSequence: 1 }), channel: 'parallel',
        requests: [], references: {}, investigations: [],
        events: [{ sequence: 1, type: 'message.recorded', at: AT, actor: user, message: { text: '你好', replyTo: null, references: [] } }] } };
    }],
  ], { search: `?thread=${THREAD}` });

  assert.match(page.node('thread-meta').textContent, /主 Agent 已读至事件 #0/);

  // 连续 5 次慢详情请求，每次期间再触发 3 秒定时刷新，定时被跳过不挤掉慢查询，最终读点推进到最新。
  for (let round = 1; round <= 5; round++) {
    readSequence = round;
    const entry = { gate: deferred(), entered: deferred() };
    detailGates.push(entry);
    const beforeCalls = serviceCalls;
    page.fireTick();
    await entry.entered.promise;
    // 在途期间额外触发定时刷新，全部跳过
    await page.fireTick();
    await page.fireTick();
    assert.equal(serviceCalls, beforeCalls + 1, `第 ${round} 次慢请求在途期间定时刷新应被跳过`);
    entry.gate.resolve({ body: { thread: thread({ readSequence: round, lastSequence: 1 }), channel: 'parallel',
      requests: [], references: {}, investigations: [],
      events: [{ sequence: 1, type: 'message.recorded', at: AT, actor: user, message: { text: '你好', replyTo: null, references: [] } }] } });
    await page.settle();
    assert.match(page.node('thread-meta').textContent, new RegExp(`主 Agent 已读至事件 #${round}\\b`));
  }

  // 在途期间连点 3 次手动刷新 + 2 次 visibilitychange：结束后最多合并补刷 1 次。
  const slow2 = { gate: deferred(), entered: deferred() };
  detailGates.push(slow2);
  const beforeMergeCalls = serviceCalls;
  const click1 = page.node('refresh').fire('click');
  await slow2.entered.promise;
  const click2 = page.node('refresh').fire('click');
  const click3 = page.node('refresh').fire('click');
  const vis1 = page.context.document.fire('visibilitychange');
  const vis2 = page.context.document.fire('visibilitychange');
  assert.equal(serviceCalls, beforeMergeCalls + 1, '合并请求在途时不并发抢发');
  readSequence = 6;
  slow2.gate.resolve({ body: { thread: thread({ readSequence: 5, lastSequence: 1 }), channel: 'parallel',
    requests: [], references: {}, investigations: [],
    events: [{ sequence: 1, type: 'message.recorded', at: AT, actor: user, message: { text: '你好', replyTo: null, references: [] } }] } });
  await Promise.all([click1, click2, click3, vis1, vis2]);
  await page.settle();
  assert.equal(serviceCalls, beforeMergeCalls + 2, '连点手动与恢复可见最多补刷 1 次');
  assert.match(page.node('thread-meta').textContent, /主 Agent 已读至事件 #6\b/);

  // 请求失败后能正常恢复
  failNextService = true;
  await page.node('refresh').fire('click');
  await page.settle();
  assert.match(page.node('feedback').textContent, /临时断连/);
  readSequence = 7;
  await page.tick();
  assert.match(page.node('thread-meta').textContent, /主 Agent 已读至事件 #7\b/);
});

test('AC1 读取：切仓切事项旧请求晚到不覆盖新视图、写前快照不覆盖写后结果、主会话先答自动闭合', { timeout: 10_000 }, async () => {
  const REPO_B = 'acme/second';
  const THREAD_B = 'issue-9-51b27da18999bff38e618463';
  const actor = { role: 'user', entry: 'workbench', principal: 'principal-read' };
  let stage = 'open';
  const messages = [];
  let slowDetail = null;
  let slowService = null;

  const currentViewA = () => ({
    thread: thread({ lastSequence: 1 + messages.length + (stage === 'open' ? 0 : 1), openRequests: stage === 'open' ? 1 : 0 }),
    channel: 'parallel', references: {}, investigations: [],
    requests: [{ requestId: 'r1', kind: 'clarification', question: '双入口测试？', target: null, sequence: 1, at: AT,
      actor: agent, state: stage === 'open' ? 'open' : 'resolved', answer: stage === 'open' ? null : { type: 'text', text: '主会话已答' },
      resolution: stage === 'open' ? null : { sequence: 2, at: AT, actor: { role: 'user', entry: 'main-agent' } },
      closure: null, result: null, stage }],
    events: [
      { sequence: 1, type: 'input.requested', at: AT, actor: agent, request: { requestId: 'r1', kind: 'clarification', question: '双入口测试？', target: null } },
      ...(stage === 'open' ? [] : [{ sequence: 2, type: 'input.resolved', at: AT, actor: { role: 'user', entry: 'main-agent' },
        resolution: { requestId: 'r1', requestSequence: 1, answer: { type: 'text', text: '主会话已答' } } }]),
      ...messages.map((text, index) => ({ sequence: 10 + index, type: 'message.recorded', at: AT, actor,
        message: { text, replyTo: null, references: [] } })),
    ],
  });

  const page = await openPage([
    [/^api\/service$/, () => {
      if (slowService) {
        const entry = slowService;
        slowService = null;
        entry.entered.resolve();
        return entry.gate.promise;
      }
      return { body: { service: 'xieshu-communication', repositories: ['acme/demo', REPO_B], channel: 'parallel', actor } };
    }],
    [/^api\/threads\?repository=acme%2Fdemo$/, () => ({ body: { threads: [currentViewA().thread] } })],
    [/^api\/threads\?repository=acme%2Fsecond$/, () => ({ body: { threads: [thread({ threadId: THREAD_B, repository: REPO_B, issue: 9 })] } })],
    [new RegExp(`^api/threads/${THREAD}$`), () => {
      if (slowDetail) {
        const entry = slowDetail;
        slowDetail = null;
        entry.entered.resolve();
        return entry.gate.promise;
      }
      return { body: currentViewA() };
    }],
    [new RegExp(`^api/threads/${THREAD_B}$`), () => ({ body: {
      thread: thread({ threadId: THREAD_B, repository: REPO_B, issue: 9 }), channel: 'parallel',
      requests: [], references: {}, investigations: [], events: [],
    } })],
    [new RegExp(`^api/threads/${THREAD}/messages$`), body => {
      messages.push(body.text);
      return { body: messageReceipt(THREAD, body, 10 + messages.length - 1, { actor }) };
    }],
  ], { search: `?thread=${THREAD}` });

  // 1) 防写前快照覆盖写后结果：先发出一个慢读（持有写前旧快照），再提交留言，最后放行写前旧快照。
  const preWriteSnapshot = structuredClone(currentViewA());
  const stalePoll = { gate: deferred(), entered: deferred() };
  slowDetail = stalePoll;
  page.fireTick();
  await stalePoll.entered.promise;

  page.node('message-text').value = '写后新消息';
  await page.node('composer').fire('submit');
  await waitForCondition(() => /写后新消息/.test(page.node('timeline').textContent), '写后新消息渲染');

  // 放行写前慢快照：绝不能把写后新消息覆盖掉！
  stalePoll.gate.resolve({ body: preWriteSnapshot });
  await page.settle();
  assert.match(page.node('timeline').textContent, /写后新消息/);

  // 2) 双入口闭合：主会话先答复 r1，页面刷新自动移除表单并显示主会话答复。
  assert.ok(page.node('timeline').querySelector('form[data-request="r1"]'));
  stage = 'saved';
  await page.tick();
  assert.equal(page.node('timeline').querySelector('form[data-request="r1"]'), null);
  assert.match(page.node('timeline').textContent, /主会话已答/);

  // 3) 切仓时旧请求在 api/service 阶段挂起，切到 REPO_B 后旧请求晚到，绝不能覆盖新仓库视图。
  const staleRepoService = { gate: deferred(), entered: deferred() };
  slowService = staleRepoService;
  page.fireTick();
  await staleRepoService.entered.promise;

  page.node('repository-select').value = REPO_B;
  await page.node('repository-select').fire('change');
  await waitForCondition(() => page.node('repository-select').value === REPO_B && /acme\/second#9/.test(page.node('thread-list').textContent), '切仓加载完成');

  staleRepoService.gate.resolve({ body: { service: 'xieshu-communication', repositories: ['acme/demo', REPO_B], channel: 'parallel', actor } });
  await page.settle();
  assert.equal(page.node('repository-select').value, REPO_B);
  assert.match(page.node('thread-list').textContent, /acme\/second#9/);
  assert.equal(page.node('thread').hidden, true);
});

test('AC1 审查回归：首笔前/写后凭据轮换原子拦截不销键，408 超时与二次 403 失权保键不双写', { timeout: 10_000 }, async () => {
  const repository = 'acme/demo';
  const session = 'cccccccc-1111-4111-8111-111111111111';
  const actorA = { role: 'user', entry: 'workbench', principal: 'principal-rot-a' };
  const actorB = { role: 'user', entry: 'workbench', principal: 'principal-rot-b' };

  for (const mode of ['pre-write-rotation', 'post-write-rotation', 'timeout-408', 'denied-second-403']) {
    const store = openProjectStore(':memory:');
    try {
      store.put({ profile: { repository }, state: 'active' });
      const service = communicationService(store, { storePath: ':memory:' });
      const { threadId } = service.bind({ repository, task: 'audit-' + mode, session });
      let currentActor = actorA;
      let afterFirstWrite = false;
      const posts = [];

      const page = await openPage([
        [/^api\/service$/, () => ({ body: {
          service: 'xieshu-communication', repositories: [repository], channel: 'parallel', actor: currentActor,
        } })],
        [/^api\/threads\?/, () => ({ body: { threads: [service.view(threadId, currentActor).thread] } })],
        [new RegExp('^api/threads/' + threadId + '$'), () => (afterFirstWrite
          ? { status: 503, body: { error: '详情读取暂不可用', code: 'control-end-timeout' } }
          : { body: service.view(threadId, currentActor) })],
        [/\/messages$/, body => {
          if (mode === 'pre-write-rotation' && !afterFirstWrite) currentActor = actorB;
          afterFirstWrite = true;
          posts.push({ principal: currentActor.principal, key: body.operationKey, expected: body.expectedPrincipal });
          if (mode === 'denied-second-403' && posts.length === 2) {
            return { status: 403, body: { error: '临时失去授权', code: 'scope-denied' } };
          }
          try {
            const receipt = service.message(threadId, body, currentActor);
            if (posts.length === 1 && mode === 'timeout-408') {
              return { status: 408, body: { error: '请求超时', code: 'request-timeout' } };
            }
            if (posts.length === 1 && ['post-write-rotation', 'denied-second-403'].includes(mode)) {
              return new Error('连接中断');
            }
            return { body: receipt };
          } catch (error) {
            return { status: error.status ?? 500, body: { error: error.message, code: error.code } };
          }
        }],
      ], { search: '?thread=' + threadId });

      const draft = page.node('message-text');
      const submit = async () => { await page.node('composer').fire('submit'); await page.settle(); };
      draft.value = '原子校验正文';
      await submit();

      if (mode === 'pre-write-rotation') {
        // 首次提交前凭据已轮换：服务端原子拒写 409 principal-mismatch，零写入、不销键、保留草稿。
        assert.equal(store.communicationEvents(threadId).length, 0);
        assert.equal(draft.value, '原子校验正文');
        assert.match(page.node('feedback').textContent, /主体已变化/);
        await submit();
        assert.equal(posts.length, 1, '冲突后保留未决状态，不以新主体重投');
        assert.equal(store.communicationEvents(threadId).length, 0);
      } else if (mode === 'post-write-rotation') {
        // 首笔在 actorA 落账丢响应，详情 503，随后轮换到 actorB：显式重试被服务端原子拦截，不双写、不销键。
        currentActor = actorB;
        await submit();
        assert.equal(posts.length, 2);
        assert.equal(posts[1].key, posts[0].key);
        assert.equal(posts[1].expected, actorA.principal);
        assert.equal(store.communicationEvents(threadId).filter(e => e.type === 'message.recorded').length, 1);
        assert.equal(draft.value, '原子校验正文');
        assert.match(page.node('feedback').textContent, /主体已变化/);
      } else if (mode === 'timeout-408') {
        // 408 请求超时视为不确定结果，不销键；重试沿原键幂等命中，仅 1 条事件。
        assert.equal(draft.value, '原子校验正文');
        await submit();
        assert.deepEqual(posts.map(p => p.key), ['key-1', 'key-1']);
        assert.equal(store.communicationEvents(threadId).filter(e => e.type === 'message.recorded').length, 1);
        assert.equal(draft.value, '');
      } else if (mode === 'denied-second-403') {
        // 首笔断连后次笔遇 403 临时失权不得销键；恢复后第三次仍沿原键幂等命中，仅 1 条事件。
        assert.equal(draft.value, '原子校验正文');
        await submit(); // 第 2 次 403
        assert.equal(draft.value, '原子校验正文');
        await submit(); // 第 3 次恢复 200 duplicate
        assert.deepEqual(posts.map(p => p.key), ['key-1', 'key-1', 'key-1']);
        assert.equal(store.communicationEvents(threadId).filter(e => e.type === 'message.recorded').length, 1);
        assert.equal(draft.value, '');
      }
    } finally {
      store.close();
    }
  }
});

test('AC1 审查回归：坏 JSON、残缺回执、冲突回执键与坏催办回执均保留原键与草稿，不误报成功', { timeout: 10_000 }, async () => {
  const actor = { role: 'user', entry: 'workbench', principal: 'principal-receipt-check' };
  const summary = thread({ lastSequence: 2, openRequests: 0 });
  const alertEvent = {
    eventId: 'alert-bad', sequence: 2, type: 'claim-overdue', actor: { role: 'control' }, at: AT,
    alert: { wakeKey: 'wake-bad', deliveredAt: AT, itemIds: ['user-message:1'] },
    wakeStatus: 'claim-overdue', pendingItemIds: ['user-message:1'],
  };

  for (const [label, reply, expectedFeedback] of [
    ['bad-response', { status: 200, body: { error: '控制端沟通接口返回了无法识别的内容', code: 'bad-response' } }, /待核对/],
    ['sequence-only', { status: 200, body: { sequence: 7 } }, /有效回执.*待核对/],
    ['mismatched-key', { status: 200, body: messageReceipt(THREAD, { operationKey: 'other-key', text: '测试正文' }, 3, { actor }) }, /不一致.*冲突/],
  ]) {
    const sentKeys = [];
    const page = await openPage([
      [/^api\/service$/, () => ({ body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel', actor } })],
      listing(summary),
      [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: {
        thread: summary, channel: 'parallel', requests: [], references: {}, investigations: [], events: [alertEvent],
      } })],
      [new RegExp(`^api/threads/${THREAD}/messages$`), body => {
        sentKeys.push(body.operationKey);
        return reply;
      }],
      [new RegExp(`^api/threads/${THREAD}/re-nudge$`), () => ({ status: 200, body: { status: 'invalid-status-value' } })],
    ], { search: `?thread=${THREAD}` });

    const draft = page.node('message-text');
    draft.value = '测试正文';
    await page.node('composer').fire('submit');
    await page.settle();
    assert.equal(draft.value, '测试正文', `${label} 不得清空草稿`);
    assert.doesNotMatch(page.node('feedback').textContent, /消息已记录/, `${label} 不得误报成功`);
    assert.match(page.node('feedback').textContent, expectedFeedback, label);

    if (label === 'mismatched-key') {
      // 冲突状态禁止重试
      await page.node('composer').fire('submit');
      await page.settle();
      assert.equal(sentKeys.length, 1);
    } else {
      // 不确定坏回执保留原键
      await page.node('composer').fire('submit');
      await page.settle();
      assert.deepEqual(sentKeys, ['key-1', 'key-1'], `${label} 保留原键`);
    }

    // 坏催办回执同样不得报成功，且按钮恢复可点
    const nudgeBtn = page.node('timeline').querySelector('.wake-overdue').querySelector('button');
    await nudgeBtn.fire('click');
    await page.settle();
    assert.doesNotMatch(page.node('feedback').textContent, /手动唤醒已登记/);
    assert.equal(page.node('timeline').querySelector('.wake-overdue').querySelector('button').disabled, false);
  }
});

test('AC1 审查回归：409 拒绝后遇详情读取失败仍用标准 remove 移除过期表单，且在途催办重绘后可恢复点击', { timeout: 10_000 }, async () => {
  const actor = { role: 'user', entry: 'workbench', principal: 'principal-dom' };
  let failDetail = false;
  let lastSequence = 2;
  const nudgeGate = deferred();
  const nudgeEntered = deferred();
  const alertEvent = {
    eventId: 'alert-lock', sequence: 2, type: 'claim-overdue', actor: { role: 'control' }, at: AT,
    alert: { wakeKey: 'wake-lock', deliveredAt: AT, itemIds: ['user-message:1'] },
    wakeStatus: 'claim-overdue', pendingItemIds: ['user-message:1'],
  };
  const page = await openPage([
    [/^api\/service$/, () => ({ body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel', actor } })],
    listing(thread({ lastSequence })),
    [new RegExp(`^api/threads/${THREAD}$`), () => (failDetail
      ? { status: 503, body: { error: '详情读取失败' } }
      : { body: {
        thread: thread({ lastSequence, openRequests: 1 }), channel: 'parallel', references: {}, investigations: [],
        requests: [{ requestId: 'r1', kind: 'clarification', question: '确认？', target: null, sequence: 1, at: AT,
          actor: agent, state: 'open', answer: null, resolution: null, closure: null, result: null, stage: 'open' }],
        events: [
          { sequence: 1, type: 'input.requested', at: AT, actor: agent, request: { requestId: 'r1', kind: 'clarification', question: '确认？', target: null } },
          alertEvent,
        ],
      } })],
    [/\/re-nudge$/, async () => {
      nudgeEntered.resolve();
      return nudgeGate.promise;
    }],
    [/\/answer$/, () => {
      failDetail = true;
      return { status: 409, body: { error: '请求已关闭', code: 'request-not-open' } };
    }],
  ], { search: `?thread=${THREAD}` });

  // 在途催办期间发生时间线重建（lastSequence 推进），催办失败后屏幕现存按钮必须恢复可点击
  const beforeBtn = page.node('timeline').querySelector('.wake-overdue').querySelector('button');
  const nudgePromise = beforeBtn.fire('click');
  try {
    await nudgeEntered.promise;
    lastSequence = 3;
    page.fireTick();
    await waitForCondition(() => {
      const current = page.node('timeline').querySelector('.wake-overdue')?.querySelector('button');
      return Boolean(current && current !== beforeBtn);
    }, '等待时间线重建替换催办按钮');
    assert.equal(page.node('timeline').querySelector('.wake-overdue').querySelector('button').disabled, true);
  } finally {
    nudgeGate.resolve({ status: 503, body: { error: '催办超时' } });
  }
  await nudgePromise;
  await page.settle();
  assert.equal(page.node('timeline').querySelector('.wake-overdue').querySelector('button').disabled, false, '催办失败后现存按钮恢复可点');

  // 409 拒绝后详情回读 503：标准 form.remove() 仍把过期表单从 DOM 移除
  const form = page.node('timeline').querySelector('form[data-request="r1"]');
  form.querySelector('textarea').value = '过期答复';
  await form.fire('submit');
  await page.settle();
  assert.equal(page.node('timeline').querySelector('form[data-request="r1"]'), null);
});

test('AC1 审查回归：旧事项迟到写回调不作废新事项在途回读，原主体经刷新恢复后允许按原键重试', { timeout: 10_000 }, async () => {
  const THREAD_B = 'issue-8-51b27da18999bff38e618463';
  const actorA = { role: 'user', entry: 'workbench', principal: 'principal-stale-a' };
  const actorB = { role: 'user', entry: 'workbench', principal: 'principal-stale-b' };

  // 1) A 发留言未回，切到 B，B 首次详情在途；A 成功或 503 迟到回执都不得发起 B 的额外 after-write 回读。
  for (const variant of ['late-failure', 'late-success']) {
    let lookups = 0;
    const bRead = deferred();
    const bStarted = deferred();
    const writeGate = deferred();
    const aSent = deferred();
    let posted;
    const tA = thread({ threadId: THREAD, issue: 7 });
    const tB = thread({ threadId: THREAD_B, issue: 8 });
    const detailOf = item => ({ body: { thread: item, events: [], requests: [], investigations: [], references: {}, channel: 'parallel' } });
    const page = await openPage([
      [/^api\/service$/, () => ({ body: { repositories: ['acme/demo'], channel: 'parallel', actor: actorA } })],
      [/^api\/threads\?/, () => ({ body: { threads: [tA, tB] } })],
      [new RegExp(`^api/threads/${THREAD}$`), () => detailOf(tA)],
      [new RegExp(`^api/threads/${THREAD_B}$`), () => {
        if (++lookups === 1) {
          bStarted.resolve();
          return bRead.promise;
        }
        return { status: 503, body: { error: 'B 不应被二次打断' } };
      }],
      [new RegExp(`^api/threads/${THREAD}/messages$`), body => {
        posted = body;
        aSent.resolve();
        return writeGate.promise;
      }],
    ], { search: `?thread=${THREAD}` });

    page.node('message-text').value = 'A';
    const submitPromise = page.node('composer').fire('submit');
    try {
      await aSent.promise;
      await page.node('thread-list').querySelectorAll('button')[1].fire('click');
      await bStarted.promise;
      writeGate.resolve(variant === 'late-failure'
        ? { status: 503, body: { error: 'A ack lost' } }
        : { body: messageReceipt(THREAD, posted, 1, { actor: actorA }) });
      await submitPromise;
      bRead.resolve(detailOf(tB));
      await page.settle();
    } finally {
      writeGate.resolve({ status: 503, body: { error: 'cleanup' } });
      bRead.resolve(detailOf(tB));
    }
    assert.equal(lookups, 1, `${variant}: B 首次回读不得被 A 的迟到回调作废`);
    assert.equal(page.node('thread-title').textContent, 'acme/demo#8');
    assert.equal(page.node('send').disabled, false);
  }

  // 2) 首笔 POST 前身份轮换遭 409 principal-mismatch：未刷新/仍为异主体均拒绝；恢复原主体并成功刷新后，用户可沿原键完成重试。
  const store = openProjectStore(':memory:');
  try {
    store.put({ profile: { repository: 'acme/demo' }, state: 'active' });
    const svc = communicationService(store, { storePath: ':memory:' });
    const { threadId } = svc.bind({ repository: 'acme/demo', task: 'recover-actor', session: SESSION });
    let currentActor = actorA;
    let firstAttempt = true;
    const posts = [];
    const page = await openPage([
      [/^api\/service$/, () => ({ body: {
        service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel',
        ...(currentActor && { actor: currentActor }),
      } })],
      [/^api\/threads\?/, () => ({ body: { threads: [svc.view(threadId, currentActor ?? actorA).thread] } })],
      [new RegExp(`^api/threads/${threadId}$`), () => ({ body: svc.view(threadId, currentActor ?? actorA) })],
      [/\/messages$/, body => {
        if (firstAttempt) {
          firstAttempt = false;
          currentActor = actorB;
        }
        posts.push({ principal: currentActor?.principal, key: body.operationKey, expected: body.expectedPrincipal });
        try {
          return { body: svc.message(threadId, body, currentActor) };
        } catch (error) {
          return { status: error.status ?? 500, body: { error: error.message, code: error.code } };
        }
      }],
    ], { search: `?thread=${threadId}` });

    const draft = page.node('message-text');
    const submit = async () => { await page.node('composer').fire('submit'); await page.settle(); };
    draft.value = '恢复原主体后再发';
    await submit();
    assert.equal(posts.length, 1);
    assert.equal(store.communicationEvents(threadId).length, 0);
    assert.equal(draft.value, '恢复原主体后再发');

    // 未恢复原主体（仍为 actorB）时刷新后点击仍被拒
    await page.tick();
    await submit();
    assert.equal(posts.length, 1);

    // 缺身份刷新后点击仍被拒
    currentActor = null;
    await page.tick();
    await submit();
    assert.equal(posts.length, 1);

    // 恢复为 actorA 但尚未刷新前点击仍被拒
    currentActor = actorA;
    await submit();
    assert.equal(posts.length, 1);

    // 成功刷新重新核实到 actorA 后，用户显式点击沿原键原载荷完成提交
    await page.tick();
    await submit();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].key, posts[0].key);
    assert.equal(posts[1].expected, actorA.principal);
    assert.equal(store.communicationEvents(threadId).filter(e => e.type === 'message.recorded').length, 1);
    assert.equal(draft.value, '');
  } finally {
    store.close();
  }
});

test('AC1 审查回归：调查批准严核回执三元组与状态、待批准换主体禁重投、已获批后可核对派发，催办冲突禁重投', { timeout: 10_000 }, async () => {
  // 1) 调查批准残缺回执、错事项回执、未知派发状态均不报已批准派发；503 后换主体禁止重投，已获批则允许核对派发。
  for (const variant of ['partial', 'other-thread', 'unrecognized-status', 'changed-actor']) {
    let principal = 'operator-1';
    let approved = false;
    const calls = [];
    const page = await openPage([
      [/^api\/service$/, () => ({ body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel', actor: { ...user, principal } } })],
      listing(thread({ openRequests: 1 })),
      [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: investigationView({
        channel: 'parallel', status: approved ? 'approved' : 'pending',
        dispatches: approved ? [pendingDispatch] : [],
      }) })],
      [new RegExp(`^api/threads/${THREAD}/investigation-approvals$`), input => {
        calls.push([input.expectedPrincipal, input.decisionId]);
        if (variant === 'changed-actor') {
          if (approved) return { body: { threadId: THREAD, decisionId: DECISION, revision: REVISION, dispatch: { status: 'delivered' } } };
          return { status: 503, body: { error: '模拟超时' } };
        }
        const dispatch = { status: variant === 'unrecognized-status' ? 'unknown' : 'delivered' };
        const full = { threadId: variant === 'other-thread' ? 'unrelated-8' : THREAD, decisionId: DECISION, revision: REVISION, dispatch };
        return { body: variant === 'partial' ? { dispatch } : full };
      }],
    ], { search: `?thread=${THREAD}` });

    const clickLabel = async label => {
      const btn = page.node('timeline').querySelectorAll('button').find(b => b.textContent === label);
      assert.ok(btn, label);
      await btn.fire('click');
      await page.settle();
    };
    await clickLabel('批准调查');
    assert.doesNotMatch(page.node('feedback').textContent, /已批准，调查已沿原决定派发/, variant);
    if (variant === 'other-thread') {
      assert.match(page.node('feedback').textContent, /冲突/);
      await clickLabel('批准调查');
      assert.equal(calls.length, 1, '回执冲突禁止再次盲目重投');
    } else if (variant === 'changed-actor') {
      principal = 'operator-2';
      await page.tick();
      await clickLabel('批准调查');
      assert.equal(calls.length, 1, '待批准未核清前禁止以其他主体重投');
      assert.match(page.node('feedback').textContent, /主体已变化/);
      // 一旦卡片从投影核实已获批，允许沿原决定核对派发状态（保留双入口语义）。
      approved = true;
      await page.tick();
      await clickLabel('核对派发状态');
      assert.equal(calls.length, 2);
      assert.match(page.node('feedback').textContent, /已沿原决定派发/);
    } else {
      assert.match(page.node('feedback').textContent, /待核对/);
    }
  }

  // 2) 催办收到错键成功回执或 wake-conflict 错键拒绝后，禁止再次 POST；普通 503 超时后仍可沿原事件键手动重试。
  for (const variant of ['nudge-conflict', 'wake-conflict-key', 'nudge-timeout']) {
    const calls = [];
    const summary = thread({ lastSequence: 2, openRequests: 0 });
    const alertEvent = {
      eventId: 'alert-nudge', sequence: 2, type: 'claim-overdue', actor: { role: 'control' }, at: AT,
      alert: { wakeKey: 'wake-nudge', deliveredAt: AT, itemIds: ['user-message:1'] },
      wakeStatus: 'claim-overdue', pendingItemIds: ['user-message:1'],
    };
    const page = await openPage([
      [/^api\/service$/, () => ({ body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel', actor: user } })],
      listing(summary),
      [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: {
        thread: summary, channel: 'parallel', requests: [], references: {}, investigations: [], events: [alertEvent],
      } })],
      [new RegExp(`^api/threads/${THREAD}/re-nudge$`), body => {
        calls.push(body.operationKey);
        if (variant === 'nudge-conflict') return { body: { status: 'delivered', operationKey: 'wrong-key', itemIds: ['user-message:1'] } };
        if (variant === 'wake-conflict-key') return { status: 409, body: { code: 'wake-conflict', error: '操作键已用于其他唤醒' } };
        if (calls.length === 1) return { status: 503, body: { error: '催办超时' } };
        return { body: renudgeReceipt(body) };
      }],
    ], { search: `?thread=${THREAD}` });

    const clickNudge = async () => {
      const btn = page.node('timeline').querySelector('.wake-overdue').querySelector('button');
      await btn.fire('click');
      await page.settle();
    };
    await clickNudge();
    await clickNudge();
    if (variant === 'nudge-timeout') {
      assert.deepEqual(calls, ['re-nudge-alert-nudge', 're-nudge-alert-nudge']);
      assert.match(page.node('feedback').textContent, /手动唤醒已登记/);
    } else {
      assert.deepEqual(calls, ['re-nudge-alert-nudge'], `${variant} 冲突后禁止重投`);
      assert.match(page.node('feedback').textContent, /冲突/);
    }
  }
});

test('AC6: 任务对话客户端移除硬编码能力名称，改由服务端提供并按 availableActions 渲染操作区', async () => {
  const source = await readFile(new URL('../packages/communication/client/communication.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bconst\s+capabilityLabels\s*=/);
  assert.doesNotMatch(source, /只读工作树|工作树写入权|代码派工/);

  let decisionTarget;
  let availableActions = ['review-risk-acceptance'];
  let listedThreads = [];
  const summary = thread({
    businessType: 'single-pr',
    capabilities: ['communication-thread', 'pr-merge'],
    lastSequence: 0,
  });
  listedThreads = [summary];
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    [/^api\/threads\?/, () => ({ body: { threads: listedThreads } })],
    [new RegExp(`^api/threads/${THREAD}$`), () => ({
      body: {
        thread: summary,
        channel: 'parallel',
        requests: [],
        references: {},
        investigations: [],
        events: [],
        driveState: reviewRiskWait('a'.repeat(40)),
        availableActions, decisionTarget,
        capabilityLabels: {'communication-thread': '服务端对话能力', 'pr-merge': '服务端合并能力'},
      },
    })],
  ], {search: `?thread=${THREAD}`});

  assert.match(page.node('thread-meta').textContent, /服务端对话能力、服务端合并能力/);
  const slot = page.node('thread-actions');
  assert.equal(slot.hidden, false);
  assert.equal(slot.dataset.availableActions, 'review-risk-acceptance');
  assert.equal(slot.querySelectorAll('button').length, 1);
  assert.equal(slot.querySelectorAll('textarea').length, 1);
  assert.equal(page.node('thread-drive').querySelector('button'), null);

  availableActions = [];
  decisionTarget = 'orchestration';
  await page.tick();
  assert.equal(slot.querySelector('a').href, '/xieshu/orchestration/');
  assert.ok(slot.textContent.includes('a'.repeat(40)));
  assert.equal(slot.querySelector('button'), null);
  decisionTarget = undefined;
  availableActions = [];
  await page.tick();
  assert.equal(slot.hidden, true);
  assert.equal(slot.dataset.availableActions, '');
  assert.equal(slot.querySelectorAll('button').length, 0);

  // 事项从线程列表消失后，外层隐藏且 #thread-actions 同步清空隐藏，不得残留原 merge-approval。
  availableActions = ['merge-approval'];
  await page.tick();
  assert.equal(slot.hidden, false);
  assert.equal(slot.dataset.availableActions, 'merge-approval');
  listedThreads = [];
  await page.tick();
  assert.equal(page.node('thread').hidden, true);
  assert.equal(slot.hidden, true);
  assert.equal(slot.dataset.availableActions, '');
});

test('事项列表定时刷新后保持当前键盘焦点', async () => {
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    listing(thread({lastSequence: 0})),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: thread(), channel: 'parallel', requests: [], references: {}, investigations: [], events: []}})],
  ]);
  const [button] = page.node('thread-list').querySelectorAll('button');
  button.focus();
  assert.equal(page.context.document.activeElement, button);
  await page.tick();
  const [replacement] = page.node('thread-list').querySelectorAll('button');
  assert.notEqual(replacement, button);
  assert.equal(page.context.document.activeElement, replacement);
});

test('合并批准操作区核对 PR 与完整 SHA，回执不明时沿用同一 decisionId，换候选重新生成', async () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  let currentSha = shaA;
  let availableActions = ['merge-approval'];
  let driveState = approvalWait(21, currentSha);
  const posts = [];
  const replies = [
    new Error('网络中断'),
    body => ({body: {status: 'accepted', threadId: THREAD, pr: body.pr, sha: body.sha, decisionId: body.decisionId, source: 'operator-workbench'}}),
    body => ({body: {status: 'accepted', threadId: THREAD, pr: body.pr, sha: body.sha, decisionId: body.decisionId, source: 'operator-workbench'}}),
  ];
  const summary = thread({
    businessType: 'single-pr',
    capabilities: ['communication-thread', 'pr-merge'],
    lastSequence: 0,
  });
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({
      body: {
        thread: summary,
        channel: 'parallel',
        requests: [],
        references: {},
        investigations: [],
        events: [],
        driveState,
        availableActions,
        capabilityLabels: {'communication-thread': '任务对话', 'pr-merge': 'PR 合并'},
      },
    })],
    [new RegExp(`^api/threads/${THREAD}/merge-approvals$`), body => {
      posts.push(body);
      const next = replies.shift();
      return typeof next === 'function' ? next(body) : next;
    }],
  ], {search: `?thread=${THREAD}`});

  const slot = page.node('thread-actions');
  assert.equal(slot.hidden, false);
  assert.equal(slot.dataset.availableActions, 'merge-approval');
  assert.match(slot.textContent, /PR #21/);
  assert.match(slot.textContent, new RegExp(shaA));
  assert.equal(page.node('thread-drive').querySelector('button'), null);

  const button = () => slot.querySelector('button');
  assert.equal(button().textContent, '批准合并');
  assert.equal(button().disabled, false);

  // 首次提交网络中断（回执不明）：保留 decisionId 与 operationKey，提示重试。
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].pr, 21);
  assert.equal(posts[0].sha, shaA);
  assert.match(posts[0].decisionId, /^[a-z0-9][a-z0-9._:-]{0,127}$/i);
  assert.equal(button().textContent, '沿原决定重试批准');
  assert.match(slot.textContent, new RegExp(posts[0].decisionId));

  // 再次点击沿用同一 decisionId 与 operationKey，受理后显示回执状态。
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(button().textContent, '已受理合并批准');
  assert.equal(button().disabled, true);
  assert.match(slot.textContent, new RegExp('已受理合并批准.*' + posts[0].decisionId));
  assert.match(page.node('feedback').textContent, /已受理合并批准/);

  // 原 Run 进入合并前复核后 availableActions 变空，隐藏操作区。
  availableActions = [];
  driveState = {state: 'WAITING_EXTERNAL', phase: 'rechecking-for-merge', reason: '等待合并前 CI 复核', waiting: {kind: 'delivery'}};
  await page.tick();
  assert.equal(slot.hidden, true);
  assert.equal(slot.querySelectorAll('button').length, 0);

  // 返修后出现新候选 SHA，重新开放批准并生成新的 decisionId 与 operationKey。
  currentSha = shaB;
  availableActions = ['merge-approval'];
  driveState = approvalWait(21, shaB);
  await page.tick();
  assert.equal(slot.hidden, false);
  assert.equal(button().textContent, '批准合并');
  assert.equal(button().disabled, false);
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 3);
  assert.equal(posts[2].sha, shaB);
  assert.notEqual(posts[2].decisionId, posts[0].decisionId);
  assert.notEqual(posts[2].operationKey, posts[0].operationKey);
});

test('审查停损风险放行操作区渲染理由输入框与按钮，原样展示校验错误，回执不明时锁理由沿原 decisionId 重试，换候选重新生成', async () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  let currentSha = shaA;
  let availableActions = ['review-risk-acceptance'];
  let driveState = reviewRiskWait(currentSha);
  const posts = [];
  const replies = [
    () => ({status: 400, body: {code: 'invalid-review-risk-acceptance', error: '风险接受理由须为不超过 1000 字符的非空安全文本'}}),
    new Error('网络中断'),
    body => ({body: {status: 'accepted', threadId: THREAD, sha: body.sha, decisionId: body.decisionId, reason: body.reason, source: 'operator-workbench'}}),
    body => ({body: {status: 'accepted', threadId: THREAD, sha: body.sha, decisionId: body.decisionId, reason: body.reason, source: 'operator-workbench'}}),
  ];
  const summary = thread({
    businessType: 'single-pr',
    capabilities: ['communication-thread', 'pr-merge'],
    lastSequence: 0,
  });
  const page = await openPage([
    service(() => ({channel: 'parallel'})),
    listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({
      body: {
        thread: summary,
        channel: 'parallel',
        requests: [],
        references: {},
        investigations: [],
        events: [],
        driveState,
        availableActions,
        capabilityLabels: {'communication-thread': '任务对话', 'pr-merge': 'PR 合并'},
      },
    })],
    [new RegExp(`^api/threads/${THREAD}/review-risk-acceptances$`), body => {
      posts.push(body);
      const next = replies.shift();
      return typeof next === 'function' ? next(body) : next;
    }],
  ], {search: `?thread=${THREAD}`});

  const slot = page.node('thread-actions');
  assert.equal(slot.hidden, false);
  assert.equal(slot.dataset.availableActions, 'review-risk-acceptance');
  assert.match(slot.textContent, new RegExp(shaA));
  assert.equal(page.node('thread-drive').querySelector('button'), null);

  const button = () => slot.querySelector('button');
  const textarea = () => slot.querySelector('textarea');
  assert.equal(button().textContent, '按风险放行');
  assert.equal(button().disabled, false);
  assert.equal(textarea().disabled, false);

  // 空理由提交：原样展示服务端（validateReviewRiskAcceptance）返回的错误原因，输入框保持可编辑。
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sha, shaA);
  assert.equal(posts[0].reason, '');
  assert.match(slot.textContent, /风险接受理由须为不超过 1000 字符的非空安全文本/);
  assert.equal(page.node('feedback').textContent, '风险接受理由须为不超过 1000 字符的非空安全文本');
  assert.equal(textarea().disabled, false);

  // 填写合法理由并触发 3 秒轮询，理由草稿不丢失。
  textarea().value = '已逐项人工复核，确认按低风险放行';
  await textarea().fire('input');
  await page.tick();
  assert.equal(textarea().value, '已逐项人工复核，确认按低风险放行');

  // 首次合法提交网络中断（回执不明）：锁定理由并保留 decisionId 与 operationKey，提示重试。
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].sha, shaA);
  assert.equal(posts[1].reason, '已逐项人工复核，确认按低风险放行');
  assert.notEqual(posts[1].decisionId, posts[0].decisionId);
  assert.equal(button().textContent, '沿原决定重试放行');
  assert.equal(textarea().disabled, true);
  assert.match(slot.textContent, new RegExp(posts[1].decisionId));

  // 再次点击沿用同一 decisionId、operationKey 与原理由，受理后显示回执状态。
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[2], posts[1]);
  assert.equal(button().textContent, '已受理风险放行');
  assert.equal(button().disabled, true);
  assert.equal(textarea().disabled, true);
  assert.match(slot.textContent, new RegExp('已受理风险放行.*' + posts[1].decisionId));
  assert.match(page.node('feedback').textContent, /已受理审查停损风险放行/);

  // 原 Run 进入 publishing 后 availableActions 变空，隐藏操作区。
  availableActions = [];
  driveState = {state: 'WAITING_EXTERNAL', phase: 'publishing', reason: '等待原交付 Workflow 发布候选', waiting: {kind: 'delivery'}};
  await page.tick();
  assert.equal(slot.hidden, true);
  assert.equal(slot.querySelectorAll('button').length, 0);

  // 返修后出现新候选 SHA 再次熔断，重新开放放行并生成新的 decisionId 与 operationKey。
  currentSha = shaB;
  availableActions = ['review-risk-acceptance'];
  driveState = reviewRiskWait(shaB);
  await page.tick();
  assert.equal(slot.hidden, false);
  assert.equal(button().textContent, '按风险放行');
  assert.equal(button().disabled, false);
  assert.equal(textarea().value, '');
  textarea().value = '新候选人工复核放行';
  await textarea().fire('input');
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 4);
  assert.equal(posts[3].sha, shaB);
  assert.equal(posts[3].reason, '新候选人工复核放行');
  assert.notEqual(posts[3].decisionId, posts[1].decisionId);
  assert.notEqual(posts[3].operationKey, posts[1].operationKey);
});

test('AC9: 任务对话等待标签取自服务端视图，客户端无 deliveryWaitLabels，未知 kind 不显示标签', async () => {
  const source = await readFile(new URL('../packages/communication/client/communication.js', import.meta.url), 'utf8');
  assert.equal(source.includes('deliveryWaitLabels'), false);

  const sha = 'a'.repeat(40);
  const customLabels = {'merge-approval': '服务端合并标签', 'review-risk-decision': '服务端裁决标签'};
  const unknownWait = {state: 'WAITING_HUMAN', phase: 'custom-wait', reason: '等待未知人工步骤', waiting: {kind: 'unknown-wait-kind'}};
  let waitingLabels = customLabels;
  let detailDrive = approvalWait(21, sha);
  const page = await openPage([
    service(() => ({channel: 'parallel', waitingLabels})),
    [/^api\/threads\?/, () => ({body: {threads: [
      thread({threadId: `${THREAD}-0`, issue: 7, driveState: approvalWait(21, sha)}),
      thread({threadId: `${THREAD}-1`, issue: 8, driveState: reviewRiskWait(sha)}),
      thread({threadId: `${THREAD}-2`, issue: 9, driveState: unknownWait}),
    ]}})],
    [new RegExp(`^api/threads/${THREAD}-0$`), () => ({body: {thread: thread({threadId: `${THREAD}-0`, issue: 7}), channel: 'parallel',
      requests: [], references: {}, investigations: [], events: [], driveState: detailDrive}})],
  ], {search: `?thread=${THREAD}-0`});

  const badges = () => page.node('thread-list').querySelectorAll('button').map(button =>
    button.querySelectorAll('.pill').map(pill => pill.textContent));
  assert.deepEqual(badges(), [['服务端合并标签'], ['服务端裁决标签'], []]);
  assert.match(page.node('thread-drive').textContent, /服务端合并标签/);

  detailDrive = unknownWait;
  await page.tick();
  assert.doesNotMatch(page.node('thread-drive').textContent, /服务端合并标签|服务端裁决标签|待合并批准|待审查裁决/);
  assert.match(page.node('thread-drive').textContent, /待用户交接.*等待未知人工步骤/);

  waitingLabels = undefined;
  detailDrive = approvalWait(21, sha);
  await page.tick();
  assert.deepEqual(badges(), [[], [], []]);
  assert.doesNotMatch(page.node('thread-drive').textContent, /待合并批准|服务端合并标签/);
});

test('缺字段的历史事件只标记渲染失败，不拖垮整条时间线', async () => {
  const body = {thread: thread({lastSequence: 2}), channel: 'parallel', requests: [], references: {}, investigations: [], events: [
    {sequence: 1, type: 'message.recorded', at: AT, actor: user},
    {sequence: 2, type: 'message.recorded', at: AT, actor: user, message: {text: '好事件', replyTo: null, references: []}},
  ]};
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body})],
  ], {search: `?thread=${THREAD}`});
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /此事件渲染失败 · #1/s);
  assert.match(timeline.textContent, /好事件/s);
});

test('非 http(s) 的交付回执链接降级为纯文本', async () => {
  const body = {thread: thread({lastSequence: 1}), channel: 'parallel', requests: [], references: {}, investigations: [], events: [
    {sequence: 1, type: 'message.recorded', at: AT, actor: user,
      message: {text: '部署完成', replyTo: null, references: [], delivery: {receipts: [{kind: 'deploy', url: 'javascript:alert(1)'}]}}},
  ]};
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body})],
  ], {search: `?thread=${THREAD}`});
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /部署回执/s);
  assert.equal(timeline.querySelectorAll('a').length, 0);
});

test('定时刷新重建时间线后，Worker 证据的展开状态保持不变', async () => {
  let reads = 0;
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => {
      reads += 1;
      return {body: {thread: thread({lastSequence: reads}), channel: 'parallel', requests: [], references: {}, investigations: [], events: [
        {sequence: 1, type: 'worker.reported', at: AT, actor: {role: 'worker', session: 'worker-session'}, report: {
          state: 'checkpoint', note: '阶段进展', delegationId: 'd1', slot: 'A', outputs: [],
          source: {messageId: 'm1', dispatchId: 'ctx1'}}},
      ]}};
    }],
  ], {search: `?thread=${THREAD}`});
  const timeline = page.node('timeline');
  const details = timeline.querySelector('details');
  assert.ok(details);
  details.open = true;
  await page.tick();
  const rebuilt = timeline.querySelector('details');
  assert.notEqual(rebuilt, details);
  assert.equal(rebuilt.open, true);
});

test('合并批准回执不明后授权主体变化，禁止沿原决定重投', async () => {
  const sha = 'a'.repeat(40);
  let actor = user;
  const posts = [];
  const summary = thread({businessType: 'single-pr', capabilities: ['communication-thread', 'pr-merge'], lastSequence: 0});
  const page = await openPage([
    [/^api\/service$/, () => ({body: {service: 'xieshu-communication', repositories: ['acme/demo'], channel: 'parallel', actor}})],
    listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, channel: 'parallel', requests: [], references: {}, investigations: [], events: [],
      driveState: approvalWait(21, sha), availableActions: ['merge-approval'],
      capabilityLabels: {'communication-thread': '任务对话', 'pr-merge': 'PR 合并'}}})],
    [new RegExp(`^api/threads/${THREAD}/merge-approvals$`), body => {
      posts.push(body);
      return new Error('网络中断');
    }],
  ], {search: `?thread=${THREAD}`});
  const button = () => page.node('thread-actions').querySelector('button');
  assert.equal(button().textContent, '批准合并');
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 1);
  actor = {role: 'user', entry: 'workbench', principal: 'other-operator'};
  await page.tick();
  await button().fire('click');
  await page.settle();
  assert.equal(posts.length, 1);
  assert.match(page.node('feedback').textContent, /授权主体已变化.*不能沿原决定重投/s);
});

test('无效时间戳显示为 —，不出现 Invalid Date', async () => {
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(thread({updatedAt: 'not-a-date'})),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: thread({updatedAt: 'not-a-date'}), channel: 'parallel', requests: [], references: {}, investigations: [], events: []}})],
  ], {search: `?thread=${THREAD}`});
  assert.doesNotMatch(page.node('timeline').textContent, /Invalid Date/);
  assert.match(page.node('thread-meta').textContent, /最近更新 —/);
});

test('取消关联草稿条目后提示将按普通留言发送', async () => {
  const body = {thread: thread({lastSequence: 1}), channel: 'parallel', requests: [], references: {}, investigations: [], events: [
    {sequence: 1, type: 'draft.submitted', threadId: THREAD, at: AT, actor: agent,
      draft: {version: 1, title: '重试说明', goal: '明确重试行为', boundaries: [], examples: [],
        items: [{id: 'D1', status: 'confirmed', text: '重试三次'}]}},
  ]};
  const page = await openPage([
    service(() => ({channel: 'parallel'})), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body})],
  ], {search: `?thread=${THREAD}`});
  await page.node('timeline').querySelector('button').fire('click');
  assert.equal(page.node('draft-proposal').hidden, false);
  await page.node('cancel-proposal').fire('click');
  assert.equal(page.node('draft-proposal').hidden, true);
  assert.match(page.node('feedback').textContent, /已取消关联草稿条目/);
});

test('合并审批卡按完整 40 位候选 SHA 展示门禁实证摘要、可展开明细与治理中心直链，并对降档/未批豁免显示顶部红框警示（AC1, AC2, AC3）', async () => {
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  const summary = thread({ businessType: 'single-pr', capabilities: ['communication-thread', 'pr-merge'], lastSequence: 0 });
  let govSummary = null;
  let onBoard = false;
  const approvedPosts = [];

  const page = await openPage([
    service(() => ({ channel: 'parallel' })),
    listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({
      body: {
        thread: summary,
        channel: 'parallel',
        requests: [],
        references: {},
        investigations: [],
        events: [],
        driveState: approvalWait(475, sha),
        availableActions: onBoard ? [] : ['merge-approval'],
        decisionTarget: onBoard ? 'orchestration' : undefined,
        capabilityLabels: { 'communication-thread': '任务对话', 'pr-merge': 'PR 合并' },
        ...(govSummary !== null && { codeGovernanceSummary: govSummary }),
      },
    })],
    [new RegExp(`^api/threads/${THREAD}/merge-approvals$`), body => {
      approvedPosts.push(body);
      return { body: { status: 'accepted', pr: body.pr, sha: body.sha, decisionId: body.decisionId } };
    }],
  ], { search: `?thread=${THREAD}` });

  const slot = () => page.node('thread-actions');

  // AC3: 无 gate-report.json / 未接入代码治理的旧 PR 平滑降级，无额外区块且不阻塞审批
  assert.equal(slot().querySelector('[data-governance-report]'), null);
  assert.equal(slot().querySelector('[data-governance-conflicts]'), null);
  assert.equal(slot().querySelector('button[data-action="merge-approval"]').disabled, false);

  // AC1: 匹配当前完整候选 SHA 的 gate-report.json 展示通过数、跳过数、总耗时、可展开分项明细与治理中心直链
  govSummary = {
    candidateSha: sha,
    repository: 'acme/demo',
    governanceUrl: '/xieshu/repo-governance/?repository=acme%2Fdemo',
    binding: { repository: 'acme/demo', template: 'node-js-ts@1', traits: [], tier: 'strict', manifestPath: 'docs/code-governance.json' },
    report: {
      commitSha: sha,
      mode: 'ci',
      generatedAt: AT,
      total: 10,
      passed: 10,
      failed: 0,
      warned: 0,
      skipped: 0,
      durationMs: 9400,
      gates: [
        { id: 'architecture', status: 'pass', durationMs: 1200, skipped: false, violationCount: 0 },
        { id: 'test', status: 'pass', durationMs: 8200, skipped: false, violationCount: 0 },
      ],
    },
    conflicts: [],
  };
  await page.tick();

  const reportEl = slot().querySelector('[data-governance-report]');
  assert.ok(reportEl);
  assert.match(reportEl.textContent, /10\/10 门禁通过 · 0 跳过 · 耗时 9\.4s · 匹配 SHA/);
  const passPill = reportEl.querySelector('.pill');
  assert.ok(passPill);
  assert.equal(passPill.className, 'pill is-enabled');
  const details = reportEl.querySelector('details');
  assert.ok(details);
  assert.match(details.textContent, /architecture.*通过.*1\.2s/s);
  assert.match(details.textContent, /test.*通过.*8\.2s/s);
  const govLink = reportEl.querySelector('a[data-governance-link]');
  assert.ok(govLink);
  assert.equal(govLink.href, '/xieshu/repo-governance/?repository=acme%2Fdemo');
  assert.equal(slot().querySelector('[data-governance-conflicts]'), null);

  onBoard = true;
  await page.tick();
  assert.ok(slot().querySelector('[data-governance-report]'));
  assert.equal(slot().querySelector('button[data-action="merge-approval"]'), null);
  assert.ok(slot().textContent.includes(sha));
  onBoard = false;

  // 审查 advisory 回归：存在 warn 或 skipped（passed < total）时绝不渲染绿灯，且展示告警计数
  govSummary = {
    ...govSummary,
    report: {
      ...govSummary.report,
      total: 3,
      passed: 1,
      warned: 1,
      skipped: 1,
      failed: 0,
      durationMs: 1800,
      gates: [
        { id: 'architecture', status: 'pass', durationMs: 1200, skipped: false, violationCount: 0 },
        { id: 'lint', status: 'warn', durationMs: 600, skipped: false, violationCount: 1 },
        { id: 'test', status: 'skipped', durationMs: 0, skipped: true, skipReason: 'observe-mode', violationCount: 0 },
      ],
    },
  };
  await page.tick();
  const warnReportEl = slot().querySelector('[data-governance-report]');
  assert.ok(warnReportEl);
  assert.match(warnReportEl.textContent, /1\/3 门禁通过 · 1 跳过 · 1 告警 · 耗时 1\.8s · 匹配 SHA/);
  const warnPill = warnReportEl.querySelector('.pill');
  assert.ok(warnPill);
  assert.equal(warnPill.className, 'pill is-wait');

  // AC2: 私降档位（binding-mismatch）+ 未批豁免（unapproved-waiver）在审批卡顶部红框警示，且 SHA 不一致的旧回执绝不展示绿灯
  govSummary = {
    candidateSha: sha,
    repository: 'acme/demo',
    governanceUrl: '/xieshu/repo-governance/?repository=acme%2Fdemo',
    binding: { repository: 'acme/demo', template: 'node-js-ts@1', traits: [], tier: 'strict', manifestPath: 'docs/code-governance.json' },
    report: {
      commitSha: oldSha, // 不匹配当前 candidateSha -> 客户端亦必须忽略，不展示旧绿灯
      mode: 'ci',
      total: 10,
      passed: 10,
      failed: 0,
      warned: 0,
      skipped: 0,
      durationMs: 9400,
      gates: [{ id: 'test', status: 'pass', durationMs: 9400, skipped: false, violationCount: 0 }],
    },
    conflicts: [
      { code: 'binding-mismatch', field: 'tier', expected: 'strict', actual: 'observe', message: '禁止降级管控档位：控制端绑定 "strict"，清单声明 "observe"' },
      { code: 'unapproved-waiver', waiverId: 'w-bypass', message: '豁免 "w-bypass" 未在控制端批准列表登记' },
    ],
  };
  await page.tick();

  const panel = slot().querySelector('.merge-approval-panel');
  assert.ok(panel);
  const conflictEl = panel.children[0];
  assert.equal(conflictEl.attributes.role, 'alert');
  assert.equal(conflictEl.dataset.governanceConflicts, 'true');
  assert.match(conflictEl.textContent, /binding-mismatch/);
  assert.match(conflictEl.textContent, /unapproved-waiver/);
  assert.equal(slot().querySelector('[data-governance-report]'), null, '旧 SHA 回执绝不能展示绿灯');

  // 合并批准原有按钮与提交流程不受只读扩展影响
  await slot().querySelector('button[data-action="merge-approval"]').fire('click');
  await page.settle();
  assert.equal(approvedPosts.length, 1);
  assert.equal(approvedPosts[0].pr, 475);
  assert.equal(approvedPosts[0].sha, sha);
});

test('失效项目直链仍能改选授权项目，失效事项直链不显示其他对话', async () => {
  const routes = [service(() => ({channel:'parallel'})), listing(thread({}))];
  const page = await openPage(routes, {search:'?repository=other/repo&thread=missing'});
  assert.match(page.node('feedback').textContent, /没有对话权限/);
  assert.equal(page.node('repository-select').disabled, false);
  assert.equal(page.node('repository-select').value, '');
  assert.match(page.context.location.search, /other/);
  page.node('repository-select').value = 'acme/demo';
  await page.node('repository-select').fire('change');
  await page.settle();
  assert.match(page.node('thread-list').textContent, /acme\/demo#7/);
  const missing = await openPage(routes, {search:'?repository=acme%2Fdemo&thread=missing'});
  assert.match(missing.node('feedback').textContent, /事项未在该项目/);
  assert.equal(missing.node('thread').hidden,true);
  assert.equal(missing.node('send').disabled,true);
});
