import test from 'node:test';
import assert from 'node:assert/strict';
import * as projection from '../packages/quality-center/client/projection.js';

function snapshot() {
  const behavior = (id, variant, component = 'driver') =>
    ({id, feature: '采集', version: 1, variant, expect: id, componentIds: [component], interfaces: []});
  const sample = (id, level, behaviorIds) => ({id, level, behaviorIds, name: id, file: 'test/collect.js'});
  return {
    catalog: {
      repository: 'local/host',
      components: [{id: 'driver', title: '驱动', attributes: {包版本: '1.0'}}, {id: 'service', title: '服务'}],
      behaviors: [behavior('online', 'normal'), behavior('disconnect', 'error'), behavior('auth', 'error'),
        behavior('missing', 'error'), behavior('limit', 'boundary', 'service')],
      cases: [sample('shared', 'L1', ['online', 'disconnect', 'auth', 'limit']),
        sample('hardware', 'L2', ['online']), sample('service-test', 'L1', ['limit'])],
    },
    files: [{file: 'test/collect.js', success: true, results: [{id: 'shared', status: 'pass'}]}],
  };
}

test('矩阵选格按组件和行为精确关联，共用例只计一次，保留缺口且不混入其他组件的行为', () => {
  const [driver] = projection.projectSnapshot(snapshot()).components;
  const errors = projection.matrixCell(driver, 'variant', 'error');
  assert.deepEqual(errors.cases.map(row => row.id), ['shared']);
  assert.deepEqual(errors.behaviors.map(row => row.id), ['disconnect', 'auth', 'missing']);
  assert.equal(errors.passed, 1);
  assert.deepEqual(projection.matrixCell(driver, 'variant', 'boundary').cases, []);
  assert.deepEqual(projection.matrixCell(driver, 'level', 'L1').cases.map(row => row.id), ['shared']);
  const hardware = projection.matrixCell(driver, 'level', 'L2');
  assert.deepEqual(hardware.cases.map(row => row.id), ['hardware']);
  assert.deepEqual(hardware.behaviors.map(row => row.id), ['online']);
  assert.deepEqual(hardware.behaviors[0].cases.map(row => row.id), ['hardware']);
  assert.equal(hardware.passed, 0);
});

test('历史显示独立版本和随包发布版本，不将二者混用', () => {
  const [driver, service] = snapshot().catalog.components;
  assert.equal(projection.versionLabel(driver), '包版本 1.0');
  assert.equal(projection.versionLabel({...driver, version:'2.5'}), '组件版本 2.5 · 包版本 1.0');
  assert.equal(projection.versionLabel(service), '');
});

test('版本变化独立核对依赖的来源、版本与使用方，登记清单未变时也可追溯', () => {
  const previous = snapshot();
  previous.dependencies = [
    {name:'sdk', kind:'dependencies', source:'package.json', version:'1.0', declared:'^1', componentIds:['driver']},
    {name:'sdk', kind:'dependencies', source:'client/package.json', version:'1.0', componentIds:['driver','service']},
  ];
  const current = structuredClone(previous);
  current.dependencies[0].version = '1.1';
  current.dependencies[0].componentIds = ['service'];
  current.dependencies[1].componentIds.reverse();
  assert.deepEqual(projection.projectSnapshot(current,previous).changes, []);
  assert.equal(projection.historyEvidence(current), null);
  const {dependencies} = projection.historyEvidence(current, previous);
  assert.equal(dependencies.length, 1);
  assert.equal(dependencies[0].id, 'npm/sdk');
  assert.equal(dependencies[0].source, 'package.json');
  assert.equal(dependencies[0].from.version, '1.0');
  assert.equal(dependencies[0].to.version, '1.1');
  assert.deepEqual(dependencies[0].componentIds, ['driver','service']);
  current.dependencies.shift();
  assert.equal(projection.historyEvidence(current, previous).dependencies[0].change, 'removed');
  assert.equal(projection.historyEvidence(previous, current).dependencies[0].change, 'added');
  current.catalog.repository = 'local/other';
  assert.throws(() => projection.historyEvidence(current, previous), /同一仓库/);
});

test('接口观测沿用命令对照结果，缺少本轮观测保留未取证，不推断删除或兼容', () => {
  const previous = snapshot();
  previous.observation = {schemaVersion:1, repository:'local/host', observedAt:'2026-12-12T00:00:00.000Z',
    interfaces:[{id:'terminal show', componentIds:['driver'], dependency:'Orca CLI', version:'1.2',
      available:true, flags:['--json'], required:[], usage:'terminal show --json', helpDigest:'a'.repeat(64)}]};
  const current = structuredClone(previous);
  const probe = current.observation.interfaces[0];
  assert.deepEqual(projection.historyEvidence(current, previous).interfaces, []);
  probe.version = '1.3';
  assert.equal(projection.historyEvidence(current, previous).interfaces[0].status, 'version-only');
  probe.flags.push('--tab');
  const [change] = projection.historyEvidence(current, previous).interfaces;
  assert.deepEqual([change.id, change.status, change.previousVersion, change.version],
    ['terminal show','changed','1.2','1.3']);
  assert.deepEqual(change.added, ['--tab']);
  delete current.observation;
  assert.equal(projection.historyEvidence(current, previous).interfaces[0].status, 'unknown');
});

test('合同目录与装配文件按 Git 内容分别对比，缺少文件快照不是文件删除', () => {
  const previous = snapshot();
  previous.catalog.contracts = [{id:'sources', providerId:'service', consumers:[{componentId:'driver'}],
    paths:['contracts','contracts/service.ts']}];
  previous.catalog.assemblies = [{id:'packed', host:'DSH', profile:'demo', componentIds:['driver'], paths:['dsh.yml']}];
  previous.governance = {tracked:['contracts/service.ts','contracts/unrelated.ts','contracts-alt/other.ts','dsh.yml']
    .map(path => ({path,blob:'a'.repeat(40)}))};
  const current = structuredClone(previous);
  assert.deepEqual(projection.historyEvidence(current,previous).files, []);
  current.governance.tracked[0].blob = 'b'.repeat(40);
  current.governance.tracked[2].blob = 'c'.repeat(40);
  current.governance.tracked.pop();
  const {files} = projection.historyEvidence(current,previous);
  assert.deepEqual(files.map(c => [c.id,c.path,c.change]), [
    ['sources','contracts/service.ts','modified'], ['packed','dsh.yml','removed']]);
  assert.deepEqual(files[0].componentIds, ['service','driver']);
  assert.deepEqual([files[0].from,files[0].to], ['a'.repeat(40),'b'.repeat(40)]);
  assert.deepEqual(projection.projectSnapshot(current,previous).changes, []);
  delete current.governance;
  const unknown = projection.historyEvidence(current,previous).files;
  assert.ok(unknown.some(row => row.id === 'packed'));
  assert.ok(unknown.every(row => row.change === 'unknown'));
});

test('接口矩阵只计算本组件直接关联的行为，剔除单纯提供方，保留缺少消费方向和未登记行为的接口', () => {
  const report = snapshot();
  const {catalog} = report;
  catalog.contracts = [
    {id:'sources', providerId:'service', consumers:[{componentId:'driver'}]},
    {id:'webServer', external:true, consumers:[{componentId:'driver', optional:true}]},
  ];
  catalog.behaviors[0].componentIds.push('service');
  catalog.behaviors[0].interfaces = ['sources'];
  catalog.behaviors[1].interfaces = ['sources'];
  catalog.behaviors[2].interfaces = ['local.decode'];
  catalog.behaviors[3].interfaces = ['sources'];
  const [driver, service] = projection.projectSnapshot(report).components;
  const inspect = (component, id) => projection.matrixCell(component, 'interface', id, catalog.contracts);
  const cell = inspect(driver,'sources');
  assert.equal(cell.direction, 'consumer');
  assert.deepEqual(cell.cases.map(row => row.id), ['shared','hardware']);
  assert.deepEqual(cell.behaviors.map(row => row.id), ['online','disconnect','missing']);
  assert.deepEqual(cell.gaps.map(row => row.id), ['missing']);
  assert.equal(inspect(driver,'webServer').direction, 'consumer');
  assert.deepEqual(inspect(driver,'webServer').behaviors, []);
  assert.deepEqual(inspect(service,'sources').cases, []);
  assert.equal(inspect(service,'sources').direction, undefined);
  assert.equal(inspect(driver,'local.decode').direction, 'unconfirmed');
  assert.deepEqual(inspect(driver,'local.decode').cases.map(row => row.id), ['shared']);
});

test('普通模块可按行为接口看用例，按格区分真正失败和取证不足，文件失败不能显示整格通过', () => {
  const report = snapshot();
  report.catalog.behaviors[0].interfaces = ['decode'];
  report.catalog.cases.push({id:'skipped', level:'L1', behaviorIds:['online'], name:'暂未执行', file:'test/collect.js'});
  report.files[0].results.push({id:'skipped', status:'skip'}, {id:'hardware', status:'fail'});
  const inspect = () => projection.matrixCell(projection.projectSnapshot(report).components[0], 'interface', 'decode');
  const decode = inspect();
  assert.equal(decode.direction, 'unconfirmed');
  assert.deepEqual([decode.passed, decode.failed, decode.unobserved], [1,1,1]);
  report.files[0].success = false;
  const incomplete = inspect();
  assert.deepEqual([incomplete.passed, incomplete.failed, incomplete.unobserved], [0,1,2]);
});

test('点击未映射汇总能定位到该组件的具体场景，不会带入其他组件或已登记用例', () => {
  const input = snapshot();
  input.catalog.behaviors.push({...input.catalog.behaviors[3],id:'elsewhere',componentIds:['service']});
  const [driver] = projection.projectSnapshot(input).components;
  const missing = projection.matrixCell(driver, 'variant', 'unmapped');
  assert.deepEqual(missing.gaps.map(row => row.id), ['missing']);
  assert.deepEqual(missing.cases, []);
});
