// Only this bounded identity crosses between the quality records and the orchestration kernel.
// Neither an imported quality report nor the public task projection is a command.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readSmallJson,atomicFile} from './files.mjs';

const sha=value=>typeof value==='string' && /^[a-f0-9]{40}$/.test(value);
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const id=value=>typeof value==='string' && /^[\w][\w.-]{0,511}$/.test(value);
const time=value=>typeof value==='string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const number=value=>Number.isSafeInteger(value) && value>0;
const check=ok=>{if (!ok) throw new Error('整改任务的范围、版本或回执不符');};
const limit=512*1024;
export const taskLimit=200;
// Older daemons accept arbitrary configSnapshot fields on the general run
// endpoint, without enforcing the quality-specific authorization and scope.
export const remediationRunPath='/api/quality-remediation/v1/runs';
export const researchAdvice=['补采证据','核对映射','补充测试','排查实现','负责人确认','关联已有工单'];
export const taskDigest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function taskScope(value) {
  const {repository,branch,sourceRunId,headSha,catalogDigest,groupId,findingIds,action,issue,revision,scopeDigest}=value;
  check(typeof repository==='string' && repository.split('/').length===2 && repository.split('/').every(id) &&
    !repository.startsWith('local/') && typeof branch==='string' && /^[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,254}$/u.test(branch) &&
    !branch.includes('..') && id(sourceRunId) && sha(headSha) && digest(catalogDigest) && id(groupId) && digest(scopeDigest) &&
    Array.isArray(findingIds) && findingIds.length>0 && findingIds.length<=64 && findingIds[0]===groupId &&
    findingIds.every((item,i)=>id(item) && (i===0 || item>findingIds[i-1])) &&
    (action==='analyze' ? issue===null && revision===null : action==='deliver' && number(issue) && digest(revision)));
  return {repository,branch,sourceRunId,headSha,catalogDigest,groupId,findingIds,action,issue,revision,scopeDigest};
}

export const taskId=scope=>'qc-'+taskDigest(taskScope(scope));
export const taskFlow=scope=>scope.action==='analyze'?'clarification':'single-pr-delivery';
export const taskRef=scope=>scope.action==='analyze'?'quality:'+scope.groupId:'issue:'+scope.issue;

const states=['queued','running','waiting','cancelling','completed','failed','cancelled'];
const steps=['approve_investigation','join_investigation','run_investigation','close_topic','opening','coding','reviewing','publishing',
  'checking_ci','awaiting_approval','rechecking','merging'];
function receipt(row) {
  const scope=taskScope(row);
  const {status,step,updatedAt,finishedAt,pr,sha:candidate,mergeSha,ancestorOf,advice}=row;
  check(row.taskId===taskId(scope) && states.includes(status) && (step==null || steps.includes(step)) &&
    time(updatedAt) && (finishedAt==null || time(finishedAt)) && (pr==null || number(pr)) &&
    (candidate==null || sha(candidate)) && (mergeSha==null || (sha(mergeSha) && status==='completed' && scope.action==='deliver')) &&
    (ancestorOf==null || (mergeSha && sha(ancestorOf))) && Array.isArray(advice) && advice.length<=scope.findingIds.length);
  const suggestions=advice.map(({id,title})=>{
    check(scope.findingIds.includes(id) && researchAdvice.includes(title));
    return {id,title};
  });
  return {...scope,taskId:row.taskId,status,step,updatedAt,finishedAt,pr,sha:candidate,mergeSha,ancestorOf,advice:suggestions};
}

export function fromRun(run,mergeStep) {
  const scope=taskScope(run.configSnapshot.qualityTask);
  // The kernel indexes GitHub repositories in lowercase. Keep the confirmed
  // spelling in the task digest and the report-facing receipt.
  check(run.runId===taskId(scope) && run.repository.toLowerCase()===scope.repository.toLowerCase() && run.flowType===taskFlow(scope) &&
    run.externalRef===taskRef(scope) && !run.parentRunId);
  const {pr,sha,mergeSha,issue,findings}=run.context;
  if (scope.action==='deliver') check(issue===scope.issue && run.context.requireReview===true);
  const merged=mergeStep?.status==='completed' && mergeStep.output?.mergeSha===mergeSha;
  const advice=new Map();
  if (scope.action==='analyze' && run.status==='completed' && Array.isArray(findings)) {
    for (const f of findings) if (scope.findingIds.includes(f?.id) && researchAdvice.includes(f.title)) advice.set(f.id,f.title);
  }
  return receipt({...scope,taskId:run.runId,step:run.currentStep,status:run.status,updatedAt:run.updatedAt,
    finishedAt:run.finishedAt,pr,sha,mergeSha:merged?mergeSha:undefined,advice:[...advice].map(([id,title])=>({id,title}))});
}

const file=directory=>join(directory,'.quality-tasks');
function normalize({schemaVersion,checkedAt,tasks,truncated,invalid=false,invalidRepositories=[]}) {
  check(schemaVersion===1 && time(checkedAt) && typeof truncated==='boolean' && typeof invalid==='boolean' &&
    Array.isArray(tasks) && tasks.length<=taskLimit);
  const repo=value=>typeof value==='string' && value.split('/').length===2 && value.split('/').every(id);
  check(Array.isArray(invalidRepositories) && invalidRepositories.every(repo));
  const affected=new Set(invalidRepositories.map(name=>name.toLowerCase()));
  let globalFault=invalid && !affected.size;
  // A malformed stored receipt may have a forged repository. Only the
  // registry query that produced a fault can reliably scope it to one repo.
  const valid=[];
  for (const group of Map.groupBy(tasks,t=>t?.taskId).values()) {
    // Conflicting copies have no authoritative winner in a replaceable projection.
    if (group.length!==1) {globalFault=true;continue;}
    try { valid.push(receipt(group[0])); }
    catch {globalFault=true;}
  }
  return {schemaVersion,checkedAt,truncated,...((globalFault || affected.size) && {invalid:true}),
    ...(!globalFault && affected.size && {invalidRepositories:[...affected]}),tasks:valid};
}
export async function readTasks(directory) {
  try {
    const data=await readSmallJson(file(directory),{maxBytes:limit});
    return data===undefined ? undefined : normalize(data);
  } catch {return {invalid:true};}
}
export async function writeTasks(directory,values,{invalid=false,invalidRepositories=[]}={}) {
  const rows=values.slice(0,taskLimit);
  let body;
  do {
    body=JSON.stringify(normalize({schemaVersion:1,checkedAt:new Date().toISOString(),tasks:rows,invalid,invalidRepositories,truncated:rows.length<values.length}));
    if (Buffer.byteLength(body)<=limit) break;
    rows.pop();
  } while (rows.length);
  check(Buffer.byteLength(body)<=limit);
  await atomicFile(file(directory),body);
}
