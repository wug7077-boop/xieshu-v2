import test from 'node:test';
import assert from 'node:assert/strict';
import { regressionPlan } from '@xieshu-v2/quality-center/impact';
import { projectSnapshot } from '../packages/quality-center/client/projection.js';

function report() {
  const ids = ['data', 'driver', 'panel', 'other'];
  return {
    catalog: {
      repository: 'local/tunnel',
      components: [
        {id: 'data', title: '数据源', responsibility: '注册驱动', architectureLayer: 'L3'},
        {id: 'driver', title: '驱动'},
        {id: 'panel', title: '面板', dependsOn: ['driver']},
        {id: 'other', title: '其他组件'},
      ],
      behaviors: ids.map(id => ({id, feature: id, componentIds: [id], interfaces: []})),
      cases: ids.map(id => ({id: id + '-case', file: 'test/all.test.js', behaviorIds: [id]})),
      contracts: [{id: 'sources', version: '1', providerId: 'data', consumers: [{componentId: 'driver'}]}],
    },
    files: [{file: 'test/all.test.js', success: true, results: ids.map(id => ({id: id + '-case', status: 'pass'}))}],
  };
}

test('指定服务接口复测提供方、可选消费方及间接调用方，跨环去重，明确选择不误报首次采集', () => {
  const current = report();
  current.catalog.contracts[0].consumers[0].optional = true;
  current.catalog.components[0].dependsOn = ['panel'];
  const plan = regressionPlan(current, null, {contract: 'sources'});
  assert.deepEqual(plan.caseIds, ['data-case', 'driver-case', 'panel-case']);
  assert.deepEqual(plan.unknown, []);
  assert.throws(() => regressionPlan(current, null, {contract: 'missing'}), /missing/);
  assert.deepEqual(regressionPlan(current, null, {component: 'data'}).caseIds, plan.caseIds);
  current.catalog.components[1].dependsOn = ['data'];
  const view = projectSnapshot(current);
  assert.deepEqual(view.components[0].consumers, ['driver']);
  assert.deepEqual(view.components[1].dependsOn, ['data']);
  assert.equal(view.components[0].architectureLayer, 'L3');
  assert.equal(view.components[0].responsibility, '注册驱动');
});

test('接口换提供方、换消费方和移除均追溯原有复测范围，旧清单的命名接口仍可选取', () => {
  const previous = report();
  const current = report();
  current.catalog.contracts[0] = {id: 'sources', providerId: 'other', consumers: []};
  assert.deepEqual(regressionPlan(current, previous).caseIds, ['data-case', 'driver-case', 'panel-case', 'other-case']);
  delete current.catalog.contracts;
  const removed = regressionPlan(current, previous);
  assert.deepEqual(removed.caseIds, ['data-case', 'driver-case', 'panel-case']);
  assert.match(removed.reasons.find(row => row.componentId === 'data').reason, /sources/);
  current.catalog.behaviors[1].interfaces = ['read'];
  assert.deepEqual(regressionPlan(current, null, {contract: 'read'}).caseIds, ['driver-case', 'panel-case']);
});

test('接口版本、消费约束和装配变化分别可追溯，忽略等价排序', () => {
  const previous = report();
  previous.catalog.contracts[0].consumers.push({componentId: 'panel', optional: false});
  previous.catalog.assemblies = [{id: 'server', host: 'dsh', profile: 'small', componentIds: ['driver', 'panel']}];
  const current = structuredClone(previous);
  current.catalog.contracts[0].consumers.reverse();
  current.catalog.assemblies[0].componentIds.reverse();
  assert.deepEqual(projectSnapshot(current, previous).changes, []);
  assert.deepEqual(regressionPlan(current, previous).caseIds, []);
  current.catalog.contracts[0].consumers[0].version = '1.2';
  assert.deepEqual(regressionPlan(current, previous).caseIds, ['data-case', 'driver-case', 'panel-case']);
  delete current.catalog.contracts[0].consumers[0].version;
  current.catalog.assemblies[0].componentIds = ['other'];
  assert.deepEqual(regressionPlan(current, previous).caseIds, ['driver-case', 'panel-case', 'other-case']);
  current.catalog.contracts[0].version = '2';
  assert.deepEqual(projectSnapshot(current, previous).changes.map(row => [row.kind, row.change]),
    [['contracts', 'modified'], ['assemblies', 'modified']]);
  const changed = report();
  changed.catalog.components[0].responsibility = '注册与卸载驱动';
  assert.deepEqual(regressionPlan(changed, report()).caseIds, ['data-case', 'driver-case', 'panel-case']);
});

test('接口文件与宿主配置独立按 Git 内容对照，证据不完整时明确提示', () => {
  const previous = report();
  previous.catalog.contracts[0].paths = ['src/data-contract.ts'];
  previous.catalog.assemblies = [{id: 'station', host: 'dsh', profile: 'edge', componentIds: ['other'],
    paths: ['cordis.patch.yml']}];
  previous.governance = {tracked: [{path: 'src/data-contract.ts', blob: 'a'.repeat(40)},
    {path: 'cordis.patch.yml', blob: 'b'.repeat(40)}]};
  const current = structuredClone(previous);
  current.governance.tracked.reverse();
  assert.deepEqual(regressionPlan(current, previous).caseIds, []);
  current.governance.tracked[0].blob = 'c'.repeat(40);
  assert.deepEqual(regressionPlan(current, previous).caseIds, ['other-case']);
  current.governance.tracked[1].blob = 'd'.repeat(40);
  const plan = regressionPlan(current, previous);
  assert.deepEqual(plan.caseIds, ['data-case', 'driver-case', 'panel-case', 'other-case']);
  assert.ok(plan.reasons.some(row => row.reason.includes('src/data-contract.ts')));
  delete current.governance;
  const unknown = regressionPlan(current, previous);
  assert.deepEqual(unknown.caseIds, []);
  assert.ok(unknown.unknown.some(row => row.includes('src/data-contract.ts')));
});

test('按目录比对接口新增和删除，不把同前缀目录文件计入，外部接口不虚构提供方', () => {
  const previous = report();
  previous.catalog.contracts = [{id: 'sources', external: true, consumers: [{componentId: 'driver'}], paths: ['src/api']}];
  previous.governance = {tracked: [{path: 'src/api/types.ts', blob: 'a'.repeat(40)}]};
  const current = structuredClone(previous);
  current.governance.tracked.push({path: 'src/api2/file.ts', blob: 'b'.repeat(40)});
  assert.deepEqual(regressionPlan(current, previous).caseIds, []);
  current.governance.tracked.push({path: 'src/api/read.ts', blob: 'c'.repeat(40)});
  assert.deepEqual(regressionPlan(current, previous).caseIds, ['driver-case', 'panel-case']);
  assert.deepEqual(regressionPlan(previous, current).caseIds, ['driver-case', 'panel-case']);
});

test('按装配复核加载异常，已加载组件不触发复测', () => {
  const current = report();
  current.catalog.assemblies = [{id: 'edge', host: 'dsh', profile: 'station', componentIds: ['driver', 'other']}];
  current.governance = {observations: [
    {assemblyId: 'edge', componentId: 'driver', status: 'failed', evidence: 'host.log'},
    {assemblyId: 'edge', componentId: 'other', status: 'loaded', evidence: 'host.log'},
  ]};
  const previous = structuredClone(current);
  delete previous.governance;
  for (const status of ['failed', 'unloaded']) {
    current.governance.observations[0].status = status;
    const plan = regressionPlan(current, previous);
    assert.deepEqual(plan.caseIds, ['driver-case', 'panel-case']);
    assert.ok(plan.unknown.some(text => text.includes('edge') && text.includes('driver')));
  }
});

test('接口观测变化联查已登记服务和新旧观测使用方，缺少提供方时保留核对提示', () => {
  const previous = report();
  previous.observation = {schemaVersion: 1, repository: 'local/tunnel', observedAt: '2026-12-10T12:30:00.000Z',
    interfaces: [{id: 'sources', componentIds: ['other'], dependency: 'Device CLI', usage: 'sources --list',
      version: '1', available: true, flags: ['--list'], required: [], helpDigest: 'a'.repeat(64)}]};
  const current = structuredClone(previous);
  current.observation.interfaces[0].version = '2';
  current.observation.interfaces[0].componentIds = ['driver'];
  assert.deepEqual(regressionPlan(current, previous).caseIds, ['data-case', 'driver-case', 'panel-case', 'other-case']);
  delete current.catalog.contracts[0].providerId;
  const plan = regressionPlan(current, previous);
  assert.ok(plan.unknown.some(text => text.includes('sources') && text.includes('提供方')));
});
