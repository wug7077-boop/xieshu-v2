import {openProjectStore} from '../src/control/project-store.mjs';
import {dataFreshness} from '@xieshu-v2/quality-center/issue-tracking';
import {overviewPanel} from '../packages/quality-center/client/portfolio.js';
import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {importRecords} from '../scripts/quality/center.mjs';
import {readQualityRecords} from '@xieshu-v2/quality-center/records';
import {taskId,taskRef} from '@xieshu-v2/quality-runtime/tasks';
import {refreshTasks} from '../scripts/quality/task-progress.mjs';

const cli=fileURLToPath(new URL('../scripts/quality/cli.mjs',import.meta.url));
const repo='acme/monitored';
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'quality-sync-spec-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,'src'), directory=join(dir,'records'), config=join(dir,'projects.json');
  const main={repository:repo,root:'src',catalog:'src/catalog.json'};
  mkdirSync(root);mkdirSync(join(root,'test'));
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');git('remote','add','origin','https://github.com/'+repo+'.git');
  writeFileSync(join(root,'math.mjs'),'export const add=(a,b)=>a+b;');
  writeFileSync(join(root,'test/simple.test.mjs'),"import {test} from 'node:test';import assert from 'node:assert/strict';import {add} from '../math.mjs';test('addition',()=>assert.equal(add(1,2),3));");
  writeFileSync(join(root,'catalog.json'),JSON.stringify({schemaVersion:1,repository:repo,sourceSha:'a'.repeat(40),adapter:'node',
    components:[{id:'math',title:'数学',responsibility:'计算两数之和',paths:['math.mjs']}],behaviors:[{id:'sum',version:1,feature:'加法',variant:'normal',
      expect:'加法',componentIds:['math'],interfaces:[]}],cases:[{id:'add',name:'addition',level:'L1',file:'test/simple.test.mjs',behaviorIds:['sum']}]}));
  git('add','.');git('-c','user.name=fixture','-c','user.email=test@example.org','commit','-qm','sample');
  const sha=git('rev-parse','HEAD');
  const bin=execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const setHead=head=>writeFileSync(join(dir,'ref'),'ref: refs/heads/trunk\tHEAD\n'+head+'\tHEAD\n');
  setHead(sha);
  writeFileSync(join(dir,'git'),'#!/bin/sh\nif [ "$1" = ls-remote ]; then cat "$(dirname "$0")/ref"; exit $?; fi\nexec "'+bin+'" "$@"\n',{mode:0o700});
  function run(projects,args=[],code=1) {
    writeFileSync(config,JSON.stringify({schemaVersion:1,projects}));
    const r=spawnSync(process.execPath,[cli,'sync','--config',config,'--directory',directory,...args],
      {cwd:tmpdir(),encoding:'utf8',env:{HOME:dir,GIT_CONFIG_NOSYSTEM:'1',PATH:dir+':'+process.env.PATH}});
    assert.equal(r.status,code,r.stderr+' '+r.stdout);
    return code===2 ? r.stderr : JSON.parse(r.stdout).projects;
  }
  const registry=join(dir,'registry.sqlite');
  const put=(repository,state='active')=>{
    const store=openProjectStore(registry);
    try {store.put({profile:{repository,baseBranch:'main'},state,secret:'never-public'});}
    finally {store.close();}
  };
  return {directory,main,run,setHead,dir,registry,put,root,config};
}

test('跨项目同步默认只查远端，按仓隔离失败，显式采集可复用、强制复测及发现主线漂移',async t=>{
  const {directory,main,run,setHead}=setup(t);
  const projects=[{repository:'acme/broken',root:'unmounted'},main];
  assert.deepEqual(run(projects).map(p=>p.status),['unavailable','missing']);
  const initial=await readQualityRecords(directory);
  assert.equal(initial.snapshots.length,0);
  assert.deepEqual(initial.monitor.history,[]);
  assert.deepEqual(initial.monitor.attempt.projects.map(p=>p.status),['unavailable','missing']);
  assert.match(overviewPanel({projects:[],shared:[],kind:'mainline',monitor:initial.monitor}),/最近完整巡检 · 暂无/);
  const args=['--mode','collect','--offline'];
  const first=run(projects,args)[1];
  assert.equal(first.action,'collected');
  assert.equal(first.passed,1,JSON.stringify(first));
  assert.ok(existsSync(join(directory,'index.html')));
  const second=run(projects,args)[1];
  assert.equal(second.action,'reused');
  assert.equal(second.runId,first.runId);
  const third=run(projects,['--mode','retest'])[1];
  assert.notEqual(third.runId,first.runId);
  assert.equal((await readQualityRecords(directory)).snapshots.length,2);
  const business=join(directory,'..','business.json');
  writeFileSync(business,JSON.stringify({schemaVersion:1,mode:'business-baseline',repository:repo,version:1,
    sourceSha:'a'.repeat(40),cases:[],features:[{id:'critical',title:'关键业务',impact:'不可遗漏',priority:'critical',
      requirements:[{behaviorId:'missing',version:1,expect:'缺少的保护',componentIds:['math'],interfaces:[],caseIds:[]}]}]}));
  await importRecords({directory,business},()=>{});
  const checked=run([main])[0];
  assert.equal(checked.passed,1);
  assert.equal(checked.status,'review');
  assert.equal(checked.business.summary.gap,1);
  const completed=(await readQualityRecords(directory)).monitor;
  assert.equal(completed.history.length,1);
  assert.equal(completed.attempt,undefined);
  setHead('f'.repeat(40));
  assert.equal(run(projects,args)[1].status,'checkout-required');
  assert.equal(run(projects)[1].status,'missing');
  assert.equal((await readQualityRecords(directory)).snapshots.length,2);
  const {monitor}=await readQualityRecords(directory);
  assert.deepEqual(monitor.history,completed.history);
  assert.deepEqual(monitor.projects,completed.projects);
  assert.deepEqual(monitor.attempt.projects.map(p=>p.status),['unavailable','missing']);
  const html=overviewPanel({projects:[],shared:[],kind:'mainline',monitor});
  assert.match(html,/本轮未完成/);
  assert.match(html,/acme\/broken/);
  assert.match(html,/acme\/monitored/);
  assert.doesNotMatch(readFileSync(join(directory,'index.html'),'utf8'),/unmounted/);
  const page=join(directory,'index.html');
  rmSync(page);
  mkdirSync(page);
  run([main],['--offline'],2);
  assert.deepEqual((await readQualityRecords(directory)).monitor,monitor,'离线导出失败不得刷新完成时间');
});

test('已登记用例全过、巡检无发现时，缺业务基线仍需复核，补齐有效基线后才可就绪',async t=>{
  const {main,directory,run}=setup(t);
  run([main],['--mode','collect']);
  const [current]=run([main],['--mode','retest']);
  assert.equal(current.passed,1);
  assert.equal(current.findings,0);
  assert.equal(current.business.risk,'unknown');
  assert.equal(current.status,'review');
  const business=join(directory,'..','valid-business.json');
  const cases=[{id:'add',name:'addition',level:'L1',file:'test/simple.test.mjs'}];
  writeFileSync(business,JSON.stringify({schemaVersion:1,mode:'business-baseline',repository:repo,version:1,
    sourceSha:'a'.repeat(40),cases,features:[{id:'critical',title:'加法',impact:'计算结果错误',priority:'critical',
      requirements:[{behaviorId:'sum',version:1,expect:'加法',componentIds:['math'],interfaces:[],caseIds:['add']}]}]}));
  await importRecords({directory,business},()=>{});
  const [verified]=run([main],[],0);
  assert.equal(verified.runId,current.runId);
  assert.equal(verified.business.summary.criticalPassed,1);
  assert.equal(verified.status,'ready');
  const original = (await readQualityRecords(directory)).snapshots.find(r=>r.runId===current.runId);
  const prior = {...original,runId:'intermediate',startedAt:new Date(Date.parse(original.startedAt)-1).toISOString()};
  prior.governance.scan.sources.push('unmapped.mjs');
  prior.governance.scan.sourceCount++;
  writeFileSync(join(directory,'intermediate.json'),JSON.stringify(prior));
  const [shrunken]=run([main]);
  assert.equal(shrunken.status,'review');
  assert.equal(shrunken.patrol.status,'incomplete');
  assert.match(shrunken.patrol.warnings.join(' '),/范围缩小/);
});

test('同步拒绝配置注入、重名和错误间隔，只核对项目即使强制复测也不执行',async t=>{
  const {directory,main,run}=setup(t);
  for (const schema of [[main,main],[{...main,command:'echo injected'}],[{...main,repository:'local/test'}]]) {
    assert.match(run(schema,[],2),/不重复/);
  }
  assert.match(run([main],['--interval','0'],2),/分钟/);
  assert.equal(existsSync(directory),false);
  assert.equal(run([{repository:repo,root:main.root}],['--mode','retest'])[0].status,'missing');
  assert.equal((await readQualityRecords(directory)).snapshots.length,0);
});

test('接入草案按受管名册匹配真实仓库，保留显式清单，新发现的路径不取得执行权限',t=>{
  const {dir,root,registry,put,config,main}=setup(t);
  put(repo);put('acme/new');put('acme/retired','inactive');
  const draft=join(dir,'draft.json');
  const call=(extra=[])=>spawnSync(process.execPath,[cli,'onboard','--registry',registry,'--workspace',dir,'--output',draft,...extra],{encoding:'utf8'});
  const first=call();
  assert.equal(first.status,1,first.stderr);
  const plan=JSON.parse(first.stdout);
  assert.deepEqual(plan.projects.map(p=>p.status),['observe-only','unconfigured']);
  assert.deepEqual(JSON.parse(readFileSync(draft)).projects,[{repository:repo,root}]);
  assert.equal(call().status,2);
  rmSync(draft);
  writeFileSync(config,JSON.stringify({schemaVersion:1,projects:[main,{...main,repository:'acme/retired'}]}));
  const next=call(['--config',config]);
  assert.equal(next.status,1,next.stderr);
  assert.deepEqual(JSON.parse(readFileSync(draft)).projects,[{repository:repo,root,catalog:join(root,'catalog.json')}]);
  assert.doesNotMatch(next.stdout,/never-public/);
});

test('轮询重读名册，停管即停测，新增漏配与历史变化在无回执时也可查',async t=>{
  const {run,registry,put,main,directory}=setup(t);
  put(repo,'inactive');put('acme/fresh');
  const args=['--registry',registry,'--mode','retest','--offline'];
  const before=readFileSync(registry);
  const rows=run([main],args);
  assert.deepEqual(readFileSync(registry),before);
  assert.deepEqual(rows.map(p=>p.status).sort(),['inactive','unconfigured']);
  assert.equal((await readQualityRecords(directory)).snapshots.length,0);
  assert.doesNotMatch(readFileSync(join(directory,'index.html'),'utf8'),/never-public|quality-sync-spec-/);
  put(repo);
  const active=run([main],args).find(p=>p.repository===repo);
  assert.equal(active.action,'collected');
  const {monitor}=await readQualityRecords(directory);
  assert.equal(monitor.history.length,2);
  assert.equal(monitor.projects.find(p=>p.repository===repo).previousStatus,'inactive');
  assert.match(overviewPanel({projects:[],shared:[],kind:'mainline',monitor}),/acme\/fresh/);
  assert.match(run([main],['--registry',registry+'.absent','--mode','retest'],2),/名册/);
  assert.equal((await readQualityRecords(directory)).snapshots.length,1);
  await verifyTaskIsolation(directory,registry);
});

async function verifyTaskIsolation(directory,registry) {
  const [source]=(await readQualityRecords(directory)).snapshots;
  const peer='Acme/Other';
  const duplicate={...source,catalog:{...source.catalog,repository:peer},architecture:null};
  writeFileSync(join(directory,'other.json'),JSON.stringify(duplicate));
  const db=openProjectStore(registry);
  try {
    for (const repository of [repo,peer]) {
      const scope={repository,branch:'trunk',sourceRunId:source.runId,headSha:source.headSha,catalogDigest:source.catalogDigest,
        groupId:'test.add',findingIds:['test.add'],action:'analyze',issue:null,revision:null,scopeDigest:'a'.repeat(64)};
      db.orchestrator.createRun({repository,runId:taskId(scope),flowType:'clarification',externalRef:taskRef(scope),
        configSnapshot:{qualityTask:scope}});
    }
    db.orchestrator.createRun({repository:repo,runId:'qc-'+'b'.repeat(64),flowType:'clarification',
      configSnapshot:{qualityTask:{bad:'never-public'}}});
  } finally {db.close();}
  await refreshTasks({directory,registry});
  const {remediation}=await readQualityRecords(directory);
  assert.equal(remediation.invalid,true);
  assert.deepEqual(new Set(remediation.tasks.map(t=>t.repository)),new Set([repo,peer]));
  assert.doesNotMatch(JSON.stringify(remediation),/never-public/);
  const path=join(directory,'.quality-tasks');
  const copy=JSON.parse(readFileSync(path));
  delete copy.invalid;
  copy.tasks.find(t=>t.repository===repo).headSha='invalid';
  writeFileSync(path,JSON.stringify(copy));
  const isolated=(await readQualityRecords(directory)).remediation;
  assert.equal(isolated.invalid,true);
  assert.deepEqual(isolated.tasks.map(t=>t.repository),[peer]);
  const damaged=new DatabaseSync(registry);
  try {damaged.prepare('UPDATE runs SET context_json=? WHERE repository=?').run('{',repo);}
  finally {damaged.close();}
  await refreshTasks({directory,registry});
  const projected=await readQualityRecords(directory);
  const rebuilt=projected.remediation;
  assert.deepEqual(projected.work.invalidRepositories,[repo]);
  assert.deepEqual(rebuilt.invalidRepositories,[repo]);
  assert.equal(dataFreshness({work:projected.work,remediation:rebuilt},peer).degraded,false);
  assert.equal(dataFreshness({work:projected.work,remediation:rebuilt},repo).degraded,true);
  assert.equal(rebuilt.invalid,true);
  assert.deepEqual(rebuilt.tasks.map(t=>t.repository),[peer]);
}

test('只读巡检识别清单漂移和清单缺失，不借用已通过回执，也不隐式复跑',async t=>{
  const {main,run,directory,root}=setup(t);
  const [first]=run([main],['--mode','collect']);
  const catalog=join(root,'catalog.json');
  writeFileSync(catalog,readFileSync(catalog,'utf8')+'\n');
  assert.equal(run([main])[0].status,'catalog-changed');
  rmSync(catalog);
  assert.equal(run([main])[0].status,'catalog-invalid');
  const [observed]=run([{repository:repo,root}]);
  assert.equal(observed.runId,first.runId);
  assert.equal(observed.access,'observe-only');
  const records=await readQualityRecords(directory);
  assert.equal(records.snapshots.length,1);
  assert.equal(records.monitor.history.length,4);
  assert.doesNotMatch(JSON.stringify(records.monitor),/quality-sync-spec-|catalog.json/);
});

test('巡检历史限定二十轮并隔离损坏摘要、并发采集与本机私有字段',async t=>{
  const {saveMonitor}=await import('@xieshu-v2/quality-center/records');
  const {main,run,directory}=setup(t);
  run([main],['--mode','collect']);
  const log=join(directory,'.quality-monitor');
  const sample={repository:repo,status:'review',access:'configured',path:'never-public'};
  await saveMonitor(directory,{mode:'collect',managed:true,projects:[{...sample,status:'failed'}]});
  const failed=(await readQualityRecords(directory)).monitor;
  assert.equal(failed.history[0].failed,1,'用例失败是完整巡检结果');
  assert.equal(failed.attempt,undefined);
  await saveMonitor(directory,{mode:'collect',managed:true,projects:[{...sample,status:'error'}]});
  const incomplete=(await readQualityRecords(directory)).monitor;
  assert.deepEqual(incomplete.history,failed.history);
  assert.equal(incomplete.attempt.projects[0].previousStatus,'failed');
  assert.doesNotMatch(JSON.stringify(incomplete),/never-public/);
  for (let n=0;n<22;n++) await saveMonitor(directory,{mode:'refresh',managed:true,projects:[sample],interval:1});
  const copy=JSON.parse(readFileSync(log));
  assert.equal(copy.history.length,20);
  assert.equal(Date.parse(copy.nextDueAt)-Date.parse(copy.history[0].finishedAt),60000);
  assert.doesNotMatch(JSON.stringify(copy),/never-public/);
  copy.projects[0].path='private-only';
  copy.nextDueAt='2000-01-01T00:00:00.000Z';
  writeFileSync(log,JSON.stringify(copy));
  const {monitor}=await readQualityRecords(directory);
  assert.doesNotMatch(JSON.stringify(monitor),/private-only/);
  assert.match(overviewPanel({projects:[],shared:[],kind:'mainline',monitor}),/已到期/);
  const lock=join(directory,'.quality-sync.lock');
  writeFileSync(lock,'');
  assert.match(run([main],['--mode','retest'],2),/已有巡检/);
  rmSync(lock);
  writeFileSync(log,'{"schemaVersion":1,"history":[]}');
  assert.match(run([main],['--mode','retest'],2),/摘要损坏/);
  const records=await readQualityRecords(directory);
  assert.equal(records.monitor.invalid,true);
  assert.equal(records.snapshots.length,1);
  assert.deepEqual(records.issues,[]);
});

test('多份检出不代选，默认清单只提示，重复的名册参数不能切换授权范围',t=>{
  const {root,registry,put,dir,main,run}=setup(t);
  put(repo);
  mkdirSync(join(root,'.xieshu/quality'),{recursive:true});
  writeFileSync(join(root,'.xieshu/quality/project.json'),'{}');
  const call=output=>spawnSync(process.execPath,[cli,'onboard','--registry',registry,'--workspace',dir,'--output',join(dir,output)],{encoding:'utf8'});
  const plan=JSON.parse(call('plan.json').stdout);
  assert.equal(plan.projects[0].catalogCandidate,true);
  assert.equal(plan.projects[0].status,'observe-only');
  const other=join(dir,'other');
  execFileSync('git',['clone','--quiet','--local',root,other]);
  execFileSync('git',['-C',other,'remote','set-url','origin','https://github.com/'+repo+'.git']);
  assert.equal(JSON.parse(call('second.json').stdout).projects[0].status,'ambiguous');
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'second.json'))).projects,[]);
  assert.match(run([main],['--registry',registry,'--registry',registry],2),/重复/);
});

test('复测时限仅在显式采集模式生效，过期同版回执重采，观察项目仍不运行',async t=>{
  const {run,main,directory}=setup(t);
  const args=['--mode','collect','--retest-after','30'];
  assert.match(run([main],['--retest-after','1'],2),/时限/);
  const [first]=run([main],args);
  assert.equal(run([main],args)[0].action,'reused');
  const {readdirSync}=await import('node:fs');
  const file=join(directory,readdirSync(directory).find(n=>n.startsWith('record-')));
  const old=JSON.parse(readFileSync(file));
  old.startedAt=new Date(Date.now()-3600000).toISOString();
  writeFileSync(file,JSON.stringify(old));
  const [checked]=run([{repository:repo,root:main.root}],args);
  assert.equal(checked.runId,first.runId);
  assert.equal(checked.action,'checked');
  const [renewed]=run([main],args);
  assert.equal(renewed.action,'collected',JSON.stringify(renewed));
  assert.notEqual(renewed.runId,first.runId);
});

test('授权采集按同提交宿主新回执补采，重复不跑，错版、旧时间和部分观测不覆盖完整记录',async t=>{
  const {directory,main,run,dir,root}=setup(t);
  const catalog=JSON.parse(readFileSync(join(root,'catalog.json')));
  catalog.assemblies=['one','two'].map(id=>({id,profile:id,host:'DSH',componentIds:['math'],paths:['math.mjs']}));
  writeFileSync(join(dir,'bound.json'),JSON.stringify(catalog));
  main.catalog='bound.json';
  const args=['--mode','collect'];
  const [first]=run([main],args);
  assert.equal(first.action,'collected');
  main.observations='host.json';
  const input=join(dir,main.observations);
  const set=values=>writeFileSync(input,JSON.stringify(values));
  const proof=catalog.assemblies.map(({id,profile,host})=>({repository:repo,headSha:first.headSha,assemblyId:id,
    profile,host,componentId:'math',status:'loaded',observedAt:'2026-01-02T00:00:00.000Z',evidence:'report.json'}));
  set(proof);
  assert.equal(run([main])[0].action,'checked');
  const [second]=run([main],args);
  assert.equal(second.action,'collected',JSON.stringify(second));
  assert.notEqual(first.runId,second.runId);
  assert.equal(first.findings-second.findings,2);
  assert.equal(run([main],args)[0].action,'reused');
  for (const invalid of [proof.slice(1),[{...proof[0],status:'failed'},proof[1]],
    [{...proof[0],headSha:'a'.repeat(40)},proof[1]],[{...proof[0],profile:'other'},proof[1]],
    [{...proof[0],observedAt:'2026-01-01T00:00:00.000Z'},proof[1]]]) {
    set(invalid);
    assert.equal(run([main],args)[0].status,'error');
  }
  assert.equal((await readQualityRecords(directory)).snapshots.length,2);
});

test('协枢发行采集仅接受显式本仓配置，其他项目、附加命令和外部路径不能取得专项权限', async t => {
  const {config,dir}=setup(t);
  const {targets}=await import('../scripts/quality/onboard.mjs');
  const {selfRoot,selfRepository,specialGroups,selfReceipt,releaseManifest}=await import('../scripts/quality/self.mjs');
  const row={repository:selfRepository,collector:'xieshu-release'};
  const select=project=>{
    writeFileSync(config,JSON.stringify({schemaVersion:1,projects:[project]}));
    return targets({config});
  };
  assert.deepEqual(await select(row),[{...row,root:selfRoot}]);
  assert.equal((await select({repository:selfRepository,root:dir}))[0].collector,undefined);
  for (const patch of [{repository:repo},{root:dir},{catalog:'file'},{observations:'input'},{command:'run'},{collector:'custom'}]) {
    await assert.rejects(select({...row,...patch}));
  }
  const r=spawnSync(process.execPath,[cli,'self','--root',dir,'--output',join(dir,'out')]);
  assert.equal(r.status,2);
  assert.equal(existsSync(join(dir,'out')),false);
  const {commands}=await import('../scripts/quality/observe-interfaces.mjs');
  const manifest=releaseManifest();
  const {catalog,digest}=manifest;
  const cases=catalog.cases.filter(c=>c.level==='L3');
  assert.equal(cases.length,5);
  const files=[...Map.groupBy(catalog.cases,c=>c.file)].map(([file,items])=>({file,wholeFile:true,enumerated:items.length,
    results:items.map(({id})=>({id,status:'pass'}))}));
  const observations=catalog.assemblies.flatMap(a=>a.componentIds.map(componentId=>
    ({assemblyId:a.id,componentId,source:'local-cordis'})));
  const interfaces=commands.map(([command,componentIds,flags])=>
    ({id:'orca '+command,componentIds,required:[...flags,'--environment','--json']}));
  const scan={sources:manifest.sources,tests:manifest.tests,testSelectors:{files:files.map(({file})=>({file}))}};
  const snapshot={catalog,headSha:catalog.sourceSha,catalogDigest:digest,files,
    governance:{observations,scan},observation:{interfaces}};
  assert.ok(selfReceipt(snapshot,manifest));
  const failed=structuredClone(snapshot);
  failed.files[0].results[0].status='fail';
  assert.ok(selfReceipt(failed,manifest));
  for (const change of [
    s=>s.catalog.cases=cases, s=>s.catalogDigest='0'.repeat(64), s=>s.files.pop(),
    s=>s.governance.observations.pop(), s=>s.observation.interfaces.pop(), s=>delete s.governance,
    s=>s.governance.scan.sources.pop(), s=>s.governance.scan.tests.pop(),
    s=>s.governance.scan.testSelectors.files.pop(), s=>s.governance.scan.truncated=true,
    s=>s.files[0].enumerated++, s=>s.files[0].results[0].status='unobserved',
  ]) {
    const partial=structuredClone(snapshot);
    change(partial);
    assert.equal(selfReceipt(partial,manifest),false,String(change));
  }
  for (const patch of [{id:'another'},{file:'test/other.test.mjs'},{level:'L1'},{name:'unknown'}]) {
    assert.throws(()=>specialGroups({cases:[{...cases[0],...patch},...cases.slice(1)]}));
  }
});
