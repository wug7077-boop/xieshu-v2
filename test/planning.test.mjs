import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {planningOrca} from '../src/agents/planning-orca.mjs';
import {planningService} from '../src/control/planning.mjs';
import {servePlanning} from '../src/control/planning-http.mjs';
import {openProjectStore} from '../src/control/project-store.mjs';
import {communicationService} from '../src/control/communication.mjs';
import {communicationClient, listenCommunication} from '../src/control/communication-http.mjs';
import {machineCredential,grantAccess,digest} from '../src/control/communication-access.mjs';
import {startXieshuDaemon} from '../src/control/orchestrator/daemon.mjs';
import {runCommunicationHook} from '../src/control/communication-hook.mjs';
import {sections} from '../src/domain/planning.mjs';
import {githubPublication} from '../src/github/issue-publication.mjs';
import {issueCard} from '../src/domain/issue-card.mjs';

const repository='acme/reports';
const create={repository,text:'想让导出保留筛选条件',operationKey:'new-1'};

async function fixture(t,publicationRemote) {
  const home=mkdtempSync(join(tmpdir(),'planning-'));
  const session=randomUUID();
  const env={ORCA_AGENT_SESSION_ID:session,XIESHU_COMMUNICATION_HOME:home};
  const store=openProjectStore(join(home,'registry.sqlite'));
  store.put({state:'active',repositoryId:721,profile:{repository}});
  const communication=communicationService(store);
  const calls=[],messages=[];
  const binding={session,worktree:'demo::/task',agent:'codex'};
  const native={
    existing:async()=>binding,prepare:async()=>({repoId:'demo'}),
    launch:async()=>{calls.push('launch');return binding;},
    recover:async()=>{calls.push('recover');return binding;},
    title:async()=>{calls.push('title');},
    send:async(_,text)=>{calls.push('send');messages.push({role:'user',text});},
    read:async()=>({state:'idle',messages:[...messages]}),
  };
  const planning=planningService(store,communication,{native,env,api:()=>server.url,publicationRemote});
  const server=await listenCommunication(communication,{port:0,planningRoute:options=>servePlanning({...options,planning})});
  const api=server.url;
  grantAccess(store,{role:'workbench',repository,env,api});
  const credential=role=>machineCredential(role,role==='agent'?session:undefined,env);
  const request=async(route='',body,role='workbench')=>{
    const res=await fetch(api+'/v1/planning'+route,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+credential(role).token,'content-type':'application/json'},
      body:body && JSON.stringify(body)});
    return {status:res.status,body:await res.json()};
  };
  const agent=body=>communicationClient(api,{token:credential('agent').token,session}).plan(body);
  const start=async()=>{
    const {id}=planning.create(create);
    await planning.start(id);
    return id;
  };
  t.after(async()=>{await planning.close();await server.close();store.close();rmSync(home,{recursive:true,force:true});});
  return {planning,request,agent,start,store,session,calls,messages,native,env,communication,credential,home};
}

test('首发即登记，重复提交和原工单接续只启动一次，工作台无改稿权限',async t=>{
  const {request,planning,agent,store,calls,session}=await fixture(t);
  const first={...create,text:'帮我看看 GitHub #518'};
  const {body:{id,phase}}=await request('',first);
  assert.equal(phase,'preparing');
  await planning.start(id);
  assert.equal((await request('',first)).body.id,id);
  assert.equal((await request('',{...create,text:'https://github.com/acme/reports/issues/518',operationKey:'other'})).body.id,id);
  assert.deepEqual(calls,['launch','title','send']);
  assert.equal(store.communicationThreadBySession(session).task,id);
  assert.equal((await request('',{...create,repository:'else/demo'})).status,403);
  assert.equal((await request('/tool',{action:'read'})).status,403);
  assert.equal((await request('/tool',{action:'read'},'agent')).status,403);
  assert.equal((await request('?repository=else/demo')).status,403);
  assert.equal((await request('',{...create,text:'https://github.com/else/demo/issues/518'})).status,422);
  assert.equal((await request('/'+id)).body.plan.latest,0);
  assert.equal((await agent({action:'read'})).revision,0);
});
test('建树回执丢失后只回读，回复与原生会话回放去重，异载荷不复用操作键',async t=>{
  const {planning,start,calls,native,messages}=await fixture(t);
  native.launch=async()=>{calls.push('launch');throw Object.assign(Error('outcome unknown'),{operationId:'op-1'});};
  const id=await start();
  assert.match(planning.snapshot(id).problem,/核对/);
  assert.equal(planning.get(id).pending.operationId,'op-1');
  await planning.start(id);
  assert.deepEqual(calls,['launch','recover','title','send']);
  const reply={text:'继续聊',operationKey:'reply1'};
  await Promise.all([planning.send(id,reply),planning.send(id,reply)]);
  await assert.rejects(planning.send(id,{...reply,text:'别的'}),/不同消息/);
  messages.push({role:'assistant',text:'没问题'});
  await planning.sync(id);
  await planning.sync(id);
  assert.deepEqual(planning.snapshot(id).messages.map(m=>m.text),[create.text,reply.text,'没问题']);
});
test('大篇幅原文、相邻差异、批量修订、局部锁定和历史幂等',async t=>{
  const {planning,start,agent,messages}=await fixture(t);
  const id=await start();
  const text='# 第一节\n\n'+'正文'.repeat(35000)+'\n\n~~~text\n# 示例\n~~~\n\n# 第二节\n\n| 甲 | 乙 |\n|--|--|\n|1|2|';
  assert.equal(sections(text).length,2);
  messages.push({role:'assistant',text});
  const source=(await agent({action:'read'})).messages.at(-1).seq;
  const write={action:'create',baseRevision:0,sourceMessageId:source,operationKey:'a'};
  assert.equal((await agent(write)).revision,1);
  assert.equal((await agent(write)).revision,1);
  assert.equal(planning.snapshot(id).plan.text,text);
  const input={action:'update',operationKey:'b',baseRevision:1,
    edits:[{action:'update',before:'甲',text:'丙'},{action:'append',text:'案例'}]};
  await agent({...input,preview:true});
  assert.equal(planning.snapshot(id).plan.latest,1);
  assert.match(planning.snapshot(id).plan.preview,/案例/);
  await agent(input);
  assert.equal(planning.snapshot(id).plan.previous,text);
  assert.equal(planning.snapshot(id,{revision:1}).plan.text,text);
  assert.equal(planning.snapshot(id).plan.text,text.replace('甲','丙')+'\n\n案例');
  await assert.rejects(agent({...input,operationKey:'other'}),/最新轮次/);
  const section=sections(text)[0].id;
  messages.push({role:'user',text:'第一节定稿'});
  const confirmationMessageId=(await agent({action:'read',outline:true})).messages.at(-1).seq;
  await agent({action:'finalize',baseRevision:2,operationKey:'fix',section,confirmationMessageId});
  assert.equal(planning.snapshot(id).plan.confirmations.length,1);
  await assert.rejects(agent({action:'update',baseRevision:2,operationKey:'overwrite',section,text:'# 第一节\n换版'}),/定稿/);
  assert.equal((await agent({action:'append',baseRevision:2,operationKey:'c',text:'继续讨论'})).revision,3);
  assert.equal(planning.snapshot(id,{revision:1}).plan.confirmations.length,0);
  const change={action:'update',section,baseRevision:3,text:'# 第一节\n\n确认新范围',operationKey:'revise'};
  await assert.rejects(agent({...change,changeConfirmationMessageId:confirmationMessageId}),/定稿/);
  messages.push({role:'user',text:'同意重新调整已定稿的第一节'});
  const changeConfirmationMessageId=(await agent({action:'read',outline:true})).messages.at(-1).seq;
  await agent({...change,changeConfirmationMessageId,preview:true});
  assert.equal(planning.snapshot(id).plan.confirmations.length,1);
  await agent({...change,changeConfirmationMessageId});
  assert.equal(planning.snapshot(id).plan.confirmations.length,0);
  assert.equal(planning.snapshot(id,{revision:3}).plan.confirmations[0].source,confirmationMessageId);
  assert.match(planning.snapshot(id).plan.text,/确认新范围/);
});
test('原会话接入保存历史与专题，不建树、不发消息、不替换已有轮次',async t=>{
  const {planning,calls,session,agent}=await fixture(t);
  const versions=Array.from({length:12},(_,i)=>'第 '+(i+1)+' 轮');
  const input={id:'example',session,title:'案例',repository,documents:{main:{title:'总稿',versions},v1:{title:'专题',versions:['第一版']}}};
  await planning.adopt(input);
  await planning.adopt(input);
  assert.deepEqual(calls,[]);
  assert.equal(planning.snapshot('example',{revision:7}).plan.previous,versions[5]);
  assert.equal((await agent({action:'read',document:'v1'})).text,'第一版');
  assert.equal((await agent({action:'read'})).revision,12);
  await assert.rejects(planning.adopt({...input,id:'other'}),/已有其他绑定/);
});
test('规划 Hook 只在主会话明确捕获本轮时保存，停止前没有空稿',async t=>{
  const {env,agent,start,planning}=await fixture(t);
  const id=await start();
  const hook=(eventName,payload={})=>runCommunicationHook({agent:'codex',env,eventName,payload});
  assert.match((await hook('SessionStart')).output.hookSpecificOutput.additionalContext,/规划/);
  await hook('Stop',{last_assistant_message:'普通讨论'});
  assert.equal(planning.snapshot(id).plan.latest,0);
  await agent({action:'capture'});
  await hook('Stop',{last_assistant_message:'首稿正文'});
  assert.equal(planning.snapshot(id).plan.text,'首稿正文');
  await agent({action:'append',baseRevision:1,operationKey:'draft',text:'未完成',preview:true});
  assert.match(planning.snapshot(id).plan.preview,/未完成/);
  assert.match((await hook('StopFailure')).output.systemMessage,/未保存/);
  assert.equal(planning.snapshot(id).plan.preview,undefined);
  assert.equal(planning.snapshot(id).plan.text,'首稿正文');
  await hook('Stop',{last_assistant_message:'继续聊天'});
  assert.equal(planning.snapshot(id).plan.latest,1);
});

test('Orca 新建独立主树，身份变化后不能向另一个聊天发送消息',async()=>{
  const session=randomUUID(), worktree='repo::/tree';
  const calls=[];
  let place=worktree;
  const history={orcaSessionId:session,kind:'chat',agent:'codex',state:'working',entries:[
    {kind:'message',role:'user',text:'提问'},{kind:'message',role:'assistant',text:'回答的前半'},
  ]};
  const native=planningOrca(async (_,args)=>{
    calls.push(args);
    const op=args.slice(0,2).join(' ');
    const result=({
      'worktree create':{worktree:{id:worktree,repoId:'repo'},launch:{worktreeId:worktree,outcome:{kind:'structured',sessionId:session}}},
      'agent show':{orcaSessionId:session,kind:'chat',places:[{agent:'codex',worktreeId:place}]},
      'agent send':{accepted:true},
      'agent read':history,
    })[op];
    assert.ok(result,op);
    return JSON.stringify({ok:true,result});
  });
  const row={id:'task-a',repoId:'repo',path:'/source',agent:'codex'};
  Object.assign(row,await native.launch(row));
  assert.ok(calls[0].includes('--no-parent'));
  assert.equal(calls[0][calls[0].indexOf('--surface')+1],'chat');
  assert.ok(!calls[0].includes('--prompt'));
  await native.send(row,'第一条消息');
  const working=await native.read(row);
  assert.equal(working.live,'回答的前半');
  assert.equal(working.final,false);
  assert.deepEqual(working.messages.map(m=>m.text),['提问']);
  history.entries.at(-1).text='回答的前半与后半';
  history.state='done';
  const completed=await native.read(row);
  assert.equal(completed.live,'');
  assert.equal(completed.final,true);
  assert.deepEqual(completed.messages.map(m=>m.text),['提问','回答的前半与后半']);
  place='repo::/other';
  await assert.rejects(native.send(row,'另一条消息'),/核对原任务/);
  assert.equal(calls.filter(args=>args[1]==='send').length,1);
});
test('结束后只读，恢复原任务不复制会话，旧操作回放不改变当前状态',async t=>{
  const {planning,request,start,agent,calls}=await fixture(t);
  const id=await start();
  const route='/'+id+'/phase';
  const close={operationKey:'close',phase:'closed'};
  assert.equal((await request(route,close)).body.phase,'closed');
  await assert.rejects(planning.send(id,{operationKey:'later',text:'继续'}),/核对/);
  await assert.rejects(agent({action:'capture'}),/恢复/);
  assert.equal((await request(route,{operationKey:'resume',phase:'discussion'})).body.phase,'discussion');
  assert.equal((await request(route,close)).body.phase,'discussion');
  assert.deepEqual(calls,['launch','title','send']);
});
test('消息回执不明时只回读，已有用户消息不会被重复记录',async t=>{
  const {planning,native,start,calls,messages}=await fixture(t);
  const id=await start();
  native.send=async(_,text)=>{calls.push('missing');messages.push({role:'user',text});throw Error('timeout');};
  const body={text:'追问',operationKey:'again'};
  assert.ok((await planning.send(id,body)).pending);
  await planning.send(id,body);
  await planning.sync(id);
  assert.equal(planning.snapshot(id).pending,false);
  assert.equal(planning.snapshot(id).messages.filter(m=>m.text==='追问').length,1);
  assert.equal(calls.filter(name=>name==='missing').length,1);
});
test('空聊天凭启动回执和原树实例投递首条消息，回放不新开会话',async()=>{
  const session=randomUUID(), tree={id:'repo::/task',repoId:'repo',instanceId:randomUUID(),comment:'xieshu-plan/example'};
  const launch={operationId:'op-1',worktreeId:tree.id,outcome:{kind:'structured',sessionId:session}};
  const calls=[],entries=[];
  const native=planningOrca(async(_,args)=>{
    const op=args.slice(0,2).join(' ');
    calls.push(args);
    const result={
      'worktree create':{worktree:tree,launch},'worktree show':{worktree:tree},
      'agent show':{orcaSessionId:session,kind:'chat',places:[]},
      'agent read':{orcaSessionId:session,kind:'chat',agent:'codex',entries,limited:false},
      'agent send':{accepted:true},'worktree set':{worktree:tree},
    }[op];
    assert.ok(result,op);
    return JSON.stringify({ok:true,result});
  });
  const row={id:'example',repoId:'repo',agent:'codex',path:'/source',pending:{operationId:'op-1'}};
  Object.assign(row,await native.recover(row));
  assert.equal(calls[0][calls[0].indexOf('--retry-launch')+1],'op-1');
  assert.equal(row.session,session);
  await native.title(row);
  await assert.rejects(native.send(row,'普通追问'),/核对原任务/);
  row.pending={key:'first-example'};
  await assert.rejects(native.send({...row,treeInstance:randomUUID()},'被替换的树'),/工作树身份/);
  await native.send(row,'第一条');
  entries.push({kind:'message',role:'user',text:'第一条'});
  await assert.rejects(native.send(row,'旧会话'),/已有记录/);
  assert.equal(calls.filter(args=>args[1]==='send').length,1);
  assert.equal(calls.filter(args=>args[1]==='create').length,1);
});
test('明确采集后只从同轮完成的原生最终回复补存首稿，回执迟到不重复保存',async t=>{
  const {start,native,agent,planning,messages}=await fixture(t);
  const id=await start();
  let final=false;
  native.read=async()=>({state:final?'done':'working',messages:[...messages],final});
  await agent({action:'capture'});
  messages.push({role:'assistant',text:'正在整理'});
  await planning.sync(id);
  assert.equal(planning.snapshot(id).plan.latest,0);
  messages.push({role:'assistant',text:'## 入口\n\n正式内容'});
  await planning.sync(id);
  assert.equal(planning.snapshot(id).plan.latest,0);
  final=true;
  await planning.sync(id);
  await agent({action:'stop',text:messages.at(-1).text});
  await planning.sync(id);
  const saved=planning.snapshot(id);
  assert.equal(saved.plan.text,messages.at(-1).text);
  assert.equal(saved.plan.latest,1);
  assert.deepEqual(saved.plan.sources,[saved.messages.at(-1).seq]);
  assert.equal(saved.messages.length,3);
});
test('原生回读跨到下一轮时，不能将后续闲聊保存成首稿',async t=>{
  const {start,native,agent,planning,messages}=await fixture(t);
  const id=await start();
  await agent({action:'capture'});
  messages.push({role:'user',text:'停止改稿，随便聊聊'},{role:'assistant',text:'好的'});
  native.read=async()=>({state:'done',messages:[...messages],final:true});
  await planning.sync(id);
  await agent({action:'stop',text:'好的'});
  assert.equal(planning.get(id).capture,undefined);
  assert.equal(planning.snapshot(id).plan.latest,0);
});

async function specFixture(t,remote) {
  const f=await fixture(t,remote);
  const id=await f.start();
  const text='# 首次发送\n\n首次发送时登记任务。\n\n# 找回\n\n仍是同一主会话。';
  await f.agent({action:'create',text,baseRevision:0,operationKey:'plan-draft'});
  const source={document:'main',revision:1,quote:'首次发送时登记任务。'};
  const draft={action:'spec-create',id:'entry',operationKey:'entry-1',baseRevision:0,
    title:'提交与找回',goal:'不丢首句',scope:'新任务',excluded:'实施',findings:'仅本地证据',
    items:[{text:'能看到任务卡',sources:[source],reason:'中途可找回',counterexample:'等待期间没有卡'},
      {text:'继续原话题',sources:[{...source,quote:'仍是同一主会话。'}]}]};
  return {...f,id,draft,source};
}

test('Spec 使用绑定主会话和独立轮次，预检不落稿，局部修订带跨轮差异和历史',async t=>{
  const {agent,draft,request,id,planning,calls,env}=await specFixture(t);
  const hold=await agent({...draft,preview:true});
  assert.equal(hold.preview,true);
  assert.deepEqual((await agent({action:'spec-list'})).specs,[]);
  assert.equal((await request('/tool',draft)).status,403);
  const r=await agent(draft);
  assert.equal(r.revision,1);
  assert.deepEqual(await agent(draft),r);
  await assert.rejects(agent({...draft,title:'重写'}),/操作键/);
  const next={id:'entry',action:'spec-update',items:[{id:'AC1',text:'首次发送就能看到任务卡'}],
    operationKey:'entry-2',baseRevision:1};
  assert.equal((await agent(next)).revision,2);
  assert.equal((await agent({...next,operationKey:'no-change',baseRevision:2})).changed,false);
  await assert.rejects(agent({...next,operationKey:'stale'}),/最新轮次/);
  const {body}=await request('/'+id+'?document=spec%2Fentry');
  assert.equal(body.plan.latest,2);
  assert.equal(body.plan.prior.items[0].text,draft.items[0].text);
  assert.deepEqual(body.plan.draft.items.map(i=>i.text),['首次发送就能看到任务卡','继续原话题']);
  assert.match(body.plan.text,/## 排除\n\n实施/);
  assert.doesNotMatch(body.plan.text,/本地证据|可找回|source/);
  assert.equal(body.specs[0].name,'spec/entry');
  assert.deepEqual((await agent({action:'spec-history',id:'entry'})).history,[1,2]);
  assert.equal((await agent({action:'spec-read',id:'entry',revision:1})).draft.items[0].text,'能看到任务卡');
  assert.equal(planning.snapshot(id).plan.latest,1);
  assert.deepEqual(planning.snapshot(id).plan.confirmations,[]);
  await assert.rejects(agent({action:'update',document:'spec/entry',baseRevision:2,text:'绕过',operationKey:'overwrite'}),/规划稿/);
  const sent={text:'只解释 AC1',operationKey:'ask-ac',view:{document:'spec/entry',revision:1}};
  assert.equal((await request('/'+id+'/messages',sent)).status,200);
  assert.equal((await request('/'+id+'/messages',{...sent,view:{document:'main',revision:1}})).status,409);
  const ctx=(await runCommunicationHook({agent:'codex',env,eventName:'UserPromptSubmit',payload:{}})).output;
  assert.match(JSON.stringify(ctx),/spec help/);
  assert.match(JSON.stringify(ctx),/spec\/entry 第 1 轮/);
  await agent({action:'stop',text:'说明'});
  assert.doesNotMatch((await agent({action:'context'})).context,/发送时正在看/);
  assert.deepEqual(calls,['launch','title','send','send']);
  assert.equal((await request('/'+id+'/phase',{phase:'closed',operationKey:'close-spec'})).status,200);
  assert.equal((await agent({action:'spec-read',id:'entry'})).revision,2);
  await assert.rejects(agent({...next,baseRevision:2,operationKey:'closed-update'}),/恢复讨论/);
});

test('Spec 来源只引本任务原句，核对局部确认和规划影响，原修订与编号不可篡改',async t=>{
  const {agent,draft,source,planning,id}=await specFixture(t);
  const msg=planning.snapshot(id).messages[0];
  const section=sections(planning.snapshot(id).plan.text)[0].id;
  await agent({action:'finalize',section,baseRevision:1,operationKey:'fix-entry',confirmationMessageId:msg.seq});
  for (const ref of [{...source,quote:'虚构'},{...source,revision:8},{messageId:9999,quote:'外部'},{...source,task:'other'}]) {
    await assert.rejects(agent({...draft,items:[{text:'结果',sources:[ref]}]}));
  }
  await assert.rejects(agent({...draft,items:[{text:'遗漏来源'}]}),/依据/);
  await assert.rejects(agent({...draft,scope:'范围\n## 目标\n覆盖'}),/预检/);
  const saved=await agent(draft);
  assert.deepEqual(saved.checks.unconfirmed,['AC2']);
  await agent({action:'update',baseRevision:1,operationKey:'rename',before:'# 找回',text:'# 隔天找回'});
  const check=()=>agent({action:'spec-check',id:'entry'});
  assert.deepEqual((await check()).changed,[]);
  await agent({action:'update',baseRevision:2,operationKey:'change',before:'仍是同一主会话。',text:'新建主会话。'});
  assert.deepEqual((await check()).changed,['AC2']);
  const old=(await agent({action:'spec-sources',id:'entry',ac:'AC2'})).items[0].sources[0];
  assert.equal(old.quote,'仍是同一主会话。');
  assert.equal(old.latest,3);
  const patch={action:'spec-update',id:'entry',operationKey:'remove',baseRevision:1,
    remove:['AC2'],items:[{text:'讨论内容可回看',sources:[{messageId:msg.seq,quote:msg.text}]}]};
  await agent(patch);
  assert.deepEqual((await agent({action:'spec-read',id:'entry'})).draft.items.map(i=>i.id),['AC1','AC3']);
  await assert.rejects(agent({...patch,operationKey:'reuse-id',remove:[],baseRevision:2,
    items:[{id:'AC2',text:'新内容',sources:[source]}]}),/重用/);
  await agent({...draft,id:'another',operationKey:'another'});
  assert.deepEqual((await agent({action:'spec-list'})).specs.map(s=>s.latest),[2,1]);
  assert.equal(planning.snapshot(id).plan.latest,3);
});

async function launchFixture(t,remote) {
  const f=await specFixture(t,remote);
  await f.agent(f.draft);
  const launch={action:'launch-create',operationKey:'launch-initial',id:'entry',baseRevision:0,specRevision:1,
    selected:['AC1','AC2'],reason:'按用户结果分别核对',children:[
      {key:'A',title:'先登记',goal:'收到首句',scope:'首次发送',items:[{id:'AC1',text:'登记任务',covers:['AC1']}]},
      {key:'B',title:'从列表恢复',goal:'回到原卡',scope:'重新打开',depends:['A'],
        items:[{id:'AC1',text:'原卡展示原话',covers:['AC1','AC2']}]}],
    verification:[{ac:'AC1',text:'关闭后能找到任务卡'},{ac:'AC2',text:'恢复后仍能继续讨论'}]};
  return {...f,launch};
}

test('立项预览按主会话保存独立轮次和双向责任，浏览器只读，重放不派发',async t=>{
  const {agent,launch,request,id,calls,planning}=await launchFixture(t);
  const before=[...calls];
  const simulated=await agent({...launch,preview:true});
  assert.equal(simulated.bodies.length,3);
  assert.deepEqual((await agent({action:'launch-list'})).launches,[]);
  assert.equal((await request('/tool',launch)).status,403);
  const first=await agent(launch);
  assert.deepEqual(await agent(launch),first);
  assert.equal(first.revision,1);
  await assert.rejects(agent({...launch,reason:'其他理由'}),/操作键/);
  const patch={action:'launch-update',id:'entry',baseRevision:1,specRevision:1,operationKey:'launch-patch',title:'新标题'};
  assert.equal((await agent(patch)).revision,2);
  assert.equal((await agent({...patch,baseRevision:2,operationKey:'launch-same'})).changed,false);
  await assert.rejects(agent({...patch,operationKey:'launch-stale'}),/已更新/);
  const {body:{plan,launches}}=await request('/'+id+'?document=launch%2Fentry');
  assert.equal(launches[0].latest,2);
  assert.equal(plan.proposal.title,'新标题');
  assert.equal(plan.prior.title,'提交与找回');
  assert.deepEqual(plan.stages,[['A'],['B']]);
  assert.deepEqual(plan.coverage[0].owners,[{key:'A',id:'AC1'},{key:'B',id:'AC1'}]);
  assert.deepEqual(plan.checks.problems,[]);
  assert.deepEqual(plan.checks.unconfirmed,['AC1','AC2']);
  assert.doesNotMatch(JSON.stringify(plan.bodies),/仅本地证据|首次发送时登记任务。|按用户结果分别核对/);
  assert.match(plan.bodies[0].text,/AC2: 继续原话题/);
  assert.equal((await agent({action:'launch-read',id:'entry',revision:1})).proposal.title,plan.prior.title);
  assert.deepEqual((await agent({action:'launch-history',id:'entry'})).history,[1,2]);
  assert.equal(planning.snapshot(id).plan.latest,1);
  assert.equal((await agent({action:'spec-read',id:'entry'})).latest,1);
  assert.deepEqual(calls,before);
  const view={document:'launch/entry',revision:2};
  assert.equal((await request('/'+id+'/messages',{text:'只解释拆分',operationKey:'just-ask',view})).status,200);
  assert.match((await agent({action:'context'})).context,/launch\/entry 第 2 轮/);
  assert.equal((await request('/'+id+'/phase',{phase:'closed',operationKey:'close-launch'})).status,200);
  await assert.rejects(agent(patch),/恢复讨论/);
  assert.equal((await agent({action:'launch-read',id:'entry'})).revision,2);
});

test('立项预览检查局部范围、遗漏、越界、循环和语义问题，换版须重新核对',async t=>{
  const {agent,launch}=await launchFixture(t);
  const first={...launch,selected:['AC2'],goal:'延续对话',scope:'恢复',title:'恢复原卡',
    verification:[],concerns:[{kind:'暂缓',text:'包含下一阶段内容'}],
    children:launch.children.map(c=>({...c,depends:c.key==='A'?['B']:['A'],items:[{id:'AC1',text:'这里只登记',covers:['AC1']}]}))};
  const validation=await agent({...first,preview:true});
  const issues=validation.checks.problems.join(' ');
  for(const s of ['超出','没有子工单承接','依赖成环','缺少整体核验','下一阶段内容'])assert.ok(issues.includes(s),s);
  assert.doesNotMatch(validation.bodies[0].text,/能看到任务卡/);
  await assert.rejects(agent({...first,selected:['AC999']}),/不存在/);
  await assert.rejects(agent({...first,publish:true}),/未知字段/);
  await assert.rejects(agent({...first,children:[first.children[0],first.children[0]]}),/编号重复/);
  await assert.rejects(agent({...first,children:[{...first.children[0],items:[{id:'AC1',text:'新增项',covers:['AC42']}]}]}),/不存在/);
  const single={...first,verification:[launch.verification[1]],children:[],concerns:[]};
  assert.deepEqual((await agent(single)).checks.problems,[]);
  const original=await agent({action:'launch-read',id:'entry'});
  assert.equal(original.bodies.length,1);
  assert.deepEqual(original.coverage.map(i=>i.ac),['AC2']);
  await agent({action:'update',operationKey:'change-plan',baseRevision:1,before:'仍是同一主会话。',text:'另开一个主会话。'});
  const check=()=>agent({action:'launch-check',id:'entry'});
  assert.deepEqual((await check()).changed,['AC2']);
  await agent({action:'spec-update',id:'entry',baseRevision:1,operationKey:'change-spec',goal:'可追溯'});
  assert.match((await check()).problems.join(),/Spec 已更新/);
  const patch={action:'launch-update',id:'entry',baseRevision:1,specRevision:1,operationKey:'refresh-launch'};
  await assert.rejects(agent(patch),/最新 Spec/);
  await assert.rejects(agent({...patch,specRevision:2}),/换版/);
  assert.equal((await agent({...single,...patch,specRevision:2})).revision,2);
  assert.deepEqual((await agent({action:'launch-read',id:'entry',revision:1})).bodies,original.bodies);
});

async function publicationFixture(t,{single=false,concerns=[]}={}) {
  const issues=new Map(),parents=new Map(),blocks=new Map(),posts=[],hooks={};
  function insert(number,title,body) {
    const item={number,title,body,id:99000+number,state:'open',html_url:'https://github.com/'+repository+'/issues/'+number};
    issues.set(number,item);
    return item;
  }
  const remote=githubPublication(async(repo,path,...args)=>{
    assert.equal(repo,repository);
    if (!path) return {id:hooks.repositoryId??721,full_name:repository};
    const url=new URL(path,'https://github.test/');
    const [, ,index,kind]=url.pathname.split('/'),number=Number(index);
    const post=args.includes('POST');
    if (post) {
      const saved=record();
      const step=saved.steps.find(s=>s.status==='pending');
      posts.push({path,op:saved.pending_op_key,step:step?.op});
      const value=name=>args.find(a=>a.startsWith(name+'='))?.slice(name.length+1);
      if (path==='issues') {
        const issue=insert(100+issues.size,value('title'),value('body'));
        await hooks.created?.(issue);
        return issue;
      }
      const other=Number(value(kind==='sub_issues'?'sub_issue_id':'issue_id'))-99000;
      if (!issues.has(other) || !issues.has(number)) throw Error('bad id');
      if (kind==='sub_issues') parents.set(other,number);
      else if (kind==='dependencies' && path.endsWith('/blocked_by')) blocks.set(number,[...(blocks.get(number)??[]),other]);
      else throw Error('bad relationship');
      await hooks.added?.(number,other);
      return issues.get(number);
    }
    if (!index) {
      const size=Number(url.searchParams.get('per_page')),offset=(Number(url.searchParams.get('page'))-1)*size;
      return (hooks.find?.()??Array.from(issues.values())).slice(offset,offset+size);
    }
    if (kind==='parent') {
      if (!parents.has(number)) throw Object.assign(Error(),{stderr:'gh: Not Found (HTTP 404)'});
      return issues.get(parents.get(number));
    }
    if (kind==='sub_issues') return [...parents].filter(([,p])=>p===number).map(([child])=>issues.get(child));
    if (kind==='dependencies') return (blocks.get(number)??[]).map(n=>issues.get(n));
    if (kind) throw Error('unexpected '+path);
    return issues.get(number);
  });
  const f=await launchFixture(t,remote);
  await f.agent({...f.launch,concerns,...(single&&{children:[]})});
  const record=()=>f.store.planning.publication(f.id,'entry');
  const post=(body,role)=>f.request('/'+f.id+'/publication',body,role);
  const prepare={action:'prepare',id:'entry',revision:1,repository,reuse:[]};
  const approve=async(reuse=[])=>{
    const {status,body}=await post({...prepare,reuse});
    assert.equal(status,200,JSON.stringify(body));
    return {...prepare,reuse,action:'confirm',confirm:true,digest:body.digest,operationKey:randomUUID()};
  };
  const wait=async expected=>{
    for (let i=0;i<200 && record()?.status==='publishing';i++) await new Promise(r=>setTimeout(r,10));
    const row=record();
    assert.equal(row?.status,expected,row?.problem);
    assert.ok(posts.every(p=>p.op && p.op===p.step));
    assert.equal(new Set(posts.map(p=>p.op)).size,posts.length);
    return row;
  };
  const reconcile=()=>post({action:'reconcile',id:'entry',digest:record().manifest.digest});
  return {...f,remote,insert,issues,parents,blocks,posts,hooks,record,post,prepare,approve,wait,reconcile};
}

test('发布授权只认操作者核对的最新仓库、范围与正文，换版和过期来源不写入',async t=>{
  const f=await publicationFixture(t);
  const approved=await f.approve();
  assert.equal(f.record(),undefined);
  assert.equal((await f.post(approved,'agent')).status,403);
  await assert.rejects(f.agent({action:'launch-publish',id:'entry'}));
  for (const patch of [{repository:'other/repo'},{confirm:false},{digest:'stale'},{revision:2},{body:'client'},
    {reuse:[{key:'A',number:4}]},{reuse:[{key:'A',number:4},{key:'B',number:4}]}]) {
    assert.ok((await f.post({...approved,...patch})).status>=400);
  }
  await f.agent({action:'launch-update',baseRevision:1,specRevision:1,id:'entry',title:'改标题',operationKey:'later'});
  assert.equal((await f.post(approved)).status,409);
  await f.agent({action:'update',operationKey:'change-source',baseRevision:1,before:'仍是同一主会话。',text:'换主会话。'});
  assert.equal((await f.post({...f.prepare,revision:2})).status,409);
  assert.equal(f.record(),undefined);
  assert.deepEqual(f.posts,[]);
  const g=await publicationFixture(t,{concerns:[{kind:'冲突',text:'有冲突'}]});
  assert.equal((await g.post(g.prepare)).status,409);
  assert.deepEqual(g.posts,[]);
});

test('单工单重复确认只写一次，正文不夹带规划，能从原任务回读正文差异',async t=>{
  const f=await publicationFixture(t,{single:true});
  const before=f.calls.slice(),approved=await f.approve();
  const results=await Promise.all([f.post(approved),f.post({...approved,operationKey:'double-click'})]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  const row=await f.wait('verified');
  assert.equal(row.pending_op_key,null);
  assert.equal(f.posts.length,1);
  const issue=f.issues.get(100);
  assert.equal(issue.body,row.manifest.cards[0].body);
  assert.doesNotMatch(issue.body,/仅本地证据|仍是同一主会话|分别核对|Spec 待核实/);
  assert.equal(issueCard(repository,100,issue).acceptanceItems.AC2,'继续原话题');
  assert.equal((await f.post(approved)).body.status,'verified');
  const pub=(await f.request('/'+f.id+'?document=launch%2Fentry')).body.plan.publication;
  assert.equal(pub.steps[0].url,issue.html_url);
  assert.deepEqual((await f.agent({action:'launch-read',id:'entry'})).publication,pub);
  const restored=await f.request('',{...create,text:'#100',operationKey:'resume-from-issue'});
  assert.equal(restored.status,200);
  assert.equal(restored.body.id,f.id);
  assert.deepEqual(restored.body.location,{document:'launch/entry',revision:1,number:100,status:'done'});
  assert.deepEqual(f.calls,before);
  issue.body='不同的正文';
  await f.reconcile();
  const diff=await f.wait('conflict');
  assert.equal(diff.difference.actual,'不同的正文');
  assert.deepEqual(diff.difference.ac,['AC1','AC2']);
  assert.equal(f.posts.length,1);
});

test('复用工单拒绝错仓、关闭、PR、占用和已有其他父级，复用成功不覆盖正文',async t=>{
  const f=await publicationFixture(t,{single:true});
  const doc=await f.agent({action:'launch-read',id:'entry'});
  const issue=f.insert(12,doc.proposal.title,doc.bodies[0].text);
  const reuse=[{key:'',number:12}];
  for (const patch of [{state:'closed'},{pull_request:{}},{html_url:'https://github.com/other/repo/issues/12'},
    {number:25},{body:'内容不一致'},{title:'不同标题'}]) {
    f.issues.set(12,{...issue,...patch});
    assert.equal((await f.post({...f.prepare,reuse})).status,409);
  }
  f.issues.set(12,issue);
  f.insert(28,'其他','');
  f.parents.set(12,28);
  assert.equal((await f.post({...f.prepare,reuse})).status,409);
  f.parents.clear();
  f.store.planning.save({id:'another',repository,issue:33});
  assert.equal((await f.post({...f.prepare,reuse:[{key:'',number:33}]})).status,409);
  const approved=await f.approve(reuse);
  assert.equal((await f.post(approved)).status,200);
  const row=await f.wait('verified');
  assert.equal(row.steps[0].number,12);
  assert.deepEqual(f.posts,[]);
});

test('父子与阻塞关系逐条按数据库 ID 写入并回读，已有关系不重复，漂移不自动修复',async t=>{
  const f=await publicationFixture(t);
  const doc=await f.agent({action:'launch-read',id:'entry'});
  f.insert(5,doc.proposal.title,doc.bodies[0].text);
  f.insert(6,doc.proposal.children[0].title,doc.bodies[1].text);
  f.parents.set(6,5);
  const approved=await f.approve([{key:'',number:5},{key:'A',number:6}]);
  f.hooks.added=()=>{throw Error('connection lost');};
  await f.post(approved);
  const row=await f.wait('verified');
  assert.deepEqual(f.posts.map(p=>p.path),['issues','issues/5/sub_issues','issues/102/dependencies/blocked_by']);
  assert.equal(f.parents.get(102),5);
  assert.deepEqual(f.blocks.get(102),[6]);
  assert.equal(row.steps.length,6);
  f.blocks.clear();
  await f.reconcile();
  const diff=await f.wait('conflict');
  assert.equal(diff.difference.field,'阻塞依赖');
  assert.deepEqual(diff.difference.ac,['AC1','AC2']);
  assert.equal(f.posts.length,3);
});

test('建单回执丢失后零个或多个候选只回读，重启后唯一匹配再接续其余步骤',async t=>{
  const f=await publicationFixture(t);
  const approved=await f.approve();
  f.hooks.created=()=>{throw Error('lost');};
  f.hooks.find=()=>[];
  await f.post(approved);
  const first=await f.wait('waiting');
  assert.equal(first.pending_op_key,first.steps[0].op);
  assert.equal(f.posts.length,1);
  f.hooks.find=()=>Array.from({length:16},(_,i)=>i===0||i===15?f.issues.get(100):{});
  await f.reconcile();
  assert.match((await f.wait('waiting')).problem,/多个工单/);
  assert.equal(f.posts.length,1);
  await f.planning.close();
  delete f.hooks.find;
  const resumed=planningService(f.store,f.communication,{publicationRemote:f.remote});
  resumed.recoverPublications();
  const final=await f.wait('verified');
  await resumed.close();
  assert.equal(final.pending_op_key,null);
  assert.equal(f.posts.length,6);
  assert.equal(f.issues.size,3);
  assert.equal(final.manifest.digest,first.manifest.digest);
});

test('部分完成后范围变化冻结余下写入，保留已核实的工单与批准版本',async t=>{
  const f=await publicationFixture(t);
  f.hooks.created=()=>f.agent({action:'launch-update',id:'entry',baseRevision:1,specRevision:1,
    operationKey:'different-goal',goal:'新的目标'});
  await f.post(await f.approve());
  const row=await f.wait('conflict');
  assert.equal(row.steps[0].status,'done');
  assert.equal(row.steps[1].status,'planned');
  assert.equal(row.pending_op_key,null);
  assert.equal(row.manifest.revision,1);
  assert.equal(f.posts.length,1);
  await f.reconcile();
  await f.wait('conflict');
  assert.equal(f.posts.length,1);
});

test('确认后第三张工单和第一条关系分别中断，原操作可核实时只接续未发部分',async t=>{
  const f=await publicationFixture(t);
  const has=f.remote.has;
  let delayed=false;
  f.hooks.created=issue=>{if(issue.number===102) throw Error('lost issue');};
  f.hooks.added=()=>{delayed=true;throw Error('lost edge');};
  f.remote.has=async (...args)=>delayed?false:has(...args);
  await f.post(await f.approve());
  const pending=await f.wait('waiting');
  assert.equal(pending.pending_op_key,pending.steps[3].op);
  assert.equal(f.posts.length,4);
  assert.ok(pending.steps.slice(0,3).every(s=>s.status==='done'));
  await f.reconcile();
  await f.wait('waiting');
  assert.equal(f.posts.length,4);
  delete f.hooks.added;
  delayed=false;
  await f.reconcile();
  const row=await f.wait('verified');
  assert.equal(f.posts.length,6);
  assert.ok(row.steps.every(s=>s.status==='done'));
  assert.equal(row.pending_op_key,null);
});

test('仓库同名换 ID、在途 Run 和其他容器占用都不允许发单，重复确认键不可跨清单复用',async t=>{
  const f=await publicationFixture(t,{single:true});
  const doc=await f.agent({action:'launch-read',id:'entry'});
  for(const n of [12,13]) f.insert(n,doc.proposal.title,doc.bodies[0].text);
  f.store.orchestrator.createRun({repository,flowType:'single-pr-delivery',status:'running',context:{issue:12}});
  const {projectId}=f.store.projectIdentity(repository);
  f.communication.bind({repository,issue:13,projectId,containerId:'standalone-task',instanceId:'issue:13',session:randomUUID()});
  for (const number of [12,13]) {
    const res=await f.post({...f.prepare,reuse:[{key:'',number}]});
    assert.equal(res.status,409);
    assert.match(res.body.error,/占用/);
  }
  const approved=await f.approve();
  f.hooks.repositoryId=722;
  assert.equal((await f.post(approved)).status,409);
  assert.equal(f.posts.length,0);
  f.hooks.repositoryId=721;
  await f.post({...approved,operationKey:'undefined'});
  await f.wait('verified');
  await f.post({...approved,operationKey:'second-click'});
  await f.agent({...f.draft,id:'another',operationKey:'spec-another'});
  await f.agent({...f.launch,id:'another',operationKey:'preview-another'});
  const prepared=await f.post({...f.prepare,id:'another'});
  assert.equal(prepared.status,200);
  assert.equal((await f.post({...approved,id:'another',digest:prepared.body.digest,operationKey:'second-click'})).status,409);
  assert.equal(f.posts.length,1);
});

test('标识搜索后的单条回读断线须重新核唯一性，已建父单多出子项时不再续建',async t=>{
  const f=await publicationFixture(t);
  const read=f.remote.read;
  f.hooks.created=()=>{throw Error('lost');};
  f.remote.read=async()=>{throw Error('offline');};
  await f.post(await f.approve());
  assert.equal((await f.wait('waiting')).steps[0].number,undefined);
  f.remote.read=read;
  const item=f.issues.get(100);
  f.insert(77,item.title,item.body);
  await f.reconcile();
  assert.match((await f.wait('waiting')).problem,/多个工单/);
  f.issues.get(77).body='unrelated';
  f.parents.set(77,100);
  await f.reconcile();
  assert.match((await f.wait('conflict')).problem,/子工单/);
  assert.equal(f.posts.length,1);
});

test('失效批准不续写，重新确认只继续剩余步骤，复核保留多处差异直到排除',async t=>{
  const f=await publicationFixture(t);
  f.hooks.created=()=>{throw Error('lost');};
  f.hooks.find=()=>[];
  const original=await f.approve();
  await f.post(original);
  const pending=await f.wait('waiting');
  pending.expiresAt=Date.now()-1;
  assert.ok(f.store.planning.savePublication(pending));
  delete f.hooks.find;
  await f.reconcile();
  const blocked=await f.wait('conflict');
  assert.equal(blocked.renewable,true);
  assert.equal(f.posts.length,1);
  await f.post(original);
  assert.equal(f.record().status,'conflict');
  const renew=blocked.version;
  assert.equal((await f.post({...f.prepare,renew})).body.digest,original.digest);
  assert.equal((await f.post({...original,renew,operationKey:'new-authorization'})).status,200);
  assert.equal((await f.wait('verified')).previousApprovals.length,1);
  assert.equal(f.posts.length,6);
  const old=f.issues.get(101).body;
  f.issues.get(101).body='drift';
  f.blocks.clear();
  await f.reconcile();
  const changes=(await f.wait('conflict')).differences;
  assert.deepEqual(changes.map(c=>c.field),['正文','阻塞依赖']);
  const read=f.remote.read;
  f.remote.read=async()=>{throw Error('offline');};
  await f.reconcile();
  assert.deepEqual((await f.wait('waiting')).differences,changes);
  f.remote.read=read;
  f.issues.get(101).body=old;
  f.blocks.set(102,[101]);
  await f.reconcile();
  assert.equal((await f.wait('verified')).differences,undefined);
  assert.equal(f.posts.length,6);
});

test('守护进程显式隔离时禁用未配置的发布，注入适配器后恢复仍核对批准人权限',async t=>{
  const f=await publicationFixture(t);
  f.hooks.created=()=>{throw Error('lost');};
  f.hooks.find=()=>[];
  await f.post(await f.approve());
  const row=await f.wait('waiting');
  await f.planning.close();
  const token=f.credential('workbench').token;
  const options={filename:join(f.home,'registry.sqlite'),port:0,startWakeLoop:false};
  const isolated=await startXieshuDaemon({...options,adapters:{}});
  try {
    const res=await fetch(isolated.url+'/v1/planning/'+f.id+'/publication',{method:'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({action:'reconcile',id:'entry',digest:row.manifest.digest})});
    assert.equal(res.status,409);
    assert.match((await res.json()).error,/适配器/);
    assert.equal(f.record().version,row.version);
  } finally {await isolated.close();}
  delete f.hooks.find;
  f.store.putCommunicationGrant(digest(token),{id:row.principal,role:'workbench',scopes:[]});
  const resumed=await startXieshuDaemon({...options,adapters:{publication:f.remote}});
  try {
    const result=await f.wait('conflict');
    assert.equal(result.steps[0].number,100);
    assert.equal(result.renewable,true);
    assert.equal(f.posts.length,1);
  } finally {await resumed.close();}
});

test('工单入口同时处理纯定位和同任务多单追问，重复提交只在原会话出现一次',async t=>{
  const f=await publicationFixture(t);
  await f.post(await f.approve());
  await f.wait('verified');
  const calls=[...f.calls];
  for (const text of ['#100','https://github.com/acme/reports/issues/102#issuecomment-5','#101',
    '#100 / #101','#101.','#102：只看记录','#100 仅查看，不要发送','https://github.com/acme/reports/issues/101.']) {
    const {body,status}=await f.request('',{...create,text,operationKey:randomUUID()});
    assert.equal(status,200);
    assert.equal(body.id,f.id);
    assert.equal(body.location.number,Number(text.match(/10\d/)[0]));
  }
  assert.deepEqual(f.calls,calls);
  for (const text of ['#100 是旧方案，我想做一个新需求','#100 版本讨论','https://github.com/acme/reports/issues/101 是例子',
    '#101 我想另开一个任务，可以吗？','请看看新页面，样式参考 #102']) {
    const res=await f.request('',{...create,text,operationKey:randomUUID()});
    assert.equal(res.body.choices?.[0]?.id,f.id,text);
    assert.deepEqual(f.calls,calls);
  }
  const q={...create,text:'#102 为什么要依赖 #101？',operationKey:'ask-once'};
  const result=await Promise.all([f.request('',q),f.request('',q)]);
  assert.deepEqual(f.calls,[...calls,'send']);
  assert.equal(f.messages.at(-1).text,q.text);
  for (const r of result) {
    assert.equal(r.body.id,f.id);
    assert.equal(r.body.location.number,102);
    assert.deepEqual(r.body.locations.map(l=>l.number),[102,101]);
    assert.equal(r.body.asked,true);
  }
  assert.deepEqual(f.planning.get(f.id).view.locations,result[0].body.locations);
  assert.equal((await f.request('',{...q,text:'#102 换个问题？'})).status,409);
  assert.equal((await f.request('')).body.tasks.length,1);
  const {projectId}=f.store.projectIdentity(repository);
  f.communication.bind({repository,issue:100,projectId,containerId:'standalone-task',instanceId:'issue:100',session:randomUUID()});
  f.store.orchestrator.createRun({repository,flowType:'single-pr-delivery',status:'running',context:{issue:101}});
  f.store.reserveDeliveryThread(f.communication.resolveSubject({repository,issue:102}));
  for (const number of [100,101,102]) {
    const res=await f.request('',{...create,text:'#'+number+' 进度如何？',operationKey:randomUUID()});
    assert.equal(res.status,409);
    assert.equal(res.body.id,undefined);
  }
  assert.deepEqual(f.calls,[...calls,'send']);
});

test('参考和跨任务问题先选择，页面提供的目标不能越过原文候选，选择前无投递',async t=>{
  const f=await publicationFixture(t,{single:true});
  await f.post(await f.approve());await f.wait('verified');
  const before=f.calls.slice();
  const ref={...create,text:'我想做一个新页面，交互参考 #100。',operationKey:'choose-ref'};
  const choice=await f.request('',ref);
  assert.deepEqual(f.calls,before);
  assert.equal(choice.body.choices[0].id,f.id);
  assert.equal(choice.body.allowNew,true);
  assert.equal((await f.request('',{...ref,choice:'not-a-choice'})).status,422);
  const newSession=randomUUID();
  f.native.launch=async()=>({session:newSession,worktree:'demo::/another',agent:'codex'});
  const other=(await f.request('',{...create,text:'#303',operationKey:'other-single'})).body.id;
  await f.planning.start(other);
  const q={...create,text:'比较 #100 和 #303 的关系',operationKey:'choose-mixed'};
  const sent=f.calls.slice();
  for(const text of ['#100/#303 怎么排？',
    'https://github.com/acme/reports/issues/100#issuecomment-12,https://github.com/acme/reports/issues/303 哪张先做？']) {
    const choice=await f.request('',{...q,text,operationKey:randomUUID()});
    assert.deepEqual(choice.body.choices?.map(c=>c.id),[f.id,other],text);
    assert.deepEqual(f.calls,sent);
  }
  const ambiguous=await f.request('',q);
  assert.deepEqual(ambiguous.body.choices.map(c=>c.id),[f.id,other]);
  assert.deepEqual(f.calls,sent);
  assert.equal((await f.request('',{...q,choice:f.id})).body.id,f.id);
  assert.deepEqual(f.calls,[...sent,'send']);
  assert.equal(f.messages.at(-1).text,q.text);
  assert.equal((await f.request('',{...q,choice:other})).status,409);
  assert.deepEqual(f.calls,[...sent,'send']);
  f.store.orchestrator.createRun({repository,flowType:'single-pr-delivery',status:'running',context:{issue:303}});
  assert.equal((await f.request('',{...q,text:'#303 进度？',operationKey:'occupied'})).status,409);
  assert.deepEqual(f.calls,[...sent,'send']);
});

test('工单身份变化不得续聊，旧清单回读真实身份，错仓和伪造链接不会建树',async t=>{
  const f=await publicationFixture(t);
  await f.post(await f.approve());await f.wait('verified');
  const open=(text='#101')=>f.request('',{repository,text,operationKey:randomUUID()});
  const n=f.calls.length;
  f.hooks.repositoryId=777;
  await f.reconcile();await f.wait('conflict');
  assert.equal((await open('#101 进度如何？')).status,409);
  const lookup=f.remote.repository;
  let rejectLookup;
  const offline=new Promise((_,reject)=>{rejectLookup=reject;});
  let first=true;
  f.remote.repository=(...args)=>{
    if (!first) return lookup(...args);
    first=false;
    return offline;
  };
  await f.reconcile();
  try {
    assert.equal(f.record().status,'publishing');
    assert.equal((await open('#101 进度如何？')).status,409);
  } finally {rejectLookup(Error('offline'));}
  await f.wait('waiting');
  assert.equal((await open('#101 进度如何？')).status,409);
  delete f.hooks.repositoryId;
  assert.equal((await open()).body.id,f.id);
  await f.reconcile();await f.wait('verified');
  const record=f.record();
  delete record.manifest.repositoryId; // 上线前发布的旧清单
  f.store.planning.savePublication(record);
  assert.equal((await open()).body.id,f.id);
  f.hooks.repositoryId=777;
  assert.equal((await open()).status,409);
  delete f.hooks.repositoryId;
  f.issues.get(101).id++;
  assert.equal((await open('#101 为什么？')).status,409);
  f.issues.get(101).id--;
  f.issues.get(101).state='closed';
  assert.equal((await open()).body.id,f.id);
  for (const url of ['https://github.com/else/demo/issues/101','https://github.com/acme/reports/issues/101/other',
    'https://evil.test/https://github.com/acme/reports/issues/101','https://github.com.evil.test/acme/reports/issues/101']) {
    assert.equal((await open(url)).status,422,url);
  }
  const blank=await f.request('',{repository:'',text:'https://github.com/ACME/REPORTS/issues/101',operationKey:'infer'});
  assert.equal(blank.body.id,f.id);
  assert.equal((await f.request('',{repository:'',text:'https://github.com/else/demo/issues/101',operationKey:'deny'})).status,403);
  assert.equal(f.calls.length,n);
});

test('父单可以提前找回，子单丢回执时只定位恢复记录，标识不唯一时不认领或重建',async t=>{
  const f=await publicationFixture(t);
  const ask=text=>f.request('',{...create,text,operationKey:randomUUID()});
  const initial=f.calls.slice();
  f.hooks.created=issue=>{if(issue.number===101) throw Error('lost');};
  f.hooks.find=()=>[];
  await f.post(await f.approve());
  await f.wait('waiting');
  const parent=await ask('#100');
  assert.equal(parent.body.id,f.id);
  assert.equal(parent.body.location.status,'done');
  assert.equal((await ask('#101')).status,409);
  delete f.hooks.find;
  f.hooks.repositoryId=777;
  assert.equal((await ask('#101')).status,409);
  delete f.hooks.repositoryId;
  const found=await ask('#101');
  assert.equal(found.body.id,f.id);
  assert.equal(found.body.location.status,'pending');
  assert.equal((await ask('#101 继续？')).status,409);
  const item=f.issues.get(101);
  f.insert(77,item.title,item.body);
  assert.equal((await ask('#101')).status,409);
  assert.deepEqual(f.calls,initial);
  assert.equal(f.posts.length,2);
  assert.equal((await f.request('')).body.tasks.length,1);
});

test('历史线程只定位，带问题保留原文；其他容器和在途 Run 占用时不重复登记',async t=>{
  const f=await fixture(t);
  await f.start();const before=f.calls.slice();
  const open=text=>f.request('',{...create,text,operationKey:randomUUID()});
  const old=f.communication.bind({repository,issue:12,session:randomUUID()});
  assert.equal((await open('#12')).body.threadId,old.threadId);
  const ask=await open('#12 怎么处理？');
  assert.equal(ask.body.choices[0].legacy,true);
  const {projectId}=f.store.projectIdentity(repository);
  f.communication.bind({repository,issue:13,projectId,containerId:'standalone-task',instanceId:'issue:13',session:randomUUID()});
  f.store.orchestrator.createRun({repository,flowType:'single-pr-delivery',status:'running',context:{issue:14}});
  for (const n of [13,14]) assert.equal((await open('#'+n)).status,409);
  assert.equal((await f.request('')).body.tasks.length,1);
  assert.deepEqual(f.calls,before);
});

test('已登记编号但未核实的写入在重启后仍只定位到原记录，不能发问',async t=>{
  const f=await publicationFixture(t,{single:true});
  const initial=[...f.calls];
  const approved=await f.approve();
  f.remote.read=async()=>{throw Error('offline');};
  await f.post(approved);
  const row=await f.wait('waiting');
  assert.equal(row.steps[0].number,100);
  const second=planningService(f.store,f.communication,{native:f.native,publicationRemote:f.remote});
  try {
    const result=await second.create({...create,text:'#100',operationKey:'after-restart'});
    assert.equal(result.id,f.id);
    assert.equal(result.location.status,'pending');
    await assert.rejects(async()=>second.create({...create,text:'#100 继续吗？',operationKey:'no-send'}),/核对/);
    assert.deepEqual(f.calls,initial);
    assert.equal(f.posts.length,1);
  } finally {await second.close();}
  // 已拿到建单编号，但首次回读时正文被修改。必须核对身份，再回原记录处理差异。
  f.remote.read=async(repo,n)=>f.issues.get(n);
  f.issues.get(100).body='改过的正文';
  await f.reconcile();
  const conflict=await f.wait('conflict');
  assert.equal(conflict.steps[0].status,'pending');
  const open=text=>f.request('',{...create,text,operationKey:randomUUID()});
  const known=await open('#100');
  assert.equal(known.body.id,f.id);
  assert.equal(known.body.location.status,'pending');
  assert.equal((await open('#100 能发吗？')).status,409);
  f.issues.get(100).id++;
  assert.equal((await open('#100')).status,409);
  assert.deepEqual(f.calls,initial);
  assert.equal(f.posts.length,1);
});

test('历史清单回读期间撤销仓库权限不返回任务或投递',async t=>{
  const f=await publicationFixture(t,{single:true});
  await f.post(await f.approve());const row=await f.wait('verified');
  delete row.manifest.repositoryId;
  f.store.planning.savePublication(row);
  const calls=f.calls.slice();
  const read=f.remote.read;
  f.remote.read=async(...args)=>{
    f.store.putCommunicationGrant(digest(f.credential('workbench').token),{id:row.principal,role:'workbench',scopes:[]});
    return read(...args);
  };
  const res=await f.request('',{...create,text:'#100 可以了吗？',operationKey:'revoked'});
  assert.equal(res.status,403);
  assert.equal(res.body.id,undefined);
  assert.deepEqual(f.calls,calls);
});

test('预留编号在核实前只可回看，已发布与另一任务直接绑定冲突时拒绝访问',async t=>{
  const f=await publicationFixture(t,{single:true});
  const doc=await f.agent({action:'launch-read',id:'entry'});
  f.insert(12,doc.proposal.title,doc.bodies[0].text);
  const approved=await f.approve([{key:'',number:12}]);
  const read=f.remote.read;
  let seen=false;
  f.remote.read=async(...args)=>{
    if(seen) throw Error('after reserve');
    seen=true;
    return read(...args);
  };
  await f.post(approved);
  const row=await f.wait('waiting');
  const locate=text=>f.request('',{...create,text,operationKey:randomUUID()});
  assert.equal(row.steps[0].status,'planned');
  assert.equal((await locate('#12')).body.location.status,'planned');
  assert.equal((await locate('#12 什么情况？')).status,409);
  f.store.planning.save({id:'another',issue:12,repository,documents:{}});
  assert.equal((await locate('#12')).status,409);
  assert.equal(f.posts.length,0);
});

test('回执丢失且发布标识被删除时，不能按新单登记同一编号',async t=>{
  const f=await publicationFixture(t,{single:true});
  f.hooks.created=issue=>{issue.body='edited';throw Error('lost');};
  await f.post(await f.approve());
  await f.wait('waiting');
  const res=await f.request('',{...create,text:'#100',operationKey:'lost-edited'});
  assert.equal(res.status,409);
  assert.equal((await f.request('')).body.tasks.length,1);
});

test('普通引用新建需求不会绑定参考单，原话只发到新会话',async t=>{
  const f=await publicationFixture(t,{single:true});
  await f.post(await f.approve());await f.wait('verified');
  const ref={...create,text:'参考 #100 做另一项需求',operationKey:'new-ref'};
  assert.equal((await f.request('',ref)).body.allowNew,true);
  f.native.launch=async()=>({session:randomUUID(),worktree:'demo::/new',agent:'codex'});
  const input={...ref,choice:'action:new'};
  const {body}=await f.request('',input);
  assert.notEqual(body.id,f.id);
  await f.planning.start(body.id);
  assert.equal((await f.request('',input)).body.id,body.id);
  assert.equal(f.messages.filter(m=>m.text.endsWith('\n用户需求\n'+ref.text)).length,1);
  assert.equal(f.planning.get(body.id).issue,undefined);
  for(const choice of [f.id,'invalid']) assert.equal((await f.request('',{...input,choice})).status,409);
  assert.equal((await f.request('',{...create,text:'#100',operationKey:'check-ref'})).body.id,f.id);
});

test('完整链接可从问题中识别项目，明确打开和裸编号只定位，引用保留原文',async t=>{
  const f=await publicationFixture(t,{single:true});
  await f.post(await f.approve());await f.wait('verified');
  const before=[...f.calls];
  const open=(text,repo=repository)=>f.request('',{repository:repo,text,operationKey:randomUUID()});
  for (const text of ['打开 #100','GitHub#100',' #100、#100 ','看看 #100，别发消息','看看 #100，不用发消息',
    '帮我看看 #100，不要给主 Agent 发消息','只打开 #100 的发布记录','#100 只打开记录可以吗？',
    'https://github.com/acme/reports/issues/100?plain=1#issuecomment-5']) {
    const res=await open(text);
    assert.equal(res.body.id,f.id);
    assert.deepEqual(f.calls,before);
  }
  const reference=await open('参考 #100，只查看，不发送');
  assert.equal(reference.body.ask,false);
  assert.equal(reference.body.allowNew,false);
  assert.equal((await open('#404 仅查看，不要发送')).status,409);
  assert.equal((await open('#404 只打开记录可以吗？')).status,409);
  assert.deepEqual(f.calls,before);
  const q='看看 https://github.com/acme/reports/issues/100 的进度';
  assert.equal((await open(q,'')).body.asked,true);
  assert.equal(f.messages.at(-1).text,q);
  assert.deepEqual(f.calls,[...before,'send']);
  assert.equal((await open('这个需求可以参考#100')).body.choices[0].id,f.id);
  assert.deepEqual(f.calls,[...before,'send']);
  assert.equal((await open('请问 #100 的进度？')).body.asked,true);
  const reason='请问 #100 为什么不发送通知？';
  assert.equal((await open(reason)).body.asked,true);
  assert.equal(f.messages.at(-1).text,reason);
  assert.equal((await open(reason+' 仅查看，不要发给 Agent。')).body.asked,undefined);
  assert.deepEqual(f.calls,[...before,'send','send','send']);
});

test('问题重试遇到原主 Agent 回执未知，重启后不重发',async t=>{
  const f=await publicationFixture(t,{single:true});
  await f.post(await f.approve());await f.wait('verified');
  const q={...create,text:'#100 进度如何？',operationKey:'lost-reply'};
  const sends=[];
  f.native.send=async(row,text)=>{sends.push([row.session,text]);throw Error('unknown');};
  assert.equal((await f.request('',q)).body.pending,true);
  const again=planningService(f.store,f.communication,{native:f.native,publicationRemote:f.remote});
  try {
    const result=await again.create(q);
    assert.equal(result.id,f.id);
    assert.equal(result.pending,true);
    assert.deepEqual(sends,[[f.session,q.text]]);
    assert.equal(f.store.planning.messages(f.id).filter(m=>m.text===q.text).length,1);
  } finally {await again.close();}
});
