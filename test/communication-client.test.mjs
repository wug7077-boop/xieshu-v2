import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// 极简页面模型：只实现任务对话脚本用到的部分，让脚本在 Node 里真实执行一遍。
// 工作台宿主测试只走 HTTP，页面脚本里的运行期错误要靠这里暴露。
async function openPage(routes, { search = '' } = {}) {
  class Element {
    constructor(tag) {
      Object.assign(this, { tag, children: [], attributes: {}, listeners: {}, dataset: {}, className: '', text: '',
        hidden: false, disabled: false, value: '', parent: null });
    }
    get textContent() { return this.text + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join(''); }
    set textContent(value) { this.children = []; this.text = String(value); }
    get classList() { return { add: name => { this.className += ' ' + name; } }; }
    append(...children) {
      for (let child of children) {
        // 与浏览器一致：追加 null 会得到文本「null」。
        if (child == null) child = String(child);
        if (typeof child !== 'string') child.parent = this;
        this.children.push(child);
      }
    }
    replaceChildren(...children) { this.children = []; this.text = ''; this.append(...children); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    addEventListener(name, listener) { (this.listeners[name] ??= []).push(listener); }
    fire(name) { return Promise.all((this.listeners[name] ?? []).map(listener => listener({ preventDefault() {} }))); }
    matches(selector) {
      return selector.split(',').some(part => {
        const simple = part.trim();
        const bare = simple.replace(':checked', '');
        const tag = /^[a-z]+/.exec(bare)?.[0];
        const rest = bare.slice(tag?.length ?? 0);
        return (!tag || this.tag === tag)
          && (!rest.startsWith('.') || this.className.split(' ').includes(rest.slice(1)))
          && (rest !== '[data-request]' || 'request' in this.dataset)
          && (!simple.endsWith(':checked') || this.checked === true);
      });
    }
    querySelectorAll(selector) {
      const found = [];
      const walk = node => {
        for (const child of node.children) {
          if (typeof child === 'string') continue;
          if (child.matches(selector)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
    focus() { document.activeElement = this; }
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
    requestSubmit() { return this.fire('submit'); }
  }
  const nodes = new Map();
  const document = {
    activeElement: null, visibilityState: 'visible', addEventListener() {},
    createElement: tag => new Element(tag),
    createTextNode: text => Object.assign(new Element('#text'), { text }),
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, Object.assign(new Element('div'), { id }));
      return nodes.get(id);
    },
  };
  const calls = [];
  let pending = 0;
  let seed = 0;
  const context = {
    document, URL, URLSearchParams, Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    location: { search, href: 'http://127.0.0.1/xieshu/communication/' + search },
    history: { replaceState() {} },
    crypto: { randomUUID: () => `key-${++seed}` },
    setInterval: () => 0,
    fetch: async (url, { method = 'GET', body } = {}) => {
      pending++;
      // 真实请求隔一个事件循环才返回；脚本之后的处理都在微任务里完成。
      await new Promise(resolve => setImmediate(resolve));
      try {
        const sent = body && JSON.parse(body);
        calls.push({ method, url, body: sent });
        const reply = routes.find(([pattern]) => pattern.test(url))[1](sent);
        if (reply instanceof Error) throw reply;
        const { status = 200, body: payload } = reply;
        return { ok: status < 400, status, json: async () => payload };
      } finally {
        pending--;
      }
    },
  };
  runInNewContext(await readFile(new URL('../packages/communication/client/communication.js', import.meta.url), 'utf8'), context);
  // 脚本的刷新与提交都不等待完成：等所有请求及其后续处理跑完再断言。
  const settle = async () => {
    do { await new Promise(resolve => setImmediate(resolve)); } while (pending);
  };
  await settle();
  return { context, calls, settle, node: id => document.getElementById(id) };
}

const THREAD = 'issue-7-51b27da18999bff38e618463';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AT = '2026-11-28T00:00:00.000Z';
const agent = { role: 'agent', session: SESSION };
const user = { role: 'user', entry: 'workbench' };
const thread = extra => ({ threadId: THREAD, repository: 'acme/demo', issue: 7, task: null, sessionId: SESSION,
  boundAt: AT, readSequence: 0, lastSequence: 0, updatedAt: AT, openRequests: 0, unread: 0, ...extra });
// 控制端服务状态：给出入口时正常返回，入口为空时模拟控制端停机。
const service = current => [/^api\/service$/, () => (current().channel
  ? { body: { service: 'xieshu-communication', repositories: ['acme/demo'], channel: current().channel } }
  : { status: 503, body: { error: '控制端沟通接口未启动或不可达', code: 'control-end-unavailable' } })];
const listing = summary => [/^api\/threads\?/, () => ({ body: { threads: [summary] } })];

// 一条选择题请求从提出到回传结果的线程视图。
function askedView(stage, channel) {
  const resolved = stage !== 'open';
  const request = { requestId: 'r1', kind: 'choice', question: '重试次数改成多少？', options: ['3 次', '5 次'], target: null,
    sequence: 1, at: AT, actor: agent, state: resolved ? 'resolved' : 'open', answer: resolved ? { type: 'choice', option: '5 次' } : null,
    resolution: resolved ? { sequence: 2, at: AT, actor: user } : null, closure: null, result: stage === 'result' ? { sequence: 3 } : null, stage };
  const { requestId, kind, question, options, target } = request;
  return { thread: thread({ readSequence: { open: 0, saved: 1, read: 2, result: 2 }[stage], lastSequence: stage === 'result' ? 3 : resolved ? 2 : 1, openRequests: resolved ? 0 : 1 }),
    channel, references: {}, requests: [request], events: [
      { sequence: 1, type: 'input.requested', at: AT, actor: agent, request: { requestId, kind, question, options, target } },
      ...(resolved ? [{ sequence: 2, type: 'input.resolved', at: AT, actor: user,
        resolution: { requestId, requestSequence: 1, answer: { type: 'choice', option: '5 次' } } }] : []),
      ...(stage === 'result' ? [{ sequence: 3, type: 'message.recorded', at: AT, actor: agent,
        message: { text: '已把重试次数改为 5 次', replyTo: 2, references: [] } }] : []),
    ] };
}

test('页面列出已绑定的事项，留言按工作台用户入口记录并出现在时间线上', async () => {
  let recorded;
  const page = await openPage([
    service(() => ({ channel: 'workbench' })), listing(thread({ openRequests: 1, unread: 1 })),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { thread: thread({ lastSequence: recorded ? 1 : 0 }), channel: 'workbench', requests: [], references: {},
      events: recorded ? [{ sequence: 1, type: 'message.recorded', at: AT, actor: user, message: { text: recorded.text, replyTo: null, references: [] } }] : [] } })],
    [new RegExp(`^api/threads/${THREAD}/messages$`), body => { recorded = body; return { body: { sequence: 1, duplicate: false } }; }],
  ]);
  assert.equal(page.node('channel-pill').textContent, '工作台管控已开启');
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
  assert.deepEqual(recorded, { operationKey: 'key-1', text: '进展如何？' });
  assert.equal(page.node('message-text').value, '');
  assert.match(page.node('feedback').textContent, /消息已记录/);
  assert.equal(page.node('timeline').textContent, '用户 · 工作台#1' + new Date(AT).toLocaleString('zh-CN', { hour12: false }) + '进展如何？');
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
    service(() => ({channel: 'workbench'})), listing(summary),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({body: {thread: summary, channel: 'workbench', requests: [], references: {}, events}})],
  ], {search: `?thread=${THREAD}`});
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /Worker 已交卷.*候选 A.*候选 SHA.*阶段进展.*候选 B.*核收报告.*B 继续实施/s);
  assert.match(timeline.textContent, /验证记录 · reports\/0\.json/);
  assert.match(timeline.textContent, /验证记录 · reports\/1\.json/);
  assert.equal(timeline.querySelectorAll('form[data-request]').length, 0);
});

test('答复只提交一次，状态依次显示已保存、已读与已回传结果', async () => {
  let stage = 'open';
  let channel = 'workbench';
  const answers = [];
  const page = await openPage([
    service(() => ({ channel })), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: askedView(stage, channel) })],
    [new RegExp(`^api/threads/${THREAD}/input-requests/r1/answer$`), body => { answers.push(body); return { body: { sequence: 2, duplicate: false } }; }],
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
  assert.deepEqual(answers, [{ operationKey: 'key-1', answer: { option: '5 次' } }]);
  assert.match(page.node('feedback').textContent, /答复已保存。任务主 Agent 读取后会在这里显示。/);

  for (const [next, read, label] of [['saved', 1, '答复已保存'], ['read', 2, '任务主 Agent 已读'], ['result', 2, '已回传结果']]) {
    stage = next;
    await page.context.refresh();
    assert.equal(form(), null);
    assert.deepEqual(pills(), [label, label]);
    assert.match(page.node('thread-meta').textContent, new RegExp(`主 Agent 已读至事件 #${read}\\b`));
  }
  assert.equal(timeline.querySelectorAll('a').find(link => link.href === '#event-3').textContent, '处理结果 #3');

  // 管控停用：页面只读，待答请求不再提供表单；控制端停机时给出启动提示并锁定留言。
  channel = 'main-agent';
  stage = 'open';
  await page.context.refresh();
  assert.equal(form(), null);
  assert.match(timeline.textContent, /工作台管控已停用，请在任务主 Agent 会话里答复。/);
  assert.equal(page.node('channel-notice').hidden, false);
  assert.equal(page.node('send').disabled, true);
  channel = undefined;
  await page.context.refresh();
  assert.equal(page.node('channel-pill').textContent, '控制端未启动');
  assert.match(page.node('channel-notice').textContent, /npm run project -- communication serve/);
  assert.equal(page.node('send').disabled, true);
});

test('回执不明时同一内容沿用原操作键，被拒的答复移除表单', async () => {
  const outcomes = [new Error('连接中断'), { status: 409, body: { error: '工作台管控已停用，请在主 Agent 会话答复', code: 'channel-changed' } }];
  const page = await openPage([
    service(() => ({ channel: 'workbench' })), listing(thread()),
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { ...askedView('open', 'workbench'),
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
    [{ operationKey: 'key-1', answer: { text: '30 秒' } }, { operationKey: 'key-1', answer: { text: '30 秒' } }]);
  assert.equal(timeline.querySelector('form'), null);
  assert.match(page.node('feedback').textContent, /工作台管控已停用，请在主 Agent 会话答复。可刷新后查看最新进展。/);
});

test('草稿条目的修改提议保留版本和条目，修订及交付可回到原证据', async () => {
  let channel = 'workbench';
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
    [new RegExp(`^api/threads/${THREAD}$`), () => ({ body: { thread: thread({ lastSequence: proposal ? 4 : 1 }),
      channel, requests: [], references: {}, events: proposal ? revised() : [saved] } })],
    [/\/messages$/, body => { proposal = body; return { body: { sequence: 2 } }; }],
  ], { search: `?thread=${THREAD}` });
  const timeline = page.node('timeline');
  assert.match(timeline.textContent, /草稿 v1 · 重试说明.*已定事项.*D1.*未决问题.*D2/s);
  await timeline.querySelector('button').fire('click');
  assert.match(page.node('draft-proposal-label').textContent, /v1 · 条目 D1/);
  assert.equal(page.node('message-text'), page.context.document.activeElement);
  page.node('message-text').value = '请说明可配置';
  await page.node('composer').fire('submit');
  assert.deepEqual(proposal, { operationKey: 'key-1', text: '请说明可配置', replyTo: 1, draftItem: 'D1' });
  assert.equal(page.node('draft-proposal').hidden, true);
  assert.match(timeline.textContent, /草稿 v1.*提议修改条目 D1.*草稿 v2.*默认三次、可配置.*交付结果/s);
  assert.deepEqual(timeline.querySelectorAll('a').map(node => node.href), ['#event-1', '#event-2', merge]);
  assert.equal(timeline.querySelectorAll('button').length, 2);
  channel = 'main-agent';
  await page.context.refresh();
  assert.equal(timeline.querySelectorAll('button').length, 0);
  assert.equal(page.node('send').disabled, true);
});
