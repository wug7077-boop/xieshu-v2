import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewPanel, auditPanel, registrationPanel, servicesPanel } from '../packages/quality-center/client/portfolio.js';
import { portfolioOverview } from '../packages/quality-center/client/governance.js';

test('跨项目总览按记录顺序选择各仓最新轮次，同一时间取运行号升序首项', () => {
  const row = (repository, runId, startedAt = '2026-12-10T00:00:00Z') => ({
    runId, startedAt, catalog: {repository, components: [], cases: [], behaviors: []},
    files: [], dependencies: [],
  });
  const {projects} = portfolioOverview([
    row('org/a', 'c'), row('org/b', 'd'), row('org/a', 'a', '2026-12-09T00:00:00Z'),
    row('org/a', 'b'), row('org/b', 'e'),
  ]);
  assert.deepEqual(Object.fromEntries(projects.map(({snapshot}) => [snapshot.catalog.repository, snapshot.runId])),
    {'org/a': 'b', 'org/b': 'd'});
});

test('项目总览将复测入口定位到消费仓的具体轮次，接口版本只作为各自的证据', () => {
  const project = (repository, runId) => ({
    snapshot: {catalog: {repository, components: [], cases: []}, runId, headSha: 'a'.repeat(40),
      startedAt: '2026-12-14T00:00:00Z'},
    audit: {templates: ['plugin'], categories: [], findings: []},
  });
  const output = overviewPanel({
    projects: [project('a/service', 'server-1'), project('a/client', 'client-2')],
    shared: [{key: 'read.temp', providers: [
      {repository: 'a/service', componentId: 'source', version: '2.0'},
    ], consumers: [
      {repository: 'a/client', componentId: 'reader', version: '1.0', optional: true, caseIds: ['read']},
    ]}],
  });
  assert.match(output, /a\/service.*read\.temp.*a\/client/s);
  assert.match(output, /2\.0.*1\.0.*可选.*1 条/s);
  assert.match(output, /data-action="consumer" data-value="\[&quot;a\/client&quot;,&quot;client-2&quot;,&quot;reader&quot;\]"/);
  assert.match(output, /data-action="portfolioCase" data-value="\[&quot;a\/client&quot;,&quot;client-2&quot;,&quot;read&quot;\]"/);
  assert.match(output, /data-action="portfolioRun" data-value="\[&quot;a\/client&quot;,&quot;client-2&quot;\]"/);
});

test('选定分类和追踪状态后只展示相符问题，保留原始证据、负责人和修复建议', () => {
  const audit = {
    templates: ['node', 'plugin'],
    categories: [{id: 'source', title: '源代码', status: 'review'}, {id: 'test', title: '测试框架', status: 'unknown'}],
    findings: [
      {id: 'mapping.1', category: 'source', state: 'tracked', message: '缺少声明 <script>', subject: 'driver',
        owner: 'QA', ticket: 'BUG-123', action: '填写源码路径'},
      {id: 'mapping.2', category: 'source', state: 'resolved', message: '前一轮缺失'},
      {id: 'test.1', category: 'test', state: 'tracked', message: '用例待补'},
    ],
  };
  const output = auditPanel(audit, new URLSearchParams('category=source&finding=tracked'));
  assert.match(output, /mapping\.1/);
  assert.match(output, /缺少声明 &lt;script&gt;/);
  assert.match(output, /QA.*BUG-123/);
  assert.match(output, /填写源码路径/);
  assert.doesNotMatch(output, /前一轮缺失|用例待补|<script>/);
  const past = auditPanel(audit, new URLSearchParams('finding=resolved'));
  assert.match(past, /前一轮缺失/);
  assert.doesNotMatch(past, /填写源码路径|用例待补/);
});

test('接口联动显示提供方、使用方和所选复测建议，配置存在仍不能推断组件已加载', () => {
  const catalog = {
    components: [{id: 'data', title: '数据源'}, {id: 'reader', title: '读取插件'}],
    contracts: [{id: 'read.temp', providerId: 'data', consumers: [{componentId: 'reader'}]}],
  };
  const assemblies = [{id: 'demo', host: 'DSH', profile: 'production', configured: true,
    paths: ['cordis.patch.yml'], members: [
      {componentId: 'data', status: 'loaded', evidence: 'events/1 <onload>'},
      {componentId: 'reader', status: 'unknown'},
    ]}];
  const output = servicesPanel(catalog, assemblies, 'read.temp', id => '复测建议 ' + id);
  assert.match(output, /数据源.*data-action="contract".*read\.temp.*读取插件.*复测建议 read\.temp/s);
  assert.match(output, /DSH.*production.*cordis\.patch\.yml/s);
  assert.match(output, /数据源.*已加载.*events\/1 &lt;onload&gt;.*读取插件.*待验证/s);
  assert.doesNotMatch(output, /<onload>/);
  const old = servicesPanel({}, [], 'retired', assert.fail);
  assert.match(old, /本轮未登记/);
});

test('跨项目通过数保留未取证用例，同名用例按仓库分别计数', () => {
  const projects = ['org/one', 'org/two'].map((repository, i) => ({
    snapshot: {catalog: {repository, components: [], cases: [{id: 'same'}]}, runId: 'run-1',
      files: i ? [] : [{success: true, results: [{id: 'same', status: 'pass'}]}]},
    audit: {templates: [], categories: [], findings: [{state: i ? 'tracked' : 'resolved'}]},
  }));
  const output = overviewPanel({projects, shared: []});
  assert.match(output, /用例通过.*?<strong>1 \/ 2<\/strong>/s);
  assert.match(output, /待处理项.*?<strong>1<\/strong>/s);
});

test('文件失败时单例 pass 不计入总览已通过数量', () => {
  const snapshot = {catalog:{repository:'org/check',cases:[{id:'x'}],components:[]},runId:'case-1',
    files:[{success:false,results:[{id:'x',status:'pass'}]}]};
  const html=overviewPanel({projects:[{snapshot,audit:{templates:[],categories:[],findings:[]}}],shared:[]});
  assert.match(html,/用例通过.*?<strong>0 \/ 1<\/strong>/s);
  assert.match(html,/运行文件失败/);
});

function registrationFixture(status) {
  const delta = {added:[], removed:[]};
  return {
    previous:status === 'initial' ? null : {runId:'before-<old>'},
    changes:status === 'initial' ? null : {components:delta,behaviors:delta,cases:delta},
    scope:{sourceCount:0,testCount:1,selectorCount:3,missingSelectors:1,runtimeSelectorIds:[],warnings:[]},
    groups:{mapping:[],tests:[],source:[],dependencies:[]},
    patrol:{status,files:[],regressions:[],newFindings:[],warnings:[]},
  };
}

test('持续巡检关联所选对照、选择器等量替换、登记缺口及退步回执，移除项不链接到本轮', () => {
  const plan = registrationFixture('attention');
  plan.changes.cases = {added:['registered'],removed:['retired']};
  plan.patrol.regressions = ['reading'];
  plan.patrol.newFindings = ['inventory.<test>'];
  plan.patrol.files = [
    {file:'tests/<x>.py',change:'changed',selectorChanged:true,before:{count:3,missing:0},after:{count:3,missing:1}},
    {file:'tests/old.py',change:'removed',selectorChanged:null,before:{count:2,missing:2},after:null},
    {file:'tests/new.py',change:'added',selectorChanged:null,before:null,after:{count:1,missing:0}},
  ];
  const html = registrationPanel(plan,new URLSearchParams());
  assert.match(html,/持续巡检.*需复核.*before-&lt;old&gt;/s);
  assert.match(html,/registration-growth.*用例 \+1 \/ −1/s);
  assert.match(html,/<details.*<summary>.*同数变化 1.*用例退步 1.*新增巡检项 1/s);
  assert.match(html,/未取得完整通过证据.*data-action="case" data-value="reading"/s);
  assert.match(html,/已移除登记.*retired.*inventory\.&lt;test&gt;/s);
  assert.match(html,/tests\/&lt;x&gt;\.py.*同数变化.*3 → 3.*0 → 1/s);
  assert.match(html,/tests\/old\.py.*移除.*2 → —.*tests\/new\.py.*新增.*— → 1/s);
  assert.match(html,/本地.*xieshu quality enroll --output.*待评审草案.*请勿上传/s);
  assert.doesNotMatch(html,/<old>|<x>|<test>|data-action="case" data-value="retired"|data-action="enroll"/);
});

test('持续巡检分别标记不可比、首轮与可比范围，缺摘要或仅登记变化不推定同数变化', () => {
  const plan = registrationFixture('incomplete');
  plan.scope.warnings = ['部分文件未盘点'];
  plan.patrol.warnings = [...plan.scope.warnings,'缺少 <摘要>'];
  plan.patrol.files = [false,null].map((selectorChanged,i) => ({
    file:'tests/' + i + '.py', change:'changed', selectorChanged,
    before:{count:3,missing:2},after:{count:3,missing:i},
  }));
  const render = data => registrationPanel(data,new URLSearchParams());
  const html = render(plan);
  assert.match(html,/无法完整对比/);
  assert.equal(html.split('部分文件未盘点').length,2);
  assert.match(html,/缺少 &lt;摘要&gt;/);
  assert.doesNotMatch(html,/同数变化|无新增风险|全量通过/);
  const first = render(registrationFixture('initial'));
  assert.match(first,/首次盘点/);
  assert.doesNotMatch(first,/无新增风险|用例退步 0/);
  const steady = render(registrationFixture('steady'));
  assert.match(steady,/可比范围内无新增风险/);
  assert.match(steady,/未登记选择器 1/);
  assert.doesNotMatch(steady,/全量通过|全部通过/);
  delete plan.patrol;
  assert.match(render(plan),/registration-growth.*部分文件未盘点/s);
});

test('持续巡检按类别列出新增未关联项，首次盘点不把已有候选算作新增', () => {
  const plan = registrationFixture('attention');
  plan.patrol.addedGaps = {
    source:['src/new.py'],tests:['tests/test_new.py'],dependencies:['<python-module>','npm/chart'],
  };
  const html = registrationPanel(plan,new URLSearchParams());
  assert.match(html,/<summary>新增未关联项 4<\/summary>/);
  assert.match(html,/未归属源码 1.*src\/new\.py.*未关联测试文件 1.*tests\/test_new\.py/s);
  assert.match(html,/未标使用方的依赖 2.*&lt;python-module&gt;.*npm\/chart/s);
  assert.doesNotMatch(html,/<python-module>/);
  const first = registrationFixture('initial');
  first.patrol.addedGaps = plan.patrol.addedGaps;
  assert.doesNotMatch(registrationPanel(first,new URLSearchParams()),/新增未关联项|src\/new\.py/);
});

test('总览将持续巡检状态链接至相应仓库和看板轮次，兼容无巡检结果的旧行', () => {
  const projects = ['initial','attention','steady','incomplete',null].map((status,index) => ({
    snapshot:{catalog:{repository:'org/demo-' + index,cases:[],components:[]},runId:'report-' + index},
    audit:{templates:[],categories:[],findings:[]},
    ...(status ? {patrol:{status}} : {}),
  }));
  const html = overviewPanel({projects,shared:[]});
  assert.equal(html.match(/data-action="portfolioPlan"/g).length,4);
  assert.match(html,/data-action="portfolioPlan" data-value="\[&quot;org\/demo-1&quot;,&quot;report-1&quot;\]">[^<]*需复核/);
  assert.match(html,/首次盘点.*可比范围内无新增风险.*无法完整对比/s);
  assert.doesNotMatch(html,/全部通过|全量通过/);
});
