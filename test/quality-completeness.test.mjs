import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {normalizeSnapshot} from '@xieshu-v2/quality-center/records';
import {auditProject,registrationPlan} from '@xieshu-v2/quality-center/governance';
import {auditPanel} from '../packages/quality-center/client/portfolio.js';
import * as adapters from '../scripts/quality/adapters/index.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function sample() {
  const catalog = JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json', import.meta.url)));
  catalog.quality = {templates:['python'],framework:'unittest',runtime:'Python 3'};
  const scan = {sourceCount:3, testCount:2, truncated:false, assemblies:[],
    components:[{id:'orphan',path:'extra.py',consumes:[],provides:[]}],
    sources:['decoder.py','alarms.py','extra.py'],tests:['tests/test_temperature.py','tests/test_extra.py']};
  return {schemaVersion:1, mode:'project-report', runId:'sample', headSha:'a'.repeat(40),
    dirty:false, checkoutChanged:false, startedAt:'2026-12-12T01:00:00.000Z',runtime:'Python 3.11',
    catalogDigest:'b'.repeat(64), catalog, files:[], governance:{scan}};
}

test('仅有文件数、范围缩小或截断时，旧的未归属文件和插件候选不能计为已解决', () => {
  const previous = normalizeSnapshot(sample());
  const prior = ['inventory.source','inventory.tests','candidate.orphan'];
  assert.ok(prior.every(id => auditProject(previous).findings.some(f => f.id === id)));
  for (const change of [
    scan => { delete scan.sources; delete scan.tests; },
    scan => { scan.sources.pop(); scan.sourceCount--; scan.tests.pop(); scan.testCount--; },
    scan => { scan.truncated = true; },
  ]) {
    const data = sample();
    data.governance.scan.components = [];
    change(data.governance.scan);
    const result = auditProject(normalizeSnapshot(data), previous);
    assert.ok(!result.findings.some(f => prior.includes(f.id) && f.state === 'resolved'));
    assert.ok(result.scope.warnings.length > 0);
    assert.match(auditPanel(result,new URLSearchParams(),previous), /无法确认|范围缩小/);
  }
  const complete = sample();
  complete.catalog.components[0].paths.push('extra.py');
  complete.catalog.cases.push({...complete.catalog.cases[0], id:'extra', file:'tests/test_extra.py'});
  complete.architecture = {headSha:complete.headSha,repository:complete.catalog.repository,edges:[],
    nodes:complete.catalog.components.map(c => ({id:c.id,title:c.title, paths:c.paths.map(path => ({path,blob:'c'.repeat(40)}))}))};
  const result = auditProject(normalizeSnapshot(complete), previous);
  assert.ok(prior.every(id => result.findings.some(f => f.id === id && f.state === 'resolved')));
});

function project(t, adapter, file, contents, selected) {
  const dir = mkdtempSync(join(tmpdir(),'quality-selectors-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const cwd = join(dir,'meter');
  mkdirSync(join(cwd,'tests'),{recursive:true});
  const write = (name, bytes) => writeFileSync(join(cwd,name),bytes);
  const catalog = {schemaVersion:1, adapter, repository:'local/meter', sourceSha:'0'.repeat(40),
    quality:{templates:[adapter]}, components:[{id:'meter',title:'温度计'}],
    behaviors:[{id:'read', version:1,feature:'采集', expect:'读数',variant:'normal',componentIds:['meter'],interfaces:[]}],
    cases:selected.map((name, i) => ({id:'c'+i,file,name,behaviorIds:['read'],level:'L1'}))};
  write(file, contents);
  write('quality.json',JSON.stringify(catalog));
  const env = {PATH:process.env.PATH, HOME:dir,GIT_CONFIG_NOSYSTEM:'1'};
  const git = (...args) => execFileSync('git', args, {cwd,env});
  git('init','-q');
  const commit = () => {
    git('add','.');
    git('-c','user.email=trial@example.invalid','-c','user.name=Trial','commit','-qm','sample');
  };
  commit();
  const run = (action,...flags) => {
    const cli = fileURLToPath(new URL('../scripts/quality/cli.mjs',import.meta.url));
    const result = spawnSync(process.execPath,[cli,action,'--catalog','quality.json',...flags],{cwd,env,encoding:'utf8'});
    assert.equal(result.status,1,result.stderr);
    return JSON.parse(result.stdout);
  };
  return {write, commit, run, root:cwd, catalog};
}

test('同一测试文件内另有未登记断言，doctor 和 collect 都按选择器盘点，报告不外发未登记的测试名', t => {
  const file = 'tests/meter.test.mjs';
  const {run, write} = project(t,'node',file,
    "import test from 'node:test'; test('read',()=>{}); test('PRIVATE-CANDIDATE',()=>{});",['read']);
  write('tests/not-tracked.test.mjs',"test('UNTRACKED',()=>{})");
  const doctor = run('doctor');
  assert.equal(doctor.audit.scope.selectorCount,2);
  assert.deepEqual(doctor.audit.uncovered.selectors,[{file,count:1}]);
  assert.ok(doctor.audit.findings.some(row => row.id === 'inventory.selectors'));
  const report = run('collect');
  assert.equal(report.summary.passed,1);
  assert.equal(doctor.scan.testSelectors.files[0].selectorDigest,digest('["PRIVATE-CANDIDATE","read"]'));
  assert.deepEqual(doctor.scan.testSelectors,report.governance.scan.testSelectors);
  assert.deepEqual(report.summary.audit.uncovered.selectors, doctor.audit.uncovered.selectors);
  assert.doesNotMatch(JSON.stringify([doctor,report]), /PRIVATE-CANDIDATE|UNTRACKED/);
  const snapshot = normalizeSnapshot(report);
  const audit = auditProject(snapshot);
  assert.deepEqual(audit.uncovered.selectors, doctor.audit.uncovered.selectors);
  assert.match(auditPanel(audit,new URLSearchParams()), /未登记选择器/);
  const row = report.governance.scan.testSelectors.files[0];
  const legacy = structuredClone(report);
  delete legacy.governance.scan.testSelectors.files[0].selectorDigest;
  assert.deepEqual(normalizeSnapshot(legacy).governance.scan.testSelectors,legacy.governance.scan.testSelectors);
  row.private = 'private';
  assert.ok(!JSON.stringify(normalizeSnapshot(report)).includes('private'));
  for (const patch of [{file:'../secret'}, {file:'tests/other.test.mjs'}, {count:0},
      {ambiguous:['c0']},{matched:['foreign']},{matched:['c0','c0']},
      ...[null,'a'.repeat(63),'A'.repeat(64),'h'.repeat(64),['a'.repeat(64)]].map(selectorDigest => ({selectorDigest}))]) {
    const bad = structuredClone(report);
    Object.assign(bad.governance.scan.testSelectors.files[0],patch);
    assert.throws(() => normalizeSnapshot(bad));
  }
});

test('动态名称、已登记的同名选择器与解析中断分别保留待确认，范围收缩不能抹去旧候选', t => {
  const file = 'tests/meter.test.mjs';
  const {run,write,commit} = project(t,'node',file,
    "test('read',f); test('read',f); test(dynamicName,f); test('extra',f)",['read','dynamic']);
  write('tests/large.test.mjs',"test('TOO-LARGE',f)" + ' '.repeat(512*1024));
  write('tests/bad.test.mjs',"test('parse',");
  commit();
  const {scan,audit} = run('doctor');
  assert.deepEqual(scan.testSelectors,{files:[{file,count:2,matched:[],ambiguous:['c0'],
    dynamicDigest:digest("test('read',f); test('read',f); test(dynamicName,f); test('extra',f)"),
    selectorDigest:digest('["extra","read","read"]')}],truncated:true});
  assert.ok(audit.findings.some(f => f.id === 'ambiguous.c0'));
  assert.ok(audit.findings.some(f => f.id === 'unconfirmed.c1' && /静态/.test(f.message)));
  assert.ok(audit.scope.warnings.some(w => /选择器/.test(w)));
  assert.doesNotMatch(JSON.stringify(audit), /已删除/);
  const old = sample();
  const previousFile = old.catalog.cases[0].file;
  old.governance.scan.testSelectors = {files:[{file:previousFile,count:4,matched:['negative','invalid','threshold'],ambiguous:[]}],truncated:false};
  const before = normalizeSnapshot(old);
  for (const smaller of [undefined, {files:[],truncated:false},
    {files:[{file:previousFile,count:3,matched:['negative','invalid','threshold'],ambiguous:[]}],truncated:false}]) {
    const data = sample();
    data.governance.scan.testSelectors = smaller;
    const result = auditProject(normalizeSnapshot(data),before);
    assert.ok(!result.findings.some(f => f.id === 'inventory.selectors' && f.state === 'resolved'));
    assert.ok(result.scope.warnings.some(w => /选择器/.test(w)));
  }
});

test('Python 发现只静态检查同名方法，语法问题保留缺证，不加载测试模块', {
  skip:spawnSync('python3',['--version']).status !== 0 && '需要 python3',
}, t => {
  const file = 'tests/test_meter.py';
  const {run,write,commit} = project(t,'python',file,
    "raise Exception('do not execute')\nclass Sensor:\n def test_read(self): pass\n def test_read(self): pass\n def test_extra(self): pass\n",
    ['Sensor.test_read']);
  write('tests/test_bad.py','oops = (');
  commit();
  const {scan,audit} = run('doctor');
  assert.deepEqual(scan.testSelectors,{files:[{file,count:2,matched:[],ambiguous:['c0'],
    selectorDigest:digest('["Sensor.test_extra","Sensor.test_read","Sensor.test_read"]')}],truncated:true});
  assert.ok(audit.findings.some(f => f.id === 'ambiguous.c0'));
  assert.deepEqual(audit.uncovered.selectors,[{file,count:1}]);
});

test('删除映射缺口对应行为或失败用例不能充当补测或通过回执', () => {
  const old = sample();
  old.catalog.behaviors.push({...old.catalog.behaviors[0],id:'recovery',variant:'recovery'});
  const current = sample();
  current.catalog.cases.shift();
  const audit = auditProject(normalizeSnapshot(current), normalizeSnapshot(old));
  for (const id of ['unmapped.recovery','test.negative']) {
    assert.ok(!audit.findings.some(item => item.id === id && item.state === 'resolved'));
  }
  assert.ok(audit.scope.warnings.some(item => /行为|用例/.test(item)));
});

test('对照报告只有统计数时保留范围提示，不能用更小的现有清单推断已覆盖同一组件', () => {
  const old = sample(), data = sample();
  delete old.governance.scan.sources;
  data.governance.scan.components = [];
  data.governance.scan.sources.pop();
  data.governance.scan.sourceCount--;
  const audit = auditProject(normalizeSnapshot(data), normalizeSnapshot(old));
  assert.ok(!audit.findings.some(f => f.id === 'candidate.orphan' && f.state === 'resolved'));
  assert.ok(audit.scope.warnings.some(message => /对照/.test(message)));
});

test('动态选择器仅由本轮唯一通过事件确认，仍与静态登记数量分开', t => {
  const file = 'tests/meter.test.mjs';
  const {run} = project(t,'node',file,
    "import test from 'node:test'; for (const name of ['read','write']) test(name,()=>{}); test('extra',()=>{});",
    ['read','write']);
  const doctor = run('doctor');
  assert.ok(doctor.audit.findings.some(f => f.id === 'unconfirmed.c0'));
  const report = run('collect');
  assert.equal(report.summary.passed,2);
  assert.deepEqual(report.summary.audit.scope.runtimeSelectorIds,['c0','c1']);
  assert.deepEqual(doctor.audit.scope.runtimeSelectorIds,[]);
  const audit = auditProject(normalizeSnapshot(report));
  assert.deepEqual(audit.scope.runtimeSelectorIds,['c0','c1']);
  assert.equal(audit.scope.selectorCount,1);
  assert.deepEqual(audit.uncovered.selectors,[{file,count:1}]);
  assert.ok(!audit.findings.some(f => f.id.startsWith('unconfirmed.')));
});

function dynamicSnapshot() {
  const data = sample();
  const file = data.catalog.cases[0].file;
  data.governance.scan.testSelectors = {truncated:false, files:[
    {file,count:2,matched:['invalid','threshold'],ambiguous:[]},
  ]};
  data.files = [{file,success:true,results:data.catalog.cases.map(({id}) => ({id,status:'pass'}))}];
  return data;
}

test('同名事件、静态同名和不可靠回执不能为动态用例补证，旧轮的通过不带到新轮', () => {
  const previous = normalizeSnapshot(dynamicSnapshot());
  assert.deepEqual(auditProject(previous).scope.runtimeSelectorIds,['negative']);
  for (const change of [
    d => { d.files[0].results[0].status = 'ambiguous'; },
    d => { d.governance.scan.testSelectors.files[0].ambiguous.push('negative'); d.governance.scan.testSelectors.files[0].count++; },
  ]) {
    const data = dynamicSnapshot();
    change(data);
    const audit = auditProject(normalizeSnapshot(data));
    assert.deepEqual(audit.scope.runtimeSelectorIds,[]);
    assert.ok(audit.findings.some(f => f.id === 'ambiguous.negative'));
  }
  for (const change of [
    d => { d.dirty = true; },
    d => { d.checkoutChanged = true; },
    d => { d.files[0].success = false; },
    d => { d.governance.scan.testSelectors = {truncated:true,files:[]}; },
    d => { d.files[0].results.shift(); },
    d => { d.files[0].results[0].children = [{name:'nested',status:'skip'}]; },
    ...['fail','skip','todo','unobserved','incomplete'].map(status => d => { d.files[0].results[0].status = status; }),
  ]) {
    const data = dynamicSnapshot();
    data.runId = 'second';
    change(data);
    const audit = auditProject(normalizeSnapshot(data),previous);
    assert.deepEqual(audit.scope.runtimeSelectorIds,[]);
    assert.ok(audit.findings.some(f => f.id === 'unconfirmed.negative' && f.state === 'new'));
  }
});

test('仅补到本轮运行证据不代表静态问题已解决，待确认与歧义相互切换也不能销账', () => {
  const pending = dynamicSnapshot();
  pending.files[0].results[0].status = 'unobserved';
  const ambiguous = dynamicSnapshot();
  ambiguous.files[0].results[0].status = 'ambiguous';
  const current = dynamicSnapshot();
  current.runId = 'rechecked';
  for (const [previous,next,id] of [
    [pending,current,'unconfirmed.negative'], [ambiguous,current,'ambiguous.negative'],
    [pending,ambiguous,'unconfirmed.negative'], [ambiguous,pending,'ambiguous.negative'],
    [pending,{...current,dirty:true},'test.negative'],
  ]) {
    const audit = auditProject(normalizeSnapshot(next),normalizeSnapshot(previous));
    assert.ok(!audit.findings.some(f => f.id === id && f.state === 'resolved'),id);
  }
  const staticAudit = auditProject({...current,files:undefined},normalizeSnapshot(pending));
  assert.ok(!staticAudit.findings.some(f => f.id === 'test.negative' && f.state === 'resolved'));
  const file = current.governance.scan.testSelectors.files[0];
  file.count++;
  file.matched.push('negative');
  const checked = auditProject(normalizeSnapshot(current),normalizeSnapshot(pending));
  assert.ok(checked.findings.some(f => f.id === 'unconfirmed.negative' && f.state === 'resolved'));
});

test('L2 和 L3 外部回执无需本地选择器，缺少执行事件仍留待核实', () => {
  const current = dynamicSnapshot();
  const file = 'e2e/specs/meter.spec.mjs';
  current.catalog.cases.push(...['L2','L3'].map(level => ({...current.catalog.cases[0],id:level,level,file,name:'外部 '+level})));
  current.files.push({file,success:true,results:[{id:'L2',status:'pass'}]});
  const audit = auditProject(normalizeSnapshot(current));
  assert.deepEqual(audit.scope.runtimeSelectorIds,['negative']);
  assert.deepEqual(audit.findings.filter(f => f.subject === file).map(f => f.id),['test.L3']);
});

test('静态登记按文件保留同名次数和原始字节摘要，选择器重排不改变清单摘要', async t => {
  const file = 'tests/meter.test.mjs';
  const script = "import {writeFileSync} from 'node:fs'; writeFileSync('executed','!');\n";
  const source = script + "test('private',f); test('known',f); test('private',f); test('other',f); test(name,f);\r\n";
  const {write,root,catalog} = project(t,'node',file,source,['known']);
  const input = {root,catalog,adapter:'node',tests:[file]};
  const first = await adapters.registrationInventory(input);
  const {inventory,candidates} = first;
  assert.deepEqual(inventory, await adapters.selectorInventory(input));
  assert.deepEqual(inventory.files,[{file,count:3,matched:['c0'],ambiguous:[],
    dynamicDigest:digest(source),selectorDigest:digest('["known","other","private","private"]')}]);
  assert.deepEqual(candidates,[
    {file,name:'other',occurrences:1,fileDigest:digest(source)},
    {file,name:'private',occurrences:2,fileDigest:digest(source)},
  ]);
  assert.deepEqual(await adapters.registrationInventory({...input,tests:[file,file]}),first);
  assert.doesNotMatch(JSON.stringify(inventory), /private|other|fileDigest/);
  write(file,script + "test('other',g); test('private',f); test('private',f); test('known',f);");
  const reordered = await adapters.registrationInventory(input);
  assert.equal(reordered.inventory.files[0].selectorDigest,inventory.files[0].selectorDigest);
  assert.equal(reordered.inventory.files[0].dynamicDigest,undefined);
  assert.notEqual(reordered.candidates[0].fileDigest,candidates[0].fileDigest);
  for (const changed of [source.replace("'other'","'third'"),source.replace("test('private',f); ","")]) {
    write(file,changed);
    const row = (await adapters.selectorInventory(input)).files[0];
    assert.equal(row.count,3);
    assert.notEqual(row.selectorDigest,inventory.files[0].selectorDigest);
  }
  assert.equal(existsSync(join(root,'executed')),false);
});

test('Python 静态登记保留三次同名的准确次数，忽略已登记、错误语法和越界候选', {
  skip:spawnSync('python3',['--version']).status !== 0 && '需要 python3',
}, async t => {
  const file = 'tests/test_meter.py';
  const source = "open('executed', 'w').close()\nclass Sensor:\n" +
    ' def test_known(self): pass\n'.repeat(2) + ' def test_new(self): pass\n'.repeat(3);
  const {root,catalog,write} = project(t,'python',file,source,['Sensor.test_known']);
  write('tests/test_bad.py','oops = (');
  write('tests/test_large.py','class Large:\n def test_large(self): pass\n' + ' '.repeat(512*1024));
  write('outside.py','class Outside:\n def test_no(self): pass\n');
  symlinkSync('../outside.py',join(root,'tests/test_link.py'));
  const {inventory,candidates} = await adapters.registrationInventory({root,catalog,adapter:'python',
    tests:[file,'tests/test_bad.py','tests/test_large.py','tests/test_link.py','outside.py']});
  assert.deepEqual(candidates,[{file,name:'Sensor.test_new',occurrences:3,fileDigest:digest(source)}]);
  assert.deepEqual(inventory,{truncated:true,files:[{file,count:2,matched:[],ambiguous:['c0'],
    selectorDigest:digest('["Sensor.test_known","Sensor.test_known","Sensor.test_new","Sensor.test_new","Sensor.test_new"]')}]});
  assert.doesNotMatch(JSON.stringify(inventory), /test_new|test_known|fileDigest/);
  assert.equal(existsSync(join(root,'executed')),false);
});

test('动态测试只有整文件逐例一致才消除发现，新增、跳过、脏检出和旧回执不得代替本轮证据', t => {
  const file='tests/meter.test.mjs';
  const body = names=>"import test from 'node:test';for(const name of "+JSON.stringify(names)+
    ") test(name,async t=>{await t.test('child',()=>{})});";
  const {run,write,commit} = project(t,'node',file,body(['read','write']),['read','write']);
  const pending = data=>auditProject(normalizeSnapshot(data)).findings.some(f=>f.id==='inventory.dynamic');
  const prior = run('collect');
  assert.ok(pending(prior));
  const partial = structuredClone(prior);
  partial.runId='no-runtime';
  delete partial.governance.scan.testSelectors.files[0].dynamicDigest;
  const compared = data=>auditProject(normalizeSnapshot(data),normalizeSnapshot(prior)).findings
    .some(f=>f.id==='inventory.dynamic' && f.state==='resolved');
  assert.equal(compared(partial),false);
  const complete=run('collect','--whole-files');
  assert.equal(complete.files[0].enumerated,2);
  assert.equal(pending(complete),false);
  assert.ok(compared(complete));
  const reduced = structuredClone(complete);
  reduced.catalog.cases.pop();
  reduced.files[0].results.pop();
  reduced.files[0].enumerated--;
  const compare = (data,before=prior)=>registrationPlan(normalizeSnapshot(data),normalizeSnapshot(before));
  for (const data of [reduced,partial]) {
    assert.equal(compared(data),false);
    const plan = compare(data);
    assert.equal(plan.patrol.status,'incomplete');
    assert.ok(plan.groups.tests.some(row=>row.file===file && row.dynamic));
  }
  const missing = structuredClone(complete);
  missing.governance.scan.tests.push('tests/second.test.mjs');
  missing.governance.scan.testCount++;
  assert.ok(pending(missing));
  assert.equal(compared(missing),false);
  const hidden = structuredClone(complete);
  hidden.runId='runtime-extra';
  delete hidden.governance.scan.testSelectors.files[0].dynamicDigest;
  hidden.files[0].enumerated++;
  assert.equal(compare(partial,hidden).patrol.status,'incomplete');
  assert.equal(compare(complete,hidden).patrol.status,'incomplete');
  for (const change of [
    d=>delete d.files[0].enumerated,d=>d.dirty=true,d=>d.checkoutChanged=true,
    d=>d.files[0].success=false,d=>d.files[0].results[0].status='skip',
    d=>d.governance.scan.testSelectors.truncated=true,
  ]) {
    const data=structuredClone(complete);
    change(data);
    assert.ok(pending(data));
  }
  for (const change of [d=>d.files[0].wholeFile=false,d=>d.files[0].enumerated=1]) {
    const data=structuredClone(complete);
    change(data);
    assert.throws(()=>normalizeSnapshot(data));
  }
  write(file,body(['read','write','PRIVATE']));
  commit();
  const extra=run('collect','--whole-files');
  assert.equal(extra.files[0].enumerated,3);
  assert.ok(pending(extra));
  assert.ok(!JSON.stringify(extra).includes('PRIVATE'));
  write(file,body(['read','write'])+"test.skip('other',()=>{});");
  commit();
  assert.ok(pending(run('collect','--whole-files')));
});

test('辅助文件逐个登记归属且不计用例，不得遮盖新文件、失效路径或可执行选择器', () => {
  const data = sample(), file='tests/helper.py';
  data.governance.scan.tests[1]=file;
  const componentId=data.catalog.components[0].id;
  const item={file,componentId,role:'fixture'};
  data.catalog.quality.testAssets=[item];
  const audit=auditProject(normalizeSnapshot(data));
  assert.deepEqual(audit.uncovered.tests,[]);
  assert.match(auditPanel(audit,new URLSearchParams()),/helper\.py/);
  data.governance.scan.tests[1]='tests/new.py';
  const next=auditProject(normalizeSnapshot(data));
  assert.deepEqual(next.uncovered.tests,['tests/new.py']);
  assert.ok(next.findings.some(f=>f.id.startsWith('asset.')));
  for (const patch of [{file:'tests/extra.test.mjs'},{file:'tests/test_extra.py'},{file:'../bad'},
    {componentId:'absent'},{role:'case'},{}]) {
    data.catalog.quality.testAssets=Object.keys(patch).length ? [{...item,...patch}] : [item,item];
    assert.throws(()=>normalizeSnapshot(data));
  }
});
