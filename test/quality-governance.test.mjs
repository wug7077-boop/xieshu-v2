import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {auditProject} from '@xieshu-v2/quality-center/governance';
import {normalizeSnapshot} from '@xieshu-v2/quality-center/records';

function sample() {
  const catalog = JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json', import.meta.url)));
  catalog.components[0].responsibility = '解码原始数据';
  catalog.components[0].architectureLayer = 'L4';
  catalog.quality = {templates: ['python','plugin'], framework: 'unittest', runtime: 'Python 3',
    rules: ['rules.md'], baseline: 'baseline.json', tracking: []};
  catalog.contracts = [{id: 'read', sharedKey: 'sample/temperature/read', version: '1', providerId: 'decoder',
    paths: ['wire.py'], consumers: [{componentId: 'alarms', version: '1'}]}];
  catalog.assemblies = [{id: 'demo', host: 'Cordis', profile: 'dev', componentIds: ['decoder','alarms'],
    paths: ['cordis.patch.yml']}];
  return {schemaVersion: 1, mode: 'project-report', runId: 'first', headSha: 'a'.repeat(40),
    dirty: false, checkoutChanged: false, startedAt: '2026-12-12T01:00:00.000Z', runtime: 'Python 3.11',
    catalogDigest: 'b'.repeat(64), catalog, files: []};
}

test('项目报告保留可追溯的接口与装配，隔离扩展私有字段并拒绝歧义引用', () => {
  const valid = sample(), input = sample();
  input.catalog.contracts[0].consumers[0].private = 'private';
  input.catalog.quality.token = 'private';
  const row = normalizeSnapshot(input);
  for (const key of ['components','contracts','assemblies','quality']) assert.deepEqual(row.catalog[key], valid.catalog[key]);
  assert.deepEqual(normalizeSnapshot(row), row);
  for (const change of [
    c => c.contracts[0].providerId = 'missing',
    c => c.contracts[0].consumers.push({componentId:'alarms'}),
    c => c.contracts[0].consumers[0].componentId = 'missing',
    c => c.contracts[0].external = true,
    c => c.contracts[0].paths = ['../token'],
    c => c.contracts[0].sharedKey = 'read',
    c => c.assemblies[0].componentIds.push('missing'),
    c => c.quality.templates.push('plugin'),
    c => c.quality.baseline = '/secret',
    c => c.quality.tracking.push({id:'missing'}),
  ]) {
    const data = sample();
    change(data.catalog);
    assert.throws(() => normalizeSnapshot(data));
  }
});

test('装配的运行证据须绑定同仓提交、宿主、组合和成员，配置记录不能替代运行证据', async () => {
  const data = sample();
  const observation = {repository:data.catalog.repository, headSha:data.headSha, assemblyId:'demo', host:'Cordis',
    profile:'dev', componentId:'decoder', status:'loaded', evidence:'reports/host.json', observedAt:data.startedAt};
  data.governance = {tracked:[{path:'cordis.patch.yml',blob:'d'.repeat(40)}], observations:[observation],
    scan:{sourceCount:2, testCount:1, truncated:false, components:[], assemblies:[]}};
  const snapshot = normalizeSnapshot(data);
  assert.deepEqual(snapshot.governance, data.governance);
  for (const attrs of [{repository:'wrong/repo'},{headSha:'c'.repeat(40)}, {componentId:'ghost'},
    {profile:'prod'}, {host:'Other'}, {assemblyId:'other'}, {evidence:'../bad'}, {status:'pass'}, {observedAt:'today'}]) {
    assert.throws(() => normalizeSnapshot({...data, governance:{observations:[{...observation,...attrs}]}}));
  }
  assert.throws(() => normalizeSnapshot({...data, governance:{observations:[observation,observation]}}));
  assert.throws(() => normalizeSnapshot({...data, governance:{tracked:[{path:'../secret',blob:data.headSha}]}}));
  const {auditProject} = await import('@xieshu-v2/quality-center/governance');
  const [{configured, members}] = auditProject(snapshot).assemblies;
  assert.equal(configured, true);
  assert.deepEqual(members.map(row => row.status), ['loaded','unknown']);
  assert.equal(auditProject({...snapshot, dirty:true}).assemblies[0].members[0].status, 'unknown');
  assert.equal(auditProject(normalizeSnapshot(sample())).assemblies[0].configured, null);
});

test('十大分类巡检区分漏登记、必需服务缺失、版本差异与待取证，复查后关闭对应项', async () => {
  const {auditProject} = await import('@xieshu-v2/quality-center/governance');
  const data = sample();
  data.catalog.behaviors[0].interfaces = ['read'];
  data.catalog.contracts.push({id:'store', consumers:[{componentId:'decoder'}]});
  data.catalog.contracts[0].consumers[0].version = '2';
  data.governance = {tracked:[], scan:{sourceCount:2, testCount:1, truncated:false, assemblies:[],
    components:[{id:'entry',path:'decoder.py',provides:['read'],consumes:['timer']}]}};
  const first = normalizeSnapshot(data);
  const result = auditProject(first);
  assert.equal(result.categories.length, 10);
  assert.equal(result.categories.find(item => item.id === 'framework').status, 'ok');
  const has = id => result.findings.some(row => row.id === id && row.action && row.state === 'new');
  assert.ok(has('provider.store'));
  assert.ok(has('version.read.alarms'));
  assert.ok(has('consume.decoder.timer'));
  assert.ok(has('evidence.demo.decoder'));
  assert.ok(has('responsibility.alarms'));
  data.catalog.quality.tracking = [{id:'provider.store',owner:'平台组',ticket:'Q-51'}];
  data.catalog.components[1].responsibility = '判断阈值';
  const follow = auditProject(normalizeSnapshot(data), first).findings;
  assert.equal(follow.find(row => row.id === 'provider.store').state,'tracked');
  assert.equal(follow.find(row => row.id === 'provider.store').owner,'平台组');
  assert.equal(follow.find(row => row.id === 'responsibility.alarms').state,'resolved');
  assert.equal(follow.find(row => row.id === 'version.read.alarms').state,'open');
  data.catalog.contracts.at(-1).consumers[0].optional = true;
  assert.ok(!auditProject(normalizeSnapshot(data)).findings.some(row => row.id === 'provider.store'));
  const legacy = sample();
  delete legacy.catalog.quality;
  delete legacy.catalog.assemblies;
  delete legacy.catalog.contracts;
  const old = auditProject(normalizeSnapshot(legacy), first);
  assert.equal(old.categories.find(item => item.id === 'framework').status, 'unknown');
  assert.ok(!old.findings.some(row => row.state === 'resolved'));
  assert.throws(() => auditProject(first,{...first,catalog:{...first.catalog, repository:'another/project'}}));
});

test('每仓只取最新快照，跨项目影响按显式共享标识连接并去重下游用例', async () => {
  const {portfolioOverview} = await import('@xieshu-v2/quality-center/governance');
  const a = sample(), b = sample(), c = sample();
  b.catalog.repository = 'local/display';
  b.catalog.contracts[0] = {id:'api',sharedKey:'sample/temperature/read',external:true, consumers:[{componentId:'decoder'}]};
  c.catalog.repository = 'local/unrelated';
  delete c.catalog.contracts[0].sharedKey;
  const old = structuredClone(b);
  old.startedAt = '2025-12-12T01:00:00.000Z';
  old.runId = 'older';
  old.catalog.contracts[0].consumers = [];
  const {projects,shared} = portfolioOverview([old,c,a,b].map(normalizeSnapshot));
  assert.equal(projects.length,3);
  assert.equal(shared.length,1);
  assert.deepEqual(shared[0].providers,[{repository:'local/temperature',componentId:'decoder',version:'1'}]);
  const hits = shared[0].consumers.filter(row => row.repository === 'local/display');
  assert.equal(hits.length,1);
  assert.deepEqual(hits[0].caseIds,['negative','invalid','threshold']);
  assert.deepEqual(portfolioOverview([normalizeSnapshot(a),normalizeSnapshot(c)]).shared,[]);
});

test('按组合核对必需提供方，未登记插件、无关行为和其他组件的恢复例不能填补缺口', async () => {
  const {auditProject} = await import('@xieshu-v2/quality-center/governance');
  const data = sample();
  data.catalog.components[1].type = 'driver';
  data.catalog.quality.templates.push('driver');
  data.catalog.assemblies[0].componentIds = ['alarms'];
  data.catalog.behaviors[0].variant = 'recovery';
  data.catalog.behaviors[0].interfaces = ['read'];
  data.governance = {scan:{sourceCount:3,testCount:2,truncated:false,assemblies:[],
    components:[{id:'orphan',path:'extra.py',provides:['power'],consumes:[]}]}};
  const ids = () => auditProject(normalizeSnapshot(data)).findings.map(f => f.id);
  for (const id of ['candidate.orphan','assembly.demo.read.alarms','coverage.read.alarms','recovery.driver.alarms']) {
    assert.ok(ids().includes(id),id);
  }
  data.catalog.contracts[0].consumers[0].optional = true;
  data.catalog.behaviors[2].interfaces.push('read');
  data.catalog.behaviors[2].variant = 'recovery';
  const after = ids();
  for (const id of ['assembly.demo.read.alarms','coverage.read.alarms','recovery.driver.alarms']) {
    assert.ok(!after.includes(id),id);
  }
});

test('静态盘点显示未归属的源码和测试文件，历史报告缺少盘点时不推断已修复', async () => {
  const {auditProject} = await import('@xieshu-v2/quality-center/governance');
  const data = sample();
  data.governance = {scan:{sourceCount:3,testCount:2,truncated:false,assemblies:[],components:[],
    sources:['decoder.py','alarms.py','extra.py'],tests:['tests/test_temperature.py','tests/test_extra.py']}};
  const first = normalizeSnapshot(data);
  const pending = auditProject(first).findings;
  assert.equal(pending.find(row => row.id === 'inventory.source')?.subject,'extra.py');
  assert.equal(pending.find(row => row.id === 'inventory.tests')?.subject,'tests/test_extra.py');
  const older = normalizeSnapshot(sample());
  assert.ok(!auditProject(older,first).findings.some(row => row.id.startsWith('inventory.')));
  data.governance.scan.sources[0] = '../token';
  assert.throws(() => normalizeSnapshot(data));
});

test('未标明使用方的包和已登记但没有配置来源的插件仍需复核', async () => {
  const {auditProject} = await import('@xieshu-v2/quality-center/governance');
  const data = sample();
  data.catalog.components[1].type = 'plugin';
  data.catalog.assemblies[0].componentIds = ['decoder'];
  data.catalog.dependencies[0].componentIds = [];
  const ids = auditProject(normalizeSnapshot(data)).findings.map(row => row.id);
  assert.ok(ids.includes('dependencies.unassigned'));
  assert.ok(ids.includes('membership.alarms'));
  for (const governance of [false,[], 'unknown']) assert.throws(() => normalizeSnapshot({...data,governance}));
});

test('项目报告保留场景与服务短标题，旧记录无需补字段，拒绝非法标签', () => {
  const data = sample();
  data.catalog.title = '设备项目';
  data.catalog.behaviors[0].title = '正常采集';
  data.catalog.contracts[0].title = '数据源服务';
  const saved = normalizeSnapshot(normalizeSnapshot(data));
  assert.equal(saved.catalog.title, '设备项目');
  assert.throws(() => normalizeSnapshot({...data, catalog:{...data.catalog,title:'bad\nname'}}));
  assert.equal(saved.catalog.behaviors[0].title, '正常采集');
  assert.equal(saved.catalog.contracts[0].title, '数据源服务');
  for (const key of ['behaviors','contracts']) {
    for (const title of ['  ', 'a\nb', {private: 'invalid'}]) {
      const row = sample();
      row.catalog[key][0].title = title;
      assert.throws(() => normalizeSnapshot(row));
    }
  }
});

test('产品版本与行为缺陷来源可选且仅投影短标签，旧报告不推断版本或缺陷', () => {
  const raw = sample();
  const legacy = normalizeSnapshot(raw).catalog;
  assert.equal(legacy.version,undefined);
  assert.equal(legacy.behaviors[0].defect,undefined);
  raw.catalog.version = '2026.12-rc1';
  raw.catalog.behaviors[0].defect = '回归样例 #17';
  raw.catalog.behaviors[0].internal = 'do-not-copy';
  const saved = normalizeSnapshot(normalizeSnapshot(raw)).catalog;
  assert.equal(saved.version,'2026.12-rc1');
  assert.equal(saved.behaviors[0].defect,'回归样例 #17');
  assert.equal(saved.behaviors[0].internal,undefined);
  for (const value of ['   ','v1\nprivate','x'.repeat(181),1,null,{hidden:true}]) {
    for (const set of [r => r.catalog.version=value, r => r.catalog.behaviors[0].defect=value]) {
      const bad = sample();
      set(bad);
      assert.throws(() => normalizeSnapshot(bad));
    }
  }
});

test('显式源码归属优先于宿主的架构引用，清单没写归属时仍用架构证据查漏', () => {
  const data = sample();
  data.governance = {scan:{sourceCount:1,testCount:0,truncated:false,sources:['decoder.py'],tests:[],assemblies:[],
    components:[{id:'decoder',path:'decoder.py',provides:['read'],consumes:['timer']}]}};
  data.catalog.contracts.push({id:'timer',external:true,consumers:[{componentId:'decoder'}]});
  data.catalog.components[0].paths = ['decoder.py'];
  data.architecture = {repository:data.catalog.repository,headSha:data.headSha,
    nodes:data.catalog.components.map(({id,title})=>({id,title,paths:[{path:'decoder.py',blob:'a'.repeat(40)}]})),edges:[]};
  const probe = () => auditProject(normalizeSnapshot(data)).findings.filter(row=>/^(consume|provide)\./.test(row.id)).map(r=>r.id);
  assert.deepEqual(probe(),[]);
  delete data.catalog.components[0].paths;
  assert.deepEqual(probe().sort(),['consume.alarms.timer','provide.alarms.read']);
});
