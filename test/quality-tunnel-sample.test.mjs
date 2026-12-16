import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../scripts/quality/tunnel-sample.mjs', import.meta.url));
const sample = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], {stdio:['ignore','pipe','pipe']}));
const driver = 'dsh-tunnel-device-driver-opcua';
const provider = 'dsh-tunnel-data-sources';

test('隧道样例的六个采集场景只关联有对应断言的两条用例，装配声明不暗示运行状态', () => {
  const catalog = sample();
  assert.equal(catalog.sourceSha, 'fac7ad459803293836efb859b9d10aae13e57f3e');
  const plugin = catalog.components.find(row => row.id === driver);
  assert.equal(plugin.title, 'OPC UA 驱动插件');
  assert.equal(plugin.version, undefined);
  assert.equal(plugin.attributes.包版本, '0.4.0');
  assert.ok(plugin.paths.includes('src/device-driver-opcua-plugin.ts'));
  const service = catalog.contracts.find(c => c.id === 'tunnelDataSources');
  assert.equal(service.title, '数据源服务');
  assert.equal(service.providerId, provider);
  assert.deepEqual(service.consumers, [{componentId:driver}]);
  const scenarios = catalog.behaviors.filter(b => b.feature === '设备数据采集' && b.componentIds.includes(driver));
  const cases = Object.fromEntries(scenarios.map(b => [b.title,
    catalog.cases.filter(c => c.behaviorIds.includes(b.id)).map(c => c.id)]));
  assert.equal(scenarios.length, 6);
  assert.deepEqual(cases, {
    正常数据采集:['opcua.simulation-lifecycle'], 连接异常:['opcua.kepware-connection'],
    断线恢复:['opcua.kepware-connection'], 接口兼容性:[], 依赖缺失:[],
    插件卸载与重新加载:['opcua.simulation-lifecycle'],
  });
  assert.deepEqual(catalog.cases.find(c => c.id === 'opcua.simulation-lifecycle').behaviorIds,
    ['opcua.simulation','opcua.reinstall']);
  assert.equal(catalog.cases.find(c => c.id === 'opcua.kepware-connection').file, 'test/device-runtime-kepware.test.js');
  assert.ok(!catalog.assemblies.find(a => a.id === 'default').componentIds.includes(driver));
  assert.deepEqual(catalog.assemblies.filter(a => a.host === 'DSH' && a.componentIds.includes(driver)), [
    {id:'opcua-packed',host:'DSH',profile:'OPC UA 实包测试',componentIds:[provider,driver],
      paths:['e2e/specs/16-device-runtime.spec.mjs']},
  ]);
  assert.equal(catalog.governance, undefined);
});

test('指定隧道检出后按同一提交定位新版源码、包版本和接口文件，错仓和缺失路径拒绝', t => {
  const root = mkdtempSync(join(tmpdir(), 'quality-tunnel-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'});
  const write = (file, body = '') => {
    mkdirSync(dirname(join(root,file)), {recursive:true});
    writeFileSync(join(root,file),body);
  };
  const commit = () => {
    git('add','.');
    git('-c','user.name=Trial','-c','user.email=trial@example.invalid','commit','-qm','fixture');
  };
  git('init','-q');
  write('package.json', JSON.stringify({name:'dsh-tunnel-view',version:'0.5.0'}));
  const entry = 'src/plugins/device-driver-opcua/device-driver-opcua-plugin.ts';
  for (const path of [entry, 'src/plugins/data-sources/data-sources-plugin.ts', 'src/device-opcua/config.ts',
    'src/data-sources/store.ts', 'src/domain/opcua/opcua-simulation.ts', 'src/contracts/data-sources-contract.ts',
    'src/contracts/scene-environment-contract.ts', 'src/plugins/environment/scene-environment-plugin.ts',
    'src/plugins/environment/environment-store.ts', 'src/plugins/environment/environment-preset-admin.ts',
    ...sample().assemblies.flatMap(a => a.paths)]) write(path);
  write('e2e/specs/03-environment-presets.spec.mjs',
    "test('另一页先保存时，旧修订返回 409 并保留浏览器草稿 @packed @cross-page', async () => {});");
  commit();
  assert.throws(() => sample('--root',root), /仓库/);
  git('remote','add','origin','https://github.com/wug7077-boop/dsh-tunnel-view.git');
  write('package.json', JSON.stringify({name:'dsh-tunnel-view',version:'dirty'}));
  const catalog = sample('--root',root);
  assert.equal(catalog.title, 'DSH Tunnel View');
  assert.ok(!catalog.cases.some(c => c.behaviorIds.includes('preset.late-update')));
  assert.equal(catalog.sourceSha, git('rev-parse','HEAD').trim());
  const plugin = catalog.components.find(c => c.id === driver);
  assert.equal(plugin.attributes.包版本, '0.5.0');
  assert.deepEqual(plugin.paths,[entry,'src/device-opcua','src/domain/opcua/opcua-simulation.ts']);
  assert.deepEqual(catalog.contracts.find(c => c.id === 'tunnelDataSources').paths, ['src/contracts/data-sources-contract.ts']);
  rmSync(join(root,entry));
  write('src/device-driver-opcua-plugin.ts');
  commit();
  assert.throws(() => sample('--root',root), /路径/);
});

test('隧道旧修订冲突仅按已核验的实包断言版本登记，标题相同或工作区未提交均不能代替', async () => {
  const {packedCase} = await import('../scripts/quality/tunnel-packed.mjs');
  const file = 'e2e/specs/03-environment-presets.spec.mjs';
  const reviewed = packedCase('2e93d6c7b17e27d842785c7fa794d0af844f6bd0');
  assert.deepEqual(reviewed, {id:'preset.late-update.packed',behaviorIds:['preset.late-update'],level:'L2',file,
    name:'另一页先保存时，旧修订返回 409 并保留浏览器草稿 @packed @cross-page'});
  assert.equal(packedCase(undefined),undefined);
  assert.equal(packedCase('0'.repeat(40)),undefined);
  assert.ok(!sample().cases.some(c => c.id === reviewed.id));
});

test('实包回执只合成同一干净检出、独立指定的两轮完整证据，拒绝伪造来源和用例', async () => {
  const {packedCase, combineTunnel} = await import('../scripts/quality/tunnel-packed.mjs');
  const {createHash} = await import('node:crypto');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const bytes = data => Buffer.from(JSON.stringify(data));
  const catalog = sample();
  const target = packedCase('2e93d6c7b17e27d842785c7fa794d0af844f6bd0');
  const localIds = catalog.cases.map(c => c.id);
  const files = [...Map.groupBy(catalog.cases,c => c.file)].map(([file,items]) =>
    ({file,success:true,results:items.map(({id}) => ({id,status:'pass'}))}));
  catalog.cases.push(target);
  const revision = {repository:catalog.repository,headSha:catalog.sourceSha,dirty:false};
  const local = {schemaVersion:1,mode:'project-report',headSha:revision.headSha,catalog,catalogDigest:hash(bytes(catalog)),
    runId:'59e34d0a-e7f1-4a3a-b95c-93240839dd7c',startedAt:'2024-12-15T13:00:00.000Z',
    files,dirty:false,checkoutChanged:false,runtime:'Node.js v24.19.0',node:'v24.19.0',
    summary:{repository:revision.repository,headSha:revision.headSha,runId:'59e34d0a-e7f1-4a3a-b95c-93240839dd7c',
      requested:catalog.cases.length,passed:localIds.length,execution:{localIds,externalIds:[target.id]}}};
  const network = {expectedRejections:[{method:'POST',path:'/twin/api/environment-presets/save',status:409}],
    unexpectedResponses:[],failedRequests:[],pageErrors:[],consoleErrors:[]};
  const titles = [target.name,'another @packed'];
  const tests = {status:'passed',startedAt:'2024-12-15T13:01:02.000Z',durationMs:120,
    tests:titles.map(title=>({file:target.file.slice(4),title,selected:true,status:'passed',durationMs:40,errors:[],network}))};
  const unchanged = {unchanged:true,changed:[],removed:[]};
  const reclaim = {groupGone:true,closed:true,portReleased:true};
  const packed = {protocol:'dsh-tunnel-view-e2e-report-v1',runId:'20241215T130100Z-packed',mode:'packed',
    grep:'@packed',specs:['03-environment-presets'],startedAt:'2024-12-15T13:01:00.000Z',finishedAt:'2024-12-15T13:01:03.000Z',
    candidate:{commit:revision.headSha,changes:[]},missing:[],failures:[],exitCode:0,tests,
    environment:{'Node 24 及以上':'24.19.0'},sandbox:{reclaimed:{rootRemoved:true},steps:[{exitCode:0}],
      hosts:Object.fromEntries(['a','b','c-core-first','c-assets-first'].map(id=>[id,{reclaim}])),
      tarballs:{main:{file:'dsh-tunnel-view-0.4.0.tgz',sha256:'e'.repeat(64)}}},
    isolation:{'dsh-tunnel-view-data':unchanged,'.dsh/profiles':unchanged}};
  const merge = (change=()=>{}) => {
    const copy=structuredClone({local,packed,tests:structuredClone(tests),revision});
    change(copy);
    return combineTunnel({revision:copy.revision,catalogBytes:bytes(catalog),titles,localBytes:bytes(copy.local),
      packedBytes:bytes(copy.packed),testBytes:bytes(copy.tests),localRun:local.runId,packedRun:packed.runId});
  };
  const result=merge();
  assert.notEqual(result.runId,local.runId);
  const fromMain = merge(({local})=>{local.round={kind:'mainline',branch:'trunk',observedAt:local.startedAt};});
  assert.equal(fromMain.round.kind,'experiment');
  assert.equal(result.packed.localDigest,hash(bytes(local)));
  assert.equal(result.packed.packedDigest,hash(bytes(packed)));
  assert.equal(result.packed.packedRunId,packed.runId);
  assert.equal(result.files.length,files.length+1);
  assert.deepEqual(result.files.at(-1).results,[{id:target.id,status:'pass',durationMs:40}]);
  assert.ok(!JSON.stringify(result).includes('expectedRejections'));
  for (const change of [
    x=>x.revision.dirty=true,x=>x.revision.repository='other/repo',x=>x.local.runId='stale',
    x=>x.local.dirty=true,x=>x.local.checkoutChanged=true,x=>x.local.ci={},x=>x.local.packed={},
    x=>x.local.catalogDigest='b'.repeat(64),x=>x.local.catalog.cases[0].name='other',
    x=>x.local.summary.runId='stale',x=>x.local.summary.passed=5,
    x=>x.local.files.pop(),x=>x.local.files[0].success=false,x=>x.local.files[0].results[0].status='skip',
    x=>x.packed.protocol='other',x=>x.packed.runId='20241215T130102Z-packed',
    x=>x.packed.candidate.changes.push('modified'),x=>x.packed.candidate.commit='c'.repeat(40),
    x=>x.packed.sandbox.reclaimed.rootRemoved=false,x=>x.packed.sandbox.hosts.a.reclaim.closed=false,
    x=>x.packed.isolation['.dsh/profiles'].unchanged=false,x=>x.packed.exitCode=2,
    x=>x.packed.sandbox.tarballs.main.file='other.tgz',x=>x.packed.finishedAt=x.packed.startedAt,
    x=>x.tests.tests[0].durationMs=50,
  ]) assert.throws(()=>merge(change));
  for (const change of [
    x=>x.status='running',x=>x.tests.pop(),x=>x.tests.push(x.tests[0]),x=>x.tests[0].status='failed',
    x=>x.tests[1].status='skipped',x=>x.tests[0].selected=false,x=>x.tests[0].file='other.spec.mjs',
    x=>x.tests[0].network.expectedRejections[0].status=400,x=>x.tests[0].errors.push('unexpected'),
  ]) assert.throws(()=>merge(x=>{change(x.packed.tests);x.tests=x.packed.tests;}));
});

test('隧道只按已核对的测试文件补登记兼容、依赖恢复与多路反馈缺陷，不能用同名文件代替',async()=>{
  const {registerOpcuaProtection}=await import('../scripts/quality/tunnel-protection.mjs');
  const runtime='test/device-runtime-opcua.test.js', feedback='test/device-runtime-opcua-control.test.js';
  const files=new Map([[runtime,'1b2f7e13b176bd79b7b4e799468c7d968133fa7f'],[feedback,'1e650b1e6d340d77db5576bca094c95f660f4b88']]);
  const original=sample();
  for (const changed of [runtime,feedback,null]) {
    const checked=structuredClone(original), source=new Map(files);
    if (changed) source.set(changed,'3'.repeat(40));
    registerOpcuaProtection(checked,source);
    const cases=checked.cases.slice(original.cases.length).map(c=>c.id);
    assert.deepEqual(cases,[
      ...(changed===runtime ? [] : ['opcua.legacy-registration','opcua.service-recovery']),
      ...(changed===feedback ? [] : ['opcua.feedback-command']),
    ]);
    assert.equal(checked.behaviors.find(b=>b.id==='opcua.compatibility').version,changed===runtime ? 1 : 2);
    assert.equal(checked.behaviors.find(b=>b.id==='opcua.feedback')?.defect,changed===feedback ? undefined : '5ba3141');
  }
});
