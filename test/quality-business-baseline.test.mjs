import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {normalizeBusinessBaseline as normalize,readQualityRecords} from '@xieshu-v2/quality-center/records';
import {businessProtection} from '@xieshu-v2/quality-center/impact';
import {comparisons,tunnelComparison} from '../scripts/quality/replay-fix.mjs';
import {registerOpcuaProtection} from '../scripts/quality/tunnel-protection.mjs';
import {importRecords} from '../scripts/quality/center.mjs';

const read = file => JSON.parse(readFileSync(file));
const write = (file,record) => writeFileSync(file,JSON.stringify(record));
const pilot = name => read(new URL('../scripts/quality/pilots/' + name + '-business.json',import.meta.url));
function sample() {
  const requirement = (behaviorId,caseIds) => ({behaviorId,version:1,expect:'保留最新修订',
    componentIds:['store'],interfaces:['saveOriginal','/twin/api/environment-presets/save','update@v2'],caseIds});
  return {schemaVersion:1,mode:'business-baseline',repository:'local/sample',version:1,sourceSha:'a'.repeat(40),
    features:[{id:'save',title:'环境预设保存',priority:'important',impact:'已有修改可能丢失。',
      requirements:[requirement('save.concurrent',['save-check']),requirement('save.persist',['save-check']),
        requirement('save.recovery',[])]}],
    cases:[{id:'save-check',file:'test/save.test.mjs',name:'重启时保留修改',level:'L1'}]};
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'business-baseline-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  return {root,directory:join(root,'center'),business:join(root,'business.json')};
}

test('独立业务基线仅投影声明的字段，规范摘要可重算，空用例与共用例均保留',()=>{
  const data = sample();
  const normal = normalize(data);
  const {digest,...fields} = normal;
  assert.deepEqual(fields,sample());
  assert.equal(digest,createHash('sha256').update(JSON.stringify(fields)).digest('hex'));
  for (const row of [data,data.features[0],data.features[0].requirements[0],data.cases[0]]) {
    Object.assign(row,{private:'PRIVATE',approved:true,verdict:'pass'});
  }
  assert.deepEqual(normalize({...data,digest}),normal);
  assert.deepEqual(normalize(normal),normal);
  const pending = sample();
  pending.features[0].requirements = [pending.features[0].requirements.at(-1)];
  pending.cases = [];
  assert.deepEqual(normalize(pending).cases,[]);
  data.features[0].requirements[0].componentIds.push('other');
  assert.deepEqual(normal.features[0].requirements[0].componentIds,['store']);
  assert.throws(()=>normalize({...data,digest}));
});

test('拒绝业务基线错仓标识、重复定义、悬空用例、选择器冲突及不完整要求',()=>{
  for (const invalid of [
    row=>row.mode='project-report', row=>row.schemaVersion=2, row=>row.repository='../other',
    row=>row.version=0, row=>row.version=1.1, row=>row.sourceSha='HEAD', row=>row.digest=null,
    row=>row.features=[], row=>row.features.push(row.features[0]),
    (_,f)=>f.title=' ', (_,f)=>f.priority='other', (_,f)=>f.impact={}, (_,f)=>f.requirements=[],
    (_,f,r)=>f.requirements.push(r), (_,f,r)=>r.version=0, (_,f,r)=>r.expect='',
    (_,f,r)=>r.componentIds=[], (_,f,r)=>r.interfaces=['same','same'], (_,f,r)=>r.caseIds=['missing'],
    (_,f,r)=>r.caseIds=['save-check','save-check'], (_,f,r)=>delete r.caseIds,
    row=>row.cases[0].file='../other.js', row=>row.cases[0].name='', row=>row.cases[0].level='L4',
    row=>row.cases.push(row.cases[0]), row=>row.cases.push({...row.cases[0],id:'unreferenced',name:'other'}),
    (row,f,r)=>{row.cases.push({...row.cases[0],id:'other'});r.caseIds.push('other');},
  ]) {
    const data = sample(), feature = data.features[0];
    invalid(data,feature,feature.requirements[0]);
    assert.throws(()=>normalize(data),String(invalid));
  }
});

test('业务要求可保留单个缺陷来源，缺陷变动须重新核对摘要',()=>{
  const data=sample(), requirement=data.features[0].requirements[0];
  assert.ok(!Object.hasOwn(normalize(data).features[0].requirements[0],'defect'));
  requirement.defect='BUG-123';
  const normal=normalize(data);
  assert.equal(normal.features[0].requirements[0].defect,'BUG-123');
  requirement.defect='BUG-124';
  assert.throws(()=>normalize({...data,digest:normal.digest}));
  for (const invalid of [null,['BUG-123'],'','   ','ID\nsecret','a'.repeat(181)]) {
    requirement.defect=invalid;
    assert.throws(()=>normalize(data));
  }
});

test('业务基线按仓库和版本独立导入，重复导入幂等，版本冲突保留原件，项目报告不能代替基线',async t=>{
  const {root,directory,business} = fixture(t);
  assert.deepEqual(await readQualityRecords(directory),{snapshots:[],experiments:[],shadows:[],verifications:[],issues:[]});
  const data=sample();
  write(business,data);
  const entry = fileURLToPath(new URL('../scripts/quality/center.mjs',import.meta.url));
  const cli = spawnSync(process.execPath,[entry,'--business',business,'--directory',directory],{encoding:'utf8'});
  assert.equal(cli.status,0,cli.stderr);
  await importRecords({business,directory});
  assert.equal(readdirSync(directory).length,1);
  data.features[0].impact='已覆盖保存结果。';
  write(business,data);
  await assert.rejects(importRecords({business,directory}));
  await assert.rejects(importRecords({report:business,directory}));
  write(business,{...data,version:10});
  await importRecords({business,directory});
  write(business,{...data,repository:'local/other',version:2});
  await importRecords({business,directory});
  const report = join(root,'run.json');
  const catalog = read(new URL('../scripts/quality/pilots/xieshu.json',import.meta.url));
  write(report,{schemaVersion:1,mode:'project-report',runId:'sample',catalog,headSha:catalog.sourceSha,
    catalogDigest:'b'.repeat(64),startedAt:'2026-12-11T00:00:00.000Z',dirty:false,checkoutChanged:false,node:'v24',
    files:[],businessBaselines:[sample()]});
  await assert.rejects(importRecords({directory,business:report}));
  await assert.rejects(importRecords({directory,report,business}));
  await importRecords({directory,report});
  const result = await readQualityRecords(directory);
  assert.equal(result.snapshots.length,1);
  assert.equal(result.snapshots[0].businessBaselines,undefined);
  assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.businessBaselines.map(row=>row.version),[10,2,1]);
  assert.deepEqual(result.businessBaselines.at(-1),normalize(sample()));
});

test('同版冲突或最新业务基线损坏时，旧版本不能静默接替，其他仓库仍可查询',async t=>{
  const {directory,business} = fixture(t);
  for (const row of [sample(),{...sample(),version:2},{...sample(),repository:'local/other'}]) {
    write(business,row);
    await importRecords({directory,business});
  }
  const latest = readdirSync(directory).map(name=>join(directory,name)).find(file=>read(file).version===2);
  const extra = join(directory,'conflict.json');
  const isolated=async()=>{
    const result=await readQualityRecords(directory);
    assert.ok(result.issues.some(issue=>issue.includes('业务基线')));
    assert.deepEqual(result.businessBaselines.map(row=>row.repository),['local/other']);
  };
  const copy=read(latest);
  write(extra,copy);
  assert.equal((await readQualityRecords(directory)).businessBaselines.length,3);
  write(extra,{...sample(),version:2,sourceSha:'b'.repeat(40)});
  await isolated();
  rmSync(extra);
  write(latest,{...copy,sourceSha:'c'.repeat(40)});
  await isolated();
  writeFileSync(latest,'{');
  await isolated();
  write(business,{...sample(),version:3});
  await importRecords({directory,business});
  const repaired = await readQualityRecords(directory);
  assert.deepEqual(repaired.businessBaselines.map(row=>[row.repository,row.version]),[['local/sample',3],['local/other',1]]);
});

test('两项目六项业务基线保留真实场景、独立选择器与升级后的 OPC UA 保护',()=>{
  const xieshu=normalize(pilot('xieshu')), tunnel=normalize(pilot('tunnel'));
  assert.equal(xieshu.repository,'wug7077-boop/xieshu-v2');
  assert.equal(tunnel.repository,'wug7077-boop/dsh-tunnel-view');
  assert.deepEqual(xieshu.features.map(f=>f.id),['auto-wake','message-delivery','task-recovery']);
  assert.deepEqual(tunnel.features.map(f=>f.id),['device-collection','connection-recovery','preset-save']);
  const [wake,delivery,recovery] = xieshu.features;
  assert.ok(wake.requirements.some(r=>r.interfaces.includes('orca terminal show')));
  assert.ok(delivery.requirements.some(r=>r.behaviorId==='imconn.outbox.reconcile'));
  for (const id of ['drain.recover.container','drain.recover.instance','workflow.receipt']) {
    assert.ok(recovery.requirements.find(r=>r.behaviorId===id)?.caseIds.length,id);
  }
  const requirements = tunnel.features.flatMap(f=>f.requirements);
  assert.deepEqual(requirements.filter(r=>!r.caseIds.length),[]);
  assert.equal(tunnel.version,2);
  assert.equal(xieshu.version,2);
  for (const [id,caseId] of [['opcua.compatibility','opcua.legacy-registration'],
      ['opcua.missing-service','opcua.service-recovery'],['opcua.feedback','opcua.feedback-command']]) {
    assert.deepEqual(requirements.find(r=>r.behaviorId===id).caseIds,[caseId]);
  }
  assert.equal(requirements.filter(r=>r.caseIds.includes('opcua.kepware-connection')).length,2);
  assert.equal(tunnel.cases.find(c=>c.id==='preset.late-update.packed').level,'L2');
  for (const scope of ['container','instance']) {
    const row=xieshu.cases.find(c=>c.id==='drain.recover.' + scope + '.contract');
    assert.equal(row.file,'test/lifecycle-drain.test.mjs');
    assert.equal(row.name,'draining ' + scope + ' recovers the original intake reservation and rejects a new operation key');
  }
});

test('业务基线保留缺陷标题和修复前后提交，绑定已有要求，拒绝悬空、重复和同版对照',()=>{
  const data=sample();
  const bug={id:'#42',title:'保存覆盖并发修改',beforeSha:'a'.repeat(40),fixSha:'b'.repeat(40)};
  data.features[0].requirements[0].defect=bug.id;
  data.defects=[{...bug,private:'private',passed:true}];
  const fixed=normalize(data);
  assert.deepEqual(fixed.defects,[bug]);
  assert.deepEqual(normalize(fixed),fixed);
  assert.throws(()=>normalize({...fixed,defects:[{...bug,title:'新说明'}]}));
  for (const mutate of [
    d=>d.defects.push(bug),d=>d.defects[0].id='unknown',d=>d.defects[0].fixSha=bug.beforeSha,
    d=>d.defects[0].beforeSha='HEAD',d=>d.defects[0].title=' ',d=>d.defects[0].fixSha='../outside',
    d=>d.features[0].requirements[1].defect='#43',d=>delete d.features[0].requirements[0].defect,
  ]) {
    const bad=structuredClone(data);mutate(bad);
    assert.throws(()=>normalize(bad),String(mutate));
  }
});

test('历史修复按复现的断言关联回归用例，修复前已通过的相邻场景不能认领缺陷',()=>{
  const generate=name=>JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../scripts/quality/'+name+'-sample.mjs',import.meta.url))]));
  const tunnel=generate('tunnel');
  registerOpcuaProtection(tunnel,new Map([
    ['test/device-runtime-opcua.test.js','1b2f7e13b176bd79b7b4e799468c7d968133fa7f'],
    ['test/device-runtime-opcua-control.test.js','1e650b1e6d340d77db5576bca094c95f660f4b88'],
  ]));
  for (const [name,catalog] of [['tunnel',tunnel],['xieshu',generate('xieshu')]]) {
    const baseline=normalize(pilot(name));
    const linked=baseline.features.flatMap(f=>f.requirements).filter(r=>r.defect);
    assert.equal(linked.length,name==='tunnel'?1:5);
    for (const r of linked) {
      const b=catalog.behaviors.find(row=>row.id===r.behaviorId);
      if (name==='xieshu' && r.defect==='#329') {
        const historical=comparisons.find(group=>group.defect===r.defect);
        for (const id of r.caseIds) {
          const selector=historical.cases.find(row=>row.id===id);
          assert.deepEqual(baseline.cases.find(row=>row.id===id),{id,file:historical.file,name:selector.name,level:'L1'});
        }
      }
      assert.equal(b.defect,r.defect);
      assert.equal(b.expect,r.expect);
      for (const id of r.caseIds) {
        const {behaviorIds,...selector}=catalog.cases.find(row=>row.id===id);
        assert.ok(behaviorIds.includes(b.id));
        assert.deepEqual(selector,baseline.cases.find(row=>row.id===id));
      }
    }
    if (name==='tunnel') {
      assert.equal(baseline.defects[0].fixSha,'5ba31418577c127dba9047e6bad72686634b522e');
      assert.equal(baseline.defects[0].beforeSha,tunnelComparison.base);
      assert.equal(baseline.defects[0].fixSha,tunnelComparison.fix);
      assert.equal(linked[0].defect,tunnelComparison.defect);
      assert.deepEqual(linked[0].caseIds,tunnelComparison.cases.map(c=>c.id));
      assert.equal(baseline.cases.find(c=>c.id===linked[0].caseIds[0]).name,tunnelComparison.cases[0].name);
    } else {
      for (const group of comparisons) {
        const bug=baseline.defects.find(d=>d.fixSha===group.fix);
        assert.equal(bug.beforeSha,group.base);
        assert.equal(bug.id,group.defect);
        const ids=linked.filter(r=>r.defect===bug.id).flatMap(r=>r.caseIds);
        assert.deepEqual(ids.sort(),group.cases.filter(c=>c.failure).map(c=>c.id).sort());
      }
    }
  }
});

test('移除六项保护后剩余清单即使全部通过，历史回放也不计作本轮通过',()=>{
  const baseline=normalize(pilot('xieshu'));
  const catalog=JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../scripts/quality/xieshu-sample.mjs',import.meta.url))]));
  const removed = new Set(['sender.pending','sender.progress','sender.expiry','sender.reconnect','workflow.receipt','worker.session']);
  catalog.behaviors = catalog.behaviors.filter(row=>!removed.has(row.id));
  catalog.cases = catalog.cases.filter(row=>!row.behaviorIds.some(id=>removed.has(id)));
  const files=[...Map.groupBy(catalog.cases,c=>c.file)].map(([file,items])=>({
    file,success:true,results:items.map(({id})=>({id,status:'pass'})),
  }));
  const report=businessProtection({catalog,files,headSha:catalog.sourceSha,runId:'fixture',dirty:false,checkoutChanged:false},[baseline]);
  assert.deepEqual(report.features.map(row=>[row.id,row.status]),[
    ['auto-wake','gap'],['message-delivery','passed'],['task-recovery','gap']]);
  const gaps=report.features.flatMap(row=>row.requirements.filter(r=>r.status==='gap').map(r=>r.behaviorId));
  assert.deepEqual(gaps,['sender.pending','sender.progress','sender.expiry','sender.reconnect','workflow.receipt','worker.session']);
  assert.deepEqual(report.defects.map(row=>[row.id,row.status]),[['#329','gap'],['#306','passed']]);
  assert.equal(report.summary.regressed,0);
  assert.equal(report.features[0].requirements.find(row=>row.behaviorId==='sender.terminal').status,'passed');
});


test('微编排业务基线 v3 只迁移两条恢复绑定，保留全部业务承诺、用例标识和历史缺陷',()=>{
  const before = normalize(pilot('xieshu'));
  const after = normalize(read(new URL('../scripts/quality/pilots/xieshu-business-v3.json',import.meta.url)));
  assert.equal(after.version,3);
  assert.deepEqual(after.defects,before.defects);
  const migrated = new Set(['workflow.receipt','worker.session']);
  const promises = baseline=>baseline.features.map(feature=>({...feature,requirements:feature.requirements.map(r=>{
    if (!migrated.has(r.behaviorId)) return r;
    const {componentIds,interfaces,...promise}=r;
    return promise;
  })}));
  assert.deepEqual(promises(after),promises(before));
  assert.deepEqual(after.cases.map(c=>c.id),before.cases.map(c=>c.id));
  for (const old of before.cases) {
    const current=after.cases.find(c=>c.id===old.id);
    if (!['workflow.receipt.contract','worker.session.contract'].includes(old.id)) assert.deepEqual(current,old);
    else {
      assert.equal(current.level,'L1');
      assert.equal(current.file,'test/orchestrator-business-recovery.test.mjs');
      assert.notEqual(current.name,old.name);
    }
  }
  const catalog=JSON.parse(execFileSync(process.execPath,[
    fileURLToPath(new URL('../scripts/quality/xieshu-sample.mjs',import.meta.url))]));
  const files=[...Map.groupBy(catalog.cases,c=>c.file)].map(([file,items])=>({
    file,success:true,results:items.map(({id})=>({id,status:'pass'})),
  }));
  const snapshot={catalog,files,headSha:catalog.sourceSha,runId:'fixture',dirty:false,checkoutChanged:false};
  assert.equal(businessProtection(snapshot,[before]).features[2].status,'changed');
  assert.equal(businessProtection(snapshot,[after]).summary.criticalPassed,3);
  for (const id of ['wake.brief','wake.progress','wake.overdue','wake.disconnect',
    'workflow.receipt.contract','worker.session.contract']) {
    const result=files.flatMap(f=>f.results).find(row=>row.id===id);
    result.status='fail';
    assert.equal(businessProtection(snapshot,[after]).summary.failed,1,id);
    result.status='pass';
  }
});
