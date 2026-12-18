import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {deliveryPolicy} from '../src/domain/path-policy.mjs';
import {command} from '../src/agents/native-orca.mjs';
import {startWorkspaceWriter,writerWorkspace} from '../src/agents/workspace-writer.mjs';
import {readWorktreeWriter} from '../src/agents/writer-claims.mjs';
import assert from 'node:assert/strict';
import {openProjectStore} from '../src/control/project-store.mjs';
import {issueCard} from '../src/domain/issue-card.mjs';
import {createDefaultOrchestrator,createOrcaSessionAdapter} from '../src/control/orchestrator/index.mjs';
import {codingDecisionView} from '../src/control/orchestrator/flows/coding-decisions.mjs';
import {managedOrca} from '../src/control/orchestrator/adapters/managed-orca.mjs';
import {codingHandoff} from '../src/control/orchestrator/adapters/coding-handoff.mjs';

const repository = 'demo/billing';
const sessionId = '11111111-1111-4111-8111-111111111111';
const nextSession = '22222222-2222-4222-8222-222222222222';
const original = issueCard(repository,17,{title:'导出',body:'## 目标\n导出\n## 范围\n服务端\n## 验收条件\n可重试'});
const revised = issueCard(repository,17,{title:'导出',body:'## 目标\n导出\n## 范围\n客户端和服务端\n## 验收条件\n可重试'});
const operation = {operationId:'initial',repository,workspaceIdentity:'wt2:test',workflowId:'job',
  sliceId:'delivery',sessionId,gitDirKey:'git',launchState:'confirmed'};
const report = {kind:'counterexample',assumption:'服务端可识别重试',evidence:'两次请求内容相同',impact:'AC1',proposal:'客户端加请求标识'};

async function setup(t,{reason=JSON.stringify(report),legacy=false,host,journal,lostSend=false}={}) {
  const registry = openProjectStore(':memory:');
  t.after(()=>registry.close());
  const store = registry.orchestrator;
  const profile = {repository,baseBranch:'main',workflow:'test.yml',job:'verify',allowedPaths:['src/']};
  const managed = {repositoryId:123,workflowBlob:'d'.repeat(40)};
  const pathPolicy = deliveryPolicy(repository,'job');
  registry.put({profile,state:'active',...managed});
  const delivery = {profile,managed,workflowId:'job',reviewCard:original};
  const worktreePath = host?.path ?? '/fixture', workspaceKey = 'wt2:test', branch = 'xieshu/job';
  const lock = 'worktree:' + worktreePath;
  let now=Date.now(), scheduler;
  const events=[], errors=[];
  const f={store,registry,events,errors,lock,updated:revised,operation:{...operation},canRelease:true};
  const workspace={
    async writerWorkspace(){
      return {tree:{path:worktreePath,identity:{key:workspaceKey},branch:'refs/heads/'+branch,linkedIssue:17},resource:{}};
    },
    async readWorktreeWriter(){
      return {resource:{gitDirKey:'git'},operation:f.operation,binding:{role:'delivery',baseSha:'b'.repeat(40),pathPolicy}};
    },
    async releaseWorkspaceWriter(_target,owner){
      events.push(['release',owner.operationId,store.getStep(f.runId,'coding').pendingOpKey]);
      if (!f.canRelease) return {status:'busy'};
      f.operation.launchState='released';
      return {status:'released'};
    },
    async readWorkspaceLaunch(_target,owner,prompt){
      events.push(['read',owner.operationId,prompt]);
      return {status:'confirmed',holder:f.operation};
    },
    async startWorkspaceWriter(_target,owner,prompt,_exec,options){
      events.push(['launch',owner.operationId,options.agent,prompt,store.getStep(f.runId,'coding').pendingOpKey]);
      if (!options.launchReady()) return {status:'busy'};
      f.operation={...f.operation,operationId:owner.operationId,sessionId:nextSession,launchState:'confirmed'};
      if (f.lost) {f.lost=false;throw new Error('private launch details');}
      return {status:'confirmed',holder:f.operation};
    },
  };
  const decisions=codingHandoff(registry,{workspace:host?undefined:workspace,exec:host?.exec,pathPolicy:()=>pathPolicy,readIssue:async()=>({card:f.updated})});
  const orca={...createOrcaSessionAdapter({transport:{
    async spawnSession(){return {sessionId,worktreePath,workspaceKey,branch};},
    async observeSession(){
      if (events.some(e=>e[0]==='message')) return {state:'working'};
      return {state:'stuck',reason};
    },
    async sendMessage(msg){events.push(['message',msg]);},
  }}),...decisions};
  if (journal) {
    const adapter=managedOrca(registry,{async command(_program,args){
      const out=result=>JSON.stringify({ok:true,result});
      if (args[1]==='read') return out({orcaSessionId:sessionId,state:'done',entries:journal});
      if (args[1]==='send') {
        events.push(['message',args[3]]);
        if (lostSend) throw new Error('send response lost');
        return out({accepted:true});
      }
      throw new Error('unexpected test operation');
    }});
    Object.assign(orca,{send:adapter.send,observe:adapter.observe});
  }
  function restart(){scheduler=createDefaultOrchestrator({store,adapters:{orca},now:()=>now,onError:e=>errors.push(e)});scheduler.recoverInterruptedRuns();}
  restart();
  const {runId}=scheduler.startRun({repository,flowType:'single-pr-delivery',externalRef:'issue:17',input:{issue:17}});
  f.runId=runId;
  function wait(){
    const entry=store.listOpenWaits({runId})[0];
    return entry && codingDecisionView(entry,store.getRun(runId));
  }
  function resolve(action,fields={}){
    const w=wait();
    const {runId,sessionId,repository,revision,nextRevision,approvalId}=w.binding;
    return scheduler.resolveWait(w.waitId,{action,runId,sessionId,repository,revision,nextRevision,approvalId,
      decisionId:'dec-'+w.waitId,...fields},'user');
  }
  async function tick(count=1){for(let i=0;i<count;i++){await scheduler.tick();now+=60_000;}assert.deepEqual(errors,[]);}
  await tick();
  const ctx={...store.getRun(runId).context,delivery,pathPolicy,approval:{sha:'a'.repeat(40)},riskAcceptance:{sha:'a'.repeat(40)}};
  store.updateRun(runId,{context:ctx});
  if (legacy) {
    const step=store.getStep(runId,'coding');
    store.upsertStep({...step,status:'waiting'});
    store.openWait({kind:'user_input',stepId:'coding',runId,binding:{sessionId,reason},card:{title:'执行阻塞',summary:reason,actions:[{id:'resume',label:'恢复'}]}});
    store.updateRun(runId,{currentStep:'coding',status:'waiting',nextTickAt:null});
  } else await tick();
  return Object.assign(f,{wait,resolve,tick,restart});
}

test('反例只展示明确提交的字段，补查以原会话、仓库和冻结版本为准，重复裁决不重发',async t=>{
  const f=await setup(t);
  const w=f.wait();
  assert.equal(w.card.blockerType,'counterexample');
  assert.deepEqual(w.card.counterexample,{assumption:report.assumption,evidence:report.evidence,impact:'AC1',proposal:report.proposal});
  for(const wrong of [{runId:'other'},{sessionId:'other'},{revision:revised.revision},{repository:'demo/b'},{decisionId:''},{reason:' '}]) {
    assert.throws(()=>f.resolve('supplement',{reason:'继续核实',...wrong}),{status:409});
  }
  assert.equal(f.wait().waitId,w.waitId);
  assert.throws(()=>f.resolve('approve'),{status:409});
  f.resolve('supplement',{reason:'核对网关的请求标识'});
  assert.throws(()=>f.store.resolveWait(w.waitId,{action:'resume'}),{status:409});
  f.restart();await f.tick(2);
  assert.equal(f.events.length,1);
  assert.equal(f.events[0][1].sessionId,sessionId);
  assert.equal(f.events[0][1].body,'核对网关的请求标识');
  assert.equal(f.store.getRun(f.runId).context.delivery.reviewCard.revision,original.revision);
});

test('旧卡文本不能授权，交接要求显式指定接手方。原会话仍挂载时绝不启新写者', async t=>{
  const f=await setup(t,{legacy:true,reason:'用户要求交给 Codex，已停写'});
  assert.equal(f.wait().card.blockerType,'blocked');
  assert.equal(f.store.getWait(f.wait().waitId).card.blockerType,undefined);
  assert.throws(()=>f.resolve('cancel',{sessionId:nextSession}),{status:409});
  assert.throws(()=>f.resolve('handoff'),{status:409});
  assert.throws(()=>f.resolve('handoff',{targetAgent:'external'}),{status:409});
  f.canRelease=false;
  f.resolve('handoff',{targetAgent:'codex'});
  await f.tick();
  assert.match(f.wait().card.summary,/关闭原会话/);
  assert.equal(f.store.getLock(f.lock).ownerSessionId,sessionId);
  assert.deepEqual(f.events.map(e=>e[0]),['release']);
  f.canRelease=true;
  const counters={reviewRounds:1, reviewProtocolFailures:2, reviewFailureStreak:1, reviewHumanRejections:1};
  f.store.updateRun(f.runId,{context:{...f.store.getRun(f.runId).context,...counters}});
  f.resolve('handoff',{targetAgent:'codex'});
  await f.tick();
  assert.equal(f.store.getLock(f.lock).ownerSessionId,nextSession);
  assert.deepEqual(f.store.liveSessions(f.runId).map(s=>s.sessionId),[nextSession]);
  const next=f.store.getRun(f.runId);
  for (const [field,count] of Object.entries(counters)) assert.equal(next.context[field],count,field);
  assert.equal(next.context.riskAcceptance,null);
  assert.equal(next.context.approval,null);
  assert.equal(next.context.codingDecision,null);
  assert.equal(f.events[2][2],'codex');
  assert.equal(f.events[2][1],f.events[2][4]);
  assert.match(f.events[2][3],new RegExp(original.revision));
  assert.match(f.events[1][2],/^release:handoff:/);
});

test('交接核对失败时保留原任务，未确认启动时重启沿原写入权操作键核对',async t=>{
  const f=await setup(t,{reason:JSON.stringify({kind:'handoff',targetAgent:'codex',reason:'请求交接'})});
  assert.equal(f.wait().card.blockerType,'handoff');
  assert.equal(f.wait().card.suggestedAgent,'codex');
  f.operation.sessionId=nextSession;
  f.resolve('handoff',{targetAgent:'codex'});await f.tick();
  assert.equal(f.events.length,0);
  assert.match(f.wait().card.summary,/未核实/);
  f.operation.sessionId=sessionId;
  f.lost=true;
  f.resolve('handoff',{targetAgent:'codex'});await f.tick();
  assert.equal(f.store.getLock(f.lock).ownerSessionId,sessionId);
  assert.equal(f.store.getRun(f.runId).context.codingDecision.awaitingReceipt,true);
  const key=f.store.getStep(f.runId,'coding').pendingOpKey;
  assert.match(key,/^handoff:/);
  f.restart();await f.tick();
  assert.equal(f.events.filter(e=>e[0]==='release').length,1);
  assert.deepEqual(f.events.filter(e=>e[0]==='launch').map(e=>e[1]),[key]);
  assert.deepEqual(f.events.filter(e=>e[0]==='read').map(e=>e[1]),[key]);
  assert.equal(f.store.getLock(f.lock).ownerSessionId,nextSession);
  assert.equal(f.store.getStep(f.runId,'coding').pendingOpKey,null);
});

test('重审分开核对定稿和授权，版本漂移不接续，旧快照保留，原会话与独占锁原子移交',async t=>{
  const f=await setup(t);
  f.resolve('revise');await f.tick();
  assert.equal(f.wait().card.blockerType,'revision');
  assert.throws(()=>f.resolve('continue_revision'),{status:409});
  f.resolve('verify_revision');await f.tick();
  assert.match(f.wait().card.summary,/未定稿/);
  f.registry.putIssueApprovalDecision({repository,issue:17,card:revised,decisionId:'approved',revision:revised.revision,decidedAt:new Date().toISOString()},null);
  f.resolve('verify_revision');await f.tick();
  assert.equal(f.wait().binding.nextRevision,revised.revision);
  assert.equal(f.wait().binding.approvalId,'approved');
  assert.throws(()=>f.resolve('continue_revision',{approvalId:'forged'}),{status:409});
  f.updated=original;
  f.resolve('continue_revision');await f.tick();
  assert.match(f.wait().card.summary,/原版/);
  assert.equal(f.store.listRuns().length,1);
  f.updated=revised;
  f.resolve('verify_revision');await f.tick();
  f.resolve('continue_revision');f.restart();await f.tick();
  const old=f.store.getRun(f.runId);
  assert.equal(old.status,'cancelled');
  assert.deepEqual(old.context.delivery.reviewCard,original);
  const next=f.store.getRun(old.context.supersededBy);
  assert.equal(next.context.supersedes,f.runId);
  assert.equal(next.context.approval,null);
  assert.equal(next.context.riskAcceptance,null);
  assert.deepEqual(next.context.delivery.reviewCard,revised);
  assert.deepEqual(f.store.listLocks().map(l=>[l.ownerRunId,l.ownerSessionId]),[[next.runId,sessionId]]);
  assert.equal(f.store.liveSessions(f.runId).length,0);
  assert.equal(f.store.liveSessions(next.runId).length,1);
  assert.equal(f.events.length,0);
  f.restart();await f.tick(2);
  assert.equal(f.events.length,1);
  assert.equal(f.events[0][1].opKey,'revision:'+next.runId);
});

test('实际共享 Git 写入权账本只在脱离后换人，丢失启动回执时只回读，不二次启动',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'xieshu-coding-handoff-'));
  const oldState=process.env.XIESHU_PROJECT_STATE;
  process.env.XIESHU_PROJECT_STATE=path.join(root,'state.sqlite');
  t.after(async()=>{
    if(oldState===undefined) delete process.env.XIESHU_PROJECT_STATE;
    else process.env.XIESHU_PROJECT_STATE=oldState;
    await rm(root,{recursive:true,force:true});
  });
  await command('git',['init','--initial-branch=xieshu/job',root],root);
  await command('git',['remote','add','origin','https://github.com/'+repository+'.git'],root);
  const repo={id:'repo',path:root,kind:'git',gitRemoteIdentity:{remoteName:'origin',canonicalKey:'github.com/'+repository}};
  const tree={id:'tree',repoId:repo.id,path:root,projectId:'github:'+repository,identity:{key:'wt2:test'},
    linkedIssue:17,branch:'refs/heads/xieshu/job'};
  let attached=null,attempts=0,prompt;
  const host={path:root,async exec(program,args,cwd){
    if(program==='git') return command(program,args,cwd);
    const out=result=>JSON.stringify({ok:true,result});
    const places=attached?[{worktreeId:tree.id}]:[];
    const agent={kind:'chat',worktreeId:tree.id,orcaSessionId:attached,agent:'codex'};
    switch(args.slice(0,2).join(' ')){
      case 'repo list':return out({repos:[repo]});
      case 'worktree show':return out({worktree:tree});
      case 'agent list':return out({agents:attached?[agent]:[]});
      case 'agent show':return out({orcaSessionId:args[2].split(':')[1],places});
      case 'agent read':return out({...agent,entries:[{role:'user',kind:'message',text:prompt}]});
      case 'agent launch':
        attempts++;
        prompt=args[args.indexOf('--prompt')+1];
        attached=nextSession;
        throw new Error('launch response lost');
      default:throw new Error('unexpected host operation');
    }
  }};
  const target=await writerWorkspace({repository,baseBranch:'main'},'wt2:test',host.exec);
  const owner={operationId:'first',workflowId:'job',sliceId:'delivery',binding:{
    role:'delivery',baseSha:'d'.repeat(40),pathPolicy:deliveryPolicy(repository,'job')}};
  const result=await startWorkspaceWriter(target,owner,'seed',host.exec,{launch:async()=>sessionId});
  assert.equal(result.status,'confirmed');
  const f=await setup(t,{host});
  attached=sessionId;
  f.resolve('handoff',{targetAgent:'codex'});await f.tick();
  assert.equal(attempts,0);
  assert.match(f.wait().card.summary,/关闭原会话/);
  attached=null;
  f.resolve('handoff',{targetAgent:'codex'});await f.tick();
  assert.equal(attempts,1);
  assert.equal(f.store.getLock(f.lock).ownerSessionId,sessionId);
  f.restart();await f.tick(2);
  assert.equal(attempts,1);
  const {operation:op,binding}=await readWorktreeWriter(root,target.resource,{includeBinding:true});
  assert.equal(op.sessionId,nextSession);
  assert.equal(op.launchState,'confirmed');
  assert.deepEqual(binding,owner.binding);
  assert.equal(f.store.getLock(f.lock).ownerSessionId,nextSession);
});

for (const action of ['supplement','continue_revision']) {
  test(action + ' 送达后忽略旧 BLOCKED，重启后仍能接收相同正文的新消息',async t=>{
    const reply={kind:'message',role:'assistant',messageId:'first',text:'XIESHU_BLOCKED job 同一反例'};
    const journal=[reply];
    const f=await setup(t,{journal});
    if (action==='continue_revision'){
      f.resolve('revise');await f.tick();
      f.registry.putIssueApprovalDecision({repository,issue:17,card:revised,decisionId:'new',revision:revised.revision,decidedAt:new Date().toISOString()},null);
      f.resolve('verify_revision');await f.tick();
      f.resolve('continue_revision');await f.tick();
    } else f.resolve('supplement',{reason:'核对旧版反例'});
    const runId=f.store.getRun(f.runId).context.supersededBy ?? f.runId;
    await f.tick();
    assert.equal(f.events.length,1);
    assert.deepEqual(f.store.listOpenWaits({runId}),[]);
    f.restart();await f.tick();
    assert.deepEqual(f.store.listOpenWaits({runId}),[]);
    journal.push({role:'user',kind:'message',text:f.events[0][1]});
    await f.tick();
    assert.deepEqual(f.store.listOpenWaits({runId}),[]);
    journal.push({...reply,messageId:'second'});
    await f.tick();
    assert.equal(f.store.listOpenWaits({runId})[0].card.summary,'同一反例');
    assert.equal(f.events.length,1);
  });
}

test('历史卡无消息 ID 时等待同一操作键的用户留言，之前的相同文本不产生新阻塞',async t=>{
  const reply={kind:'message',role:'assistant',text:'XIESHU_BLOCKED job 同一反例'};
  const journal=[{kind:'message',role:'user',text:'其他补查\n操作键 supplement:another'},reply];
  const f=await setup(t,{journal,legacy:true});
  f.resolve('supplement',{reason:'核对一次'});
  await f.tick();
  assert.equal(f.wait(),undefined);
  journal.push({role:'user',kind:'message',text:f.events[0][1]},reply);
  await f.tick();
  assert.equal(f.wait().card.summary,'同一反例');
});

test('新版开工留言丢回执，重启后只回读同一条指令，迟到的用户消息不算交卷',async t=>{
  const journal=[{kind:'message',role:'assistant',id:'old',text:'XIESHU_BLOCKED job 旧反例'}];
  const f=await setup(t,{journal,lostSend:true});
  f.resolve('revise');await f.tick();
  f.registry.putIssueApprovalDecision({repository,issue:17,card:revised,decisionId:'new',revision:revised.revision,decidedAt:new Date().toISOString()},null);
  f.resolve('verify_revision');await f.tick();
  f.resolve('continue_revision');await f.tick();
  const id=f.store.getRun(f.runId).context.supersededBy;
  await f.tick();
  const opKey='revision:'+id;
  assert.equal(f.events.length,1);
  assert.equal(f.store.getRun(id).status,'waiting');
  assert.equal(f.store.getStep(id,'coding').pendingOpKey,opKey);
  assert.equal(f.store.getRun(id).context.pendingFeedback.opKey,opKey);
  assert.equal(f.store.getLock(f.lock).ownerRunId,id);
  f.restart();
  journal.push({kind:'message',role:'user',text:f.events[0][1]});
  await f.tick();
  assert.equal(f.store.getRun(id).context.pendingFeedback,null);
  assert.deepEqual(f.store.listOpenWaits({runId:id}),[]);
  journal.push({kind:'message',role:'assistant',id:'new',text:'XIESHU_BLOCKED job 新版反例'});
  await f.tick();
  assert.equal(f.store.listOpenWaits({runId:id})[0].card.summary,'新版反例');
  assert.equal(f.events.length,1);
});

test('会话在重审期间退出时提供交接，未授权新版自动开工',async t=>{
  const f=await setup(t);
  f.resolve('revise');await f.tick();
  const [session]=f.store.liveSessions(f.runId);
  f.store.upsertAgentSession({...session,status:'stopped'});
  assert.ok(f.wait().card.actions.some(a=>a.id==='handoff'));
  assert.throws(()=>f.resolve('supplement',{reason:'请补查'}),{status:409});
  f.resolve('verify_revision');await f.tick();
  const card=f.wait().card;
  assert.match(card.summary,/已停止/);
  assert.ok(card.actions.some(a=>a.id==='handoff'));
  assert.ok(card.actions.every(a=>!['revise','supplement','continue_revision'].includes(a.id)));
  f.resolve('handoff',{targetAgent:'codex'});await f.tick();
  assert.equal(f.store.getLock(f.lock).ownerSessionId,nextSession);
  assert.equal(f.store.listRuns().length,1);
  assert.deepEqual(f.store.getRun(f.runId).context.delivery.reviewCard,original);
});
