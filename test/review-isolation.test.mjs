import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProjectStore } from '../src/control/project-store.mjs';
import { runStopGuardHook } from '../src/control/stop-guard-runtime.mjs';
import { runPreToolGuardHook } from '../src/control/pretool-guard-runtime.mjs';
import { managedOrca } from '../src/control/orchestrator/adapters/managed-orca.mjs';
import { createDefaultOrchestrator, singlePrDeliveryFlow } from '../src/control/orchestrator/index.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { reviewHost } from './fixtures/review-host.mjs';

const repository = 'demo/review';
const sessionId = '22222222-2222-4222-8222-222222222222';
const author = '11111111-1111-4111-8111-111111111111';
const workflowId = 'task-518';
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const acceptanceItems = Object.fromEntries(Array.from({length:8},(_,i)=>['AC'+(i+1),'核对']));
const checks = Object.keys(acceptanceItems).map(criterion=>({criterion,result:'pass',evidence:'verified'}));

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'review-isolation-'));
  const filename = join(root,'registry.sqlite');
  const source = join(root,'repo'), parent = join(root,'coder'), review = join(root,'review');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  git(root,'init','-q','-b','main',source);
  git(source,'config','user.name','fixture');
  git(source,'config','user.email','test@example.invalid');
  git(source,'remote','add','origin','https://github.com/'+repository+'.git');
  git(source,'commit','--allow-empty','-qm','base');
  git(source,'worktree','add','-qb','feature',parent);
  const baseSha=git(parent,'rev-parse','HEAD');
  writeFileSync(join(parent,'file'),'candidate');
  git(parent,'add','file');
  git(parent,'commit','-qm','candidate');
  const sha=git(parent,'rev-parse','HEAD');
  const claims=await openWriterClaims(source);
  try {
    const value={repository,gitDir:git(parent,'rev-parse','--absolute-git-dir'),workspaceIdentity:'wt2:author',
      workflowId,sliceId:'delivery',operationId:'write',scopeDigest:'a'.repeat(64),
      binding:{role:'delivery',baseSha,pathPolicy:bindWorktreeScope(repository,workflowId,['file'])}};
    claims.acquire(value); claims.beginLaunch(value); claims.confirmLaunch(value,author);
  } finally {claims.close();}
  let registry=openProjectStore(filename);
  t.after(()=>registry.close());
  registry.put({profile:{repository,baseBranch:'main',workflow:'check.yml',job:'test',allowedPaths:['file']},state:'active'});
  const scheduler=createDefaultOrchestrator({store:registry.orchestrator});
  const {runId}=scheduler.startRun({repository,flowType:singlePrDeliveryFlow.type,input:{issue:518}});
  const store=registry.orchestrator;
  const coder=store.upsertAgentSession({role:'coder',sessionId:author,workspaceKey:'wt2:author',worktreePath:parent,runId,status:'idle'});
  store.updateRun(runId,{status:'running',currentStep:'reviewing',context:{
    ...store.getRun(runId).context,sha,baseSha,worktreePath:parent,coderHandleId:coder.handleId,delivery:{workflowId,
      reviewCard:{acceptanceItems,acceptance:'check'}}}});
  const f={runId,sha,parent,review,filename,launches:0,creates:0,removes:0,entries:[],attached:false,
    get store(){return registry.orchestrator;},
    restart(){registry.close();registry=openProjectStore(filename);},
    report:JSON.stringify({sha,checks,findings:[]}),
    stop(cwd,text){return runStopGuardHook({filename,agent:'codex',stdinText:JSON.stringify({
      cwd,session_id:'native-id',last_assistant_message:text})});},
    host:{
      ...reviewHost(root),
      async prepareReviewTree(plan,{recover}){
        if(!recover){
          assert.ok(f.store.pendingSessionLaunch(f.store.getRun(runId)));
          f.creates++;
          git(source,'worktree','add','-qb','review-test',review,plan.sha);
          if(f.loseTree)throw new Error('lost create');
        }
        return {id:'review',identity:'wt2:review',path:review,gitDir:git(review,'rev-parse','--absolute-git-dir'),branch:'refs/heads/review-test'};
      },
      async verifyReviewTree(plan,binding){
        assert.equal(git(binding.path,'rev-parse','HEAD'),plan.sha);
        assert.equal(git(binding.path,'status','--porcelain'),'');
        return binding;
      },
      async inspectReviewDetach(){return !f.attached;},
      async removeReviewTree(plan,binding,{recover}){
        assert.equal(binding.path,review);
        if(!recover){
          f.removes++;
          git(source,'worktree','remove',review);
          if(f.loseRemoval)throw new Error('lost removal');
        }
        return true;
      },
    },
    async command(program,args,cwd){
      const ok=result=>JSON.stringify({ok:true,result});
      if(args[0]==='worktree')return ok({worktree:{id:'coder',identity:{key:'wt2:author'},path:parent,head:sha,projectId:'github:'+repository}});
      if(args[1]==='launch'){
        f.launches++;
        assert.equal(cwd,review);
        assert.equal(args[args.indexOf('--worktree')+1],'identity:wt2:review');
        f.prompt=args[args.indexOf('--prompt')+1];
        f.agent=args[args.indexOf('--agent')+1];
        if(f.loseLaunch)throw new Error('lost launch');
        return ok({worktreeId:'review',outcome:{sessionId,kind:'structured'},prompt:{outcome:'journaled'}});
      }
      if(args[1]==='list')return ok({agents:[{kind:'chat',agent:f.agent,worktreeId:'review',orcaSessionId:sessionId}]});
      if(args[1]==='show')return ok({orcaSessionId:sessionId,places:[{worktreeId:'review'}]});
      assert.equal(args[1],'read');
      return ok({orcaSessionId:sessionId,state:'done',kind:'chat',agent:f.agent,
        entries:[{kind:'message',role:'user',text:f.prompt},...f.entries.map((text,i)=>({kind:'message',role:'assistant',messageId:'m'+i,text}))]});
    },
    get adapter(){return managedOrca(registry,{command:f.command,reviewTrees:f.host});},
    spawn(){return f.adapter.spawn({store:f.store,run:f.store.getRun(runId),role:'reviewer',writable:false,worktreePath:parent,
      brief:'independent',pendingOpKey:'review:'+runId+':'+sha+':0:0'});},
  };
  return f;
}

test('review launch binds a different read-only checkout at the candidate without weakening writer Stop',async t=>{
  const f=await fixture(t);
  const {session}=await f.spawn();
  assert.equal(session.worktreePath,f.review);
  assert.equal((await f.stop(f.parent,f.report)).action,'block');
  assert.equal((await f.stop(f.review,f.report)).action,'allow');
  assert.equal((await f.stop(f.parent,'XIESHU_CANDIDATE '+workflowId+' '+f.sha)).action,'allow');
  const guard=runPreToolGuardHook({agent:'claude',filename:f.filename,stdinText:JSON.stringify({
    cwd:f.review,hook_event_name:'PreToolUse',tool_name:'Write',tool_input:{file_path:join(f.review,'file'),content:'changed'}})});
  assert.equal(guard.action,'deny');
  const observe=(...entries)=>{f.entries=entries;return f.adapter.observe({store:f.store,session});};
  assert.equal((await observe(f.report)).state,'review-done');
  const blocked=await observe(f.report,'XIESHU_BLOCKED '+workflowId+' Stop conflict');
  assert.equal(blocked.state,'malformed-report');
  assert.equal(blocked.details.code,'review-protocol-conflict');
  assert.equal(blocked.details.reportId,'m1');
  assert.equal((await observe(f.report,'撤回')).state,'malformed-report');
  for(const wrong of [{sessionId:author},{delegationId:'other'},{sha:'b'.repeat(40)},{checks:checks.slice(1)}]){
    assert.equal((await observe(JSON.stringify({...JSON.parse(f.report),...wrong}))).state,'malformed-report');
  }
  writeFileSync(join(f.review,'file'),'dirty');
  assert.equal((await observe(f.report)).state,'malformed-report');
});

test('lost create, launch and removal receipts only reconcile the original operation after restart',async t=>{
  const f=await fixture(t);
  f.loseTree=true;
  await assert.rejects(f.spawn(),/lost create/);
  f.restart();
  f.loseLaunch=true;
  await assert.rejects(f.spawn(),/Orca/);
  f.restart();
  const {session}=await f.spawn();
  assert.deepEqual([f.creates,f.launches],[1,1]);
  f.entries=[f.report];
  assert.equal((await f.adapter.observe({store:f.store,session})).state,'review-done');
  f.attached=true;
  await f.adapter.release({store:f.store,session});
  await f.adapter.collectReviewTrees();
  assert.equal(f.removes,0);
  f.restart();
  f.attached=false;
  f.loseRemoval=true;
  await f.adapter.collectReviewTrees();
  f.restart();
  await f.adapter.collectReviewTrees();
  assert.equal(f.removes,1);
  assert.equal((await f.stop(f.parent,f.report)).action,'block');
});

for (const stage of ['create','launch','prepared','lost-create','lost-launch','observe','release']) {
  test('cancellation preserves the writer and recovers only the owned tree during '+stage,async t=>{
    const f=await fixture(t);
    const {store,runId}=f;
    const original=f.command;
    let scheduler, reads=0;
    f.entries=[f.report];
    f.command=async (program,args,cwd)=>{
      if(args[1]==='read' && args[2].endsWith(author))return JSON.stringify({ok:true,
        result:{state:'done',orcaSessionId:author,entries:[]}});
      if(args[1]==='read' && ++reads===({observe:1,release:2})[stage]) scheduler.cancelRun(runId);
      if(args[1]==='launch' && stage==='launch'){
        scheduler.cancelRun(runId);
        throw Object.assign(new Error('not sent'),{requestSent:false});
      }
      return original(program,args,cwd);
    };
    const prepare=f.host.prepareReviewTree;
    f.host.prepareReviewTree=async (plan,options)=>{
      if(!options.recover && stage==='create'){
        scheduler.cancelRun(runId);
        throw Object.assign(new Error('not sent'),{createUnsent:true});
      }
      const tree=await prepare(plan,options);
      if(!options.recover && stage==='prepared')scheduler.cancelRun(runId);
      return tree;
    };
    f.loseTree=stage==='lost-create';
    f.loseLaunch=stage==='lost-launch';
    for(const stepId of ['opening','coding'])store.upsertStep({...store.getStep(runId,stepId),status:'completed'});
    scheduler=createDefaultOrchestrator({store,adapters:{orca:f.adapter},onError:()=>{}});
    await scheduler.tick();
    if(stage.startsWith('lost-')){
      scheduler.cancelRun(runId);
      await scheduler.tick();
    }
    assert.equal(store.getRun(runId).status,'cancelled');
    assert.equal(store.pendingSessionLaunch(store.getRun(runId)),null);
    assert.equal(store.liveSessions(runId).length,0);
    assert.equal(store.getStep(runId,'reviewing').status,'skipped');
    assert.equal(store.getStep(runId,'reviewing').pendingOpKey,null);
    assert.equal(f.launches,['lost-launch','observe','release'].includes(stage)?1:0);
    assert.equal(f.creates,stage==='create'?0:1);
    await f.adapter.collectReviewTrees();
    assert.equal(f.removes,f.creates);
    assert.equal((await f.stop(f.parent,f.report)).action,'block');
  });
}

test('a review tree awaiting detach survives cancellation of a later step', async t=>{
  const f=await fixture(t);
  const {session}=await f.spawn();
  await f.adapter.release({store:f.store,session});
  f.store.cancelRunTree(f.runId);
  f.restart();
  await f.adapter.collectReviewTrees();
  assert.equal(f.removes,1);
});

for (const condition of ['valid','conflict','retracted']) {
  test('8 criteria and 5 blocking findings, final response '+condition,async t=>{
    const f=await fixture(t);
    const finding={path:'file',line:1,severity:'blocking',trigger:'x',impact:'y',evidence:'a',counterevidence:'b'};
    f.entries=[JSON.stringify({sha:f.sha,checks:checks.map(c=>({...c,result:'fail'})),
      findings:Array.from({length:5},(_,i)=>({...finding,line:i+1}))})];
    if(condition==='conflict')f.entries.push('XIESHU_BLOCKED '+workflowId+' 开发者 Stop 与审查冲突');
    let reads=0;
    const original=f.command;
    f.command=(program,args,cwd)=>{
      if(condition==='retracted' && args[1]==='read' && ++reads===2)f.entries.push('撤回');
      return original(program,args,cwd);
    };
    const {store,runId}=f;
    const result=await singlePrDeliveryFlow.executeStep(store.getStep(runId,'reviewing'),store.getRun(runId),
      {store,orca:f.adapter,withPool:(_,fn)=>fn()});
    assert.equal(f.launches,1);
    if(condition==='valid'){
      assert.equal(result.output?.verdict,'reject-to-author');
      assert.equal(result.output.reviewArtifact.payload.checks.length,8);
      assert.equal(result.output.reviewArtifact.payload.blocking.length,5);
    } else {
      assert.equal(result.wait?.kind,'review_protocol_error');
      assert.equal(result.wait.binding.reportId,'m1');
      assert.equal(store.getStep(runId,'reviewing').pendingOpMeta.reviewReceipt.observation.state,'malformed-report');
    }
  });
}

test('a previous dispatch on the same SHA cannot satisfy the next review', async t=>{
  const f=await fixture(t);
  const {session}=await f.spawn();
  f.entries=[f.report];
  const {store,runId}=f;
  const {context}=store.getRun(runId);
  store.updateRun(runId,{context:{...context,reviewProtocolFailures:1}});
  const result=await f.adapter.observe({store,session});
  assert.equal(result.details?.code,'review-protocol-conflict');
});
