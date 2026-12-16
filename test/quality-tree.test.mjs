import test from 'node:test';
import assert from 'node:assert/strict';
import { dependencyInventory, projectSnapshot } from '../packages/quality-center/client/projection.js';
import { assemblyView } from '../packages/quality-center/client/governance.js';
import { qualityTree } from '../packages/quality-center/client/tree.js';

function snapshot(repository = 'acme/pump') {
  const catalog = {
    repository,
    components: [
      {id: 'sampler', title: '数据采集', type: '硬件驱动', version: '1.2', paths: ['src/sensor.py'],
        attributes: {protocol: 'RS485'}, dependsOn: ['device']},
      {id: 'device', title: '温度计', dependsOn: ['sampler']},
      {id: 'unmapped', title: '待接入设备'},
    ],
    behaviors: [
      {id: 'normal', feature: '读数', componentIds: ['sampler', 'device'], expect: '返回当前温度', interfaces: ['read']},
      {id: 'missing', feature: '读数', componentIds: ['sampler'], expect: '空值报错', interfaces: ['read']},
      {id: 'retry', feature: '重试', componentIds: ['device'], expect: '超时可恢复', interfaces: ['retry']},
      {id: 'boundary', feature: '重试', componentIds: ['device'], expect: '达到上限后拒绝', interfaces: []},
    ],
    cases: [
      {id: 'read-ok', file: 'test/sensor.py', name: '读数与重连', behaviorIds: ['normal', 'retry']},
      {id: 'blocked', file: 'test/sensor.py', name: '不再重试', behaviorIds: ['boundary']},
    ],
  };
  return {catalog, startedAt: '2026-12-12T00:00:00Z', runId: 'run-1',
    files: [{file: 'test/sensor.py', success: true, results: [{id:'read-ok',status:'pass'}]}],
    dependencies: [{name:'shared', ecosystem:'pypi', source:'requirements.txt',
      kind:'dependencies', version:'1.0', componentIds:['sampler','device']}],
  };
}

function tree(rows, mode, options = {}) {
  const current = rows[0];
  const projectView = project => projectSnapshot(rows.find(row =>
    row.catalog.repository === project.repository && row.runId === project.runId));
  return qualityTree({mode, groups:dependencyInventory(rows, current), repository:current.catalog.repository,
    view:projectSnapshot(current), contracts:current.catalog.contracts, assemblies:assemblyView(current), projectView, ...options});
}

test('功能树按功能限定共享组件的用例，同一用例多路径只计一次，行为缺口仍可见', () => {
  const row = snapshot();
  const {active, roots} = tree([row], 'feature');
  assert.equal(active.title, '读数');
  assert.equal(active.cases.length, 1);
  assert.equal(active.children.length, 2);
  assert.deepEqual(active.children.map(child => child.cases.map(item => item.id)), [['read-ok'], ['read-ok']]);
  assert.equal(active.behaviors.filter(b => !b.cases.length)[0].id, 'missing');
  assert.equal(section(active.children[0],'依赖').children.find(c => c.kind === 'reference').group.key, 'pypi/shared');
  assert.deepEqual(roots[1].cases.map(item => item.status), ['pass','unobserved']);
  assert.deepEqual(section(roots[1].children[0],'依赖').children.map(c => c.title), ['数据采集','shared','read','retry']);
  assert.deepEqual(section(roots[1].children[0],'测试用例').cases.map(c => c.id),['read-ok','blocked']);
});

test('组件树保留项目自定义字段与双向依赖，不递归展开环，按稳定路径恢复选中节点', () => {
  const row = snapshot();
  const selected = JSON.stringify(['sampler']);
  const {active, roots, missing} = tree([row], 'component', {selected});
  assert.equal(missing, false);
  assert.equal(active.component.type, '硬件驱动');
  assert.equal(active.component.attributes.protocol, 'RS485');
  assert.deepEqual(active.component.sourcePaths, ['src/sensor.py']);
  assert.deepEqual(active.component.dependsOn, ['device']);
  assert.deepEqual(active.component.consumers, ['device']);
  assert.equal(roots.find(item => item.component.id === 'unmapped').behaviors.length, 0);
  assert.equal(roots.find(item => item.key === selected).expanded, true);
  assert.equal(section(active,'测试用例').children[0].title, '读数');
  const old = tree([row], 'component', {selected: 'stale'});
  assert.equal(old.missing, true);
  assert.equal(old.active.component.id, 'device');
});

test('搜索只裁剪导航，保留当前节点的完整用例数及证据，空结果不误选其他节点', () => {
  const row = snapshot();
  const {active, roots} = tree([row], 'feature', {query: 'blocked'});
  assert.equal(roots.length, 1);
  assert.equal(roots[0].visible[0].visible[0].visible[0].visible[0].title, 'blocked');
  assert.equal(active.cases.length, 2);
  assert.equal(tree([row], 'component', {query:'传感器型号'}).active, undefined);
  assert.equal(tree([row], 'component', {query:'sensor.py'}).roots.length, 2);
});

test('依赖树区分同名不同生态的依赖，按仓库选最新轮次，跨项目同 ID 用例分别统计', () => {
  const a = snapshot();
  const b = snapshot('local/temperature');
  const c = snapshot('local/npm');
  c.dependencies[0].ecosystem = 'npm';
  const latest = structuredClone(b);
  latest.runId = 'run-2';
  latest.startedAt = '2026-12-13T00:00:00Z';
  latest.dependencies[0].version = '2.0';
  const {roots, active} = tree([a,b,c,latest], 'dependency');
  assert.deepEqual(roots.map(item => item.group.key), ['pypi/shared','npm/shared']);
  assert.equal(active.group.divergent, true);
  assert.equal(active.children.length, 2);
  assert.equal(active.children[1].project.runId, 'run-2');
  assert.equal(active.children[1].children[0].project.repository, 'local/temperature');
  assert.equal(active.children[1].cases.length, 2);
  assert.equal(active.cases.length, 4);
  assert.equal(section(tree([a,b,c], 'feature').active.children[0],'依赖').children.filter(item => item.kind === 'reference').length, 1);
});

test('组件历史识别类型、版本、属性、路径、依赖变化，忽略仅有的排序差异', () => {
  const old = snapshot();
  const [sensor] = old.catalog.components;
  sensor.attributes.zone = 'A';
  sensor.paths.push('src/hardware.py');
  sensor.dependsOn.push('unmapped');
  const next = structuredClone(old);
  const [changed] = next.catalog.components;
  changed.paths.reverse();
  changed.dependsOn.reverse();
  changed.attributes = {zone:'A', protocol:'RS485'};
  assert.deepEqual(projectSnapshot(next, old).changes, []);
  for (const patch of [{version:'1.3'}, {type:'驱动'}, {attributes:{protocol:'CAN'}}, {paths:[]}, {dependsOn:[]}]) {
    const updated = structuredClone(next);
    Object.assign(updated.catalog.components[0], patch);
    assert.deepEqual(projectSnapshot(updated, old).changes.map(item => [item.kind,item.id,item.change]),
      [['components', 'sampler', 'modified']]);
  }
});

test('功能树按明确观测把接口放到对应依赖下，未观测接口保留在组件，点击能恢复到原路径', () => {
  const row = snapshot();
  row.observation = {schemaVersion: 1, repository: row.catalog.repository,
    observedAt: '2026-12-12T00:00:00.000Z', interfaces: [
      {id:'read', dependency:'Device CLI', componentIds:['device'], version:'1.2',
        available:true, flags:['--id'], required:['--id'], usage:'read --id', helpDigest:'a'.repeat(64)},
    ]};
  const key = JSON.stringify(['读数','device','dependency','CLI/Device CLI','interface','read']);
  const {active, missing, roots} = tree([row], 'feature', {selected:key});
  assert.equal(missing, false);
  assert.equal(active.probe.status, 'first');
  assert.equal(active.parent.group.name, 'Device CLI');
  assert.deepEqual(active.cases.map(item => item.id), ['read-ok']);
  assert.ok(roots[0].visible.find(c => c.component.id === 'device').visible.find(c => c.section === 'dependencies').visible.some(item =>
    item.kind === 'interface' && item.title === 'retry' && item.probe.status === 'unknown'));
});

const section = (node, name) => node.children.find(child => child.kind === 'section' && child.title === name);
test('同一组件展开四组资料，来源、服务两端和各装配的实际回执分别保留', () => {
  const row = snapshot();
  row.catalog.contracts = [
    {id:'read', title:'数据源服务', providerId:'device', consumers:[{componentId:'sampler'}]},
    {id:'webServer', external:true, consumers:[{componentId:'sampler',optional:true}]},
  ];
  row.catalog.assemblies = [
    {id:'other',host:'DSH',profile:'默认',componentIds:['device']},
    {id:'test',host:'DSH',profile:'实包',componentIds:['sampler'],paths:['config.yml']},
    {id:'sim',host:'Cordis',profile:'仿真',componentIds:['sampler']},
  ];
  row.governance = {tracked:[{path:'config.yml',blob:'a'.repeat(40)}],
    observations:[{assemblyId:'sim',componentId:'sampler',status:'loaded',evidence:'proof.json'}]};
  const selected = JSON.stringify(['读数','sampler']);
  const {active} = tree([row],'feature',{selected});
  assert.deepEqual(active.children.map(child => child.title),['组件信息','宿主与装配','依赖','测试用例']);
  const info = section(active,'组件信息');
  assert.equal(info.children.find(c => c.title === '版本').value,'1.2');
  assert.equal(info.children.find(c => c.title === '源代码位置').value,'src/sensor.py');
  const hosts = section(active,'宿主与装配').children;
  assert.deepEqual(hosts.map(h => [h.assembly.id,h.member.status]),[['test','unknown'],['sim','loaded']]);
  assert.equal(hosts[1].member.evidence,'proof.json');
  const deps = section(active,'依赖').children;
  const service = deps.find(c => c.title === '数据源服务');
  assert.deepEqual(service.children.map(c => c.value),['read','温度计','数据采集']);
  assert.ok(deps.find(c => c.title === 'webServer').consumer.optional);
  assert.equal(tree([row],'feature',{selected:service.key}).active.contract.id,'read');
  assert.equal(tree([row],'feature',{query:'实包'}).roots.length,1);
  assert.equal(tree([row],'feature',{query:'数据源服务'}).roots.length,1);
  row.dirty = true;
  const node = tree([row],'component',{selected:JSON.stringify(['sampler'])}).active;
  assert.deepEqual(section(node,'宿主与装配').children.map(h => h.member.status),['unknown','unknown']);
});

test('按场景展示共用测试和待补映射，搜索短标题后仍能核对完整场景', () => {
  const row = snapshot();
  const b = row.catalog.behaviors;
  b[0].title = '正常数据采集';
  b[1].title = '依赖缺失';
  b.push({...b[0],id:'resume',title:'断线恢复',variant:'recovery'});
  row.catalog.cases[0].behaviorIds.push('resume');
  const selected = JSON.stringify(['读数','sampler']);
  const active = tree([row],'feature',{selected}).active;
  const tests = section(active,'测试用例');
  assert.deepEqual(tests.children.map(c => c.title),['正常数据采集','依赖缺失','断线恢复']);
  assert.equal(tests.cases.length,1);
  assert.deepEqual(tests.children.map(c => c.cases.length),[1,0,1]);
  const focus = tree([row],'feature',{selected:tests.children[1].key,query:'依赖缺失'});
  assert.equal(focus.active.kind,'scenario');
  assert.equal(focus.active.children.length,0);
  assert.equal(focus.active.parent.cases.length,1);
  assert.equal(focus.active.parent.children.length,3);
  const match = focus.roots[0].visible[0].visible;
  assert.deepEqual(match.map(item => item.title), ['测试用例']);
  assert.deepEqual(match[0].visible.map(item => item.title), ['依赖缺失']);
});

test('已有接口链接可打开合并后的服务，仍可追溯用例，不重复挂载未观测接口', () => {
  const row = snapshot();
  row.catalog.contracts = [{id:'read', title:'采集服务', providerId:'device', consumers:[{componentId:'sampler'}]}];
  for (const [mode, path] of [['feature',['读数','sampler']], ['component',['sampler']]]) {
    const selected = JSON.stringify([...path,'interface','read']);
    const {active, missing} = tree([row], mode, {selected});
    assert.equal(missing, false);
    assert.equal(active.kind, 'service');
    assert.equal(active.title, '采集服务');
    assert.deepEqual(active.cases.map(item => item.id), ['read-ok']);
    assert.deepEqual(active.behaviors.map(item => item.id), ['normal','missing']);
    assert.equal(active.parent.children.some(item => item.kind === 'interface'), false);
    assert.equal(tree([row], mode, {selected:active.key}).active.title, '采集服务');
  }
});
