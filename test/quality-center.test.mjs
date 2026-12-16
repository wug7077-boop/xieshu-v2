import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeExperiment, normalizeShadow, normalizeSnapshot, readQualityRecords } from '@xieshu-v2/quality-center/records';
import { dependencyInventory, projectSnapshot } from '../packages/quality-center/client/projection.js';

const catalog = JSON.parse(await readFile(new URL('../scripts/quality/pilots/xieshu.json', import.meta.url)));
const tunnel = JSON.parse(await readFile(new URL('../scripts/quality/pilots/tunnel.json', import.meta.url)));
function sample(assets = catalog) {
  const first = assets.cases[0];
  return {schemaVersion: 1, mode: 'local-diagnostic', catalog: structuredClone(assets),
    runId: 'trial-1', headSha: assets.sourceSha, dirty: false, checkoutChanged: false,
    node: 'v24.19.0', startedAt: '2026-12-12T01:00:00.000Z', catalogDigest: 'a'.repeat(64),
    files: [{file: first.file, success: true, results: [{id: first.id, status: 'pass', line: 117}]}]};
}

test('矩阵从同一份运行反查组件、功能和证据，跨组件、一例多行为均去重', () => {
  const data = sample();
  data.catalog.components.push({id: 'standalone', title: '无映射'});
  const view = projectSnapshot(normalizeSnapshot(data));
  assert.equal(view.changes, null);
  assert.equal(view.cases.length, 4);
  assert.equal(view.cases.filter(c => c.status === 'pass').length, 1);
  for (const id of ['wakegw', 'bus4330']) {
    const row = view.components.find(component => component.id === id);
    assert.equal(row.cases[0], view.cases[0]);
    assert.equal(row.cases[1].status, 'unobserved');
  }
  assert.deepEqual(view.components.at(-1).behaviors, []);
  const other = normalizeSnapshot(sample(tunnel));
  assert.throws(() => projectSnapshot(other, data), /同一仓库/);
  const secondary = projectSnapshot(other);
  assert.equal(secondary.components[0].cases.length, 2);
  assert.equal(secondary.behaviors[0].cases[0], secondary.behaviors[1].cases[0]);
  assert.equal(secondary.unmapped[0].id, 'preset.late-update');
});

test('稳定 ID 改名记迁移，等量增删和重映射分列，比较版本锚点及上游', () => {
  const old = sample();
  old.architecture = {repository: catalog.repository, headSha: old.headSha,
    nodes: [{id: 'wakegw', title: '网关', paths: [{path: 'src/wake.mjs', blob: '1'.repeat(40)}]},
      {id: 'bus4330', title: '总线', paths: []}], edges: [{from: 'bus4330', to: 'wakegw'}]};
  const next = structuredClone(old);
  next.catalog.cases[0].name = 'new title';
  next.catalog.cases[1].id = 'new-test';
  next.catalog.cases[2].behaviorIds = ['sender.pending'];
  next.architecture.nodes[0].paths[0].blob = '2'.repeat(40);
  const view = projectSnapshot(normalizeSnapshot(next), normalizeSnapshot(old));
  assert.deepEqual(view.changes.map(row => row.change), ['moved', 'removed', 'modified', 'added']);
  assert.deepEqual(view.components[0].paths, ['src/wake.mjs']);
  assert.deepEqual(view.components[0].consumers, ['bus4330']);
});

test('报告隔离损坏文件、软链接和未知字段，拒绝错仓、错文件及重复证据', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'quality-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const a = sample();
  a.private = a.files[0].results[0].private = 'do-not-export';
  await writeFile(path.join(temp, 'a.json'), JSON.stringify(a));
  await writeFile(path.join(temp, 'b.json'), '{');
  await symlink('a.json', path.join(temp, 'link.json'));
  const records = await readQualityRecords(temp);
  assert.equal(records.snapshots.length, 1);
  assert.equal(records.issues.length, 2);
  assert.ok(!JSON.stringify(records).includes('do-not-export'));
  await writeFile(path.join(temp, 'conflict.json'), JSON.stringify({...a, headSha: '0'.repeat(40)}));
  const conflict = await readQualityRecords(temp);
  assert.equal(conflict.snapshots.length, 0);
  assert.equal(conflict.issues.length, 4);
  for (const change of [
    row => row.files[0].results.push(row.files[0].results[0]),
    row => row.files[0].file = 'test/orca.test.mjs',
    row => row.architecture = {repository: tunnel.repository},
    row => row.observation = {repository: tunnel.repository},
    row => row.files[0].results[0].status = 'green',
  ]) {
    const value = sample();
    change(value);
    assert.throws(() => normalizeSnapshot(value));
  }
});

test('跨仓依赖使用所选轮次和其他仓最新轮次，保留重复声明来源并区分多版本', () => {
  const make = (assets, version) => {
    const data = sample(assets);
    const dep = {name: 'shared', version, declared: '^1.0', kind: 'devDependencies',
      source: 'package.json', componentIds: [assets.components[0].id]};
    data.dependencies = [dep, {...dep, kind: 'peerDependencies'}];
    return normalizeSnapshot(data);
  };
  const a = make(catalog, '1.1.0');
  const b = make(tunnel, '1.0.0');
  const newer = {...make(tunnel, '1.1.0'), startedAt: '2026-12-13T00:00:00.000Z'};
  assert.equal(dependencyInventory([a, b], a)[0].divergent, true);
  const [item] = dependencyInventory([newer, a, b], a);
  assert.equal(item.divergent, false);
  assert.equal(item.projects.length, 2);
  assert.equal(item.projects[0].components.size, 1);
  assert.equal(item.projects[1].sources.length, 2);
  assert.equal(dependencyInventory([newer, a, b], b)[0].divergent, true);
});

test('基线发现保留相对文件位置，拒绝非测试目录中的路径', () => {
  const finding = {code: 'source-changed', file: 'test/critical.test.mjs'};
  const input = {schemaVersion: 1, mode: 'baseline-experiment', repository: catalog.repository,
    baselineSha: catalog.sourceSha, checks: [{scenario: 'weakened', verdict: 'review',
      expected: ['wake.brief'], passed: ['wake.brief'], findings: [finding], headSha: catalog.sourceSha, runId: 'run-1'}]};
  assert.deepEqual(normalizeExperiment(input).checks[0].findings, [finding]);
  finding.file = '/private/source';
  assert.throws(() => normalizeExperiment(input));
});

test('专项导入可以列出 L2 和 L3，用例不参与本地 Node 采集，缺证据保持未知', () => {
  const report = sample(tunnel);
  report.files = [];
  report.catalog.cases[0].level = 'L2';
  report.catalog.cases[0].file = 'e2e/specs/03-environment-presets.spec.mjs';
  report.catalog.cases[1].level = 'L3';
  assert.throws(() => normalizeSnapshot(report));
  const view = projectSnapshot(normalizeSnapshot({...report, mode: 'project-report'}));
  assert.deepEqual(view.components[0].cases.map(c => [c.level, c.status]), [['L2','unobserved'],['L3','unobserved']]);
});

test('重复导入幂等，冲突不覆盖，离线页面安全嵌入含特殊标记的报告', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'quality-cli-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const directory = path.join(temp, 'store');
  const report = path.join(temp, 'report.json');
  const cli = fileURLToPath(new URL('../scripts/quality/center.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, '--report', report, '--directory', directory, '--offline'],
    {encoding: 'utf8', cwd: temp});
  const data = sample();
  data.catalog.behaviors[0].expect = '</script><b>unexpected</b>';
  await writeFile(report, JSON.stringify(data));
  for (let i = 0; i < 2; i++) {
    const res = run();
    assert.equal(res.status, 0, res.stderr);
  }
  const page = await readFile(path.join(directory, 'index.html'), 'utf8');
  assert.ok(!page.includes(data.catalog.behaviors[0].expect));
  assert.match(page, /quality-snapshots/);
  assert.ok(!page.includes('src="quality.js"'));
  await writeFile(report, JSON.stringify({...data, headSha: 'a'.repeat(40)}));
  assert.notEqual(run().status, 0);
  const records = await readQualityRecords(directory);
  assert.equal(records.snapshots.length, 1);
  assert.equal(records.snapshots[0].headSha, data.headSha);
});

test('新基线汇总保留五组 ID，旧汇总不补数据，拒绝声称通过但无运行记录的扩展报告', () => {
  const check = {scenario:'control', verdict:'observed', expected:['wake.brief'], passed:['wake.brief'],
    headSha: catalog.sourceSha, runId:'run-1', findings:[]};
  const data = {schemaVersion:1, mode:'baseline-experiment', repository:catalog.repository,
    baselineSha:catalog.sourceSha, checks:[check]};
  assert.equal(normalizeExperiment(data).checks[0].executed, undefined);
  Object.assign(check, {discovered:['wake.brief'], selected:['wake.brief'], executed:['wake.brief'], retestIds:[]});
  assert.deepEqual(normalizeExperiment(data).checks[0], check);
  check.executed = [];
  assert.throws(() => normalizeExperiment(data));
});

test('独立核对按仓库、完整提交和运行号单列，只保留五组证据与受监测路径，拒绝矛盾结论', async t => {
  const run = sample(), all = ['wake.brief'];
  const row = {schemaVersion:1, mode:'baseline-shadow', repository:catalog.repository, baselineSha:catalog.sourceSha,
    headSha:run.headSha, runId:run.runId, baselineDigest:'b'.repeat(64), startedAt:run.startedAt,
    expected:all, discovered:all, selected:all, executed:all, passed:all, wholeFiles:true,
    verdict:'review', retestIds:all, findings:[], files:[{private:'redact'}],
    watched:[{file:'scripts/quality/pilot.mjs', baselineDigest:'1'.repeat(64), candidateDigest:'2'.repeat(64)}]};
  const dir = await mkdtemp(path.join(os.tmpdir(), 'quality-shadow-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await writeFile(path.join(dir, 'shadow.json'), JSON.stringify(row));
  await writeFile(path.join(dir, 'run.json'), JSON.stringify(run));
  const result = await readQualityRecords(dir);
  assert.equal(result.snapshots.length, 1);
  assert.equal(result.shadows.length, 1);
  assert.deepEqual(result.shadows[0].watched, row.watched);
  assert.equal(result.shadows[0].files, undefined);
  for (const invalid of [{wholeFiles:false}, {simulation:'wrong-head'}, {headSha:'short'}, {verdict:'observed'},
    {executed:[]}, {expected:['another']}, {watched:[{...row.watched[0], file:'../other'}]}]) {
    assert.throws(() => normalizeShadow({...row,...invalid}));
  }
});

test('功能用例交叉筛选组件、场景与层级，按接口、模块、用例文件、版本和缺陷来源准确定位', async () => {
  const {featureRows} = await import('../packages/quality-center/client/projection.js');
  const {runLabel} = await import('../packages/quality-center/client/portfolio.js');
  const data = sample(tunnel);
  data.mode = 'project-report';
  data.catalog.version = '4.2.0-rc';
  data.catalog.behaviors[0].defect = '回归样例 #17';
  data.catalog.components[0].paths = ['src/presets'];
  data.catalog.contracts = [{id:'saveOriginal',title:'预设写入服务',providerId:'environment',consumers:[]}];
  data.catalog.cases.push({...data.catalog.cases[0],id:'packed',level:'L2',behaviorIds:['preset.concurrent'],
    file:'e2e/packed.spec.mjs'});
  const snapshot = normalizeSnapshot(data);
  const view = projectSnapshot(snapshot);
  const select = options => featureRows(view,snapshot.catalog,options);
  const ids = query => select({query}).map(row => row.id);
  assert.match(runLabel(snapshot),/4\.2\.0-rc/);
  assert.equal(ids('4.2.0-RC').length,4);
  assert.equal(ids('src/presets').length,4);
  assert.deepEqual(ids('saveoriginal'),['preset.concurrent','preset.late-update']);
  assert.deepEqual(ids('预设写入服务'),ids('saveoriginal'));
  assert.deepEqual(ids('#17'),['preset.concurrent']);
  assert.deepEqual(ids('e2e/packed.spec'),['preset.concurrent']);
  const query = {component:'environment',variant:'error',level:'L2',query:'#17'};
  assert.deepEqual(select(query).map(row => row.cases.map(item => item.id)),[['packed']]);
  for (const change of [{component:'another'}, {variant:'normal'}, {level:'L0'}, {query:'test/environment-editor'}]) {
    assert.deepEqual(select({...query,...change}),[]);
  }
  assert.equal(view.behaviors[0].cases.length,2);
  assert.deepEqual(select({level:'L1'}).map(row => row.id),['preset.concurrent','preset.persist','preset.offline-reference']);
  assert.deepEqual(select({}).at(-1).cases,[]);
  assert.doesNotMatch(runLabel(normalizeSnapshot(sample(tunnel))),/产品版本|undefined/);
});

test('合并的实包证据只属于原仓、原提交的指定用例，双来源不可串轮或覆盖整文件失败', () => {
  const row = sample(tunnel);
  row.mode = 'project-report';
  row.catalog.adapter = 'node';
  row.catalog.version = '0.4.0';
  row.runtime = 'Node.js ' + row.node;
  const extra = {id:'preset.late-update.packed',behaviorIds:['preset.late-update'],level:'L2',
    name:'另一页先保存时，旧修订返回 409 并保留浏览器草稿 @packed @cross-page',
    file:'e2e/specs/03-environment-presets.spec.mjs'};
  row.catalog.cases.push(extra);
  row.files[0].results.push({id:row.catalog.cases[1].id,status:'pass'});
  row.files.push({file:extra.file,success:true,results:[{id:extra.id,status:'pass'}]});
  row.packed = {repository:tunnel.repository,headSha:row.headSha,caseId:extra.id,
    localRunId:'dcb9c3b3-590b-4119-b6bd-baeccf308045',localStartedAt:'2026-12-11T12:00:00.000Z',
    packedRunId:'20261211T121000Z-packed',packedStartedAt:'2026-12-11T12:10:00.500Z',
    packedFinishedAt:'2026-12-11T12:15:00.000Z',localDigest:'1'.repeat(64),
    packedDigest:'2'.repeat(64),packageDigest:'3'.repeat(64)};
  const saved = normalizeSnapshot({...row,packed:{...row.packed,payload:'PRIVATE'}});
  assert.deepEqual(saved.packed,row.packed);
  assert.deepEqual(normalizeSnapshot(saved),saved);
  for (const change of [
    r=>r.dirty=true, r=>r.checkoutChanged=true, r=>r.packed.headSha='8'.repeat(40),
    r=>r.packed.repository='acme/fake', r=>r.catalog.repository=r.packed.repository='acme/fake',
    r=>r.packed.localRunId=r.runId,r=>r.runId=r.packed.packedRunId,r=>r.packed.caseId=r.catalog.cases[0].id,
    r=>r.packed.localDigest='missing', r=>r.packed.packedFinishedAt=r.packed.localStartedAt,
    r=>r.files[1].success=false, r=>r.files[1].results[0].status='skip',
    r=>r.files.shift(), r=>r.files[0].results.pop(), r=>r.files[0].success=false,
    r=>r.files[0].results[0].status='fail',
    r=>r.files[0].results[0].children=[{name:'retry',status:'skip'}],
    r=>{ r.files.shift(); r.catalog.cases.splice(0,2); },
    r=>r.catalog.cases[0].level='L2', r=>r.catalog.cases[1].level='L3',
    r=>{ r.catalog.cases[0].file=extra.file; r.files[1].results.push(r.files[0].results.shift()); },
    r=>{
      r.files[0].file='e2e/specs/unrelated.spec.mjs';
      for (const item of r.catalog.cases.slice(0,2)) item.file=r.files[0].file;
    },
    r=>r.catalog.adapter='python', r=>delete r.node, r=>delete r.runtime,
    r=>r.runtime='Python 3.13', r=>r.runtime='Node.js v25.0.0',
    r=>{ r.node='bogus'; r.runtime='Node.js bogus'; },
    r=>r.packed.packedFinishedAt=r.packed.packedStartedAt,
    r=>r.catalog.cases.at(-1).name='other',r=>r.files.pop(),r=>r.ci={trigger:'pull_request',shards:1},
  ]) {
    const bad = structuredClone(row);
    change(bad);
    assert.throws(()=>normalizeSnapshot(bad));
  }
});
