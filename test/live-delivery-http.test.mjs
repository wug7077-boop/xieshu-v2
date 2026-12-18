import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { createHandler } from '../packages/experiment-workbench/src/http.mjs';

const runId = '22222222-2222-4222-8222-222222222222';

async function serve(t, deliveries, { legacy = false } = {}) {
  const server = createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const handler = legacy
      ? createHandler({ deliveries }, origin)
      : createHandler({}, origin, undefined, undefined, deliveries);
    return handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  return `http://127.0.0.1:${port}/xieshu/experiments/api/deliveries`;
}

test('真实任务列表提供实时数据源状态，旧 API 保持数组', async (t) => {
  const deliveries = {
    list: async () => [{ workflowId: 'task-1', runId }],
    listWithStatus: async () => ({
      deliveries: [{ workflowId: 'task-1', runId }],
      liveStatus: { status: 'available' },
    }),
    read: async () => ({ workflowId: 'task-1', runId }),
    event: async () => ({ runId }),
  };
  const url = await serve(t, deliveries, { legacy: true });

  const legacy = await fetch(url);
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), [{ workflowId: 'task-1', runId }]);
  const status = await fetch(url + '?withStatus=1');
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), {
    deliveries: [{ workflowId: 'task-1', runId }],
    liveStatus: { status: 'available' },
  });
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
});

test('详情与事件路由把显式 Run ID 交给只读记录服务', async (t) => {
  const calls = [];
  const deliveries = {
    list: async () => [],
    read: async (...args) => { calls.push(['read', ...args]); return { runId: args[1] }; },
    event: async (...args) => { calls.push(['event', ...args]); return { runId: args[2] }; },
  };
  const url = await serve(t, deliveries);

  assert.deepEqual(await (await fetch(url + '/task-1?runId=' + runId)).json(), { runId });
  assert.deepEqual(await (await fetch(url + '/task-1/events/7?runId=' + runId)).json(), { runId });
  assert.deepEqual(calls, [
    ['read', 'task-1', runId],
    ['event', 'task-1', '7', runId],
  ]);
});

test('数据源不可用时保留 503 状态', async (t) => {
  const deliveries = {
    list: async () => [],
    listWithStatus: async () => { throw Object.assign(new Error('Orchestrator unavailable'), { status: 503 }); },
    read: async () => { throw Object.assign(new Error('Orchestrator unavailable'), { status: 503 }); },
    event: async () => { throw Object.assign(new Error('Orchestrator unavailable'), { status: 503 }); },
  };
  const url = await serve(t, deliveries);
  assert.equal((await fetch(url + '?withStatus=1')).status, 503);
  assert.equal((await fetch(url + '/task-1?runId=' + runId)).status, 503);
});

// 真实交付页脚本使用的最小 DOM：元素树、属性查询和事件监听。
class Node {}
class Text extends Node {
  constructor(text) {
    super();
    this.textContent = String(text);
  }
}
class Element extends Node {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.classList = { add() {} };
  }
  get children() {
    return this.childNodes.filter((child) => child instanceof Element);
  }
  get options() {
    return this.children;
  }
  get previousElementSibling() {
    const siblings = this.parentElement.children;
    return siblings[siblings.indexOf(this) - 1];
  }
  get textContent() {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(text) {
    this.replaceChildren(new Text(text));
  }
  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? new Text(node) : node;
      child.parentElement = this;
      this.childNodes.push(child);
    }
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  replaceChildren(...nodes) {
    this.childNodes = [];
    this.append(...nodes);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }
  dispatch(type) {
    for (const listener of this.listeners[type] ?? []) listener({ target: this });
  }
  matches(selector) {
    const tag = selector.match(/^[a-z]+/i)?.[0];
    if (tag && tag.toUpperCase() !== this.tagName) return false;
    const className = selector.match(/\.([\w-]+)/)?.[1];
    if (className && !this.className.split(/\s+/).includes(className)) return false;
    const attribute = (name) =>
      name.startsWith('data-')
        ? this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())]
        : this.attributes[name];
    return [...selector.matchAll(/\[([^\]]+)\]/g)].every(([, name]) => attribute(name) !== undefined);
  }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    const within = (node, index) =>
      index < 0 || (node.matches(parts[index]) && within(node.parentElement, index - 1));
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (within(child, parts.length - 1)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function pageDocument() {
  const document = new Element('#document');
  for (const className of ['delivery-shell', 'timeline-controls'])
    document.append(Object.assign(new Element('div'), { className }));
  const ids = new Map();
  document.getElementById = (id) => {
    if (!ids.has(id)) {
      const node = Object.assign(new Element('div'), { id });
      // 两份事实清单在页面里各有一个小标题排在前面。
      const parent = id.endsWith('-facts') ? document.appendChild(new Element('section')) : document;
      if (parent !== document) parent.append(new Element('h3'));
      parent.append(node);
      ids.set(id, node);
    }
    return ids.get(id);
  };
  document.createElement = (tag) => new Element(tag);
  document.createTextNode = (text) => new Text(text);
  return document;
}

// 地址栏与历史：pushState 追加条目，replaceState 改写当前条目，go 触发 popstate。
function addressBar(href, popstate) {
  const entries = [href];
  let cursor = 0;
  const location = { href, get search() { return new URL(this.href).search; } };
  const history = {
    pushState: (_state, _title, url) => {
      entries.splice(cursor + 1, Infinity, String(url));
      location.href = entries[++cursor];
    },
    replaceState: (_state, _title, url) => {
      location.href = entries[cursor] = String(url);
    },
    go: (delta) => {
      location.href = entries[(cursor += delta)];
      popstate();
    },
  };
  return { location, history };
}

const respond = (status, body) => ({ ok: status === 200, status, json: async () => body });
// 页面的读取都由已完成的 Promise 应答，让出一轮事件循环即可等它渲染完。
const settle = () => new Promise((resolve) => setImmediate(resolve));

// 用内存响应打开真实交付页并记录请求。项目接入名单由另一插件提供，未装配时为 404。
async function openPage(deliveries, projects, search = '') {
  const document = pageDocument();
  const window = new Element('window');
  const { location, history } = addressBar(
    'http://127.0.0.1:4328/xieshu/experiments/deliveries' + search,
    () => window.dispatch('popstate'),
  );
  const page = {
    document, window, location, history, Node, URL, URLSearchParams, requests: [],
    fetch: async (path) => {
      page.requests.push(path);
      if (path === '/xieshu/projects/api/repositories') return projects;
      const { pathname, searchParams } = new URL(path, location.href);
      const [, id, , key] = pathname.split('/xieshu/experiments/api/deliveries')[1].split('/');
      return respond(200, id
        ? key ? deliveries.event(id, key, searchParams.get('runId')) : deliveries.read(id, searchParams.get('runId') ?? undefined)
        : deliveries.listWithStatus());
    },
  };
  runInNewContext(
    await readFile(new URL('../packages/experiment-workbench/client/deliveries.js', import.meta.url), 'utf8'),
    page,
  );
  await settle();
  return page;
}

const pilot = 'wug7077-boop/xieshu-v2-pilot';
const product = 'wug7077-boop/xieshu-v2';
const tunnel = 'wug7077-boop/dsh-tunnel-view';
const legacy = 'example/legacy';
const registered = (...repositories) => respond(200, repositories);
const absent = respond(404, {});
const view = (page) => {
  const byId = (id) => page.document.getElementById(id);
  const project = byId('delivery-project');
  return {
    byId, project,
    params: () => Object.fromEntries(new URL(page.location.href).searchParams),
    options: () => project.options.map((option) => option.textContent),
    tasks: () => byId('delivery-list').querySelectorAll('a[data-workflow]').map((link) => link.dataset.workflow),
    events: () => byId('delivery-events').querySelectorAll('a[data-event]').map((link) => link.href),
    select: async (repository) => { project.value = repository; project.dispatch('change'); await settle(); },
    open: async (href) => { page.navigate(new URL(href), true); await settle(); },
    go: async (delta) => { page.history.go(delta); await settle(); },
    requests: page.requests,
  };
};

// 三个仓库各有一条交付，事件 1 和 2 是签收重点。
function deliveryData() {
  const rows = [pilot, product, legacy].map((repository, index) => ({ workflowId: 'task-' + index, runId, repository, phase: 'merged' }));
  return {
    rows,
    listWithStatus: async () => ({ deliveries: rows, liveStatus: { status: 'disabled' } }),
    read: async (id) => ({
      ...rows.find((row) => row.workflowId === id), evidenceSource: 'index', events: [], eventCount: 1,
      timeline: ['1', '2'].map((key) => ({ key, eventId: Number(key), time: null, layer: 'domain', source: 'index', highlighted: true,
        presentation: { tone: 'info', icon: 'i', status: '已记录', description: '读取候选', group: '会话与候选' } })),
    }),
    event: async () => ({ source: 'index', eventType: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED', fields: {} }),
  };
}

test('真实交付页按能力切换同工单的只读验收和单 PR 实例', async () => {
  const source = deliveryData();
  const explicit = 'instance.' + 'e'.repeat(64);
  source.rows[0].issue = 17;
  source.rows.unshift({workflowId: explicit, runId, repository: pilot, issue: 17, businessType: 'acceptance',
    capabilities: ['read-only-workspace', 'communication-thread', 'acceptance-report'], phase: 'read-only-acceptance'});
  const page = await openPage(source, registered(pilot), '?delivery=' + explicit);
  const current = view(page);
  assert.equal(current.byId('task-heading').textContent, '只读验收 · Issue #17');
  assert.match(current.byId('binding-facts').textContent, /只读工作树、任务对话、验收报告/);
  assert.equal(current.byId('candidate-facts').parentElement.hidden, true);
  const delivery = current.byId('delivery-list').querySelectorAll('a[data-workflow]')
    .find(link => link.dataset.workflow === 'task-0');
  const switched = view(await openPage(source, registered(pilot), new URL(delivery.href).search));
  assert.equal(switched.byId('task-heading').textContent, 'task-0');
  assert.equal(switched.byId('candidate-facts').parentElement.hidden, false);
});

test('真实交付页分别链接候选和合并前测试的具体轮次，并区分请求与已执行的 SHA', async () => {
  const source = deliveryData();
  const read = source.read;
  const sha = 'd'.repeat(40), base = 'c'.repeat(40);
  const log = 'https://github.com/' + pilot + '/actions/runs/42';
  const candidate = {eventId: 1, status: 'passed', runId: 42, attempt: 3, baseSha: base, testedSha: sha, checkUrl: log + '/attempts/3'};
  let premerge = {eventId: 2, status: 'requested', runId: 42, expectedAttempt: 4};
  source.read = async id => ({...await read(id), gateEvidence: {verification: {candidate, premerge}}});
  const facts = async () => (await openPage(source, registered(pilot))).document.getElementById('candidate-facts');
  let list = await facts();
  assert.match(list.textContent, /候选验证通过/);
  assert.match(list.textContent, /合并前重测已请求，等待结果/);
  assert.doesNotMatch(list.textContent, /合并前重测实际被测 SHA/);
  premerge = {...candidate, eventId: 2, attempt: 4, checkUrl: log + '/attempts/4'};
  list = await facts();
  assert.match(list.textContent, new RegExp('合并前重测实际被测 SHA' + sha));
  assert.match(list.textContent, new RegExp('合并前重测基线 SHA' + base));
  const links = list.querySelectorAll('a').filter(item => item.textContent.includes('运行 #'));
  assert.deepEqual(links.map(item => [item.textContent, item.href]), [
    ['运行 #42 · 第 3 轮', log + '/attempts/3'], ['运行 #42 · 第 4 轮', log + '/attempts/4'],
  ]);
});

test('真实交付页按接入项目筛选任务，链接、刷新和前进后退保留项目', async () => {
  const page = await openPage(deliveryData(), registered(pilot, tunnel, product));
  const { byId, project, params, options, tasks, select, go } = view(page);
  const heading = () => byId('task-heading').textContent;

  // 初次打开显示全部项目，选项含已登记但没有交付的仓库。
  assert.deepEqual(options(), ['全部项目', legacy, tunnel, product, pilot]);
  assert.equal(project.value, '');
  assert.equal(byId('project-selector').hidden, false);
  assert.deepEqual(tasks(), ['task-0', 'task-1', 'task-2']);
  assert.equal(heading(), 'task-0');
  assert.deepEqual(params(), { delivery: 'task-0' });

  await select(product);
  assert.deepEqual(params(), { delivery: 'task-1', repo: product });
  assert.deepEqual(tasks(), ['task-1']);
  assert.equal(heading(), 'task-1');
  assert.equal(new URL(byId('delivery-list').querySelector('a[data-workflow]').href).searchParams.get('repo'), product);
  assert.ok(byId('delivery-events').textContent && byId('event-content').textContent);

  // 已接入但暂无交付的项目：清空上一任务的摘要、轨迹和详情。
  await select(tunnel);
  assert.deepEqual(params(), { repo: tunnel });
  assert.equal(byId('delivery-notice').textContent, '未配置在线交付观察 · 该项目暂无交付记录');
  assert.deepEqual(tasks(), []);
  assert.equal(byId('delivery-record').hidden, true);
  assert.equal(byId('delivery-events').textContent + byId('event-content').textContent, '');

  await go(-1);
  assert.deepEqual(params(), { delivery: 'task-1', repo: product });
  assert.equal(heading(), 'task-1');
  assert.equal(project.value, product);
  await go(-1);
  assert.deepEqual(params(), { delivery: 'task-0' });
  assert.equal(project.value, '');
  assert.deepEqual(tasks(), ['task-0', 'task-1', 'task-2']);
  await go(1);
  assert.deepEqual(params(), { delivery: 'task-1', repo: product });

  byId('refresh-deliveries').dispatch('click');
  await settle();
  assert.deepEqual(params(), { delivery: 'task-1', repo: product });
  assert.equal(heading(), 'task-1');

  // 选中的项目仍包含当前任务时，任务、Run 和事件保留。
  await select('');
  assert.deepEqual(params(), { delivery: 'task-1' });
  await select(product);
  assert.deepEqual(params(), { delivery: 'task-1', repo: product });
});

test('真实交付页恢复带项目的事件链接，老链接照常打开，别的项目的任务随链接清空', async () => {
  const data = deliveryData();
  const link = async (values) => view(await openPage(data, registered(pilot, tunnel, product), '?' + new URLSearchParams(values)));
  const copied = (page) => Object.fromEntries(new URL(page.byId('copy-event').dataset.url).searchParams);

  const shared = await link({ delivery: 'task-1', runId, event: '1', repo: product });
  assert.equal(shared.project.value, product);
  assert.deepEqual(shared.tasks(), ['task-1']);
  assert.equal(shared.byId('task-heading').textContent, 'task-1');
  assert.equal(shared.byId('copy-event').hidden, false);
  assert.deepEqual(copied(shared), { delivery: 'task-1', event: '1', runId, repo: product });

  // 只含任务、Run 和事件号的老链接仍属于全部项目，复制的事件链接不带项目。
  const old = await link({ delivery: 'task-2', runId, event: '1' });
  assert.equal(old.project.value, '');
  assert.deepEqual(old.tasks(), ['task-0', 'task-1', 'task-2']);
  assert.equal(old.byId('task-heading').textContent, 'task-2');
  assert.deepEqual(copied(old), { delivery: 'task-2', event: '1', runId });

  // 同一任务内后退只重渲染事件，不重新读取任务列表和项目名单。
  for (const values of [{ delivery: 'task-0', event: '1', runId }, { delivery: 'task-1', event: '1', runId, repo: product }]) {
    const traced = await link(values);
    await traced.open(traced.events()[1]);
    assert.deepEqual(traced.params(), { ...values, event: '2' });
    const loaded = traced.requests.length;
    await traced.go(-1);
    assert.deepEqual(traced.params(), values);
    assert.deepEqual(traced.requests.slice(loaded), ['api/deliveries/' + values.delivery + '/events/1?runId=' + runId]);
  }

  // 链接里的任务属于别的项目时，任务、Run 和事件一并清空。
  const mismatched = await link({ repo: tunnel, delivery: 'task-0', runId, event: '1' });
  assert.deepEqual(mismatched.params(), { repo: tunnel });
  assert.equal(mismatched.byId('delivery-notice').textContent, '未配置在线交付观察 · 该项目暂无交付记录');
  assert.equal(mismatched.byId('delivery-record').hidden, true);

  // 两处都没有登记的仓库仍可作为选项打开；格式无效的仓库参数被丢弃。
  const unknown = await link({ repo: 'example/unknown', delivery: 'task-0' });
  assert.equal(unknown.project.value, 'example/unknown');
  assert.deepEqual(unknown.params(), { repo: 'example/unknown' });
  assert.equal(unknown.byId('delivery-notice').textContent, mismatched.byId('delivery-notice').textContent);
  const invalid = await link({ repo: '../etc', delivery: 'task-0' });
  assert.equal(invalid.project.value, '');
  assert.deepEqual(invalid.params(), { delivery: 'task-0' });
});

test('项目接入入口缺席或读取失败时，真实交付页照常浏览', async () => {
  const data = deliveryData();
  const observe = view(await openPage(data, absent));
  assert.deepEqual(observe.options(), ['全部项目', legacy, product, pilot]);
  assert.deepEqual(observe.tasks(), ['task-0', 'task-1', 'task-2']);
  await observe.select(product);
  assert.deepEqual(observe.tasks(), ['task-1']);

  const empty = view(await openPage({ ...data, listWithStatus: async () => ({ deliveries: [], liveStatus: { status: 'disabled' } }) }, absent));
  assert.deepEqual(empty.options(), ['全部项目']);
  assert.equal(empty.byId('project-selector').hidden, true);
  assert.equal(empty.byId('delivery-notice').textContent, '未配置在线交付观察');

  const failing = view(await openPage(data, respond(422, { error: '项目管理暂不可用' })));
  assert.match(failing.byId('delivery-notice').textContent, /项目接入名单读取失败 · 项目管理暂不可用/);
  assert.deepEqual(failing.tasks(), ['task-0', 'task-1', 'task-2']);

  const malformed = view(await openPage(data, respond(200, [{ project: { profile: { repository: tunnel } } }])));
  assert.match(malformed.byId('delivery-notice').textContent, /仓库名单格式不正确/);
  assert.deepEqual(malformed.options(), ['全部项目', legacy, product, pilot]);
});

test('真实交付页对 evaluating-gates/closed/cancelled/failed 显示清晰中文，且不将核验失败的完成态回退成已合并', async () => {
  const cases = [
    ['evaluating-gates', 'RUNNING', '核对交付门禁'],
    ['closed', 'COMPLETED', '已关闭（未合并）'],
    ['cancelled', 'CANCELED', '已取消'],
    ['failed', 'FAILED', '执行失败'],
  ];
  for (const [phase, status, expectedLabel] of cases) {
    const row = {
      workflowId: 'issue-91-' + phase,
      runId,
      repository: pilot,
      issue: 91,
      status,
      workflowType: 'deliveryCoreV2',
      evidenceSource: 'live',
    };
    const source = {
      listWithStatus: async () => ({ deliveries: [row], liveStatus: { status: 'online' } }),
      read: async () => ({
        ...row,
        phase,
        queryStatus: status === 'RUNNING' ? 'confirmed' : 'terminal',
        events: [],
        eventCount: 1,
        timeline: [{
          key: '1', eventId: 1, time: null, layer: 'engine', source: 'temporal', highlighted: false,
          presentation: { tone: 'info', icon: '▶', status: '已启动', description: '启动' },
        }],
      }),
      event: async () => ({ source: 'live', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', fields: {} }),
    };
    const page = await openPage(source, registered(pilot), '?delivery=' + row.workflowId);
    const current = view(page);
    assert.equal(current.byId('delivery-phase').textContent, expectedLabel, `${phase} 详情阶段标签应为中文`);
    assert.notEqual(current.byId('delivery-phase').textContent, phase, `${phase} 不得直接暴露英文内部值`);
    const summary = current.byId('delivery-list').querySelector('a[aria-current] [data-summary]');
    assert.ok(summary.textContent.includes(expectedLabel), `${phase} 选中行摘要应包含 ${expectedLabel}: ${summary.textContent}`);
    assert.ok(!summary.textContent.includes(phase), `${phase} 选中行摘要不得包含原始英文阶段`);
  }

  // Conflicting/unverified COMPLETED deliveryCoreV2 (even if events carried a legacy completion row):
  // live record must NEVER fall back to completion.phase='merged' and must distinguish Run completion from verified merge.
  const conflictRow = {
    workflowId: 'issue-191-conflict',
    runId,
    repository: pilot,
    issue: 191,
    status: 'COMPLETED',
    workflowType: 'deliveryCoreV2',
    evidenceSource: 'live',
  };
  const conflictSource = {
    listWithStatus: async () => ({ deliveries: [conflictRow], liveStatus: { status: 'online' } }),
    read: async () => ({
      ...conflictRow,
      phase: null,
      queryStatus: 'terminal',
      mergeSha: null,
      githubReadback: null,
      events: [{
        eventId: 9,
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
        phase: 'merged',
        pr: 27,
      }],
      eventCount: 9,
      timeline: [{
        key: '9', eventId: 9, time: null, layer: 'engine', source: 'temporal', highlighted: false,
        presentation: { tone: 'neutral', icon: '•', status: '已返回', description: '工作流执行结束并返回结果' },
      }],
    }),
    event: async () => ({ source: 'live', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', fields: {} }),
  };
  const conflictPage = view(await openPage(conflictSource, registered(pilot), '?delivery=' + conflictRow.workflowId));
  assert.equal(conflictPage.byId('delivery-phase').textContent, '运行已结束 · 状态待核对');
  assert.ok(!conflictPage.byId('delivery-phase').textContent.includes('已合并'));
  assert.ok(!conflictPage.byId('delivery-phase').textContent.includes('已批准'));
  const conflictSummary = conflictPage.byId('delivery-list').querySelector('a[aria-current] [data-summary]');
  assert.equal(conflictSummary.textContent, `${pilot} · Issue #191 · 运行已结束 · 状态待核对`);
});

test('真实交付页同步只读展示匹配候选 SHA 的代码治理门禁明细与冲突警示，缺失或 SHA 不符时保持原样（AC1, AC2, AC3）', async () => {
  const sha = 'e'.repeat(40);
  const staleSha = '1'.repeat(40);
  const baseSource = deliveryData();
  const baseRead = baseSource.read;

  // AC3: 无 codeGovernanceSummary 时保持原样，不渲染额外门禁项
  baseSource.read = async (id) => ({ ...await baseRead(id), candidateSha: sha });
  const legacyFacts = (await openPage(baseSource, registered(pilot))).document.getElementById('candidate-facts');
  assert.doesNotMatch(legacyFacts.textContent, /代码治理门禁|代码治理冲突/);

  // AC1: 匹配完整 40 位 candidateSha 时展示通过数、跳过数、耗时、可展开 gateId 明细与治理中心直链
  baseSource.read = async (id) => ({
    ...await baseRead(id),
    candidateSha: sha,
    codeGovernanceSummary: {
      candidateSha: sha,
      repository: pilot,
      governanceUrl: '/xieshu/repo-governance/?repository=' + encodeURIComponent(pilot),
      binding: { repository: pilot, template: 'node-js-ts@1', traits: [], tier: 'strict', manifestPath: 'docs/code-governance.json' },
      report: {
        commitSha: sha,
        mode: 'ci',
        total: 10,
        passed: 10,
        failed: 0,
        warned: 0,
        skipped: 0,
        durationMs: 9400,
        gates: [
          { id: 'typecheck', status: 'pass', durationMs: 2400, skipped: false, violationCount: 0 },
          { id: 'test', status: 'pass', durationMs: 7000, skipped: false, violationCount: 0 },
        ],
      },
      conflicts: [],
    },
  });
  const matchedFacts = (await openPage(baseSource, registered(pilot))).document.getElementById('candidate-facts');
  assert.match(matchedFacts.textContent, /代码治理门禁/);
  assert.match(matchedFacts.textContent, /10\/10 门禁通过 · 0 跳过 · 耗时 9\.4s · 匹配 SHA/);
  const matchedBadge = matchedFacts.querySelector('.code-governance-badge');
  assert.ok(matchedBadge);
  assert.equal(matchedBadge.className, 'code-governance-badge is-passed');
  assert.match(matchedFacts.textContent, /typecheck 通过 · 2\.4s/);
  assert.match(matchedFacts.textContent, /test 通过 · 7\.0s/);
  const link = matchedFacts.querySelector('a[data-governance-link]');
  assert.ok(link);
  assert.equal(link.href, '/xieshu/repo-governance/?repository=' + encodeURIComponent(pilot));

  // 审查 advisory 回归：存在 warn 或 skipped 时使用 is-warn 非绿灯并展示告警计数
  baseSource.read = async (id) => ({
    ...await baseRead(id),
    candidateSha: sha,
    codeGovernanceSummary: {
      candidateSha: sha,
      repository: pilot,
      governanceUrl: '/xieshu/repo-governance/?repository=' + encodeURIComponent(pilot),
      report: {
        commitSha: sha,
        mode: 'local',
        total: 3,
        passed: 1,
        failed: 0,
        warned: 1,
        skipped: 1,
        durationMs: 1800,
        gates: [
          { id: 'typecheck', status: 'pass', durationMs: 1200, skipped: false, violationCount: 0 },
          { id: 'lint', status: 'warn', durationMs: 600, skipped: false, violationCount: 1 },
          { id: 'test', status: 'skipped', durationMs: 0, skipped: true, skipReason: 'observe', violationCount: 0 },
        ],
      },
      conflicts: [],
    },
  });
  const warnFacts = (await openPage(baseSource, registered(pilot))).document.getElementById('candidate-facts');
  assert.match(warnFacts.textContent, /1\/3 门禁通过 · 1 跳过 · 1 告警 · 耗时 1\.8s · 匹配 SHA/);
  const warnBadge = warnFacts.querySelector('.code-governance-badge');
  assert.ok(warnBadge);
  assert.equal(warnBadge.className, 'code-governance-badge is-warn');

  // AC2: SHA 不一致的旧回执绝不渲染绿灯；存在绑定冲突或未批豁免时渲染红框警示
  baseSource.read = async (id) => ({
    ...await baseRead(id),
    candidateSha: sha,
    codeGovernanceSummary: {
      candidateSha: sha,
      repository: pilot,
      governanceUrl: '/xieshu/repo-governance/?repository=' + encodeURIComponent(pilot),
      report: {
        commitSha: staleSha,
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
        { code: 'binding-mismatch', message: '禁止降级管控档位' },
        { code: 'unapproved-waiver', message: '豁免未在控制端批准列表登记' },
      ],
    },
  });
  const conflictFacts = (await openPage(baseSource, registered(pilot))).document.getElementById('candidate-facts');
  assert.doesNotMatch(conflictFacts.textContent, /代码治理门禁/);
  assert.match(conflictFacts.textContent, /代码治理冲突/);
  assert.match(conflictFacts.textContent, /binding-mismatch/);
  assert.match(conflictFacts.textContent, /unapproved-waiver/);
});
