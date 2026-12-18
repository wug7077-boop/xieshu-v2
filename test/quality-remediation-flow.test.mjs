import { reviewHost } from './fixtures/review-host.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {putSetting} from './fixtures/config-settings.mjs';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fixture,group,repository,candidate,merged} from './fixtures/quality-remediation.mjs';
import {assertQualityRevision} from '../src/control/orchestrator/quality-intake.mjs';
import {grantAccess} from '../src/control/communication-access.mjs';
import {refreshTasks} from '../scripts/quality/task-progress.mjs';
import {issueCard} from '../src/domain/issue-card.mjs';

function decision(f,id,action='approve') {
  const [wait]=f.store.listOpenWaits({runId:id});
  assert.equal(wait.kind,'approval');
  f.orch.resolveWait(wait.waitId,{...wait.binding,action,decisionId:'manual-1'},'operator');
}

test('整改建议经本机确认和调查批准后仅调用只读 Agent，结果按问题回读且不触发实施',async t=>{
  const f=await fixture(t,{useWorker:true});
  const args=['bin/xieshu.mjs','quality','remediate'];
  const cli=async command=>{
    const response=await promisify(execFile)(process.execPath,[...args,...command,'--directory',f.directory],{
      env:{...f.env,PATH:process.env.PATH,HOME:f.dir}});
    return JSON.parse(response.stdout);
  };
  const flags=['--repository',repository,'--group',group,'--action','analyze'];
  const preview=await cli(['preview',...flags]);
  assert.equal(preview.draft.groupId,group);
  assert.equal(f.store.listRuns().length,0);
  const result=await cli(['dispatch',...flags,'--config',f.config,'--registry',f.registry,'--confirm',preview.confirmation]);
  assert.equal(result.state,'submitted',JSON.stringify(result));
  const id=result.taskId;
  assert.equal((await f.advance(id)).status,'waiting');
  assert.equal(f.calls.roles.length,0);
  assert.equal((await f.refresh()).tasks[0].step,'approve_investigation');
  const [approval]=f.store.listOpenWaits({runId:id});
  assert.equal(approval.binding.sha,preview.draft.headSha);
  assert.throws(()=>f.orch.resolveWait(approval.waitId,{...approval.binding,sha:undefined,action:'approve',decisionId:'unbound'},'operator'),/SHA/);
  decision(f,id);
  const run=await f.advance(id);
  assert.equal(run.status,'completed',JSON.stringify(run.error));
  assert.deepEqual(f.calls.roles,['researcher']);
  assert.match(f.calls.prompts[0],/unmapped.alarm_dthreshold/);
  assert.equal(f.store.listLocks().length,0);
  const projection=await cli(['refresh','--registry',f.registry,'--offline']);
  const board=await cli(['list','--repository',repository]);
  assert.equal(projection.tasks[0].taskId,id);
  assert.deepEqual(board.tasks[0].advice,[{id:group,title:'补充测试'}]);
  assert.equal(board.tasks[0].verification.status,'analysis');
  const privateUrl=f.server.url+'/api/runs/'+id;
  assert.match(await (await fetch(privateUrl,{headers:f.header})).text(),/private operator notes/);
  const grant=grantAccess(f.db,{role:'workbench',repository:'global',api:f.server.url,env:f.env});
  const headers={authorization:'Bearer '+JSON.parse(readFileSync(grant.file)).token,'content-type':'application/json'};
  const workbench=await fetch(privateUrl,{headers});
  assert.equal(workbench.status,200);
  assert.doesNotMatch(await workbench.text(),/private operator notes|private-checkout|逐项说明触发原因/);
  const denied=await fetch(f.server.url+'/api/runs',{method:'POST',headers,body:JSON.stringify({
    flowType:'clarification',repository,configSnapshot:{qualityTask:preview.scope}})});
  assert.equal(denied.status,403);
  assert.doesNotMatch(readFileSync(join(f.directory,'index.html'),'utf8'),/private operator notes|private-checkout|Bearer [a-f0-9]{64}/);
  const runs=f.store.listRuns();
  assert.equal(runs.length,2);
  assert.deepEqual(runs.filter(r=>!r.parentRunId).map(r=>r.runId),[id]);
  assert.equal(runs.find(r=>r.parentRunId).parentRunId,id);
});

test('整改委派只使用受版本约束的专用入口，旧服务拒绝时不回退普通开工',async t=>{
  const f=await fixture(t);
  const options=await f.preview('deliver');
  const sent=[];
  let request;
  await assert.rejects(f.execute(options,{fetchImpl:async(url,init)=>{
    request=init;
    const changed=JSON.parse(init.body);
    changed.input.title='changed after confirmation';
    assert.equal((await fetch(url,{...init,body:JSON.stringify(changed)})).status,403);
    sent.push(new URL(url).pathname);
    return new Response(null,{status:404});
  }}),/不支持.*整改/);
  assert.deepEqual(sent,['/api/quality-remediation/v1/runs']);
  assert.equal(f.store.listRuns().length,0);
  const general=await fetch(f.server.url+'/api/runs',request);
  assert.equal(general.status,400);
  const route=f.server.url+sent[0];
  // A valid operator token and a self-consistent body cannot replace the private reservation.
  assert.equal((await fetch(route,request)).status,403);
  for (const [path,method,allow] of [[sent[0],'GET','POST'],['/api/runs','PUT','GET, HEAD, POST'],
    ['/api/locks','POST','GET, HEAD'],['/api/runs/other/cancel','GET','POST']]) {
    const response=await fetch(f.server.url+path,{method,headers:f.header});
    assert.equal(response.status,405);
    assert.equal(response.headers.get('allow'),allow);
  }
  const ordinary=await fetch(route,{...request,body:JSON.stringify({
    flowType:'single-pr-delivery',repository,input:{issue:51}
  })});
  assert.equal(ordinary.status,400);
  const grant=grantAccess(f.db,{role:'workbench',repository,api:f.server.url,env:f.env});
  const headers={...request.headers,authorization:'Bearer '+JSON.parse(readFileSync(grant.file)).token};
  assert.equal((await fetch(route,{...request,headers})).status,403);
  assert.equal(f.store.listRuns().length,0);
  assert.equal((await f.execute(options)).state,'submitted');
  assert.equal(f.store.listRuns().length,1);
});

test('要求工单定稿的项目在受理前核对修订，批准后能使用原确认且只派一次',async t=>{
  const f=await fixture(t);
  f.db.putProjectConfig(f.db.projectIdentity(repository).projectId,
    {schemaVersion:1,admission:{requireApprovedRevision:true}},{expectedRevision:0});
  const options=await f.preview('deliver');
  await assert.rejects(f.execute(options),/批准|定稿/);
  assert.equal(f.calls.posts,0);
  assert.deepEqual(f.store.listRuns(),[]);
  const {card}=await f.readIssue({repository},51);
  f.db.putIssueApprovalDecision({decisionId:'confirmed',repository,issue:51,revision:card.revision,
    card,decidedAt:new Date().toISOString()},null);
  assert.equal((await f.execute(options)).state,'submitted');
  assert.equal((await f.execute(options)).state,'recorded');
  assert.equal(f.calls.posts,1);
  f.edit();
  await assert.rejects(f.execute(await f.preview('deliver')),/批准|定稿/);
  assert.equal(f.calls.posts,1);
});

test('实施通过单 PR 编排派发、独立审查、精确批准并回读合入，主线重验后才通过',async t=>{
  const f=await fixture(t,{ticket:'#51'});
  const options=await f.preview('deliver');
  const {taskId}=await f.execute(options);
  const before=await f.advance(taskId);
  assert.equal(before.status,'waiting',JSON.stringify(before.error));
  assert.deepEqual(f.calls.roles,['coder','reviewer']);
  assert.equal(f.calls.pr,1);
  assert.equal(f.calls.merges,0);
  const [approval]=f.store.listOpenWaits({runId:taskId});
  assert.equal(approval.binding.sha,candidate);
  assert.throws(()=>f.orch.resolveWait(approval.waitId,{...approval.binding,action:'approve',sha:'a'.repeat(40)}));
  decision(f,taskId);
  const end=await f.advance(taskId);
  assert.equal(end.status,'completed',JSON.stringify(end.error));
  assert.equal(f.calls.merges,1);
  const [mergedRow]=(await f.refresh()).tasks;
  assert.equal(mergedRow.mergeSha,merged);
  assert.equal(mergedRow.verification.status,'waiting');
  await f.write('retest',merged,true,60000);
  assert.equal((await f.inspect()).tasks[0].verification.status,'review');
  await f.write('candidate','e'.repeat(40),true,-60000);
  assert.equal((await f.inspect()).tasks[0].verification.status,'verified');
  await f.write('recurrence',merged,false,120000);
  const late=await f.inspect();
  assert.equal(late.tasks[0].verification.status,'reopened');
  assert.ok(late.groups.find(g=>g.id===group).findings[0].recurring);
  assert.equal((await f.execute(options)).state,'recorded');
  assert.equal(f.calls.posts,1);
});

test('确认绑定项目、清单、问题、工单修订与远程提交，漂移、停管或越权都不派工',async t=>{
  const f=await fixture(t,{ticket:'#51'});
  await assert.rejects(f.preview('deliver',{issue:'13'}),/已有工单/);
  await assert.rejects(f.preview('deliver',{group:'setting.baseline'}),/补证/);
  const options=await f.preview('deliver');
  await assert.rejects(f.execute({...options,group:'foreign'}),/待处理/);
  await assert.rejects(f.execute({...options,confirm:'0'.repeat(64)}),/失效/);
  await assert.rejects(f.execute(options,{env:{XIESHU_COMMUNICATION_HOME:f.dir}}),/凭据/);
  f.edit();
  await assert.rejects(f.execute(options),/工单/);
  const next=await f.preview('deliver');
  f.project('paused');
  await assert.rejects(f.execute(next),/停管/);
  f.project('active');
  const path=join(f.dir,'catalog.json'),bytes=readFileSync(path);
  writeFileSync(path,bytes+' ');
  await assert.rejects(f.execute(next),/清单/);
  writeFileSync(path,bytes);
  f.setHead(merged);
  await assert.rejects(f.execute(next),/远程主线/);
  assert.equal(f.calls.posts,0);
  assert.equal((await f.inspect()).status,'missing');
  assert.equal(f.store.listRuns().length,0);
});

test('同组并发和工单冲突仅保留原任务，失去受理回执时只按原键回读',async t=>{
  const f=await fixture(t);
  const options=await f.preview('deliver');
  const unrelated=async({repository},issue)=>{
    const {card}=await f.readIssue({repository},issue);
    return {card:{...card,scope:'another.unrelated.subject'}};
  };
  await assert.rejects(f.execute(options,{readIssue:unrelated}),/逐项列出问题/);
  const wrongRepo=async()=>f.readIssue({repository:'other/sensor'},51);
  await assert.rejects(f.execute(options,{readIssue:wrongRepo}),/目标仓库/);
  const [a,b]=await Promise.all([f.execute(options),f.execute(options)]);
  assert.equal(a.taskId,b.taskId);
  assert.equal(f.calls.posts,1);
  await assert.rejects(f.execute(await f.preview('deliver',{issue:'52'})),/在途/);
  await assert.rejects(f.execute(await f.preview('deliver',{group:'inventory.selectors'})),/在途/);
  assert.equal(f.store.listRuns().length,1);
  const unknown=await f.preview('analyze',{group:'inventory.selectors'});
  let attempts=0;
  const failed={fetchImpl:async()=>{
    attempts++;
    assert.equal(JSON.parse(readFileSync(f.registry+'.quality-dispatch-'+unknown.confirm)).pending_op_key,'qc-'+unknown.confirm);
    throw new Error('simulated lost reply');
  }};
  assert.equal((await f.execute(unknown,failed)).state,'unknown');
  assert.equal((await f.execute(unknown,failed)).state,'unknown');
  const replacement=await f.preview('deliver',{issue:'52',group:'inventory.selectors'});
  await assert.rejects(f.execute(replacement,failed),/回执仍待核对/);
  assert.equal(attempts,1);
  const other=await f.preview('analyze',{group:'setting.baseline'});
  const lost=await f.execute(other,{fetchImpl:async(url,init)=>{
    const result=await fetch(url,init);await result.text();throw new Error('lost after commit');
  }});
  assert.equal(lost.state,'submitted');
  assert.equal((await f.execute(other)).taskId,lost.taskId);
  assert.equal(f.store.listRuns().length,2);
});

test('开工按已确认的工单修订与建树基准核对，调查驳回不创建执行会话',async t=>{
  const f=await fixture(t);
  const options=await f.preview('deliver');
  const submitted=await f.execute(options);
  const run=f.store.getRun(submitted.taskId);
  const {card}=await f.readIssue({repository},51);
  const plan={baseRef:'refs/remotes/origin/main',baseSha:'b'.repeat(40),prompt:'工单原文'};
  assert.throws(()=>assertQualityRevision(run,card,{...plan,baseSha:merged}),/基准/);
  assert.throws(()=>assertQualityRevision(run,{...card,revision:'f'.repeat(64)},plan),/版本/);
  assertQualityRevision(run,card,plan);
  assert.match(plan.prompt,/unmapped.alarm_dthreshold/);
  f.orch.cancelRun(submitted.taskId,{actor:'operator'});
  const id=(await f.execute(await f.preview('analyze',{group:'inventory.selectors'}))).taskId;
  await f.advance(id);
  decision(f,id,'reject');
  assert.equal((await f.advance(id)).status,'failed');
  assert.equal(f.calls.roles.length,0);
  assert.equal((await f.refresh()).tasks.find(t=>t.taskId===id).status,'failed');
});

test('空调查回执标为失败，不能冒充逐项建议或启动实施',async t=>{
  const f=await fixture(t,{malformed:true});
  const {taskId}=await f.execute(await f.preview());
  await f.advance(taskId);
  decision(f,taskId);
  assert.equal((await f.advance(taskId)).status,'failed');
  const [task]=(await f.refresh()).tasks;
  assert.equal(task.status,'failed');
  assert.deepEqual(task.advice,[]);
  assert.deepEqual(f.calls.roles,['researcher']);
  const runs=f.store.listRuns();
  assert.equal(runs.length,2);
  assert.deepEqual(runs.filter(r=>!r.parentRunId).map(r=>r.runId),[taskId]);
  assert.equal(runs.find(r=>r.parentRunId).parentRunId,taskId);
});

test('普通交付与整改双向排重，其他项目同号不受影响，篡改控制参数遭拒',async t=>{
  const f=await fixture(t);
  const start=(repository,issue)=>f.orch.startRun({repository,flowType:'single-pr-delivery',input:{issue}});
  start('other/sensor',51);
  const busy=start(repository,51);
  const o=await f.preview('deliver');
  await assert.rejects(f.execute(o),/在途/);
  f.orch.cancelRun(busy.runId,{actor:'operator'});
  const {taskId}=await f.execute(o);
  assert.ok(taskId);
  assert.throws(()=>start(repository,51),/在途/);
  const body=f.calls.body;
  for (const input of [{...body.input,requireReview:false},{...body.input,cwd:'/tmp/foreign'},{...body.input,issue:50}]) {
    assert.throws(()=>f.orch.startRun({...body,input}),/确认/);
  }
  assert.equal(f.store.listRuns({qualityOnly:true}).length,1);
});

test('公开进度仅覆盖已接入快照的仓库，损坏的进度单独报错且可由内核重建',async t=>{
  const f=await fixture(t);
  const {readQualityRecords}=await import('@xieshu-v2/quality-center/records');
  const {mkdirSync}=await import('node:fs');
  const sibling=join(f.dir,'sibling');
  mkdirSync(sibling);
  const {taskId}=await f.execute(await f.preview());
  await refreshTasks({...f.base,directory:sibling});
  assert.equal((await readQualityRecords(sibling)).remediation,undefined);
  const path=join(f.directory,'.quality-tasks');
  const original=JSON.parse(readFileSync(path));
  original.tasks[0].repository='other/sensor';
  writeFileSync(path,JSON.stringify(original));
  const invalid=await f.inspect();
  assert.equal(invalid.invalid,true);
  assert.equal(invalid.status,'ready');
  assert.equal(invalid.tasks.length,0);
  assert.equal((await f.refresh()).tasks[0].taskId,taskId);
});

test('受管整改审查绑定已定稿的验收项，漏项、重复、隐瞒失败或审查树改动均不能发布',async t=>{
  for (const condition of ['ok','missing','duplicate','failed','changed']) {
    await t.test(condition,async t=>{
      const coder='11111111-1111-4111-8111-111111111111';
      const reviewers=['22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
      const prompts=[];
      const observed={title:'整改',body:'## 目标\n核对行为\n## 范围\n'+group+'\n## 验收条件\n- AC1 - 保留断言\n- AC2 - 私有验收依据'};
      const card=issueCard(repository,51,observed);
      const readIssue=async()=>({observed,card});
      const deliveryHost=({root,source})=>{
        let plan;
        const tree={id:'tree',projectId:'github:'+repository,path:root,identity:{key:'key'},head:candidate};
        const reviewTrees=reviewHost(root,async (plan,binding)=>{
          assert.equal(plan.sha,candidate);
          assert.notEqual(binding.path,root);
          if(condition==='changed' && prompts.length) throw new Error('dirty');
        });
        return {readIssue,reviewTrees,async prepareTree(input,{binding}) {
          plan=input;
          binding(source);
          tree.branch='refs/heads/'+input.branch;
          return {result:{worktree:tree,launch:{outcome:{sessionId:coder}}}};
        },async command(program,args) {
          const ok=result=>JSON.stringify({ok:true,result});
          if(program==='git'){
            if(args[0]==='remote')return 'https://github.com/'+repository+'.git';
            if(args.includes('status'))return condition==='changed' && prompts.length?' M example.py':'';
            return args.includes('HEAD')?candidate:source;
          }
          if(args[0]==='repo')return ok({repos:[{id:'repo',path:root,kind:'git',
            gitRemoteIdentity:{remoteName:'origin',canonicalKey:'github.com/'+repository}}]});
          if(args[0]==='worktree')return ok({worktree:tree});
          if(args[1]==='launch'){
            const id=reviewers[prompts.length];
            prompts.push(args[args.indexOf('--prompt')+1]);
            return ok({worktreeId:args[args.indexOf('--worktree')+1].split(':').at(-1),outcome:{kind:'structured',sessionId:id},prompt:{outcome:'journaled'}});
          }
          const id=args[2].split(':')[1];
          const checks=[{criterion:'AC1',result:'pass',evidence:'first'}];
          if(condition!=='missing') checks.push({criterion:condition==='duplicate'?'AC1':'AC2',
            result:condition==='failed'?'fail':'pass',evidence:'second'});
          const text=id===coder?'XIESHU_CANDIDATE '+plan.workflowId+' '+candidate:
            JSON.stringify({sha:candidate,checks,findings:[]});
          return ok({orcaSessionId:id,state:'done',entries:[{kind:'message',role:'assistant',text}]});
        }};
      };
      const f=await fixture(t,{deliveryHost});
      f.db.put({state:'active',repositoryId:123,workflowBlob:'e'.repeat(40),
        profile:{repository,baseBranch:'main',workflow:'test.yml',job:'test',allowedPaths:['test/']}});
      const options={...f.base,action:'deliver',issue:'51'};
      const {previewTask}=await import('../scripts/quality/remediate.mjs');
      const {confirmation}=await previewTask(options,{readIssue});
      const {taskId}=await f.execute({...options,confirm:confirmation},{readIssue});
      for(let i=0;i<20;i++){
        await f.orch.tick();
        const r=f.store.getRun(taskId);
        if(f.store.listOpenWaits({runId:taskId}).length || r.status==='failed')break;
        f.store.updateRun(taskId,{nextTickAt:0});
      }
      assert.ok(prompts.length,JSON.stringify(f.store.getRun(taskId).error));
      assert.match(prompts[0],/AC2 - 私有验收依据/);
      assert.ok(prompts[0].includes(card.revision) && prompts[0].includes(group));
      assert.equal(f.calls.pr,condition==='ok'?1:0);
      const grant=grantAccess(f.db,{role:'workbench',repository,api:f.server.url,env:f.env});
      const headers={authorization:'Bearer '+JSON.parse(readFileSync(grant.file)).token};
      const response=await fetch(f.server.url+'/api/runs/'+taskId,{headers});
      assert.equal(response.status,200);
      assert.doesNotMatch(await response.text(),/私有验收依据/);
    });
  }
});

test('受管调查只在干净的已确认提交启动，收卷时工作树改动或切换版本均拒收',async t=>{
  for (const condition of ['clean','dirty','changed','moved','unconfirmed']) {
    await t.test(condition,async t=>{
      const sessionId='01234567-1234-5678-abcd-000000000000';
      const investigation=({root,calls,store,source})=>async(program,args,cwd)=>{
        const opened=calls.roles.length===1;
        const head=condition==='unconfirmed' || (condition==='moved' && opened)?candidate:source;
        const ok=result=>JSON.stringify({ok:true,result});
        if (program==='git') {
          assert.equal(cwd,root);
          if (args[0]==='remote') return 'https://github.com/'+repository+'.git';
          if (args[0]==='rev-parse') return head;
          assert.ok(args.includes('status'));
          return condition==='dirty' || (condition==='changed' && opened)?' M alarm.py':'';
        }
        assert.deepEqual(args.slice(-3),['--json','--environment','local']);
        if (args[0]==='repo') return ok({repos:[{id:'source',path:root,kind:'git',
          gitRemoteIdentity:{remoteName:'origin',canonicalKey:'github.com/'+repository}}]});
        if (args[0]==='worktree') return ok({worktree:{id:'tree',projectId:'github:'+repository.toUpperCase(),
          path:root,identity:{key:'sensor-workspace'},head}});
        if (args[1]==='launch') {
          const run=store.listRuns().find(r=>r.parentRunId);
          const op=store.getStep(run.runId,'run_investigation').pendingOpKey;
          assert.equal(op,'investigate:'+run.runId);
          const prompt=args[args.indexOf('--prompt')+1];
          assert.ok(prompt.includes(op) && prompt.includes('只读任务') && prompt.includes(group));
          calls.roles.push('researcher');
          return ok({worktreeId:'tree',outcome:{kind:'structured',sessionId},prompt:{outcome:'journaled'}});
        }
        assert.equal(args[1],'read');
        return ok({orcaSessionId:sessionId,state:'done',entries:[{role:'assistant',kind:'message',
          text:JSON.stringify({summary:'证据已核对',findings:[{id:group,title:'补充测试',status:'pending'}]})}]});
      };
      const f=await fixture(t,{investigation});
      putSetting(f.db,'clarification.enabled',true,{repository});
      const {taskId}=await f.execute(await f.preview());
      await f.advance(taskId);
      decision(f,taskId);
      const run=await f.advance(taskId);
      assert.equal(run.status,condition==='clean'?'completed':'failed',JSON.stringify(run.error));
      assert.equal(f.calls.roles.length,['dirty','unconfirmed'].includes(condition)?0:1);
      assert.equal((await f.refresh()).tasks[0].advice.length,condition==='clean'?1:0);
    });
  }
});

test('主线推进后按本地 Git 祖先关系复核，分叉、替换引用或错误检出均不通过',async t=>{
  let mergeSha;
  const f=await fixture(t,{mergeResult:()=>mergeSha});
  const git=(...args)=>execFileSync('git',['-c','user.name=Local test','-c','user.email=fixture@example.invalid',...args],
    {cwd:f.root,input:'',encoding:'utf8'}).trim();
  const tree=git('mktree');
  mergeSha=git('commit-tree',tree,'-m','merged');
  const next=git('commit-tree',tree,'-p',mergeSha,'-m','later');
  const fork=git('commit-tree',tree,'-m','fork');
  const {taskId}=await f.execute(await f.preview('deliver'));
  await f.advance(taskId);
  decision(f,taskId);
  assert.equal((await f.advance(taskId)).status,'completed');
  async function verify(headSha,root=f.root){
    await refreshTasks(f.base,[{repository,root,headSha}]);
    return (await f.inspect()).tasks[0].verification.status;
  }
  await f.write('candidate','e'.repeat(40),true,-60000);
  await f.write('advanced',next,true,60000);
  assert.equal(await verify(next,f.dir),'waiting');
  assert.equal(await verify(next),'verified');
  await f.write('diverged',fork,true,120000);
  assert.equal(await verify(fork),'waiting');
  git('replace',fork,next);
  assert.equal(await verify(fork),'waiting');
});

test('从整改任务定位编排看板只读取原运行，缺失、重复或越界标识不能触发操作',async t=>{
  const {runInNewContext}=await import('node:vm');
  const {setImmediate}=await import('node:timers/promises');
  const f=await fixture(t);
  const {taskId}=await f.execute(await f.preview());
  await f.advance(taskId);
  const response=await fetch(f.server.url+'/api/runs/'+taskId,{headers:f.header});
  const view=await response.json();
  const script=readFileSync(new URL('../packages/orchestration-board/client/board.js',import.meta.url),'utf8');
  async function open(hash) {
    const entries=new Map(),calls=[];
    const element=()=>({children:[],append(child){this.children.push(child);},replaceChildren(...items){this.children=items;},
      addEventListener(key,fn){this[key]=fn;},setAttribute(){}});
    const querySelector=id=>{
      if (!entries.has(id)) entries.set(id,element());
      return entries.get(id);
    };
    runInNewContext(script,{location:{hash},document:{querySelector,createElement:element},setInterval(){},
      async fetch(route,options) {
        calls.push([route,options.method??'GET']);
        if (route==='api/orchestrator/runs?rootOnly=1') return {ok:true,json:async()=>({runs:[]})};
        if (route==='api/orchestrator/runs/'+taskId) return {ok:true,json:async()=>view};
        return {ok:false,json:async()=>({error:'not found'})};
      }});
    await setImmediate();
    assert.ok(calls.every(([,method])=>method==='GET'));
    return {calls,querySelector};
  }
  const match=await open('#run='+taskId);
  assert.equal(match.calls.length,2);
  assert.ok(match.querySelector('#detail-meta').textContent.includes(taskId));
  assert.match(match.querySelector('#detail-title').textContent,/只读调查/);
  assert.equal(match.querySelector('#detail-waits').children.length,1);
  assert.match((await open('#run=missing')).querySelector('#detail-empty').textContent,/无法读取指定任务/);
  for (const hash of ['','#run=..%2Fother','#run='+taskId+'&run=foreign','#run=run/cancel']) {
    assert.equal((await open(hash)).calls.length,1);
  }
  assert.equal(f.calls.roles.length,0);
  assert.equal(f.store.listOpenWaits({runId:taskId})[0].status,'open');
});
