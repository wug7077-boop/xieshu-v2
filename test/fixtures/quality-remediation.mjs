import {verifyDispatch} from '../../src/control/quality-worker.mjs';
// Local kernel, real operator grants and HTTP, fixture origin, no external service.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createDefaultOrchestrator,createGitHubDeliveryAdapter,createOrcaSessionAdapter,createOrchestratorRoute}
  from '../../src/control/orchestrator/index.mjs';
import {issueCard} from '../../src/domain/issue-card.mjs';
import {managedOrca} from '../../src/control/orchestrator/adapters/managed-orca.mjs';
import {grantAccess} from '../../src/control/communication-access.mjs';
import {openProjectStore} from '../../src/control/project-store.mjs';
import {communicationService} from '../../src/control/communication.mjs';
import {listenCommunication} from '../../src/control/communication-http.mjs';
import {bindDelivery,deliveryKey,qualityRecordFile,writeMainline,readQualityRecords} from '@xieshu-v2/quality-center/records';
import {remediationBoard} from '@xieshu-v2/quality-center/remediation';
import {importRecords} from '../../scripts/quality/center.mjs';
import {previewTask,dispatchTask,verifyPendingDispatch} from '../../scripts/quality/remediate.mjs';
import {refreshTasks} from '../../scripts/quality/task-progress.mjs';

export const repository='demo/sensor';
export const group='unmapped.alarm_dthreshold';
export const candidate='c'.repeat(40);
export const merged='d'.repeat(40);
const source='b'.repeat(40);
const json=data=>JSON.stringify(data);
const stamp=offset=>new Date(Date.now()+offset).toISOString();
export async function fixture(t,{useWorker=false,ticket,malformed=false,investigation,deliveryHost,mergeResult=merged}={}) {
  const dir=mkdtempSync(join(tmpdir(),'remediation-control-'));
  const root=join(dir,'repo'),registry=join(dir,'registry.sqlite'),directory=join(dir,'records'),config=join(dir,'projects.json');
  mkdirSync(root);
  const env={XIESHU_COMMUNICATION_HOME:join(dir,'auth')};
  const former=process.env.PATH;
  const bin=execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  execFileSync('git',['init','-q'],{cwd:root});
  execFileSync('git',['remote','add','origin','https://github.com/'+repository+'.git'],{cwd:root});
  const setHead=sha=>writeFileSync(join(dir,'remote'),'ref: refs/heads/main\tHEAD\n'+sha+'\tHEAD\n');
  setHead(source);
  writeFileSync(join(dir,'git'),'#!/bin/sh\nif [ "$1" = ls-remote ]; then cat "$(dirname "$0")/remote"; exit $?; fi\nexec "'+bin+'" "$@"\n',{mode:0o700});
  process.env.PATH=dir+':'+former;
  const db=openProjectStore(registry);
  const store=db.orchestrator;
  const project=state=>db.put({profile:{repository,baseBranch:'main'},state});
  project('active');
  const calls={roles:[],prompts:[],posts:0,pr:0,merges:0};
  let clock=Date.now(),pull;
  const host=deliveryHost?.({root,calls,store,source});
  const orca=host ? managedOrca(db,host) :
    investigation ? managedOrca(db,{command:investigation({root,calls,store,source})}) : createOrcaSessionAdapter({transport:{
    async spawnSession({role,brief}) {
      calls.roles.push(role);
      calls.prompts.push(brief);
      return {sessionId:role+'-1',worktreePath:join(dir,'private-checkout'),branch:'feature/sensor'};
    },
    async observeSession({role}) {
      if (role==='researcher') return {state:'done',output:{summary:'private operator notes',
        findings:malformed?[]:[{id:group,title:'补充测试',status:'pending'}]}};
      if (role==='coder') return {state:'candidate',sha:candidate,baseSha:source,branch:'feature/sensor',reportId:'submission'};
      return {state:'review-done',reportId:'review',findings:[],summary:'clean'};
    },
  }});
  const github=createGitHubDeliveryAdapter({client:{
    async readBaseSha(){return source;},
    async pushBranch({sha}){return {head:sha};},
    async findOpenPullRequest(){return pull;},
    async createPullRequest({sha}) {calls.pr++;return pull={pr:25,head:sha,state:'open'};},
    async getPullRequest(){return pull;},
    async readChecks({attempt,...binding}){return {...binding,status:'passed',runId:51,attempt,baseSha:source,checks:[{name:'test',status:'pass'}]};},
    async triggerRerun({expectedAttempt,...binding}){return {...binding,runId:51,attempt:expectedAttempt};},
    async mergePullRequest({sha}) {
      const mergeSha=typeof mergeResult==='function'?mergeResult():mergeResult;
      calls.merges++;pull={...pull,merged:true,mergeSha};return {merged:true,sha,mergeSha};
    },
  }});
  const orch=createDefaultOrchestrator({store,now:()=>clock,adapters:{orca,github}});
  const server=await listenCommunication(communicationService(db),{port:0,
    orchestratorRoute:createOrchestratorRoute({orchestrator:orch,store,verifyQuality:runId=>useWorker
      ? verifyDispatch(registry,runId) : verifyPendingDispatch(registry,runId,{readIssue:host?.readIssue ?? readIssue})})});
  t.after(async()=>{
    process.env.PATH=former;
    await orch.stop();await server.close();db.close();rmSync(dir,{recursive:true,force:true});
  });
  const grant=grantAccess(db,{role:'operator',api:server.url,env,repository});
  const header={authorization:'Bearer '+JSON.parse(readFileSync(grant.file)).token};
  const write=async(id,sha,complete=false,offset=-120000)=>{
    const catalog=JSON.parse(readFileSync(new URL('../../examples/quality/python/quality.json',import.meta.url)));
    Object.assign(catalog,{repository,sourceSha:sha,quality:{templates:['python'],framework:'unittest',runtime:'python',
      ...(ticket?{tracking:[{id:group,ticket,owner:'owner'}]}:{})}});
    if (!complete) catalog.cases.pop();
    const runId=id,startedAt=stamp(offset);
    const file=catalog.cases[0].file;
    const scan={truncated:false,sources:['decoder.py','alarms.py'],tests:[file],sourceCount:2,testCount:1,components:[],assemblies:[],
      testSelectors:{truncated:false,files:[{file,count:3,matched:catalog.cases.map(i=>i.id),ambiguous:[]}]}};
    const report={schemaVersion:1,mode:'project-report',headSha:sha,runId,startedAt,dirty:false,checkoutChanged:false,
      runtime:'Python',catalogDigest:createHash('sha256').update(json(catalog)).digest('hex'),catalog,
      files:[{file,success:true,...(complete && {wholeFile:true}),results:catalog.cases.map(i=>({id:i.id,status:'pass'}))}],
      round:{kind:'mainline',branch:'main',observedAt:startedAt},governance:{scan}};
    if (id==='candidate') {
      delete report.round;
      report.ci={trigger:'approved_retest',shards:1,delivery:{repository,event:'pull_request',
        pr:25,runId:'51',attempt:2,headSha:candidate,baseSha:source,testedSha:sha}};
      writeFileSync(join(directory,qualityRecordFile(repository,id)),json(report));
      const snapshot=(await readQualityRecords(directory)).snapshots.find(s=>s.runId===id);
      const binding=bindDelivery(snapshot,'1'.repeat(64));
      writeFileSync(join(directory,qualityRecordFile(repository,deliveryKey(binding))),json(binding));
      return;
    }
    writeFileSync(join(dir,'catalog.json'),json(catalog));
    writeFileSync(join(dir,'report.json'),json(report));
    await importRecords({directory,report:join(dir,'report.json')},()=>{});
    await writeMainline(directory,{repository,branch:'main',headSha:sha,observedAt:stamp(offset+10),status:'verified'});
    setHead(sha);
  };
  await write('origin',source);
  writeFileSync(config,json({schemaVersion:1,projects:[{repository,root,catalog:'catalog.json'}]}));
  const base={registry,directory,config,repository,group};
  const inspect=async()=>remediationBoard(await readQualityRecords(directory),repository);
  const refresh=async()=>{await refreshTasks(base);return inspect();};
  let title='补充温度告警测试';
  const readIssue=async({repository},issue)=>({card:issueCard(repository,issue,{title,
    body:'## 目标\n补充温度告警\n## 范围\n核实 '+group+' 和 inventory.selectors\n## 验收条件\nAC1 - 验证边界'})});
  const execute=async(options,overrides={})=>dispatchTask(options,{env,readIssue,fetchImpl:(url,params)=>{
    assert.equal(url,server.url+'/api/quality-remediation/v1/runs');calls.posts++;calls.body=JSON.parse(params.body);
    return fetch(url,params);
  },...overrides});
  const preview=async(action='analyze',extra={})=>{
    const options={...base,action,...(action==='deliver'?{issue:'51'}:{}),...extra};
    const {confirmation}=await previewTask(options,{readIssue});
    return {...options,confirm:confirmation};
  };
  async function advance(runId){
    for (let i=0;i<40;i++){
      await orch.tick();clock+=10000;
      const run=store.getRun(runId);
      if (['completed','failed','cancelled'].includes(run.status))return run;
      if (store.listOpenWaits({runId}).some(w=>w.kind==='approval'))return run;
    }
    throw new Error('模拟任务未进入稳定状态');
  }
  return {dir,root,directory,registry,config,base,orch,store,db,env,header,calls,server,inspect,refresh,write,setHead,
    preview,execute,advance,project,readIssue,edit:()=>{title+='（修订）';}};
}
