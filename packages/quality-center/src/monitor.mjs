// Operational history is separate from test evidence. Only a bounded public
// projection crosses the browser / MCP boundary, never config paths or errors.
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {repositoryId} from './catalog.mjs';

const filename='.quality-monitor';
const statuses=['ready','review','failed','missing','unavailable','incomplete','stale','error',
  'unconfigured','inactive','catalog-invalid','catalog-changed','checkout-required','unverified'];
const count=n=>Number.isSafeInteger(n) && n>=0;
const date=s=>typeof s==='string' && new Date(s).toISOString()===s;
function check(valid) {
  if (!valid) throw new Error('巡检摘要无效');
}

function project({repository,status,previousStatus,access,action,headSha,passed,total,findings,baseline}) {
  check(repositoryId(repository) && repository.length<=256 && statuses.includes(status));
  check(previousStatus===undefined || statuses.includes(previousStatus));
  check(['observe-only','configured','none'].includes(access));
  check(action===undefined || ['collected','reused','checked'].includes(action));
  check(headSha===undefined || (typeof headSha==='string' && /^[0-9a-f]{40}$/.test(headSha)));
  check(passed===undefined && total===undefined || count(passed) && count(total) && passed<=total);
  check(findings===undefined || count(findings));
  check(baseline===undefined || typeof baseline==='boolean');
  return {repository,status,previousStatus,access,action,headSha,passed,total,findings,baseline};
}

function summary({finishedAt,ready,total,failed,changed,mode,managed}) {
  check(date(finishedAt) && ['refresh','collect','retest'].includes(mode) && typeof managed==='boolean');
  check([ready,total,failed,changed].every(count) && ready+failed<=total && changed<=total && total<=200);
  return {finishedAt,ready,total,failed,changed,mode,managed};
}

const interrupted=row=>row.status==='error' || row.status==='unavailable';

function projectRows(projects,entry) {
  check(Array.isArray(projects) && projects.length===(entry?.total ?? 0));
  const rows=projects.map(project);
  check(new Set(rows.map(p=>p.repository)).size===rows.length);
  check((entry?.ready ?? 0)===rows.filter(p=>p.status==='ready').length);
  return rows;
}

function incompleteAttempt({attemptedAt,projects,...totals}) {
  const {finishedAt,...fields}=summary({...totals,finishedAt:attemptedAt});
  const rows=projectRows(projects,fields);
  check(rows.some(interrupted));
  return {attemptedAt:finishedAt,...fields,projects:rows};
}

export async function readMonitor(directory) {
  let handle;
  try {
    handle=await open(join(directory,filename),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await handle.stat();
    check(stat.isFile() && stat.size<=256*1024);
    const {schemaVersion,projects,history,nextDueAt,attempt}=JSON.parse(await handle.readFile('utf8'));
    check(schemaVersion===1 && Array.isArray(projects) && projects.length<=200);
    check(Array.isArray(history) && (history.length>0 || attempt!==undefined) && history.length<=20);
    check(nextDueAt===undefined || date(nextDueAt));
    const rounds=history.map(summary);
    return {schemaVersion,projects:projectRows(projects,rounds[0]),history:rounds,nextDueAt,
      ...(attempt===undefined ? {} : {attempt:incompleteAttempt(attempt)})};
  } catch (error) {
    if (error.code!=='ENOENT') return {invalid:true};
  } finally { await handle?.close(); }
}

// The caller holds the sync lease across the complete pass, including publication.
export async function saveMonitor(directory,{projects,mode,managed,interval},beforePublish) {
  const old=await readMonitor(directory);
  if (old?.invalid) throw new Error('巡检摘要损坏，请先归档 .quality-monitor 后重试');
  const previous=new Map((old?.attempt?.projects ?? old?.projects)?.map(row=>[row.repository,row.status]));
  const rows=projects.map(p=>project({...p,previousStatus:previous.get(p.repository),
    baseline:p.business && Boolean(p.business.baseline)}));
  const now=new Date().toISOString();
  const totals={mode,managed,total:rows.length,ready:rows.filter(p=>p.status==='ready').length,
    failed:rows.filter(p=>p.status==='failed' || interrupted(p)).length,
    changed:rows.filter(p=>p.previousStatus && p.status!==p.previousStatus).length};
  // Keep the last complete pass intact. An unavailable repository is an
  // operational failure, whereas a failing test is a completed observation.
  const attempt=rows.some(interrupted) ? incompleteAttempt({...totals,attemptedAt:now,projects:rows}) : undefined;
  const nextDueAt=interval ? new Date(Date.parse(now)+Number(interval)*60000).toISOString() : undefined;
  const entry=attempt ? undefined : summary({...totals,finishedAt:now});
  const history=old?.history ?? [];
  const monitor=attempt ? {schemaVersion:1,projects:old?.projects ?? [],history,nextDueAt,attempt} :
    {schemaVersion:1,projects:rows,history:[entry,...history.slice(0,19)],nextDueAt};
  const json=JSON.stringify(monitor);
  check(Buffer.byteLength(json)<=256*1024);
  const temp=join(directory,filename+'-'+randomUUID());
  try {
    await writeFile(temp,json,{flag:'wx',mode:0o600});
    await beforePublish?.(monitor);
    await rename(temp,join(directory,filename));
  } finally { await rm(temp,{force:true}); }
  return {entry,nextDueAt,attempt};
}
