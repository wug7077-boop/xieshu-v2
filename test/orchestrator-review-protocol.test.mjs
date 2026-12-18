import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { singlePrDeliveryFlow as flow } from '../src/control/orchestrator/flows/single-pr-delivery.mjs';
import { createDefaultOrchestrator, createOrcaSessionAdapter } from '../src/control/orchestrator/index.mjs';
import { openOrchestratorStore, ORCHESTRATOR_SCHEMA_DDL } from '../src/control/store/orchestrator-store.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { validateWaitResolution } from '../src/platform/contracts/orchestration.mjs';

const repository = 'org/repo';
const sha = 'a'.repeat(40);
const next = 'b'.repeat(40);
const conflict = { state: 'malformed-report', reason: '写者和审查回执协议冲突',
  details: { code: 'review-protocol-conflict', reportId: 'm42' } };
const retry = { action: 'retry', repository, sha };
const acceptance = { action: 'accept', repository, sha, decisionId: 'decision-1', reason: 'test' };

test('明确协议冲突直接停派，错误裁决不消费等待，按原 SHA 人工重派后才能继续', async t => {
  const store = openOrchestratorStore(':memory:');
  t.after(() => store.close());
  const keys = [];
  const orca = createOrcaSessionAdapter({ transport: {
    async spawnSession({ role, opKey }) {
      if (role === 'reviewer') keys.push(opKey);
      return { sessionId: role + keys.length, worktreePath: '/tmp/' + role };
    },
    async observeSession({ role }) {
      if (role === 'coder') return { state: 'candidate', sha, baseSha: next };
      return keys.length < 3 ? conflict : { state: 'review-done', sha, findings: [] };
    },
    async confirmSessionStopped() { return { state: 'done' }; },
  } });
  const scheduler = () => createDefaultOrchestrator({ store, adapters: { orca } });
  let orch = scheduler();
  const { runId } = orch.startRun({ flowType: flow.type, repository });
  for (let i = 0; i < 5 && !store.listOpenWaits({runId}).length; i++) await orch.tick();
  for (let count = 1; count <= 2; count++) {
    const [wait] = store.listOpenWaits({ runId });
    assert.equal(wait?.kind, 'review_protocol_error');
    assert.deepEqual(wait.card.actions.map(a => a.id), ['retry', 'cancel']);
    assert.equal(wait.binding.reportId, 'm42');
    assert.equal(wait.binding.reviewerSessionId, 'reviewer' + count);
    assert.equal(wait.binding.code, 'review-protocol-conflict');
    assert.equal(store.getRun(runId).context.reviewRounds, 0);
    assert.equal(store.getRun(runId).context.reviewProtocolFailures, count);
    assert.equal(store.getRun(runId).context.reviewHumanRejections, 0);
    assert.equal(store.getStep(runId, 'publishing').status, 'pending');
    assert.equal(keys.length, count);
    for (const invalid of [acceptance, { action: 'reject' }, { action: 'retry' },
      { ...retry, repository: 'other/repo' }, { ...retry, sha: next }]) {
      assert.throws(() => orch.resolveWait(wait.waitId, invalid), { code: 'invalid-wait-resolution' });
    }
    const original = store.getRun(runId).context;
    store.updateRun(runId, {context:{...original,sha:next}});
    assert.throws(() => orch.resolveWait(wait.waitId, retry), {code:'invalid-wait-resolution'});
    store.updateRun(runId, { context: original });
    orch.resolveWait(wait.waitId, retry);
    assert.throws(() => orch.resolveWait(wait.waitId, retry), { code: 'invalid-wait-resolution' });
    orch = scheduler();
    await orch.tick();
  }
  assert.equal(new Set(keys).size, 3);
  assert.equal(store.getRun(runId).context.reviewRounds, 1);
  assert.equal(store.getRun(runId).context.reviewProtocolFailures, 2);
  assert.deepEqual(store.listArtifacts(runId, {kind:'review'}).map(a => a.payload.status), ['pending','pending','pass']);
});

test('跨候选异常至多自动补派一次，真实阻塞仍进入审查轮次并重置连续故障', async () => {
  const run = {runId:'r', repository, context:{...flow.initialPlan({maxReviewRounds:1}).context,sha}};
  const review = async obs => {
    const result = await flow.executeStep({stepId:'reviewing'},run,{
      store:{listAgentSessions:()=>[{role:'reviewer',sessionId:'reader'}]}, withPool:(_,fn)=>fn(),
      orca:{observe:async()=>obs,release:async()=>{}},
    });
    Object.assign(run.context,result.setContext);
    return result;
  };
  const fail = await review({state:'stopped'});
  assert.equal(fail.setContext.reviewFailureStreak, 1);
  assert.equal(fail.recordArtifacts[0].payload.code, 'stopped');
  assert.equal(fail.recordArtifacts[0].payload.round, undefined);
  Object.assign(run.context, flow.onTransition(run,[],[],{type:'step.completed',stepId:'coding',output:{sha:next}}).setContext);
  const second = await review({state:'malformed-report'});
  assert.equal(second.wait.kind,'review_protocol_error');
  assert.equal(second.wait.binding.failureCount,2);
  assert.equal(run.context.reviewRounds,0);
  const real = await review({state:'review-done',sha:next,findings:[{severity:'blocking'}]});
  assert.equal(real.wait.kind,'review_risk');
  assert.equal(run.context.reviewRounds,1);
  assert.equal(run.context.reviewFailureStreak,0);
  const back = flow.onTransition(run,[],[],{type:'wait.resolved',stepId:'reviewing',
    wait:{...real.wait,resolution:{action:'reject'}}});
  assert.equal(back.setContext.reviewHumanRejections,1);
  assert.equal(back.addSteps[0].stepId,'coding');
});

test('已确认没有启动的工作树隔离冲突也直接停派，不读取会话、不发布', async t => {
  const run = {runId:'r',repository,context:{...flow.initialPlan({}).context,sha}};
  const result = await flow.executeStep({stepId:'reviewing'},run,{
    store:{listAgentSessions:()=>[]},withPool:(_,fn)=>fn(),
    orca:{spawn:async()=>({status:'review-blocked',reason:'隔离工作树不符',details:conflict.details})},
  });
  assert.equal(result.wait.kind,'review_protocol_error');
  assert.equal(result.wait.binding.reason,'隔离工作树不符');
  assert.equal(result.wait.binding.reviewerSessionId,undefined);
  assert.equal(result.pendingOpKey,null);
  assert.equal(result.pendingOpMeta,null);
  const cancel = flow.onTransition(run,[],[],{type:'wait.resolved',stepId:'reviewing',
    wait:{...result.wait,resolution:{action:'cancel'}}});
  assert.equal(cancel.cancelRun?.reason,'review-protocol-cancelled');
  const store=openOrchestratorStore(':memory:');
  t.after(()=>store.close());
  const orca=createOrcaSessionAdapter({transport:{
    spawnSession:async({role})=>role==='reviewer' ? {blocked:'隔离工作树不符'} : {sessionId:'author',worktreePath:'/writer'},
    observeSession:async()=>({state:'candidate',sha,baseSha:next}),
    confirmSessionStopped:async()=>({state:'done'}),
  }});
  const orch=createDefaultOrchestrator({store,adapters:{orca}});
  const {runId}=orch.startRun({flowType:flow.type,repository});
  for(let i=0;i<3;i++) await orch.tick();
  const [wait]=store.listOpenWaits({runId});
  assert.equal(wait.kind,'review_protocol_error');
  orch.resolveWait(wait.waitId,{action:'cancel'});
  await orch.tick();
  assert.equal(store.getRun(runId).status,'cancelled');
  assert.equal(store.liveSessions(runId).length,0);
  assert.equal(store.listLocks().length,0);
  assert.equal(store.getStep(runId,'publishing').status,'skipped');
});

test('历史异常不能被旧客户端豁免，正常风险接受不受影响', () => {
  const legacy = {kind:'review_risk',stepId:'reviewing',status:'open',binding:{repository,sha,reason:'bad'}};
  assert.equal(validateWaitResolution(legacy,acceptance).valid,false);
  assert.equal(validateWaitResolution(legacy,{action:'reject'}).valid,false);
  assert.equal(validateWaitResolution(legacy,retry).valid,true);
  assert.equal(validateWaitResolution({...legacy,binding:{repository,sha,round:3}},acceptance).valid,true);
  const run = {runId:'r',repository,context:{sha,reviewRounds:0}};
  const result = flow.onTransition(run,[],[],{type:'wait.resolved',stepId:'reviewing',
    wait:{...legacy,status:'resolved',resolution:acceptance}});
  assert.ok(result.failRun || result.openWait);
  assert.equal(result.setContext?.riskAcceptance,undefined);
});

for (const type of ['project','orchestrator']) {
  test(type+' 旧等待表升级保留历史和真实停损，重开不重复迁移', async t => {
    const dir = await mkdtemp(path.join(tmpdir(),'xs-review-migration-'));
    const filename = path.join(dir,'state.sqlite');
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const db = new DatabaseSync(filename);
    db.exec(ORCHESTRATOR_SCHEMA_DDL.replace(/'review_protocol_error',\s*/g,''));
    db.close();
    const old = openOrchestratorStore(filename, {initialize:false});
    const {runId} = old.createRun({repository,flowType:flow.type,context:{sha}});
    const wait = (waitId,binding) => old.openWait({runId,waitId,stepId:'reviewing',kind:'review_risk',
      binding:{repository,sha,...binding},card:{title:'旧动作',actions:[{id:'accept',label:'旧放行'}]}});
    wait('history',{round:2});
    old.resolveWait('history',acceptance);
    wait('risk',{round:3});
    wait('fault',{reason:'旧坏包'});
    old.close();
    const view = openOrchestratorStore(filename, {readOnly:true});
    assert.equal(view.getWait('fault').kind,'review_protocol_error');
    assert.deepEqual(view.listOpenWaits({kind:'review_risk'}).map(w=>w.waitId),['risk']);
    view.close();
    function storedKind() {
      const check = new DatabaseSync(filename,{readOnly:true});
      try { return check.prepare("SELECT kind FROM run_waits WHERE wait_id='fault'").get().kind; }
      finally { check.close(); }
    }
    assert.equal(storedKind(),'review_risk');
    for (let i=0; i<2; i++) {
      const handle = type==='project' ? openProjectStore(filename) : openOrchestratorStore(filename);
      const store = handle.orchestrator ?? handle;
      try {
        assert.deepEqual(store.getWait('history').resolution,acceptance);
        assert.equal(store.getWait('risk').kind,'review_risk');
        const fault = store.getWait('fault');
        assert.equal(fault.kind,'review_protocol_error');
        assert.equal(fault.binding.reason,'旧坏包');
        assert.deepEqual(fault.card.actions.map(a=>a.id),['retry','cancel']);
        assert.throws(()=>store.resolveWait('fault',acceptance),{code:'invalid-wait-resolution'});
        assert.equal(store.listOpenWaits({runId,kind:'review_protocol_error'}).length,1);
      } finally { handle.close(); }
      assert.equal(storedKind(),'review_protocol_error');
    }
  });
}

test('释放审查会话后崩溃只结算原回执，不重新派审或跨版本采信', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'xs-review-crash-'));
  const filename = path.join(dir,'state.sqlite');
  let store = openOrchestratorStore(filename);
  t.after(async () => { store.close(); await rm(dir,{recursive:true,force:true}); });
  for (const obs of [conflict, {state:'review-done',sha,findings:[{severity:'blocking'}]}]) {
    const plan = flow.initialPlan({});
    const run = store.createRun({repository,flowType:flow.type,status:'running',currentStep:'reviewing',
      context:{...plan.context,sha},steps:plan.steps.map(step => {
        if (step.stepId==='reviewing') return {...step,status:'running'};
        return step.stageGroup==='coding' ? {...step,status:'completed'} : step;
      })});
    const {runId} = run;
    const reviewer = store.upsertAgentSession({runId,role:'reviewer',sessionId:'reader',status:'active'});
    await assert.rejects(flow.executeStep(store.getStep(runId,'reviewing'),run,{
      store,withPool:(_,fn)=>fn(),orca:{
        observe:async()=>obs,
        release:async()=>{ store.upsertAgentSession({...reviewer,status:'released'}); throw new Error('crash'); },
      },
    }),/crash/);
    store.close();
    store = openOrchestratorStore(filename);
    const step = store.getStep(runId,'reviewing');
    assert.ok(step.pendingOpMeta.reviewReceipt);
    const changed = {...run,context:{...run.context,sha:next}};
    assert.equal((await flow.executeStep(step,changed,{store,orca:{}})).wait.kind,'review_protocol_error');
    const orch = createDefaultOrchestrator({store,adapters:{orca:{}}});
    orch.recoverInterruptedRuns();
    await orch.tick();
    assert.equal(store.listAgentSessions(runId).length,1);
    assert.equal(store.getStep(runId,'reviewing').pendingOpMeta,null);
    assert.equal(store.getRun(runId).context.reviewRounds,obs===conflict ? 0 : 1);
    assert.equal(store.getRun(runId).context.reviewProtocolFailures,obs===conflict ? 1 : 0);
    assert.equal(store.latestArtifact(runId,'review').payload.status,obs===conflict ? 'pending' : 'fail');
    orch.cancelRun(runId);
  }
});

test('读到退出并持久化会话后中断，恢复先记录上一次失败再消耗补派名额', async () => {
  const run = {runId:'r',repository,context:{...flow.initialPlan({}).context,sha}};
  const stopped = {sessionId:'s',handleId:'h',role:'reviewer',status:'stopped'};
  const result = await flow.executeStep({stepId:'reviewing',pendingOpKey:'review:r:'+sha+':0'},run,{
    store:{listAgentSessions:()=>[stopped]},withPool:(_,fn)=>fn(),
    orca:{release:async({session})=>assert.equal(session,stopped)},
  });
  assert.equal(result.recordArtifacts[0].payload.code,'stopped');
  assert.equal(result.setContext.reviewFailureStreak,1);
  assert.equal(result.pendingOpKey,null);
  // Older daemons could crash after release but before saving the observation.
  for (const step of [{pendingOpKey:'review:r:'+sha+':0'}, {pendingOpMeta:{reviewBlocked:{reason:'已确认未发出'}}}]) {
    const fault = await flow.executeStep({stepId:'reviewing',...step},run,{
      store:{listAgentSessions:()=>[{...stopped,status:'released'}]},withPool:(_,fn)=>fn(),
      orca:{reviewDispatchEnabled:()=>false,spawn:()=>assert.fail('must never resend')},
    });
    assert.equal(fault.wait?.kind,'review_protocol_error');
    assert.equal(fault.pendingOpKey,null);
  }
});
