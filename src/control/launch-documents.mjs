import {onlyFields,validateOperationKey} from '../domain/communication.mjs';
import {conflict,fingerprint,requirePlan} from '../domain/planning.mjs';
import {describeLaunch,reviseLaunch} from '../domain/launch-preview.mjs';
import {specDocument} from './spec-documents.mjs';

export const launchReads=['launch-list','launch-read','launch-history','launch-check'];
const nameOf=id=>'launch/'+id;
export const launchList=task=>Object.entries(task.launches??{}).map(([id,d])=>({id,name:nameOf(id),...d}));

export function launchDocument(db,task,id,revision,previous=false) {
  requirePlan(typeof id==='string' && Object.hasOwn(task.launches??{},id),'找不到这份立项预览');
  const {latest}=task.launches[id],n=revision??latest;
  requirePlan(Number.isSafeInteger(n) && n>0 && n<=latest,'没有这轮立项预览');
  const name=nameOf(id),row=db.revision(task.id,name,n);
  requirePlan(row?.proposal,'找不到立项预览内容');
  const {proposal,at}=row;
  const spec=specDocument(db,task,id,proposal.specRevision);
  const prior=previous && n>1 ? db.revision(task.id,name,n-1).proposal : null;
  return {name,id,latest,revision:n,at,proposal,...describeLaunch(proposal,spec),
    source:{name:spec.name,title:spec.draft.title,latest:spec.latest,revision:spec.revision,
      count:spec.draft.items.length,deferred:spec.draft.deferred},
    ...(prior && {prior,priorBodies:describeLaunch(prior,prior.specRevision===spec.revision?spec:
      specDocument(db,task,id,prior.specRevision)).bodies})};
}

export function launchTool(store,taskId,input) {
  const db=store.planning;
  return store.transaction(()=>{
    const task=db.task(taskId);
    const {id,action,baseRevision,operationKey,preview,specRevision}=input;
    if (launchReads.includes(action)) {
      onlyFields(input,['action','id','revision'],'读取立项预览');
      if (action==='launch-list') return {launches:launchList(task)};
      const doc=launchDocument(db,task,id,input.revision);
      if (action==='launch-history') return {id,latest:doc.latest,history:Array.from({length:doc.latest},(_,i)=>i+1)};
      if (action==='launch-check') return {id,revision:doc.revision,...doc.checks};
      return doc;
    }
    requirePlan(task.phase==='discussion','请先恢复原任务讨论');
    onlyFields(input,['action','id','baseRevision','operationKey','preview','specRevision','title','goal','scope',
      'solution','excluded','reason','selected','children','verification','concerns'],'立项预览');
    requirePlan(['launch-create','launch-update'].includes(action),'只支持创建或修订立项预览');
    requirePlan(preview===undefined||typeof preview==='boolean','请核对预览标志');
    validateOperationKey(operationKey);
    const digest=fingerprint(JSON.stringify(input)),receipt=db.receipt(taskId,operationKey);
    if (receipt && receipt.digest!==digest) throw conflict('操作键已用于其他内容');
    if (receipt) return receipt.result;
    const spec=specDocument(db,task,id);
    if (spec.revision!==specRevision) throw conflict('请先读取最新 Spec 并核对来源轮次');
    task.launches??={};
    const name=nameOf(id),latest=Object.hasOwn(task.launches,id)?task.launches[id].latest:0;
    if (baseRevision!==latest) throw conflict('立项预览已更新，请先回读最新轮次');
    requirePlan(action===(latest?'launch-update':'launch-create'),latest?'请修订已有预览':'请先创建预览');
    const old=latest?db.revision(task.id,name,latest)?.proposal:null;
    requirePlan(!latest || old,'找不到上一轮预览');
    const proposal=reviseLaunch(old,input,spec);
    const detail=describeLaunch(proposal,spec);
    if (preview) return {preview:true,id,revision:latest,proposal,...detail};
    const changed=JSON.stringify(old)!==JSON.stringify(proposal);
    const revision=latest+Number(changed);
    if (changed) {
      const at=Date.now();
      db.append(task.id,name,revision,detail.bodies[0].text,{proposal,at,operationKey});
      task.launches[id]={latest:revision,specRevision,title:proposal.title,updated:at};
      db.save(task);
    }
    const result={id,document:name,action,revision,changed,checks:detail.checks};
    db.record(taskId,operationKey,digest,result);
    return result;
  });
}
