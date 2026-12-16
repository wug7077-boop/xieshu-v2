import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeMainline } from '@xieshu-v2/quality-center/records';

const entry = fileURLToPath(new URL('../bin/xieshu.mjs', import.meta.url));
const sample = JSON.parse(readFileSync(new URL('../scripts/quality/pilots/tunnel.json', import.meta.url)));
const repository = sample.repository;
function request(directory, calls) {
  const input = [
    {id:1, method:'initialize', params:{protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'test',version:'1'}}},
    {method:'notifications/initialized'}, {id:2,method:'tools/list'},
    ...calls.map(([name, args],i) => ({id:i+3, method:'tools/call',params:{name,arguments:args}})),
  ].map(row => JSON.stringify({jsonrpc:'2.0', ...row})).join('\n') + '\n';
  const child = spawnSync(process.execPath, [entry,'quality','mcp','--directory',directory], {input,encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  const rows = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.id), rows.map((_,i) => i+1));
  assert.equal(rows.length, calls.length+2);
  assert.deepEqual(rows[0].result.capabilities, {tools:{}});
  assert.ok(rows[1].result.tools.every(tool => tool.annotations.readOnlyHint));
  return rows.slice(2).map(r => r.result);
}

test('只读 MCP 从同仓快照查询组件、依赖、复测和独立保护，拒绝路径注入、执行与跨轮混用', t => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-mcp-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const first = sample.cases[0];
  const report = {schemaVersion:1, mode:'project-report', catalog:sample, headSha:sample.sourceSha,
    runId:'one', startedAt:'2026-12-01T01:02:03.000Z', dirty:false, checkoutChanged:false,
    node:'v24', catalogDigest:'a'.repeat(64), privateTranscript:'NOT-PUBLIC',
    dependencies:[{name:'shared',source:'package.json',kind:'dependencies',componentIds:['environment'],declared:'^1.0',version:'1.0'}],
    files:[{file:first.file,success:true,results:[{id:first.id,status:'pass'}]}]};
  writeFileSync(join(dir,'one.json'),JSON.stringify(report));
  const shadow = {schemaVersion:1, mode:'baseline-shadow', repository, wholeFiles:true, headSha:report.headSha,
    baselineSha:'b'.repeat(40), baselineDigest:'c'.repeat(64), runId:'independent', startedAt:report.startedAt,
    expected:[first.id],discovered:[first.id],selected:[first.id],executed:[first.id],passed:[first.id],
    verdict:'observed',findings:[],retestIds:[]};
  writeFileSync(join(dir,'check.json'),JSON.stringify(shadow));
  writeFileSync(join(dir,'other.json'),JSON.stringify({...report, runId:'two', headSha:'d'.repeat(40),
    startedAt:'2026-11-01T01:02:03.000Z'}));
  const before = readdirSync(dir);
  const query = {repository, component:'environment',kind:'legacy'};
  const rows = request(dir, [
    ['quality_projects',{kind:'legacy'}],['quality_component',query],['quality_dependencies',{repository,kind:'legacy'}],
    ['quality_impact',query],['quality_protection',{repository,kind:'legacy'}],['quality_protection',{repository,runId:'two'}],
    ['quality_component',{...query,runId:'stale'}],['quality_projects',{directory:'..'}],
    ['quality_projects',null],['quality_collect',{}],['quality_component',{...query,repository:'other/project'}],
  ]);
  assert.ok(!JSON.stringify(rows).includes('NOT-PUBLIC'));
  const [projects,component,deps,impact,matched,other] = rows.map(r => r.structuredContent);
  assert.equal(projects.projects[0].runId,'one');
  assert.equal(component.component.cases[0].id, first.id);
  assert.deepEqual(deps.dependencies[0].projects[0].components, ['environment']);
  assert.ok(impact.caseIds.includes(first.id));
  assert.deepEqual(matched.checks.map(r => r.runId), ['independent']);
  assert.deepEqual(other.checks,[]);
  assert.ok(rows.slice(6).every(r => r.isError));
  const [plan,bad] = request(dir,[['quality_plan',{repository,kind:'legacy',group:'mapping'}],
    ['quality_plan',{repository,kind:'legacy',group:'__proto__'}]]);
  assert.equal(plan.structuredContent.previous.runId,'two');
  assert.equal(plan.structuredContent.patrol.status,'incomplete');
  assert.equal(projects.projects[0].patrolStatus,plan.structuredContent.patrol.status);
  assert.deepEqual(Object.keys(plan.structuredContent.groups),['mapping']);
  assert.equal(plan.structuredContent.groups.mapping[0].id,'preset.late-update');
  assert.equal(bad.isError,true);
  const [remediation,write,stale]=request(dir,[['quality_remediation',{repository}],
    ['quality_remediation',{repository,action:'dispatch'}],['quality_remediation',{repository,runId:'one'}]]);
  assert.deepEqual(remediation.structuredContent.groups,[]);
  assert.equal(write.isError,true);
  assert.equal(stale.isError,true);
  assert.deepEqual(readdirSync(dir),before);
});

test('MCP 同时间轮次按运行号升序选取当前，自动和显式查询均不推断先后', t => {
  const dir = mkdtempSync(join(tmpdir(),'quality-mcp-order-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const report = {schemaVersion:1,mode:'project-report',catalog:sample,headSha:sample.sourceSha,
    startedAt:'2026-12-01T01:02:03.000Z',dirty:false,checkoutChanged:false,
    node:'v24',catalogDigest:'a'.repeat(64),files:[]};
  for (const runId of ['c','a','b']) writeFileSync(join(dir,runId+'.json'),JSON.stringify({...report,runId}));
  const rows = request(dir,[
    ['quality_projects',{kind:'legacy'}],['quality_plan',{repository,kind:'legacy'}],['quality_impact',{repository,runId:'b'}],
    ['quality_plan',{repository,runId:'c'}],
  ]);
  const [projects,plan,impact,last] = rows.map(row => row.structuredContent);
  assert.equal(plan.runId,'a');
  assert.equal(plan.previous,null);
  assert.equal(impact.previousRunId,null);
  const cli = spawnSync(process.execPath,[entry,'quality','impact','--report',join(dir,'b.json'),'--directory',dir],{encoding:'utf8'});
  assert.equal(cli.status,0,cli.stderr);
  assert.equal(JSON.parse(cli.stdout).previousRunId,impact.previousRunId);
  assert.equal(last.previous,null);
  assert.equal(projects.projects[0].runId,plan.runId);
});

test('MCP 仅在清洁检出和清单摘要均相符时关联接口证据', t => {
  const dir = mkdtempSync(join(tmpdir(),'quality-mcp-evidence-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const catalog = JSON.parse(readFileSync(new URL('../scripts/quality/pilots/xieshu-protected.json', import.meta.url)));
  const repository = catalog.repository, headSha = catalog.sourceSha, catalogDigest = 'a'.repeat(64);
  const startedAt = '2026-12-01T01:02:03.000Z';
  const report = {schemaVersion:1,mode:'project-report',catalog,headSha,startedAt,dirty:false,
    checkoutChanged:false,node:'v24',catalogDigest,files:[]};
  const check = {schemaVersion:1,mode:'response-contract',repository,headSha,startedAt,catalogDigest,
    runId:'sample',source:'fixture',observedAt:startedAt,providerVersion:'1',contractVersion:'1',
    contractDigest:'b'.repeat(64),receiptDigest:'c'.repeat(64),interfaceId:'orca terminal show',
    componentIds:['wakegw'],behaviorIds:['sender.terminal'],retestIds:['sender.terminal.contract'],
    checks:[{field:'ok',expected:'boolean',actual:'boolean',status:'matched'}],verdict:'matched'};
  writeFileSync(join(dir,'contract.json'),JSON.stringify(check));
  const changes = [{},{catalogDigest:'e'.repeat(64)},{dirty:true},{checkoutChanged:true}];
  const calls = changes.map((change,i) => {
    const runId = 'recheck-'+i;
    writeFileSync(join(dir,runId+'.json'),JSON.stringify({...report,...change,runId}));
    return ['quality_protection',{repository,runId}];
  });
  const rows = request(dir,calls);
  assert.deepEqual(rows.map(r => r.structuredContent.verifications.map(v => v.runId)),[['sample'],[],[],[]]);
});

test('MCP 默认仅取已核实的远端主线，按类型查其他轮次，选定运行号不得串类或回退',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'quality-mcp-rounds-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const when = day => '2026-12-0'+day+'T00:00:00.000Z';
  const sha = 'a'.repeat(40);
  const add = (repo,day,kind) => {
    const round = kind==='mainline' ? {kind,branch:'trunk',observedAt:when(day)} : {kind,branch:'dev'};
    const report = {schemaVersion:1,mode:'project-report',catalog:{...sample,repository:repo},headSha:sha,
      startedAt:when(day),dirty:false,checkoutChanged:false,runId:'run'+day,
      node:'v24',catalogDigest:'a'.repeat(64),files:[],round,
      dependencies:[{name:'shared',source:'package.json',kind:'dependencies',componentIds:['environment'],
        declared:'^1.0',version:'1.0'}]};
    writeFileSync(join(dir,'run'+day+'.json'),JSON.stringify(report));
  };
  add(repository,1,'mainline');
  add(repository,2,'experiment');
  add(repository,3,'development');
  add('other/sample',4,'development');
  await writeMainline(dir,{repository,branch:'trunk',headSha:sha,observedAt:when(5),status:'verified'});
  const [overview,primary,dev,byId,inventory,other,mismatch,unverified,invalid] = request(dir,[
    ['quality_projects',{}],['quality_plan',{repository}],['quality_business',{repository,kind:'development'}],
    ['quality_impact',{repository,runId:'run2'}],['quality_dependencies',{repository}],
    ['quality_projects',{kind:'development'}],['quality_plan',{repository,runId:'run2',kind:'development'}],
    ['quality_plan',{repository:'other/sample'}],['quality_projects',{kind:'__proto__'}],
  ]);
  assert.equal(overview.structuredContent.kind,'mainline');
  assert.deepEqual(overview.structuredContent.projects.map(row=>row.runId),['run1']);
  assert.equal(overview.structuredContent.missing[0].repository,'other/sample');
  assert.equal(primary.structuredContent.runId,'run1');
  assert.equal(primary.structuredContent.kind,'mainline');
  assert.equal(primary.structuredContent.mainline.branch,'trunk');
  assert.equal(dev.structuredContent.runId,'run3');
  assert.equal(dev.structuredContent.previousRunId,'run1');
  assert.equal(byId.structuredContent.kind,'experiment');
  assert.equal(byId.structuredContent.previousRunId,null);
  assert.deepEqual(inventory.structuredContent.dependencies[0].projects.map(row=>row.repository),[repository]);
  assert.deepEqual(other.structuredContent.projects.map(row=>row.runId).sort(),['run3','run4']);
  assert.ok([mismatch,unverified,invalid].every(r=>r.isError));
  writeFileSync(join(dir,'bad.json'),JSON.stringify({mode:'project-report',catalog:{repository:'other/sample'}}));
  const [scoped,single]=request(dir,[['quality_projects',{}],['quality_business',{repository}]]);
  assert.equal(scoped.structuredContent.missing[0].status,'incomplete');
  assert.equal(scoped.structuredContent.projects[0].runId,'run1');
  assert.deepEqual(single.structuredContent.issues,[]);
});
