import assert from 'node:assert/strict';
import {test} from 'node:test';
import {projection} from '../packages/project-admin/client/overview.js';
import {mergeHead, combine, destinations, filterEvents, seenAfter, taskKey, pickEvent} from '../packages/project-admin/client/activity-model.js';
import {definitiveRefusal, confirmed, questionOf} from '../packages/project-admin/client/activity-answer.js';
import {draftIssue} from '../packages/project-admin/client/new-task.js';
import {issueCard} from '../src/domain/issue-card.mjs';
import {withNavigation} from '../packages/workbench-shell/navigation.mjs';

const item = {id:'ev-1',repository:'acme/reports',issue:34,threadId:'thread-1',requestId:'a',kind:'reply',
  summary:'导出超时是否要兼容旧版？',sequence:33,createdAt:'2026-12-15T09:03:00Z'};
const second = {...item,id:'ev-2',repository:'acme/web',threadId:'thread-2',createdAt:'2026-12-15T09:04:00Z'};
const other = {id:'ev-3',runId:'run-1',repository:item.repository,issue:35,kind:'approval',waitId:'wait-id',
  title:'批准主线',createdAt:'2026-12-14T09:00:00Z'};

test('跨仓同号工单和多次执行按任务过滤，历史与待办重叠时仅保留一个原决定',()=>{
  const rows = combine([item,second],[{...item,status:'open'},other]);
  assert.deepEqual(rows.map(r=>r.id),['ev-2','ev-1','ev-3']);
  assert.equal(rows[1].status,'open');
  assert.deepEqual(filterEvents(rows,{repository:'ACME/Reports',group:'messages',text:'旧版'}),[rows[1]]);
  assert.deepEqual(filterEvents(rows,{task:taskKey(item)}),[rows[1]]);
  assert.equal(taskKey({...item,runId:'z'}),taskKey(item));
  assert.notEqual(taskKey(item),taskKey(second));
  assert.equal(filterEvents(rows,{text:'#34'}).length,2);
  const seen=seenAfter(new Set(),[item.id]);
  assert.deepEqual(filterEvents(rows,{unread:true,seen}),[second,other]);
  assert.equal(rows[1].status,'open');
  assert.equal(seenAfter(seen,Array.from({length:3000},(_,i)=>i)).size,2500);
});
test('审查协议故障进入项目待办，可按故障标签搜索并定位原等待', () => {
  const row = {...other, kind:'review_protocol_error', title:'核对回执', status:'open'};
  const run = {runId:row.runId, repository:row.repository};
  assert.deepEqual(projection({runs:[run],openWaits:[row]},row.repository).waits, [{...row,run}]);
  assert.deepEqual(filterEvents([other,row],{text:'审查协议故障',group:'decisions'}),[row]);
});
test('旧通知已在其他端处理、越权或未加载时，不自动展示另一条待办的操作',()=>{
  const pinned = {linked:item.id,current:other.id,unreadOnly:false,seen:new Set([item.id])};
  assert.equal(pickEvent([other],[item,other],pinned),undefined);
  assert.equal(pickEvent([other],[other],{...pinned,unreadOnly:true}),undefined);
  assert.equal(pickEvent([other],[item,other],{...pinned,unreadOnly:true}),item);
  assert.equal(pickEvent([other,item],[other,item],pinned),item);
  assert.equal(pickEvent([other],[other],{linked:null}),other);
});
test('事件深链绑定仓库、执行与等待号，原始消息指向对应会话与序号，不生成写动作',()=>{
  const href=(key,repo,params={})=>'/'+key+'/'+repo+'?'+new URLSearchParams(params);
  assert.equal(destinations(item,href).thread,'/communication/acme/reports?thread=thread-1#event-33');
  assert.equal(destinations(other,href).task,'/orchestration/acme/reports?#run=run-1&wait=wait-id');
  assert.equal(destinations({...other,runId:'a&run=b'},href).task,'/orchestration/acme/reports?#run=a%26run%3Db&wait=wait-id');
  assert.ok(!destinations(other,()=>null).task);
});
test('答复前确认所属项目、事项和可操作状态，只认本次操作键与本主体的同一答案',()=>{
  const q = {requestId:item.requestId,stage:'open',kind:'choice',options:['是','否']};
  const thread = {threadId:item.threadId,repository:item.repository};
  const view = {requests:[q],thread,availableActions:['answer']};
  assert.equal(questionOf(view,item),q);
  for(const patch of [{releasedAt:'done'},{mergedDelivery:{}},{repository:second.repository},{threadId:second.threadId}]) {
    assert.equal(questionOf({...view,thread:{...thread,...patch}},item),null);
  }
  assert.equal(questionOf({...view,availableActions:[]},item),null);
  assert.equal(questionOf({...view,requests:[{...q,stage:'saved'}]},item),null);
  const op = {operationKey:'x',expectedPrincipal:'owner'};
  const receipt = {threadId:item.threadId,type:'input.resolved',actor:{role:'user',entry:'workbench',principal:'owner'},
    operationKey:'x',sequence:34,resolution:{requestId:item.requestId,answer:{type:'choice',option:'是'}}};
  assert.ok(confirmed(receipt,item,op,{option:'是'}));
  assert.ok(!confirmed(receipt,item,op,{option:'否'}));
  for (const delta of [{operationKey:'old'},{expectedPrincipal:'other'}]) assert.ok(!confirmed(receipt,item,{...op,...delta},{option:'是'}));
  assert.ok(!confirmed(receipt,second,op,{option:'是'}));
  assert.ok(!confirmed(receipt,{...item,requestId:'b'},op,{option:'是'}));
});
test('提出任务预填真实工单格式，超长正文保留手动复制，限定在所选仓库',()=>{
  const task={goal:'避免重复导出',boundary:'只改查询',criteria:'只导出一次\n\n允许再次点击'};
  const draft=draftIssue(item.repository,task);
  assert.equal(new URL(draft.prefilled).searchParams.get('body'),draft.body);
  const card = issueCard(item.repository,item.issue,draft);
  assert.deepEqual(card.acceptanceItems,{AC1:'只导出一次',AC2:'允许再次点击'});
  assert.equal(draft.url,'https://github.com/acme/reports/issues/new');
  assert.match(draft.body,/AC1: 只导出一次\n- AC2: 允许再次点击/);
  assert.equal(draftIssue(item.repository,{...task,goal:'长'.repeat(1800)}).prefilled,null);
  for(const repo of ['../bad','acme/../reports','al?x/b']) assert.throws(()=>draftIssue(repo,task));
  assert.throws(()=>draftIssue(item.repository,{...task,criteria:'   '}));
});
test('组合工作台优先提供事件、待办、任务和项目，任务工具按需展开',()=>{
  const page = '<body><!-- workbench-navigation:home --></body>';
  const rendered = withNavigation(page,['home','approvals','orchestration','projects','issues','system']);
  assert.match(rendered,/事件流<\/a>.*待我处理<\/a>.*全部任务<\/a>.*项目<\/a>.*<details class="wb-group"><summary>任务工具/);
  assert.doesNotMatch(rendered,/data-page="communication"/);
});

test('新动态保留已翻页的历史，权限变化丢弃旧记录，超过一页的新增从缺口继续取',()=>{
  const previous={events:[item,other],scopeId:'one',next:'tail'};
  const next={events:[second,item],scopeId:'one',next:'head'};
  assert.deepEqual(mergeHead(previous,next),{events:[second,item,other],next:'tail'});
  assert.deepEqual(mergeHead(previous,{...next,scopeId:'two'}),{events:[second,item],next:'head'});
  assert.equal(mergeHead(previous,{...next,events:[second]}).next,'head');
});
test('确定未受理的回答可以重填，超时、异载荷冲突和未知结果必须保留原操作键',()=>{
  for(const [status,code] of [[400],[403],[409,'principal-mismatch'],[413]]) assert.equal(definitiveRefusal(status,code),true);
  for(const [status,code] of [[408],[409,'idempotency-payload-mismatch'],[500],[503]]) assert.equal(definitiveRefusal(status,code),false);
});
