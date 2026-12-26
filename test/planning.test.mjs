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
import {machineCredential,grantAccess} from '../src/control/communication-access.mjs';
import {runCommunicationHook} from '../src/control/communication-hook.mjs';
import {sections} from '../src/domain/planning.mjs';

const repository='acme/reports';
const create={repository,text:'想让导出保留筛选条件',operationKey:'new-1'};

async function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'planning-'));
  const session=randomUUID();
  const env={ORCA_AGENT_SESSION_ID:session,XIESHU_COMMUNICATION_HOME:home};
  const store=openProjectStore(join(home,'registry.sqlite'));
  store.put({state:'active',profile:{repository}});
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
  const planning=planningService(store,communication,{native,env,api:()=>server.url});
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
  return {planning,request,agent,start,store,session,calls,messages,native,env};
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
