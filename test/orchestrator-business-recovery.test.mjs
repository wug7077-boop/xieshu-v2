import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';
import { createDefaultOrchestrator, createGitHubDeliveryAdapter } from '../src/control/orchestrator/index.mjs';

const repository = 'acme/quality';
const sha = '1'.repeat(40);
const baseSha = '2'.repeat(40);
const session = '11111111-1111-4111-8111-111111111111';
const workspace = 'wt2:linux:original';

async function registry(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'registry.sqlite');
}

test('合并前重测派发丢失回执，重启后按原键核对同一尝试且不重复派发', async t => {
  const file = await registry(t);
  let store = openOrchestratorStore(file);
  t.after(() => store.close());
  let clock = Date.parse('2026-12-16T00:00:00Z');
  let baseAvailable = false;
  let baseReads = 0;
  const writes = [], reads = [];
  let receipt;
  const github = createGitHubDeliveryAdapter({client: {
    async readBaseSha() {
      baseReads++;
      if (!baseAvailable) throw new Error('目标分支暂不可用');
      return baseSha;
    },
    async triggerRerun(request) {
      writes.push({request, persisted: step()});
      throw new Error('托管端已接收，响应丢失');
    },
    async readChecks(request) {
      reads.push(request);
      return receipt;
    },
  }});
  const open = () => createDefaultOrchestrator({store, now: () => clock, adapters: {github}});
  let runtime = open();
  // Resume directly at rechecking, after approval of the exact same PR and SHA.
  const approval = {action:'approve',decisionId:'ok-18',repository,pr:18,sha};
  const {runId} = store.createRun({repository, flowType:'single-pr-delivery',
    context:{pr:18, sha, baseBranch:'main', ciRunId:771, ciAttempt:1, approval},
    steps:[{stepId:'rechecking', label:'合并前重测', kind:'action'}]});
  const step = () => store.getStep(runId, 'rechecking');
  const tick = async () => { clock += 600_000; await runtime.tick(); };
  const key = 'rerun:' + runId + ':18:' + sha + ':2';
  await tick();
  assert.equal(writes.length,0);
  assert.equal(step().pendingOpKey,null,'首次派发前的只读失败不得锁死合法首发');
  baseAvailable = true;
  await tick();
  assert.equal(writes.length,1);
  assert.equal(writes[0].persisted.pendingOpKey,key);
  assert.equal(writes[0].request.operationKey,key);
  assert.equal(writes[0].persisted.pendingOpMeta.baseSha,baseSha);
  assert.equal(step().pendingOpKey,key);
  store.close();
  store = openOrchestratorStore(file);
  runtime = open();
  runtime.recoverInterruptedRuns();
  const matching = {repository,pr:18,sha,baseSha,baseBranch:'main',job:'delivery-checks',runId:771,attempt:2,status:'passed',operationKey:key};
  for (const invalid of [null, {repository:undefined}, {pr:undefined}, {sha:undefined}, {operationKey:undefined},
    {baseBranch:'other'}, {job:'unrelated'}, {attempt:1}, {runId:undefined},
    {baseSha:'4'.repeat(40)}, {operationKey:'other'}]) {
    receipt = invalid && {...matching,...invalid};
    await tick();
    assert.equal(writes.length,1,'证据不完整或不匹配时只能回读');
    assert.equal(step().pendingOpKey,key);
    assert.equal(step().pendingOpMeta.triggered,false);
    assert.equal(reads.at(-1).operationKey,key);
    assert.equal(reads.at(-1).runId,771);
  }
  receipt = matching;
  await tick();
  assert.equal(step().pendingOpMeta.triggered,true);
  assert.equal(step().pendingOpMeta.attempt,2);
  assert.equal(reads.at(-1).operationKey,key);
  receipt = {...matching,runId:undefined};
  await tick();
  assert.equal(step().pendingOpKey,key,'运行号缺失时不能放行');
  receipt = matching;
  await tick();
  assert.equal(step().status,'completed');
  assert.equal(step().pendingOpKey,null);
  assert.equal(writes.length,1);

  const saved = {triggered:false,runId:771,attempt:2,baseSha};
  // A contradictory binding ends this run and preserves the original intent.
  for (const triggered of [false,true]) {
    const wrong = [{attempt:3},{runId:772},{pr:19},{repository:'acme/other'},{sha:'3'.repeat(40)}];
    for (const [index,patch] of wrong.entries()) {
      const id = 'crossed-' + triggered + '-' + index;
      const pendingOpKey = 'rerun:' + id + ':18:' + sha + ':2';
      receipt = {...matching,operationKey:pendingOpKey,...patch};
      store.createRun({runId:id,repository,flowType:'single-pr-delivery',
        context:{pr:18,sha,baseBranch:'main',baseSha,ciRunId:771,ciAttempt:1,approval},
        steps:[{stepId:'rechecking',label:'错配回执',kind:'action',pendingOpKey,pendingOpMeta:{...saved,triggered}}]});
      await tick();
      const failed=store.getStep(id,'rechecking');
      assert.equal(failed.pendingOpKey,pendingOpKey);
      assert.equal(failed.error?.code,'delivery-binding-conflict');
      assert.equal(store.getRun(id).status,'failed');
      assert.equal(writes.length,1);
    }
  }
  // Old or corrupt intents must not be rebound to the latest remote base.
  const beforeRecovery = {baseReads, checks:reads.length};
  for (const [id,ciRunId,actualKey,snapshot] of [
    ['unknown',null,sha,saved],
    ['moved',771,'8'.repeat(40),saved],
    ['missing-meta',771,sha,null],
    ['missing-key',771,null,saved],
    ['missing-trigger',771,sha,{...saved,triggered:undefined}],
    ['bad-trigger',771,sha,{...saved,triggered:'false'}],
  ]) {
    const pendingOpKey = actualKey && 'rerun:' + id + ':18:' + actualKey + ':2';
    store.createRun({runId:id,repository,flowType:'single-pr-delivery',
      context:{pr:18,sha,baseBranch:'main',baseSha:'5'.repeat(40),ciRunId,ciAttempt:1,approval},
      steps:[{stepId:'rechecking',label:'旧重测',kind:'action',pendingOpKey,pendingOpMeta:snapshot}]});
    await tick();
    const original=store.getStep(id,'rechecking');
    assert.equal(original.status,'failed',id);
    assert.equal(store.getRun(id).status,'failed',id);
    assert.equal(original.error.code,'invalid-rerun-binding',id);
    assert.equal(original.pendingOpKey,pendingOpKey);
    assert.equal(writes.length,1);
  }
  for (const invalid of [null, {action:'reject'}, {decisionId:''}, {repository:'acme/other'},
    {sha:'3'.repeat(40)}, {pr:19}]) {
    const other = store.createRun({repository,flowType:'single-pr-delivery',
      context:{pr:18,sha,baseBranch:'main',ciRunId:771,ciAttempt:1,approval:invalid && {...approval,...invalid}},
      steps:[{stepId:'rechecking',label:'未授权重测',kind:'action'}]});
    await tick();
    const refused=store.getStep(other.runId,'rechecking');
    assert.equal(refused.status,'failed');
    assert.equal(store.getRun(other.runId).status,'failed');
    assert.equal(refused.error.code,'invalid-rerun-approval');
    assert.equal(refused.pendingOpKey,null);
    assert.equal(writes.length,1);
  }
  assert.deepEqual({baseReads,checks:reads.length},beforeRecovery);
});

test('唤醒网关重启后从控制库恢复原发起会话和工作区，拒绝无效身份', async t => {
  const file = await registry(t);
  let store = openProjectStore(file);
  t.after(() => store.close());
  store.put({profile:{repository},state:'active'});
  const {threadId} = communicationService(store).bind({repository,issue:17,session});
  const continuation = {intakeRunId:'original',workspaceIdentity:workspace};
  const thread = {...store.communicationThread(threadId),continuation};
  store.putCommunicationThread(thread);
  const request = {operationKey:'wake-17',intakeRunId:'original',itemIds:['child:1']};
  wakeGateway(store,file).submit(threadId,request);
  const row = store.wakeOutbox(threadId,request.operationKey);
  assert.equal(row.sessionId,session);
  assert.equal(row.workspaceIdentity,workspace);
  store.close();
  store = openProjectStore(file);
  const lookups = [], sends = [], errors = [];
  let located = 'wt2:linux:other';
  const resume = async () => wakeGateway(store,file,{onError:error=>errors.push(error),transport:{
    async senderTerminalHandle() { return 'term_service'; },
    async locate(repo,recipient,identity) {
      lookups.push([repo,recipient,identity]);
      return {state:'idle',workspaceIdentity:located};
    },
    async send(recipient) { sends.push(recipient); return {messageId:'msg-17'}; },
  }}).poll();
  for (const patch of [{sessionId:'fake'},{workspaceIdentity:'  '},{workspaceIdentity:'wt2:linux:wrong'}]) {
    store.putCommunicationThread({...thread,sessionId:patch.sessionId ?? session});
    store.putWakeOutbox({...row,...patch});
    await resume();
    assert.equal(lookups.length,0);
    assert.equal(sends.length,0);
    assert.equal(store.wakeOutbox(threadId,request.operationKey).status,'deferred');
  }
  assert.equal(errors.length,3);
  store.putCommunicationThread(thread);
  store.putWakeOutbox(row);
  await resume();
  assert.deepEqual(lookups,[[repository,session,workspace]]);
  assert.equal(sends.length,0);
  located = workspace;
  await resume();
  await resume();
  assert.deepEqual(sends,[session]);
  assert.equal(store.wakeOutbox(threadId,request.operationKey).status,'delivered');
});

test('首轮 CI 不借用其他检查，重测后基点前移阻止合并，已发送的合并只核对原回执', async t => {
  const store = openOrchestratorStore(await registry(t));
  t.after(() => store.close());
  let clock = Date.now();
  let observed;
  let baseReads = 0;
  let writes = 0;
  let postedKey;
  let merge;
  let live = '3'.repeat(40);
  const github = createGitHubDeliveryAdapter({client:{
    async readChecks() { return observed; },
    async readBaseSha() {
      baseReads++;
      if (!live) throw new Error('分支读取失败');
      return live;
    },
    async mergePullRequest() {
      writes++;
      postedKey=store.getStep(runId,'merging').pendingOpKey;
      throw new Error('合并回执丢失');
    },
    async getPullRequest() { return merge; },
  }});
  const success = {repository,pr:18,sha,baseSha,baseBranch:'main',job:'delivery-checks',attempt:1,status:'passed',runId:91};
  for (const change of [{repository:undefined},{pr:undefined},{sha:undefined},{baseBranch:undefined},{job:undefined},
    {baseBranch:'other'},{job:'unrelated'},{baseSha:live},
    {attempt:2},{runId:null}]) {
    observed = {...success,...change};
    assert.equal((await github.readChecks({repository,pr:18,sha,baseSha,baseBranch:'main'})).status,'pending');
  }
  const bindingConflict={retryable:false,code:'delivery-binding-conflict'};
  for (const change of [{repository:'other/demo'},{pr:19},{sha:live},{headSha:live},{head:live}]) {
    observed = {...success,...change};
    await assert.rejects(github.readChecks({repository,pr:18,sha,baseSha,baseBranch:'main'}),bindingConflict);
  }
  observed = success;
  assert.equal((await github.readChecks({repository,pr:18,sha,baseSha,baseBranch:'main'})).runId,91);
  const runtime=createDefaultOrchestrator({store,now:()=>clock,adapters:{github}});
  const start=()=>store.createRun({repository,flowType:'single-pr-delivery',
    context:{pr:18,sha,baseBranch:'main',baseSha,approval:{action:'approve',decisionId:'ok',repository,pr:18,sha}},
    steps:[{stepId:'merging',label:'合并',kind:'action'}]}).runId;
  const tick=async()=>{clock+=600_000;await runtime.tick();};
  const legacy = createDefaultOrchestrator({store,now:()=>clock,adapters:{github:{
    async mergePullRequest(){ writes++; throw new Error('不可调用旧适配器'); },
  }}});
  const unsupported=start();
  await legacy.tick();
  assert.equal(store.getStep(unsupported,'merging').status,'failed');
  assert.equal(writes,0);
  const approval = {action:'approve',decisionId:'ok',repository,pr:18,sha};
  for (const conflict of [{merged:false},{merged:undefined},{repository:'other/demo'},{pr:19},{head:live},{sha:live}]) {
    const adapter = createGitHubDeliveryAdapter({client:{
      async readBaseSha(){return baseSha;},
      async mergePullRequest(){return {merged:true,mergeSha:live,...conflict};},
    }});
    const preflight = await adapter.prepareMerge({repository,pr:18,sha,baseBranch:'main',baseSha,approval});
    if ('merged' in conflict && conflict.merged===undefined) assert.equal((await preflight.commit()).pending,true);
    else await assert.rejects(preflight.commit(),bindingConflict);
  }
  const drifted=start();
  await tick();
  assert.equal(store.getStep(drifted,'merging').status,'failed');
  assert.equal(store.getRun(drifted).status,'failed');
  assert.equal(store.getStep(drifted,'merging').pendingOpKey,null);
  assert.equal(writes,0);
  const runId=start();
  live=null;
  await tick();
  assert.equal(store.getStep(runId,'merging').pendingOpKey,null);
  live=baseSha;
  await tick();
  const key='merge:' + runId + ':18:' + sha;
  assert.equal(store.getStep(runId,'merging').pendingOpKey,key);
  assert.equal(writes,1);
  assert.equal(postedKey,key);
  const before=baseReads;
  live='4'.repeat(40);
  for (const response of [{pr:19,head:sha,merged:true,mergeSha:live},{pr:18,head:'5'.repeat(40),merged:true,mergeSha:live}]) {
    merge=response;
    await assert.rejects(github.prepareMerge({repository,pr:18,sha,approval,pendingOpKey:key}),bindingConflict);
    assert.equal(store.getStep(runId,'merging').pendingOpKey,key);
  }
  for (const response of [null,{pr:18,head:sha,state:'open'},{pr:18,merged:true,mergeSha:live}]) {
    merge=response;
    await tick();
    assert.equal(store.getStep(runId,'merging').pendingOpKey,key);
  }
  merge={pr:18,head:sha,merged:true,mergeSha:live};
  await tick();
  assert.equal(store.getStep(runId,'merging').output.mergeSha,live);
  assert.equal(baseReads,before);
  assert.equal(writes,1);
});
