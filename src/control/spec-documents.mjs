import {onlyFields,validateOperationKey} from '../domain/communication.mjs';
import {conflict,fingerprint,requirePlan} from '../domain/planning.mjs';
import {reviseSpec,specChecks,specMarkdown} from '../domain/spec-preview.mjs';
import {specSources} from './spec-sources.mjs';

export const specReads=['spec-read','spec-list','spec-history','spec-check','spec-sources'];
const nameOf=id=>'spec/'+id;
const specId=value=>{
  requirePlan(typeof value==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(value),'请用小写字母开头的短名称标识 Spec，可含数字和连字符');
  return value;
};
export const specList=task=>Object.entries(task.specs??{}).map(([id,d])=>
  ({id,name:nameOf(id),title:d.title,latest:d.latest,updated:d.updated}));

function inspect(draft,refs) {
  return {...draft,items:draft.items.map(i=>({...i,sources:i.sources.map(refs.inspect)}))};
}

export function specDocument(db,task,id,revision,previous=false) {
  const meta=task.specs?.[specId(id)];
  requirePlan(Object.hasOwn(task.specs??{},id),'找不到这份实施 Spec');
  const n=revision??meta.latest;
  requirePlan(Number.isSafeInteger(n) && n>0 && n<=meta.latest,'没有这轮 Spec');
  const name=nameOf(id), row=db.revision(task.id,name,n);
  requirePlan(row?.draft,'无法读取 Spec 版本');
  const draft=inspect(row.draft,specSources(db,task));
  return {id,name,revision:n,latest:meta.latest,at:row.at,text:row.text,draft,checks:specChecks(draft),
    ...(previous && n>1 && {prior:db.revision(task.id,name,n-1).draft})};
}

function readSpec(db,task,input) {
  const {action,id,revision,ac}=onlyFields(input,['action','id','revision','ac'],'读取 Spec');
  if (action==='spec-list') return {specs:specList(task)};
  const row=specDocument(db,task,id,revision);
  if (action==='spec-history') return {id,latest:row.latest,history:Array.from({length:row.latest},(_,i)=>i+1)};
  if (action==='spec-check') return {id,revision:row.revision,...row.checks};
  if (action==='spec-sources') {
    const items=row.draft.items.filter(i=>!ac || ac===i.id);
    requirePlan(items.length,'没有这条验收要求');
    return {id,revision:row.revision,items};
  }
  return row;
}

export function specTool(store,taskId,input) {
  const db=store.planning;
  return store.transaction(()=>{
    const task=db.task(taskId);
    requirePlan(task,'主任务不存在');
    if (specReads.includes(input.action)) return readSpec(db,task,input);
    requirePlan(task.phase==='discussion','请先恢复原任务讨论');
    const {action,operationKey,baseRevision,preview}=onlyFields(input,[
      'action','operationKey','baseRevision','preview','id','title','goal','scope','excluded','solution',
      'baseline','findings','questions','deferred','items','remove','requestMessageId'],'实施 Spec');
    requirePlan(['spec-create','spec-update'].includes(action),'不支持此 Spec 操作');
    requirePlan(preview===undefined || typeof preview==='boolean','请核对预览标志');
    const id=specId(input.id);
    validateOperationKey(operationKey);
    const digest=fingerprint(JSON.stringify(input));
    const prior=db.receipt(task.id,operationKey);
    if (prior && prior.digest!==digest) throw conflict('操作键已用于其他内容');
    if (prior) return prior.result;
    task.specs??={};
    const latest=Object.hasOwn(task.specs,id)?task.specs[id].latest:0;
    if (latest!==baseRevision) throw conflict('Spec 已更新，请回读最新轮次后再改');
    requirePlan(action===(latest?'spec-update':'spec-create'),latest?'这份 Spec 已存在，请更新':'请先建立 Spec');
    const name=nameOf(id);
    const old=latest?db.revision(task.id,name,latest)?.draft:null;
    requirePlan(!latest || old,'找不到既有 Spec 内容');
    const refs=specSources(db,task);
    const draft=reviseSpec(old,input,refs.resolve);
    const text=specMarkdown(draft);
    const visible=inspect(draft,refs);
    const checks=specChecks(visible);
    const {requestMessageId}=input;
    if (requestMessageId!==undefined) requirePlan(Number.isSafeInteger(requestMessageId) &&
      db.source(task.id,requestMessageId)?.role==='user','修改指令须来自本任务的用户消息');
    if (preview) return {preview:true,id,revision:latest,text,draft:visible,checks};
    const changed=JSON.stringify(old)!==JSON.stringify(draft);
    const revision=latest+Number(changed);
    if (changed) {
      const at=Date.now();
      db.append(task.id,name,revision,text,{draft,at,operationKey,requestMessageId});
      task.specs[id]={title:draft.title,latest:revision,updated:at};
      db.save(task);
    }
    const result={id,document:name,action,revision,changed,checks};
    db.record(task.id,operationKey,digest,result);
    return result;
  });
}
