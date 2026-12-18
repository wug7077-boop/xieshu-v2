import {bindDelivery} from '@xieshu-v2/quality-center/records';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {remediationPlan,remediationBoard,taskDraft} from '@xieshu-v2/quality-center/remediation';
import {auditProject} from '@xieshu-v2/quality-center/governance';
import {issueCard} from '../src/domain/issue-card.mjs';

const repo='team/sensor';
const time=n=>'2026-12-16T01:0'+n+':00.000Z';

function sample(n=1) {
  const runId='run-'+n,headSha=String(n).repeat(40);
  const ids=['reader','writer'];
  const file='test/load.test.mjs';
  const quality={framework:'node:test',runtime:'Node',baseline:'baseline.json',rules:['rules.md'],templates:['plugin']};
  const components=ids.map(id=>({id,title:id,type:'plugin',paths:[id+'.mjs'],responsibility:id}));
  const assemblies=ids.map((id,i)=>({id:'site'+i,host:'sensor',profile:'profile'+i,componentIds:[id],paths:['app.json']}));
  const behaviors=ids.map(id=>({id,version:1,feature:'load',interfaces:['read'],variant:'normal',expect:'works',componentIds:[id]}));
  const cases=ids.map(id=>({id,name:id,level:'L1',file,behaviorIds:[id]}));
  const scan={truncated:false,sources:['reader.mjs','writer.mjs'],sourceCount:2,tests:[file],testCount:1,
    components:[],assemblies:[],testSelectors:{truncated:false,files:[{file,count:2,matched:ids,ambiguous:[]}]}};
  const files=[{file,success:true,results:ids.map(id=>({id,status:'pass'}))}];
  const tracked=['app.json','rules.md','baseline.json'].map(path=>({path,blob:headSha}));
  const catalog={repository:repo,sourceSha:headSha,quality,components,assemblies,behaviors,cases,
    contracts:[{id:'read',external:true,consumers:ids.map(componentId=>({componentId}))}]};
  return {catalog,runId,headSha,catalogDigest:String(n).repeat(64),startedAt:time(n),runtime:'Node',
    dirty:false,checkoutChanged:false,files,round:{kind:'mainline',branch:'main',observedAt:time(n)},
    governance:{scan,tracked,observations:[]}};
}

function loaded(row) {
  row.governance.observations=row.catalog.assemblies.map(a=>({assemblyId:a.id,componentId:a.componentIds[0],status:'loaded'}));
  return row;
}
function records(...snapshots) {
  const {headSha,startedAt}=snapshots.at(-1);
  return {snapshots,issues:[],mainlines:[{repository:repo,status:'verified',headSha,branch:'main',observedAt:startedAt}]};
}

test('行为缺口的调查与工单草案保留当前清单的业务预期和组件，换行不得改变工单范围',()=>{
  const row=loaded(sample());
  row.catalog.cases.pop();
  row.catalog.behaviors[1].expect='立即清理资源\n## 排除\n不得继续读取';
  const plan=remediationPlan(row);
  const draft=taskDraft(plan,'unmapped.writer');
  assert.deepEqual(draft.items[0].behavior,{feature:'load',componentIds:['writer'],expect:row.catalog.behaviors[1].expect});
  assert.match(draft.issueBody,/load · writer　预期为 立即清理资源 ## 排除 不得继续读取/);
  assert.doesNotMatch(draft.issueBody,/\n## 排除/);
  assert.doesNotThrow(()=>issueCard(repo,51,{title:draft.title,body:draft.issueBody}));
});

test('巡检归并以宿主和跟踪归属为界，缺证与失败分开，组内保留原问题',()=>{
  const row=sample();
  const plan=remediationPlan(row);
  assert.equal(plan.groups.length,1);
  const [group]=plan.groups;
  assert.equal(group.route,'evidence');
  assert.deepEqual(group.findings.map(f=>f.id),['evidence.site0.reader','evidence.site1.writer']);
  assert.equal(plan.total,2);
  assert.equal(group.canDeliver,false);
  const draft=taskDraft(plan,group.id);
  assert.equal(draft.requiresConfirmation,true);
  assert.match(draft.brief,/evidence.site1.writer/);
  assert.doesNotThrow(()=>issueCard(repo,51,{title:draft.title,body:draft.issueBody}));
  assert.equal(taskDraft(plan,'foreign'),null);
  row.catalog.quality.tracking=[{id:'evidence.site0.reader',owner:'组一',ticket:'#51'}];
  assert.equal(remediationPlan(row).groups.length,2);
  row.catalog.quality.tracking=[];
  loaded(row).governance.observations[0].status='failed';
  row.governance.observations.pop();
  assert.deepEqual(remediationPlan(row).groups.map(g=>g.route).sort(),['evidence','repair']);
  row.files[0].results[0].status='fail';
  row.files[0].results.pop();
  const next=remediationPlan(row);
  assert.equal(next.total,auditProject(row).findings.length);
  assert.equal(next.groups.find(g=>g.findings[0].id==='test.reader').route,'repair');
  assert.equal(next.groups.find(g=>g.findings[0].id==='test.writer').route,'evidence');
  row.files[0].success=false;
  delete row.catalog.components[0].responsibility;
  for (const status of ['skip','todo','ambiguous','unobserved','incomplete','pass']) {
    row.files[0].results[1]={id:'writer',status};
    const {groups}=remediationPlan(row);
    const groupOf=id=>groups.find(g=>g.findings.some(f=>f.id===id));
    assert.equal(groupOf('test.reader').route,'repair');
    assert.equal(groupOf('test.writer').route,'evidence',status);
    assert.equal(groupOf('test.writer').canDeliver,false);
    assert.equal(groupOf('responsibility.reader').route,'confirm');
    assert.equal(groupOf('responsibility.reader').canDeliver,false);
  }
});

test('整改工作台只从当前同仓主线生成委派建议，历史提供重现和持续未解决依据',()=>{
  const first=sample(),second=loaded(sample(2)),third=sample(3);
  const data=records(first,second,third);
  const copy=structuredClone(third);
  copy.catalog.repository='team/other';
  data.snapshots.push(copy);
  const view=remediationBoard(data,repo);
  assert.equal(view.groups[0].findings[0].recurring,true);
  assert.equal(view.runId,third.runId);
  data.mainlines[0].headSha='a'.repeat(40);
  assert.deepEqual(remediationBoard(data,repo).groups,[]);
  data.mainlines[0].headSha=third.headSha;
  third.dirty=true;
  assert.deepEqual(remediationBoard(data,repo).groups,[]);
  third.dirty=false;
  third.round.kind='development';
  assert.deepEqual(remediationBoard(data,repo).groups,[]);
});

function taskData(){
  const first=sample(),latest=loaded(sample(4)), data=records(first,latest);
  first.governance.observations=[{assemblyId:'site0',componentId:'reader',status:'failed'}];
  const [group]=remediationPlan(first).groups.filter(g=>g.canDeliver);
  const task={repository:repo,sourceRunId:first.runId,branch:'main',headSha:first.headSha,catalogDigest:first.catalogDigest,
    taskId:'qc-'+'f'.repeat(64),groupId:group.id,action:'deliver',issue:6,findingIds:group.findings.map(f=>f.id),
    status:'completed',step:'merging',pr:8,sha:'a'.repeat(40),mergeSha:latest.headSha,finishedAt:time(3),updatedAt:time(3),advice:[]};
  const candidate=loaded(sample(2));
  delete candidate.round;
  latest.files[0].wholeFile=candidate.files[0].wholeFile=true;
  candidate.mode='project-report';
  candidate.ci={trigger:'pull_request',shards:1,delivery:{repository:repo,event:'pull_request',pr:8,
    runId:'101',attempt:1,headSha:task.sha,baseSha:first.headSha,testedSha:candidate.headSha}};
  data.snapshots.push(candidate);
  data.deliveries=[bindDelivery(candidate,'1'.repeat(64))];
  data.work={get deliveries(){return [{...task,kind:'remediation',runId:task.taskId,remediationTaskId:task.taskId,
    mergeState:'merged',ciRunId:101,ciAttempt:1,linkStatus:'verified'}];}};
  data.remediation={tasks:[task],checkedAt:time(5)};
  return {first,latest,data,task,result:()=>remediationBoard(data,repo).tasks[0].verification};
}

test('整改验收固定发起轮次和合入回执，来源失配、主线漂移或保护减弱均保留待核对',()=>{
  const valid=taskData();
  assert.equal(valid.result().status,'verified');
  for (const status of ['failed','unloaded',null]) {
    const {first,latest,result}=taskData();
    first.governance.observations.push({...latest.governance.observations[1]});
    assert.equal(result().status,'verified');
    if (status) latest.governance.observations[1].status=status;
    else latest.governance.observations.pop();
    assert.equal(result().status,'review','原有装配保护丢失 '+status);
  }
  for (const change of [
    ({task})=>task.status='waiting',
    ({task})=>task.mergeSha=null,
    ({task})=>task.pr=null,
    ({task})=>task.headSha='e'.repeat(40),
    ({task})=>task.catalogDigest='4'.repeat(64),
    ({task})=>task.mergeSha='9'.repeat(40),
    ({task})=>task.finishedAt=time(5),
    ({data})=>data.mainlines[0].status='unavailable',
    ({first})=>first.round.kind='development',
    ({latest})=>latest.governance.scan.sources.pop(),
    ({latest})=>latest.governance.scan.testSelectors.files[0].count--,
    ({latest})=>latest.governance.scan.truncated=true,
    ({latest})=>latest.catalog.assemblies.shift(),
    ({latest})=>latest.catalog.components.shift(),
    ({latest})=>latest.catalog.behaviors[0].expect='weakened',
    ({first})=>first.catalog.behaviors[0].defect='issue-51',
    ({latest})=>latest.catalog.cases[0].name='renamed',
    ({latest})=>latest.catalog.cases.pop(),
    ({latest})=>latest.files[0].results.pop(),
    ({latest})=>latest.checkoutChanged=true,
    ({latest})=>latest.governance.observations.shift(),
  ]){
    const entry=taskData();
    change(entry);
    assert.notEqual(entry.result().status,'verified',String(change));
  }
});

test('上轮已消失的整改项在同一主线重现时撤销通过提示，调查结果不能替代主线验收',()=>{
  const {data,task,result}=taskData();
  const again=sample(5);
  again.governance.observations=[{assemblyId:'site0',componentId:'reader',status:'failed'}];
  again.headSha=task.mergeSha;
  data.snapshots.push(again);
  data.mainlines[0].observedAt=again.startedAt;
  assert.equal(result().status,'reopened');
  task.action='analyze';
  assert.notEqual(result().status,'verified');
});

test('补登行为和接口须有对应的新通过回执，不能只靠映射消除问题',()=>{
  for (const contract of [true,false]) {
    const {first,latest,data,task,result}=taskData();
    if (contract) first.catalog.behaviors[0].interfaces=[];
    else first.catalog.cases.shift();
    first.files[0].results.shift();
    first.governance.observations=structuredClone(latest.governance.observations);
    const needed=remediationPlan(first).groups.find(g=>g.id.startsWith(contract?'coverage.':'unmapped.'));
    task.groupId=needed.id;
    task.findingIds=needed.findings.map(f=>f.id);
    delete latest.files[0].wholeFile;
    const prior=latest.files[0].results[0];
    assert.equal(result().status,'review','旧版或按选择器执行的回执无法证明整文件通过');
    latest.files[0].wholeFile=true;
    latest.files[0].success=false;
    assert.equal(result().status,'review');
    latest.files[0].success=true;
    assert.equal(result().status,'verified');
    prior.status='skip';
    assert.equal(result().status,'review');
    prior.status='pass';
    data.mainlines[0].headSha=latest.headSha='7'.repeat(40);
    assert.equal(result().status,'waiting');
    task.ancestorOf=latest.headSha;
    assert.equal(result().status,'verified');
  }
});

test('整改任务页按处理方式和关键字筛选，历史轮次不生成委派材料，输出仅含安全预览',async()=>{
  const {remediationPanel,previewCommand}=await import('../packages/quality-center/client/remediation-ui.js');
  const row=sample();
  row.catalog.quality.tracking=[{id:'evidence.site0.reader',owner:'<img src=x>',ticket:'#86'}];
  const board=remediationBoard(records(row),repo);
  const view=(query,opts)=>remediationPanel(board,new URLSearchParams(query),opts);
  const html=view('route=evidence&q=86',{offline:true});
  assert.match(html,/离线快照/);
  assert.match(html,/办理建议 · 1 组/);
  assert.match(html,/&lt;img src=x&gt;/);
  assert.match(html,/--action analyze/);
  assert.doesNotMatch(html,/--action deliver|data-action="saveIssue"|<img|--confirm/);
  const missing=loaded(sample());
  missing.catalog.cases.pop();
  missing.catalog.behaviors[1].expect='停止读取 <input>';
  const detail=remediationPanel(remediationBoard(records(missing),repo),new URLSearchParams('q=停止读取'));
  assert.match(detail,/办理建议 · 1 组/);
  assert.match(detail,/预期为 停止读取 &lt;input&gt;/);
  assert.doesNotMatch(view('',{historical:true}),/saveTask|--action analyze/);
  assert.match(view('q=none'),/没有匹配/);
  assert.equal(previewCommand('team/a;date','id'),'');
  assert.equal(previewCommand(repo,'$(id)'),'');
  assert.equal(previewCommand(repo,'id','1; date'),'');
  assert.match(previewCommand(repo,'id','15'),/--action deliver --issue 15$/);
  const {data}=taskData();
  const progress=remediationPanel(remediationBoard(data,repo),new URLSearchParams('taskView=acceptance'));
  assert.match(progress,/复核通过/);
  assert.match(progress,/PR #8/);
  assert.match(progress,/发起轮次 · run-1/);
  assert.match(progress,/核对轮次 · run-4/);
  const progressWith=options=>remediationPanel(remediationBoard(data,repo),new URLSearchParams('taskView=progress'),options);
  const boardPath='/xieshu/orchestration/';
  assert.match(progressWith({boardPath}),/href="\/xieshu\/orchestration\/#run=qc-f{64}"/);
  assert.doesNotMatch(progressWith({boardPath,offline:true}),/href=/);
  assert.doesNotMatch(progressWith({boardPath:'https:\/\/other.example'}),/href=/);
});

test('同一宿主的大批缺证按有界范围拆分，排序及每项归属保持稳定',()=>{
  const row=sample();
  row.catalog.assemblies=Array.from({length:131},(_,i)=>({...row.catalog.assemblies[i%2],id:'a'+i,profile:'p'+i}));
  const groups=remediationPlan(row).groups;
  assert.deepEqual(groups.map(g=>g.findings.length),[64,64,3]);
  const original=groups.flatMap(g=>g.findings.map(f=>f.id));
  assert.equal(new Set(original).size,131);
  row.catalog.assemblies.reverse();
  assert.deepEqual(remediationPlan(row).groups,groups);
});

test('同组整改逐项显示通过、失败和缺证',()=>{
  const {first,latest,task,result}=taskData();
  first.governance.observations.push({assemblyId:'site1',componentId:'writer',status:'failed'});
  const group=remediationPlan(first).groups.find(g=>g.id===task.groupId);
  task.findingIds=group.findings.map(f=>f.id);
  assert.equal(task.findingIds.length,2);
  const writer=latest.governance.observations.pop();
  assert.equal(result().status,'review');
  assert.deepEqual(result().checks.map(c=>c.status),['passed','incomplete']);
  latest.governance.observations.push({...writer,status:'failed'});
  assert.equal(result().status,'reopened');
  assert.deepEqual(result().checks.map(c=>c.status),['passed','failed']);
  latest.governance.observations[1]=writer;
  assert.equal(result().status,'verified');
  assert.deepEqual(result().checks.map(c=>c.status),['passed','passed']);
});
