import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {normalizeSnapshot} from '@xieshu-v2/quality-center/records';
import {registrationPlan} from '@xieshu-v2/quality-center/governance';
import {registrationPanel} from '../packages/quality-center/client/portfolio.js';

const file = 'tests/test_temperature.py';
function sample() {
  const catalog = JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json',import.meta.url)));
  catalog.cases.pop();
  const scan = {sources:['src/new.py'],sourceCount:1,tests:[file,'tests/test_extra.py'],testCount:2,
    truncated:false,components:[{id:'plugin',path:'src/new.py',provides:['timer'],consumes:[]}],assemblies:[],
    testSelectors:{truncated:false,files:[{file,count:3,matched:['negative'],ambiguous:['invalid']},
      {file:'tests/test_extra.py',count:4,matched:[],ambiguous:[]}]}};
  return {schemaVersion:1,mode:'project-report',runId:'now',catalog,headSha:'a'.repeat(40),
    catalogDigest:'b'.repeat(64),startedAt:'2026-12-12T01:00:00.000Z',runtime:'Python 3.11',dirty:false,checkoutChanged:false,
    governance:{scan},dependencies:[{ecosystem:'pypi',name:'ujson',source:'requirements.txt',kind:'dependencies',
      version:null,declared:null,componentIds:[]}],files:[{file,success:true,results:[{id:'negative',status:'pass'}]}]};
}
test('登记规划逐文件盘点，同一文件只列一次，区分未登记、同名和未通过，不外发测试名', () => {
  const data=sample();
  data.catalog.cases[0].name='PRIVATE-SELECTOR';
  const plan=registrationPlan(normalizeSnapshot(data));
  assert.equal(plan.repository,data.catalog.repository);
  assert.equal(plan.catalogDigest,data.catalogDigest);
  assert.equal(plan.previous,null);
  assert.equal(plan.groups.tests.length,2);
  assert.equal(plan.groups.tests[0].file,'tests/test_extra.py');
  assert.equal(plan.groups.tests[0].missing,4);
  const partial=plan.groups.tests[1];
  assert.equal(partial.missing,1);
  assert.deepEqual(partial.ambiguous,['invalid']);
  assert.deepEqual(partial.unverified,['invalid']);
  assert.deepEqual(partial.caseIds,['negative','invalid']);
  assert.equal(plan.groups.source[0].plugins[0].provides[0],'timer');
  assert.equal(plan.groups.mapping[0].id,'alarm.threshold');
  assert.equal(plan.groups.dependencies[0].name,'ujson');
  assert.equal(plan.scope.missingSelectors,5);
  assert.doesNotMatch(JSON.stringify(plan),/PRIVATE-SELECTOR/);
});
test('新增登记按稳定 ID 比较，历史无明细和范围收缩不宣称已解决，拒绝跨仓与复用运行号', () => {
  const data=sample(), current=normalizeSnapshot(data);
  const older=structuredClone(current);
  older.runId='before';
  older.catalog.cases.pop();
  older.governance.scan.tests.push('tests/test_gone.py');
  delete older.governance.scan.testSelectors;
  const plan=registrationPlan(current,older);
  assert.equal(plan.previous.runId,'before');
  assert.deepEqual(plan.changes.cases.added,['invalid']);
  assert.deepEqual(plan.changes.cases.removed,[]);
  assert.ok(plan.scope.warnings.some(w=>w.includes('缩小')));
  assert.throws(()=>registrationPlan(current,current));
  older.catalog.repository='local/other';
  assert.throws(()=>registrationPlan(current,older));
  delete data.governance;
  const old=registrationPlan(normalizeSnapshot(data));
  assert.equal(old.scope.missingSelectors,null);
  assert.equal(old.scope.sourceCount,null);
  assert.equal(old.groups.tests[0].missing,null);
});
test('登记规划支持分页、检索与安全跳转，完整导出与 CLI 同口径，拒绝覆盖文件', t => {
  const data=sample();
  data.catalog.behaviors.at(-1).title='<iframe>';
  const dir=mkdtempSync(join(tmpdir(),'quality-plan-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const input=join(dir,'input.json'),output=join(dir,'plan.json');
  writeFileSync(input,JSON.stringify(data));
  const run=()=>execFileSync(process.execPath,[fileURLToPath(new URL('../bin/xieshu.mjs',import.meta.url)),
    'quality','plan','--report',input,'--output',output],{encoding:'utf8',stdio:'pipe'});
  run();
  const plan=registrationPlan(normalizeSnapshot(data));
  assert.deepEqual(JSON.parse(readFileSync(output,'utf8')),JSON.parse(JSON.stringify(plan)));
  assert.throws(run);
  const render=q=>registrationPanel(plan,new URLSearchParams(q));
  assert.match(render('group=mapping'),/&lt;iframe&gt;/);
  assert.doesNotMatch(render('group=mapping'),/<iframe>/);
  assert.match(render('group=tests&q=temperature'),/data-action="case" data-value="invalid"/);
  assert.doesNotMatch(render('group=tests&q=temperature'),/test_extra\.py/);
  for(let i=0;i<22;i++)plan.groups.source.push({file:'src/x'+i+'.py',plugins:[]});
  assert.match(render('group=source&page=2'),/src\/x21.py/);
  assert.doesNotMatch(render('group=source&page=2'),/src\/new.py/);
});

test('有登记但无静态盘点的本地文件需要核实，整文件已通过或部分扫描也不能按零缺口显示', () => {
  const data=sample();
  const scan=data.governance.scan;
  data.files[0].results.push({id:'invalid',status:'pass'});
  scan.testSelectors.files.shift();
  for (const truncated of [false,true]) {
    scan.testSelectors.truncated=truncated;
    const plan=registrationPlan(normalizeSnapshot(data));
    assert.equal(plan.scope.missingSelectors,null);
    assert.equal(plan.scope.knownMissingSelectors,4);
    assert.equal(plan.groups.tests.find(row=>row.file===file).missing,null);
    const page=registrationPanel(plan,new URLSearchParams('group=tests'));
    assert.match(page,/未登记选择器 待盘点/);
    assert.match(page,/缺少静态盘点/);
  }
  scan.testSelectors.truncated=false;
  for (const item of data.catalog.cases) item.level='L2';
  const plan=registrationPlan(normalizeSnapshot(data));
  assert.ok(!plan.groups.tests.some(row=>row.file===file));
  assert.equal(plan.scope.missingSelectors,4);
});

test('仅有总数的旧报告保留已知插件路径，未归属源码与测试文件总数显示待盘点', () => {
  const data=sample();
  const scan=data.governance.scan;
  delete scan.testSelectors;
  delete scan.sources;
  delete scan.tests;
  const plan=registrationPlan(normalizeSnapshot(data));
  assert.equal(plan.scope.sourceCount,null);
  assert.equal(plan.scope.testCount,null);
  assert.equal(plan.groups.source[0].file,'src/new.py');
  const page=registrationPanel(plan,new URLSearchParams('group=source'));
  for (const group of ['未归属源码','待核对测试文件']) assert.ok(page.includes(group+'</strong><span>待盘点'));
  assert.match(page,/src\/new.py/);
});

test('运行期歧义与静态歧义去重，运行确认的用例随查询筛选', () => {
  const data=sample();
  data.files[0].results[0].status='ambiguous';
  data.files[0].results.push({id:'invalid',status:'ambiguous'});
  const plan=registrationPlan(normalizeSnapshot(data));
  assert.deepEqual(plan.groups.tests[1].ambiguous,['negative','invalid']);
  delete data.governance.scan.testSelectors;
  assert.deepEqual(registrationPlan(normalizeSnapshot(data)).groups.tests.find(row=>row.file===file).ambiguous,['negative','invalid']);
  plan.scope.runtimeSelectorIds=['negative'];
  assert.doesNotMatch(registrationPanel(plan,new URLSearchParams('group=tests&q=other')),/本轮运行已确认/);
  assert.match(registrationPanel(plan,new URLSearchParams('group=tests&q=neg')),/本轮运行已确认/);
});

function patrolRounds() {
  const before=sample();
  before.runId='before';
  before.startedAt='2026-12-11T01:00:00.000Z';
  for (const row of before.governance.scan.testSelectors.files) row.selectorDigest='a'.repeat(64);
  const after=structuredClone(before);
  after.startedAt='2026-12-12T01:00:00.000Z';
  after.runId='next';
  const patrol=()=>registrationPlan(normalizeSnapshot(after),normalizeSnapshot(before)).patrol;
  return {before,after,patrol};
}

test('持续巡检按文件识别等量替换，历史缺摘要和范围截断不能当作无变化',()=>{
  const {before,after,patrol}=patrolRounds();
  assert.equal(registrationPlan(normalizeSnapshot(after)).patrol.status,'initial');
  assert.equal(patrol().status,'steady');
  assert.deepEqual(patrol().files,[]);
  const row=after.governance.scan.testSelectors.files[0];
  row.selectorDigest='b'.repeat(64);
  assert.equal(patrol().status,'attention');
  assert.deepEqual(patrol().files,[{file,change:'changed',before:{count:3,missing:1},after:{count:3,missing:1},selectorChanged:true}]);
  delete before.governance.scan.testSelectors.files[0].selectorDigest;
  assert.equal(patrol().status,'incomplete');
  assert.ok(patrol().warnings.some(w=>w.includes('摘要')));
  row.count=4;
  assert.equal(patrol().files[0].selectorChanged,null);
  assert.equal(patrol().files[0].after.missing,2);
  after.governance.scan.testSelectors.truncated=true;
  after.governance.scan.testSelectors.files.pop();
  assert.equal(patrol().status,'incomplete');
  assert.ok(!patrol().files.some(row=>row.change==='removed'));
});

test('持续巡检点名整文件退步、未归属范围扩大和撤掉的登记，已缩小的登记缺口单独保留',()=>{
  const {before,after,patrol}=patrolRounds();
  after.files[0].success=false;
  after.governance.scan.sources.push('src/not_assigned.py');
  after.governance.scan.sourceCount++;
  after.dependencies[0].name='changed';
  const check=patrol();
  assert.equal(check.status,'attention');
  assert.deepEqual(check.regressions,['negative']);
  assert.ok(check.newFindings.includes('test.negative'));
  assert.deepEqual(check.addedGaps.source,['src/not_assigned.py']);
  assert.match(check.addedGaps.dependencies[0],/changed/);
  const improvement=patrolRounds();
  const row=improvement.after.governance.scan.testSelectors.files[0];
  improvement.after.catalog.cases.push({...after.catalog.cases[0],id:'more',name:'TemperatureTests.test_more'});
  improvement.after.files[0].results.push({id:'more',status:'pass'});
  row.matched.push('more');
  assert.equal(improvement.patrol().status,'steady');
  assert.equal(improvement.patrol().files[0].selectorChanged,false);
  assert.equal(improvement.patrol().files[0].after.missing,0);
  const removed=registrationPlan(normalizeSnapshot(improvement.before),normalizeSnapshot(improvement.after));
  assert.equal(removed.patrol.status,'attention');
  assert.deepEqual(removed.changes.cases.removed,['more']);
  assert.deepEqual(removed.patrol.regressions,[]);
  before.dirty=true;
  assert.equal(patrol().status,'incomplete');
});

test('巡检命令自动取同仓相邻轮次，新增风险和首次采集退出 1，拒绝混仓及覆盖输出',t=>{
  const {before,after}=patrolRounds();
  const dir=mkdtempSync(join(tmpdir(),'quality-patrol-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const old=join(dir,'old.json'),input=join(dir,'input.json');
  const command=(args,expected)=>{
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../bin/xieshu.mjs',import.meta.url)),
      'quality','patrol','--report',input,...args],{encoding:'utf8'});
    assert.equal(result.status,expected,result.stdout+result.stderr);
    return result.stdout && JSON.parse(result.stdout);
  };
  writeFileSync(input,JSON.stringify(after));
  assert.equal(command(['--directory',dir],1).patrol.status,'initial');
  writeFileSync(old,JSON.stringify(before));
  const same=command(['--directory',dir],0);
  assert.equal(same.previous.runId,'before');
  assert.equal(same.patrol.status,'steady');
  after.files[0].success=false;
  writeFileSync(input,JSON.stringify(after));
  const failed=command(['--previous',old],1);
  assert.equal(failed.patrol.status,'attention');
  assert.deepEqual(failed.patrol.regressions,['negative']);
  command(['--previous',old,'--output',old],2);
  command(['--previous',old,'--directory',dir],2);
  before.startedAt=after.startedAt;
  writeFileSync(old,JSON.stringify(before));
  command(['--previous',old],2);
  const external=join(dir,'reports');
  mkdirSync(external);
  writeFileSync(join(external,'conflict.json'),JSON.stringify({...after,files:[]}));
  command(['--directory',external],2);
  before.catalog.repository='local/mismatch';
  writeFileSync(old,JSON.stringify(before));
  command(['--previous',old],2);
});

test('两轮同时缺本地文件静态盘点也须提示不可比，完整记录才能判断文件增减',()=>{
  const {before,after,patrol}=patrolRounds();
  for (const row of [before,after]) row.governance.scan.testSelectors.files.shift();
  assert.equal(patrol().status,'incomplete');
  const changed=patrolRounds();
  const current=changed.after.governance.scan;
  current.testSelectors.files[1].file=current.tests[1]='tests/test_added.py';
  const result=changed.patrol();
  assert.equal(result.status,'attention');
  assert.deepEqual(result.files.map(f=>[f.file,f.change]),[['tests/test_added.py','added'],['tests/test_extra.py','removed']]);
  assert.deepEqual(result.addedGaps.tests,['tests/test_added.py']);
});

test('不忽略消失的源码和辅助文件，未登记的可解析文件两轮均无盘点时保留未知状态',()=>{
  const lost=patrolRounds();
  lost.before.governance.scan.sources.push('src/removed.py');
  lost.before.governance.scan.sourceCount++;
  assert.equal(lost.patrol().status,'incomplete');
  const helper=patrolRounds();
  helper.before.governance.scan.tests.push('tests/helpers.py');
  helper.before.governance.scan.testCount++;
  assert.equal(helper.patrol().status,'incomplete');
  const omitted=patrolRounds();
  for (const row of [omitted.before,omitted.after]) row.governance.scan.testSelectors.files.pop();
  assert.equal(omitted.patrol().status,'incomplete');
  const plan=registrationPlan(normalizeSnapshot(omitted.after));
  assert.equal(plan.scope.missingSelectors,null);
  for (const row of [omitted.before,omitted.after]) row.governance.scan.tests[1]='tests/helpers.py';
  assert.equal(omitted.patrol().status,'steady');
});

test('两轮同一用例 ID 改绑另一选择器时，完整通过证据也需要复核',()=>{
  const {after,patrol}=patrolRounds();
  after.catalog.cases[0].name='TemperatureTests.test_replaced';
  assert.deepEqual(patrol().reassigned,['negative']);
  assert.equal(patrol().status,'attention');
});
