import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../packages/repo-governance/client/repo-governance.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../packages/repo-governance/client/index.html', import.meta.url), 'utf8');
const alpha = 'team/alpha';
const beta = 'team/beta';
const sha = 'a'.repeat(40);
const ok = body => ({ ok: true, status: 200, json: async () => body });

function detail(repository) {
  return {
    repository, commitSha: sha, baseBranch: 'main',
    takeover: { status: repository === alpha ? 'healthy' : 'unknown' },
    ciReceipt: { status: 'hit', verified: false },
    pillars: [{ id: 'empty' }, { id: 'test' }, { id: 'ci' }],
    timings: [{ id: 'pre' }, { id: 'ci' }, { id: 'merge' }, { id: 'empty' }],
    items: [
      { id: 'gate:test', title: '回归测试', source: 'template-required', pillar: 'test', timings: ['pre', 'ci', 'merge'], isGap: true },
      { id: 'gate:extra', title: '项目追加', source: 'project-extra', pillar: 'ci', timings: ['ci'], isGap: true },
      { id: 'blocked', title: '外部冲突', source: 'project-extra', pillar: 'ci', timings: ['ci'], isGap: true, forceOverwriteBlocked: true },
    ],
  };
}

class Element extends EventTarget {
  children = [];
  dataset = {};
  style = {};
  value = '';
  textContent = '';
  classList = { toggle() {} };
  constructor(tag) { super(); this.tag = tag; }
  dispatch(type) { this.dispatchEvent(new Event(type)); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this.textContent = ''; }
  setAttribute(name, value) { this[name] = value; }
  scrollIntoView() { this.scrolled = true; }
  showModal() { this.open = true; }
  close(value) { this.open = false; this.returnValue = value; this.dispatch('close'); }
  get text() { return this.textContent + this.children.map(child => child.text ?? child).join(' '); }
  querySelector(tag) { return this.all().find(child => child.tag === tag); }
  all() { return [this, ...this.children.flatMap(child => child instanceof Element ? child.all() : [])]; }
}

// Only local mock responses are allowed. Include delayed responses to reproduce actual navigation races.
function client({ query = '', quality = false, respond = () => undefined } = {}) {
  const location = new URL('http://localhost/xieshu/repo-governance/' + query);
  const elements = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, new Element('div')]));
  const get = id => elements.get(id);
  const buttons = ['tab', 'source-filter', 'layout-mode'].flatMap(key =>
    [...html.matchAll(new RegExp(`data-${key}="([^"]+)"`, 'g'))].map(([, value]) => {
      const button = new Element('button');
      button.dataset[key.replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
      return button;
    }));
  const nodes = () => [...buttons, ...[...elements.values()].flatMap(el => el.all())];
  const find = (field, value) => nodes().filter(el => el.dataset[field] && (!value || el.dataset[field] === value));
  const calls = [];
  let navigate;
  const history = {
    replaceState(state, _, url) { this.state = state; location.href = url.href; },
    pushState(state, _, url) { this.replaceState(state, _, url); },
  };
  runInNewContext(source, {
    URL, URLSearchParams, location, history,
    addEventListener(event, callback) { if (event === 'popstate') navigate = callback; },
    document: {
      getElementById(id) { return get(id) ?? nodes().find(el => el.id === id); },
      createElement: tag => new Element(tag),
      createTextNode: String,
      querySelector: () => quality ? { dataset: { qualityUrl: '/xieshu/quality/' } } : null,
      querySelectorAll(selector) {
        const match = selector.match(/^\[data-([a-z-]+)\]$/);
        return match ? find(match[1].replace(/-([a-z])/g, (_, char) => char.toUpperCase())) : [];
      },
    },
    async fetch(path, options = {}) {
      const url = new URL(path, location);
      const repository = url.searchParams.get('repository');
      const body = options.body && JSON.parse(options.body);
      calls.push({ path, body });
      const reply = respond(path, repository, body);
      if (reply !== undefined) return reply;
      if (path === './api/service') return ok({});
      if (path === './api/overview') return ok({ repositories: [detail(alpha), detail(beta)], counts: { total: 2, healthy: 1, unknown: 1 } });
      if (path.startsWith('./api/detail?')) return ok(detail(repository));
      return { ok: false, status: 503, json: async () => ({ error: '模拟未连接' }) };
    },
  });
  return {
    get, find, calls, location,
    click: id => get(id).dispatch('click'),
    enter: repo => find('repository', repo)[0].querySelector('button').dispatch('click'),
    go(search) { location.search = search; void navigate(); },
    posts: () => calls.filter(c => c.body).map(c => c.body),
  };
}

test('切仓乱序、错误仓名及空详情均不能写到其他仓库，重试只查原目标', async () => {
  const first = Promise.withResolvers();
  let response;
  const app = client({ respond(path, repo) {
    if (path.startsWith('./api/detail?')) return repo === alpha ? first.promise : response;
  } });
  await settle();
  app.get('repo-search').value = 'TEAM/';
  app.get('repo-search').dispatch('input');
  app.get('repo-status').value = 'healthy';
  app.get('repo-status').dispatch('change');
  assert.deepEqual(app.find('repository').map(row => row.dataset.repository), [alpha]);
  app.click('btn-reset-filters');
  app.enter(alpha);
  assert.equal(app.get('btn-entry-local-sync').disabled, true);
  app.click('btn-entry-local-sync');
  app.enter(beta);
  await settle();
  first.resolve(ok(detail(alpha)));
  await settle();
  assert.equal(app.location.searchParams.get('repository'), beta);
  assert.equal(app.get('detail-repo-name').textContent, beta);
  assert.match(app.get('detail-ci-cache').textContent, /命中.*未验真/);
  for (const payload of [detail(alpha), {}, null]) {
    response = ok(payload);
    app.click('btn-reload');
    await settle();
    assert.equal(app.get('detail-section').hidden, true);
    assert.equal(app.get('detail-recovery').hidden, false);
    app.click('btn-entry-local-sync');
    app.get('policy-form').dispatch('submit');
    app.click('btn-sync-user-injection');
    assert.deepEqual(app.posts(), []);
  }
  response = ok(detail(beta));
  app.click('btn-retry-detail');
  await settle();
  assert.equal(app.get('detail-section').hidden, false);
  assert.equal(app.get('detail-repo-name').textContent, beta);
  assert.ok(!app.calls.some(c => c.path.includes('/quality/')));
});

test('同项跨泳道同步，隐藏项禁预览和派工，完整范围确认可取消，刷新只保留同版本有效项', async () => {
  let payload = detail(alpha);
  const app = client({ query: '?repository=team%2Falpha&pillar=test', respond(path) {
    if (path.startsWith('./api/detail?')) return ok(structuredClone(payload));
  } });
  await settle();
  assert.equal(app.find('pillarGroup', 'test')[0].scrolled, true);
  assert.equal(app.find('pillarGroup').length, 2);
  app.find('layoutMode', 'timings')[0].dispatch('click');
  assert.equal(app.find('timingLane').length, 3);
  const boxes = app.find('gapId', 'gate:test');
  boxes[0].checked = true;
  boxes[0].dispatch('change');
  assert.deepEqual(boxes.map(box => box.checked), [true, true, true]);
  app.find('sourceFilter', 'project-extra')[0].dispatch('click');
  assert.match(app.get('selected-count').textContent, /隐藏 1 项/);
  for (const id of ['btn-entry-issue', 'btn-entry-orca']) {
    assert.equal(app.get(id).disabled, true);
    app.click(id);
    await settle();
  }
  assert.deepEqual(app.posts(), []);
  app.click('btn-select-all-gaps');
  app.click('btn-remove-hidden');
  assert.match(app.get('selected-count').textContent, /1 项/);
  assert.equal(app.get('btn-entry-orca').disabled, false);
  app.find('sourceFilter', 'all')[0].dispatch('click');
  app.click('btn-select-all-gaps');
  app.find('sourceFilter', 'selected')[0].dispatch('click');
  app.click('btn-entry-orca');
  assert.match(app.get('confirm-context').textContent, /team\/alpha.*a{40}.*2 项/);
  assert.match(app.get('confirm-items').text, /gate:test.*gate:extra/);
  assert.doesNotMatch(app.get('confirm-items').text, /blocked/);
  app.get('confirm-action').close('cancel');
  await settle();
  assert.deepEqual(app.posts(), []);
  app.click('btn-entry-orca');
  app.get('confirm-action').close('confirm');
  await settle();
  assert.deepEqual(app.posts().map(row => row.itemIds), [['gate:test', 'gate:extra']]);
  assert.equal(app.posts()[0].repository, alpha);
  assert.equal(app.posts()[0].commitSha, sha);
  app.click('btn-reload');
  assert.equal(app.get('btn-entry-orca').disabled, true);
  await settle();
  assert.match(app.get('selected-count').textContent, /2 项/);
  payload.items[0].isGap = false;
  app.click('btn-reload');
  await settle();
  assert.match(app.get('selected-count').textContent, /1 项/);
  payload.commitSha = 'b'.repeat(40);
  app.click('btn-reload');
  await settle();
  assert.match(app.get('selected-count').textContent, /0 项/);
  assert.match(app.get('status-banner').textContent, /已移除/);
});

test('本机操作仅接受当前仓的已确认计划，提交中防重，导航变化立即取消待应用计划', async () => {
  const plan = { repository: beta, scope: 'project', items: [], planId: 'c'.repeat(64) };
  const app = client({ query: '?repository=team%2Falpha', respond(path, repo, body) {
    if (body?.action === 'injection-plan') return ok({ plan: structuredClone(plan) });
  } });
  await settle();
  app.click('btn-entry-local-sync');
  app.click('btn-entry-local-sync');
  assert.equal(app.get('btn-save-policy').disabled, true);
  await settle();
  assert.match(app.get('notice-banner').textContent, /目标不符/);
  plan.repository = alpha;
  app.click('btn-entry-local-sync');
  await settle();
  assert.equal(app.get('confirm-action').open, true);
  app.go('?repository=team%2Fbeta');
  await settle();
  assert.equal(app.get('confirm-action').open, false);
  assert.equal(app.get('detail-repo-name').textContent, beta);
  plan.repository = beta;
  app.click('btn-entry-local-sync');
  await settle();
  app.get('confirm-action').close('confirm');
  await settle();
  assert.deepEqual(app.posts().map(row => [row.action, row.repository]), [
    ['injection-plan', alpha], ['injection-plan', alpha], ['injection-plan', beta], ['injection-apply', beta],
  ]);
});

function verifiedRun(repository,runId,extras = {}) {
  return {repository, status: 'ready', runId, headSha:sha, hasReports:true,
    mainline:{repository, branch:'trunk', headSha:sha, observedAt:'2026-12-01T00:00:00.000Z', status:'verified'},
    ...extras};
}

test('联装时区分受管、仅有报告和目录异常，按仓只读摘要隔离乱序响应与工作树修改', async () => {
  const local = [
    {repository:'local/App',status:'local',hasReports:true,counts:{development:1},
      tracking:{developingCount:1,failedDevCount:1,localStatus:'unknown'}},
    {repository:'local/app',status:'local',hasReports:true,counts:{experiment:1}},
  ];
  for (const rows of [local,local.toReversed()]) {
    const roster = client({quality:true,respond(path) {
      if (path.endsWith('/api/projects')) return ok({projects:[...rows,verifiedRun('Team/Alpha','r1')],issues:0});
    }});
    await settle();
    const items = roster.get('quality-projects').all().filter(e=>e.tag==='li');
    assert.equal(items.length,2);
    assert.match(items.find(e=>e.text.includes('local/App')).text,/开发 1.*失败 1/);
    assert.match(items.find(e=>e.text.includes('local/app')).text,/试验 1/);
    assert.doesNotMatch(items.find(e=>e.text.includes('local/app')).text,/失败 1/);
    assert.match(roster.find('reportRepo',alpha)[0].text,/主线已采集/);
  }
  const pending = Promise.withResolvers();
  const projects = [verifiedRun(alpha,'run-1',{hasBaseline:true}),
    { repository: 'local/demo', status:'local', hasReports:true, counts:{legacy:1} },
    { repository: 'other/empty', status:'empty', hasReports:false }];
  const app = client({ quality: true, respond(path, repo) {
    if (path.endsWith('/api/projects')) return ok({ projects, issues: 0 });
    if (!path.startsWith('/xieshu/quality/api/summary?')) return;
    if (repo === alpha) return pending.promise;
    return ok(verifiedRun(beta,'run-3',{ available: true, dirty: true, baseline: { version: 2 },
      summary: { critical: 3, criticalPassed: 1, failed: 1, gap: 0, unknown: 1, changed: 1 } }));
  } });
  await settle();
  assert.match(app.get('quality-projects').text, /仅有测试报告的项目（1）.*local\/demo.*本地项目.*未分类/);
  assert.match(app.get('quality-projects').text, /other\/empty.*未采集/);
  assert.equal(app.find('repository').length, 2);
  assert.match(app.find('reportRepo', alpha)[0].text, /主线已采集/);
  assert.match(app.find('reportRepo', beta)[0].text, /暂无报告/);
  app.enter(alpha);
  await settle();
  app.go('?repository=team%2Fbeta');
  await settle();
  pending.resolve(ok(verifiedRun(alpha,'old',{available:false})));
  await settle();
  assert.match(app.get('quality-summary').text, /本地修改/);
  assert.doesNotMatch(app.get('quality-summary').text, /已验证|同一提交|old/);
  assert.doesNotMatch(app.get('quality-link').href, /run=|alpha/);
  assert.equal(app.get('detail-takeover-badge').textContent, '不可达');
  assert.deepEqual(app.posts(), []);
});

test('缺基线、缺采集、只读接口失败及错误仓库回执均不能补成零通过或沿用旧证据', async () => {
  let index = ok({ projects: [verifiedRun(alpha,'baseline-missing',{hasBaseline:false})], issues: 0 });
  let summary = ok(verifiedRun(alpha,'baseline-missing',{available:false}));
  const app = client({ quality: true, respond(path) {
    if (path.endsWith('/api/projects')) return index;
    if (path.startsWith('/xieshu/quality/api/summary?')) return summary;
  } });
  await settle();
  assert.match(app.find('reportRepo', alpha)[0].text, /缺业务基线/);
  assert.match(app.find('reportRepo', beta)[0].text, /暂无报告/);
  index = ok({projects:[verifiedRun(alpha,'ok'),{repository:beta,status:'incomplete'}],issues:1,directoryIssues:0});
  app.click('btn-reload');
  await settle();
  assert.match(app.find('reportRepo', alpha)[0].text, /主线已采集/);
  assert.match(app.find('reportRepo', beta)[0].text, /记录不完整/);
  index = ok({ projects: [], issues: 1 });
  app.click('btn-reload');
  await settle();
  assert.match(app.find('reportRepo', beta)[0].text, /记录不完整/);
  index = null;
  app.click('btn-reload');
  await settle();
  assert.match(app.find('reportRepo', beta)[0].text, /不可用/);
  assert.match(app.get('overview-summary').text, /受管仓总数 2/);
  app.enter(alpha);
  await settle();
  assert.match(app.get('quality-summary').text, /暂无可用保护基线/);
  assert.match(app.get('quality-link').href, /run=baseline-missing/);
  summary = ok({ repository: beta, runId: 'wrong', available: true });
  app.click('btn-reload');
  await settle();
  assert.match(app.get('quality-summary').text, /不可用/);
  assert.doesNotMatch(app.get('quality-link').href, /run=|beta/);
  assert.equal(app.get('detail-takeover-badge').textContent, '健康');
  assert.deepEqual(app.posts(), []);
});

test('治理名册与详情仅采信远程主线同提交的测试，缺证时只提供查仓入口', async () => {
  const ready = verifiedRun(alpha,'exact',{available:true,hasBaseline:true,baseline:{version:2},counts:{mainline:2,development:3},
    tracking:{localBranch:'trunk',localStatus:'synced',localObservedAt:'2026-12-10T04:00:00.000Z',checkedAt:'2026-12-11T04:00:00.000Z'},
    summary:{critical:3,criticalPassed:1,failed:1,gap:0,unknown:1,changed:1}});
  let row=ready;
  const app=client({quality:true,respond(path) {
    if (path.endsWith('/api/projects')) return ok({projects:[row],issues:0});
    if (path.startsWith('/xieshu/quality/api/summary?')) return ok(row);
  }});
  await settle();
  assert.match(app.find('reportRepo',alpha)[0].text,/主线已采集.*主线 2.*开发 3/);
  app.enter(alpha);
  await settle();
  assert.match(app.get('quality-summary').text, /trunk.*2026-12-01.*已验证 1 \/ 3.*变更待核实 1.*基线 2.*同一提交/);
  assert.match(app.get('quality-summary').text,/本地主线 trunk .*检出采集 2026-12-10.*任务同步 2026-12-11/);
  assert.match(app.find('reportRepo',alpha)[0].text,/检出采集 2026-12-10/);
  assert.equal(app.get('quality-link').href,'/xieshu/quality/#tab=business&repo=team%2Falpha&run=exact');
  for (const [change,reason] of [
    [{status:'missing',counts:{mainline:2,development:1,pr:1,experiment:3,legacy:4}},/当前提交缺报告.*历史主线.*开发.*PR.*试验.*未分类/],
    [{status:'unavailable'},/核对失败/],
    [{status:'unverified'},/未核对/],
    [{status:'incomplete',issues:1},/记录不完整/],
    [{status:undefined},/不可用/],
    [{headSha:'d'.repeat(40)},/提交不符/],
    [{mainline:{...ready.mainline,repository:beta}},/不可用/],
  ]) {
    row={...ready,...change};
    app.click('btn-reload');
    await settle();
    assert.match(app.get('quality-summary').text,reason);
    assert.doesNotMatch(app.get('quality-summary').text,/已验证|同一提交|exact/);
    assert.equal(app.get('quality-link').href,'/xieshu/quality/#tab=business&repo=team%2Falpha');
  }
  assert.deepEqual(app.posts(),[]);
});

test('不可达或不完整的提交禁止派工和项目级本机修复，文档派工核对自己的提交', async () => {
  const info = detail(alpha);
  info.items[0].actionCategory = 'local-fix';
  info.items[0].localFixAction = 'git-hooks-install';
  info.documentGovernance = { baseSha: 'short', actionableItems: [{ id: 'docs:1', title: '待治理', selectable: true }] };
  const app = client({ respond(path) {
    if (path.startsWith('./api/detail?')) return ok(structuredClone(info));
  } });
  for (const patch of [{ commitSha: '' }, { commitSha: 'a'.repeat(39) }, { commitSha: sha, repoReachable: false }]) {
    Object.assign(info, patch);
    app.go('?repository=team%2Falpha');
    await settle();
    app.click('btn-select-all-gaps');
    assert.match(app.get('selected-count').text, /不可达|完整的 40 位/);
    for (const id of ['btn-entry-orca', 'btn-entry-local-sync']) {
      assert.equal(app.get(id).disabled, true);
      app.click(id);
      await settle();
    }
    app.find('projectWrite')[0].dispatch('click');
    await settle();
    assert.ok(!app.get('confirm-action').open);
  }
  info.repoReachable = true;
  app.go('?repository=team%2Falpha&tab=docs');
  await settle();
  app.click('btn-docs-select-all');
  assert.match(app.get('docs-selected-count').text, /文档基准 SHA/);
  assert.equal(app.get('btn-docs-entry-orca').disabled, true);
  app.click('btn-docs-entry-orca');
  await settle();
  assert.ok(!app.get('confirm-action').open);
  assert.deepEqual(app.posts(), []);
  info.documentGovernance.baseSha = 'b'.repeat(40);
  app.click('btn-reload');
  await settle();
  app.click('btn-docs-select-all');
  app.click('btn-docs-entry-orca');
  assert.match(app.get('confirm-context').text, /b{40}/);
  app.get('confirm-action').close('confirm');
  await settle();
  assert.equal(app.posts()[0].commitSha, 'b'.repeat(40));
});

test('控制端回执超时后按仓保存策略与豁免原件，切仓、改表单及反向决定均不替换原请求', async () => {
  let recovered = false;
  const app = client({ query: '?repository=team%2Falpha', respond(path, repo, body) {
    if (path.startsWith('./api/detail?')) return ok({ ...detail(repo), waivers: [{ id: 'w1', status: 'pending' }] });
    if (body && recovered) return ok({ binding: { revision: 1 }, waiver: { status: 'approved' } });
    if (body && repo !== 'team/beta') return { ok: false, status: path.includes('approve') ? 502 : 503,
      json: async () => ({ code: path.includes('approve') ? 'bad-response' : 'control-end-unavailable' }) };
    if (body) return { ok: false, status: 503, json: async () => ({ code: 'control-end-timeout' }) };
  } });
  await settle();
  app.get('policy-tier').value = 'strict';
  app.get('policy-form').dispatch('submit');
  await settle();
  assert.equal(app.get('btn-save-policy').disabled, true);
  assert.match(app.get('pending-control').text, /仅可按原操作键核对原请求.*strict/);
  app.get('policy-tier').value = 'observe';
  app.get('policy-form').dispatch('submit');
  await settle();
  const [approve, reject] = app.get('waiver-list').all().filter(el => el.tag === 'button');
  approve.dispatch('click');
  await settle();
  reject.dispatch('click');
  await settle();
  assert.equal(app.posts().length, 2);
  const [oldBinding, oldWaiver] = app.calls.filter(c => c.body);
  assert.match(oldWaiver.path, /w1\/approve$/);
  app.go('?repository=team%2Fbeta');
  await settle();
  assert.equal(app.get('pending-control').hidden, true);
  assert.equal(app.get('btn-save-policy').disabled, false);
  app.get('policy-form').dispatch('submit');
  await settle();
  app.get('waiver-list').querySelector('button').dispatch('click');
  await settle();
  assert.equal(new Set(app.posts().map(row => row.operationKey)).size, 4);
  app.go('?repository=team%2Falpha');
  await settle();
  assert.equal(app.get('btn-save-policy').disabled, true);
  assert.match(app.get('pending-control').text, /team\/alpha.*strict.*批准豁免 w1/);
  app.find('retryControl', 'binding')[0].dispatch('click');
  await settle();
  app.find('retryControl', 'approve')[0].dispatch('click');
  await settle();
  assert.deepEqual(app.calls.filter(c => c.body).slice(4), [oldBinding, oldWaiver]);
  recovered = true;
  app.find('retryControl', 'binding')[0].dispatch('click');
  await settle();
  assert.equal(app.get('btn-save-policy').disabled, false);
  assert.equal(app.find('retryControl', 'binding').length, 0);
  assert.equal(app.find('retryControl', 'approve').length, 1);
  app.find('retryControl', 'approve')[0].dispatch('click');
  await settle();
  assert.equal(app.get('pending-control').hidden, true);
  assert.deepEqual(app.calls.filter(c => c.body).slice(6), [oldBinding, oldWaiver]);
});

test('治理规则仅定位同仓同版的业务回执，原工单分列复核、豁免和复测状态', async () => {
  const binding = {template:'node-js-ts@1',revision:3};
  const digest = 'b'.repeat(64);
  const catalogDigest = 'c'.repeat(64);
  const baselineDigest = 'd'.repeat(64);
  const host = {...detail(alpha),binding,
    waivers:[{repository:alpha,id:'waiver-42',gateId:'test',status:'approved',expiresAt:'2099-01-01T00:00:00.000Z'}]};
  const links = {repository:alpha,headSha:sha,runId:'bound',binding:{...binding},digest,catalogDigest,baselineDigest,
    rules:[{id:'gate:test',requirements:2,caseCount:3}],
    tickets:[{number:42,ruleIds:['gate:test'],waiverId:'waiver-42',originalRunId:'before',retest:'failed',
      review:{status:'reviewed',expiresAt:'2099-01-01T00:00:00.000Z',evidenceDigest:'e'.repeat(64)}}]};
  const summary = verifiedRun(alpha,'bound',{catalogDigest,baseline:{version:1,digest:baselineDigest},
    available:true,summary:{critical:1,criticalPassed:0,failed:1},ruleLinks:links});
  const query = '?' + new URLSearchParams({repository:alpha,rule:'gate:test',qualityRun:'bound',mapping:digest});
  const app = client({query,quality:true,respond(path) {
    if (path.startsWith('./api/detail?')) return ok(structuredClone(host));
    if (path.startsWith('/xieshu/quality/api/summary?')) return ok(structuredClone(summary));
  }});
  await settle();
  const item = () => app.find('itemId','gate:test')[0];
  assert.equal(item().scrolled,true);
  assert.match(item().text,/关联业务要求 2 项.*用例 3 条.*原工单 #42.*验证失败.*本地复核通过.*原件已批准/);
  assert.match(app.get('status-banner').text,/已定位 gate:test/);
  assert.equal(app.find('qualityRule','gate:test')[0].href,
    '/xieshu/quality/#tab=business&repo=team%2Falpha&run=bound&rule=gate%3Atest&mapping='+digest);
  assert.equal(app.find('qualityRule','gate:extra').length,0);
  host.waivers[0].gateId='extra';
  app.click('btn-reload');
  await settle();
  assert.match(item().text,/无同仓同门禁原件/);
  assert.doesNotMatch(item().text,/原件已批准/);
  host.waivers[0].gateId='test';
  host.waivers[0].expiresAt='2001-01-01T00:00:00.000Z';
  app.click('btn-reload');
  await settle();
  assert.match(item().text,/治理豁免 · 已过期/);
  for (const change of [
    {binding:{...binding,revision:4}}, {catalogDigest:'f'.repeat(64)}, {baselineDigest:'0'.repeat(64)},
    {runId:'not-bound'}, {headSha:'f'.repeat(40)}, {repository:beta}, {digest:'0'.repeat(64)},
  ]) {
    summary.ruleLinks = {...links,...change};
    app.click('btn-reload');
    await settle();
    assert.equal(app.find('qualityRule').length,0);
    assert.match(app.get('quality-summary').text,/失效或版本不符/);
    assert.equal(item().scrolled,undefined);
  }
  summary.ruleLinks=links;
  app.go(query + '&rule=gate%3Aextra');
  await settle();
  assert.equal(app.find('qualityRule').length,0);
  assert.deepEqual(app.posts(),[]);
});

test('全仓门禁执行图能切换入口、回读直链，切仓后不沿用上仓依赖', async () => {
  const gateFlow = {
    hooks: ['pre-push'], warnings: [],
    workflows: [{ file: '.github/workflows/pr.yml', pr: true, queue: false,
      jobs: [{ id: 'verify', commands: ['npm test'] }] }],
    routes: [
      { command: 'npm test', runner: 'scripts/run.mjs', tasks: ['Node 单测'],
        checks: [{ id: 'test', file: 'scripts/check-architecture.mjs' }],
        modules: [{ file: 'scripts/source-layers.mjs', users: ['test'] }] },
      { command: 'npm run check:types', tasks: ['TypeScript 类型检查'], checks: [], modules: [] },
    ],
  };
  const app = client({ respond(path, repo) {
    if (path.startsWith('./api/detail?')) return ok({ ...detail(repo), repoReachable: repo === alpha,
      gateFlow: repo === alpha ? gateFlow : null });
  } });
  await settle();
  app.find('repository', alpha)[0].all().find(node => node.className?.includes('rg-open-flow')).dispatch('click');
  await settle();
  assert.equal(app.location.searchParams.get('tab'), 'flow');
  assert.equal(app.get('tab-panel-flow').hidden, false);
  assert.equal(app.get('tab-panel-mechanical').hidden, true);
  const body = app.get('gate-flow');
  assert.match(body.text, /pre-push.*pr.yml.*npm test.*run.mjs.*架构边界.*source-layers.mjs/);
  assert.doesNotMatch(body.text, /合并队列/);
  const select = body.querySelector('select');
  select.value = '1';
  select.dispatch('change');
  assert.match(body.text, /TypeScript 类型检查/);
  assert.doesNotMatch(body.text, /source-layers/);
  app.go('?repository=team%2Fbeta&tab=flow');
  await settle();
  assert.match(body.text, /源仓不可达/);
  assert.doesNotMatch(body.text, /run.mjs/);
  assert.deepEqual(app.posts(), []);
});

test('七个速览卡分别进入本类执行图，保留勾选并区分清单时机、工作流和核验依据', async () => {
  const pillars = ['typed-api', 'typecheck', 'lint', 'architecture', 'hook', 'test', 'ci'].map(id =>
    ({ id, label: id, shortLabel: id }));
  const items = pillars.map(({ id }) => ({
    id: 'gate:' + id, title: '治理项-' + id, pillar: id, detail: '依据-' + id,
    status: 'missing', timings: ['pr-ci'], isGap: true,
  }));
  items.push({ ...items[3], id: 'slot:arch', title: '缺少架构规则', detail: '应补齐槽位' });
  const app = client({ query: '?repository=team%2Falpha', respond(path) {
    if (path.startsWith('./api/detail?')) return ok({ ...detail(alpha), pillars, pillarCards: pillars, items,
      timings: [{ id: 'pr-ci', label: 'PR 核验' }],
      manifest: { gates: [{ id: 'architecture', testFiles: ['test/arch.mjs'] }],
        ciBindings: [{ workflow: '.github/workflows/cloud.yml', job: 'static', gates: ['architecture'] }] },
      gateFlow: { hooks: [], warnings: [], workflows: [{ file: '.github/workflows/cloud.yml', jobs: [], pr: true, queue: true }],
        routes: [{ command: 'npm test', tasks: [], checks: [{ id: 'architecture' }],
          modules: [{ file: 'scripts/shared.mjs', users: ['architecture'] }] }] },
    });
  } });
  await settle();
  const box = app.find('gapId', 'gate:test')[0];
  box.checked = true;
  box.dispatch('change');
  const body = app.get('gate-flow');
  assert.equal(app.find('openFlow').length, 7);
  for (const { id } of pillars) {
    app.find('openFlow', id)[0].dispatch('click');
    assert.equal(app.location.searchParams.get('pillar'), id);
    assert.equal(app.get('tab-panel-flow').hidden, false);
    assert.equal(app.find('flowScope', id)[0]['aria-pressed'], 'true');
    assert.ok(body.text.includes('依据-' + id));
    if (id !== 'architecture') assert.doesNotMatch(body.text, /cloud.yml|shared.mjs|依据-architecture/);
    app.find('tab', 'mechanical')[0].dispatch('click');
    assert.equal(box.checked, true);
  }
  app.go('?repository=team%2Falpha&tab=flow&pillar=architecture');
  await settle();
  assert.equal(app.get('tab-panel-flow').hidden, false);
  assert.match(body.text, /PR 核验.*cloud.yml.*合并队列.*npm test.*shared.mjs.*依据-architecture.*arch.mjs/);
  const selector = app.find('flowItems', 'architecture')[0];
  selector.value = '1';
  selector.dispatch('change');
  assert.match(body.text, /待核对.*应补齐槽位/);
  assert.doesNotMatch(body.text, /cloud.yml|shared.mjs/);
  app.find('flowScope', 'all')[0].dispatch('click');
  assert.equal(app.location.searchParams.has('pillar'), false);
  assert.deepEqual(app.posts(), []);
});

test('门禁执行图分时机显示依赖、告警、上游阻塞与手动专项', async () => {
  const plans = ['local-ci', 'pr-ci', 'merge-queue'].map((timing, i) => ({
    timing, command: 'npm test', hasReceipt: true, ok: false, problems: [],
    steps: [{ id: 'test', level: 2, scope: ['本机单测', '严格打包', '队列单测'][i],
      status: ['blocked', 'warn', 'missing'][i], needs: ['build'], entry: 'main', advisory: i === 1 }],
    manual: i === 0 ? [{ command: 'npm run verify', scope: '隔离验证' }] : [],
  }));
  const app = client({ respond(path, repo) {
    if (path.startsWith('./api/detail?')) return ok({ ...detail(repo), gatePlans: plans,
      gateFlow: { hooks: [], routes: [], warnings: [], workflows: [] } });
  } });
  await settle();
  app.go('?repository=team%2Falpha&tab=flow');
  await settle();
  const body = app.get('gate-flow');
  assert.match(body.text, /上游阻塞.*本机单测.*build.*隔离验证/);
  app.find('timing', 'pr-ci').find(n => n.className?.includes('rg-chip')).dispatch('click');
  assert.match(body.text, /告警.*严格打包/);
  assert.doesNotMatch(body.text, /隔离验证/);
  app.find('timing', 'merge-queue').find(n => n.className?.includes('rg-chip')).dispatch('click');
  assert.match(body.text, /待取证.*队列单测/);
  assert.deepEqual(app.posts(), []);
});

test('项目生命周期区分重测和首轮，跳转按时机执行图，接入目录只链接仓内文件', async () => {
  const app = client({ query: '?repository=team%2Falpha&tab=flow&flowView=lifecycle', respond(path, repo) {
    if (path.startsWith('./api/detail?')) return ok({ ...detail(repo),
      ciReceipt: { verified: true }, gateFlow: { hooks: ['pre-commit'], workflows: [], routes: [], warnings: [],
        entryFiles: [{ file: 'docs/gate-plan.json', roles: ['执行计划'], exists: true },
          { file: 'scripts/missing.mjs', roles: ['检查实现'], exists: false }] },
      gatePlans: ['local-ci','pr-ci','merge-queue'].map(timing => ({ timing, command: 'node tests.mjs',
        attempt: 2, ok: timing === 'pr-ci', manual: [], problems: [], hasReceipt: timing === 'pr-ci',
        steps: [{ id: 'test', level: 1, scope: '单测', status: 'pass', needs: [], entry: 'unit' }] })),
    });
  } });
  await settle();
  const box = app.get('gate-flow');
  assert.match(box.text, /编码.*pre-commit.*本机验收.*未发现 pre-push.*暂无首轮实证.*第 2 次已核验.*合并队列.*部署验收/);
  app.find('stagePlan', 'pr-ci')[0].dispatch('click');
  assert.equal(app.location.searchParams.get('timing'), 'pr-ci');
  assert.match(box.text, /1\/1 通过 · 已核验/);
  app.find('flowView', 'tree')[0].dispatch('click');
  assert.match(box.text, /docs\/.*gate-plan.json.*missing.mjs.*本机缺失.*gate-report.json/);
  assert.deepEqual(box.all().filter(n => n.tag === 'a').map(n => n.href),
    ['https://github.com/team/alpha/blob/' + sha + '/docs/gate-plan.json']);
  assert.deepEqual(app.posts(), []);
});
