import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {businessProtection} from '@xieshu-v2/quality-center/impact';
import {normalizeBusinessBaseline} from '@xieshu-v2/quality-center/records';

function fixture() {
  const catalog = JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json',import.meta.url)));
  const current = {schemaVersion:1, mode:'project-report', catalog, headSha:'a'.repeat(40), runId:'two',
    startedAt:'2026-12-02T00:00:00.000Z', dirty:false, checkoutChanged:false, runtime:'Python', catalogDigest:'b'.repeat(64),
    files:[{file:catalog.cases[0].file,success:true,results:catalog.cases.map(({id})=>({id,status:'pass'}))}]};
  const previous = {...structuredClone(current),runId:'one',startedAt:'2026-12-01T00:00:00.000Z'};
  const req = ({id,version,expect,componentIds,interfaces}) => ({behaviorId:id,version,expect,componentIds,interfaces,
    caseIds:catalog.cases.filter(c=>c.behaviorIds.includes(id)).map(c=>c.id)});
  const baseline = normalizeBusinessBaseline({schemaVersion:1,mode:'business-baseline',version:1,repository:catalog.repository,
    sourceSha:current.headSha,cases:catalog.cases,features:[
      {id:'read',title:'读取温度',impact:'读数失真',priority:'important',requirements:catalog.behaviors.slice(0,2).map(req)},
      {id:'alert',title:'告警',impact:'漏报告警',priority:'critical',requirements:[req(catalog.behaviors[2])]},
    ]});
  return {current,previous,baseline};
}

test('同一预期从通过到失败才判退化，保留业务影响并把复测建议沿依赖传至消费者',()=>{
  const {current,previous,baseline} = fixture();
  current.files[0].results[0].status = 'fail';
  current.files[0].success = false;
  const report = businessProtection(current,[baseline],previous);
  assert.equal(report.risk,'high');
  assert.deepEqual(report.features.map(row=>[row.status,row.regressed,row.affected]),[['failed',true,true],['unknown',false,true]]);
  assert.equal(report.summary.regressed,1);
  assert.equal(report.summary.criticalPassed,0);
  assert.deepEqual(report.retestIds,['negative','invalid','threshold']);
  assert.match(report.features[0].impact,/失真/);
  for (const prior of [null,current,{...previous,dirty:true},{...previous,startedAt:'2026-12-03T00:00:00.000Z'}]) {
    assert.equal(businessProtection(current,[baseline],prior).summary.regressed,0);
  }
  previous.files[0].results[0].status = 'fail';
  assert.equal(businessProtection(current,[baseline],previous).summary.regressed,0);
});

test('项目清单全部绿色仍不能抹掉独立要求或替换选择器，复测只给出仍可定位的用例',()=>{
  for (const [status,change] of [
    ['gap',c=>{c.cases.pop();c.behaviors.pop();}],['gap',c=>c.cases[2].behaviorIds=['decode.invalid']],
    ['changed',c=>c.cases[2].name+='Other'],['changed',c=>c.cases[2].level='L0'],
    ['changed',c=>c.behaviors[2].version++],['changed',c=>c.behaviors[2].expect='永远触发'],
    ['changed',c=>c.behaviors[2].interfaces=[]],['changed',c=>c.behaviors[2].componentIds=['decoder']],
  ]) {
    const {current,baseline} = fixture();
    change(current.catalog);
    if (current.catalog.cases.length === 2) current.files[0].results.pop();
    const report = businessProtection(current,[baseline]);
    assert.equal(report.features[1].status,status);
    assert.equal(report.summary.critical,1);
    assert.equal(report.summary.criticalPassed,0);
    assert.equal(report.risk,'review');
    assert.ok(report.features[1].requirements[0].issues.length);
    assert.ok(!report.retestIds.includes('threshold'));
  }
});

test('检出变化、跳过、同名歧义和文件异常均不能核销关键功能，首轮或无基线不捏造对照',()=>{
  const {current,baseline} = fixture();
  assert.equal(businessProtection(current,[]).risk,'unknown');
  assert.equal(businessProtection(current,[{...baseline,repository:'another/project'}]).features.length,0);
  assert.equal(businessProtection(current,[baseline]).summary.criticalPassed,1);
  for (const change of [r=>r.dirty=true,r=>r.checkoutChanged=true,r=>r.files[0].success=false,
    r=>r.files[0].results.pop(),r=>r.files[0].results[2].status='skip',
    r=>r.governance={scan:{testSelectors:{files:[{ambiguous:['threshold']}]}}}]) {
    const row = structuredClone(current);
    change(row);
    const report = businessProtection(row,[baseline]);
    assert.equal(report.features[1].status,'unknown');
    assert.notEqual(report.risk,'none');
    assert.equal(report.previousRunId,null);
  }
});

test('业务命令、同仓目录、总览和只读 MCP 使用同一轮次与基线，拒绝跨仓或倒序对照',t=>{
  const {current,previous,baseline} = fixture();
  const directory = mkdtempSync(join(tmpdir(),'quality-business-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const save = (name,value)=>{const path=join(directory,name);writeFileSync(path,JSON.stringify(value));return path;};
  const first=save('first.json',previous), last=save('last.json',current), file=save('pilot.input',baseline);
  const entry=fileURLToPath(new URL('../bin/xieshu.mjs',import.meta.url));
  function invoke(args,code=0,input='') {
    const p=spawnSync(process.execPath,[entry,'quality',...args,'--directory',directory],{encoding:'utf8',input});
    assert.equal(p.status,code,p.stderr+p.stdout);
    return p.stdout;
  }
  invoke(['publish','--business',file,'--offline']);
  const info=JSON.parse(invoke(['business','--report',last],1));
  assert.equal(info.previousRunId,'one');
  assert.equal(info.baseline.digest,baseline.digest);
  assert.equal(info.summary.criticalPassed,1);
  assert.deepEqual(JSON.parse(invoke(['overview','--kind','legacy'])).projects[0].business.summary,info.summary);
  const input=[{id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}}},
    {method:'notifications/initialized'},{id:2,method:'tools/call',params:{name:'quality_business',arguments:{repository:baseline.repository,kind:'legacy'}}}]
    .map(x=>JSON.stringify({jsonrpc:'2.0',...x})).join('\n')+'\n';
  const result=JSON.parse(invoke(['mcp'],0,input).trim().split('\n').at(-1)).result.structuredContent;
  assert.deepEqual(result.features,info.features);
  assert.equal(result.baseline.digest,baseline.digest);
  const wrong=save('wrong.input',{...baseline,digest:undefined,repository:'other/project'});
  invoke(['business','--report',last,'--baseline',wrong],2);
  invoke(['business','--report',first,'--previous',last],2);
});

test('隔离故障需命中独立基线中同一条预期及选择器，弱断言漏检单列，不能扩大成全部功能退化',async()=>{
  const {businessDiagnostic} = await import('../scripts/quality/business-diagnostic.mjs');
  const {baseline} = fixture();
  const {file,name} = baseline.cases[0];
  const check = {file,name,behaviorId:'decode.temperature',caseId:'negative',componentId:'decoder',verdict:'reproduced',
    control:{status:'passed'},trigger:{status:'detected'},restored:{status:'passed'},weak:{status:'survived'}};
  const result=businessDiagnostic(baseline,check);
  assert.equal(result.risk,'high');
  assert.equal(result.assertionEscaped,true);
  assert.deepEqual(result.features.map(f=>f.id),['read']);
  assert.deepEqual(result.retestIds,['negative','invalid']);
  for (const overrides of [{name:'renamed'},{file:'wrong.py'},{behaviorId:'decode.invalid'},{componentId:'alarms'},
      {verdict:'unavailable'},{trigger:{status:'not-reached'}}]) {
    assert.equal(businessDiagnostic(baseline,{...check,...overrides}).risk,'unknown');
  }
});

test('同一历史缺陷跨业务预期去重计数，新增关联测试失败和删除缺陷引用均需复核',()=>{
  const {current,baseline} = fixture();
  for (const item of current.catalog.behaviors) item.defect='BUG-100';
  const item = {...current.catalog.cases[0],id:'other',name:'TemperatureTests.test_other'};
  current.catalog.cases.push(item);
  current.files[0].results.push({id:item.id,status:'fail'});
  const report = businessProtection(current,[baseline]);
  assert.equal(report.summary.defects,1);
  assert.equal(report.summary.defectsAtRisk,1);
  assert.equal(report.features[0].status,'unknown');
  assert.equal(report.summary.regressed,0);
  baseline.features[1].requirements[0].defect='BUG-200';
  assert.equal(businessProtection(current,[baseline]).features[1].status,'changed');
});

test('同一时间的独立轮次沿用全中心的运行号排序，不能反向声明退化',()=>{
  const {current,previous,baseline} = fixture();
  current.runId='a';
  current.files[0].results[0].status='fail';
  previous.runId='b';
  previous.startedAt=current.startedAt;
  assert.equal(businessProtection(current,[baseline],previous).summary.regressed,0);
  current.runId='c';
  assert.equal(businessProtection(current,[baseline],previous).previousRunId,null);
});

test('同一功能同时有失败和保护缺失时保留两项提示，用例变少不能缩小保护分母',()=>{
  const {current,previous,baseline} = fixture();
  current.catalog.cases.splice(1,1);
  current.files[0].results.splice(1,1);
  current.files[0].results[0].status='fail';
  const report = businessProtection(current,[baseline],previous);
  assert.equal(report.summary.failed,1);
  assert.equal(report.summary.gap,1);
  assert.equal(report.features[0].gapRequirements,1);
  assert.equal(report.summary.regressed,1);
});

test('独立复跑只影响匹配版本的复核提示，不更改业务回执，不从其他仓库、提交或不稳定检出借证',()=>{
  const {current,previous,baseline} = fixture();
  current.architecture=previous.architecture={nodes:current.catalog.components.map(({id})=>({id,paths:[]})),edges:[]};
  const shadow={repository:baseline.repository,headSha:current.headSha,runId:'shadow',verdict:'review',
    expected:['other'],passed:['other'],findings:[{code:'source-changed',file:'test/other.test.mjs'}]};
  const check = (...shadows)=>businessProtection(current,[baseline],previous,{shadows});
  assert.equal(check().risk,'none');
  const result=check(shadow);
  assert.equal(result.risk,'review');
  assert.equal(result.summary.passed,2);
  assert.equal(result.summary.regressed,0);
  assert.equal(result.independent[0].runId,'shadow');
  assert.match(result.warnings[0],/独立复跑.*1 \/ 1.*test\/other.test.mjs/);
  assert.equal(check({...shadow,repository:'other/project'},{...shadow,headSha:'f'.repeat(40)}).risk,'none');
  assert.equal(check({...shadow,verdict:'observed',findings:[]}).risk,'none');
  current.dirty=true;
  assert.deepEqual(check(shadow).independent,[]);
});

test('历史缺陷索引关联功能、要求与用例，旧映射丢失和失败都需复核，整改前后各算一次',()=>{
  const {current,previous,baseline} = fixture();
  for (const row of [current,previous]) for (const b of row.catalog.behaviors) b.defect='#42';
  for (const feature of baseline.features) for (const rule of feature.requirements) rule.defect='#42';
  const source={id:'#42',title:'温度失真',beforeSha:'a'.repeat(40),fixSha:'b'.repeat(40)};
  baseline.defects=[source];
  const assess=()=>businessProtection(current,[baseline],previous);
  const [normal]=assess().defects;
  assert.equal(normal.status,'passed');
  assert.deepEqual(normal.featureIds,['read','alert']);
  assert.deepEqual(normal.behaviorIds,['decode.temperature','decode.invalid','alarm.threshold']);
  assert.deepEqual(normal.caseIds,['negative','invalid','threshold']);
  assert.equal(normal.fixSha,source.fixSha);
  current.files[0].results[2].status='fail';
  const broken=assess();
  assert.equal(broken.defects[0].status,'failed');
  assert.equal(broken.defects[0].regressed,true);
  assert.equal(broken.summary.defectsAtRisk,1);
  current.files[0].results[2].status='pass';
  delete current.catalog.behaviors[2].defect;
  const changed=assess();
  assert.equal(changed.defects[0].status,'changed');
  assert.equal(changed.summary.defectsAtRisk,1);
  assert.ok(changed.features[1].affected);
  current.catalog.cases.pop();
  current.files[0].results.pop();
  const lost=assess();
  assert.equal(lost.summary.gap,1);
  assert.equal(lost.defects[0].cases.find(c=>c.id==='threshold').available,false);
  assert.deepEqual(businessProtection(current,[]).defects,[]);
});
