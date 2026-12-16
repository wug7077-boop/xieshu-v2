// One operator-owned policy per registry. Only this private file can authorize
// execution. The public projection in the evidence directory is never input.
import {randomUUID} from 'node:crypto';
import {realpath,rm} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {atomicFile,readSmallJson,withLease} from '@xieshu-v2/quality-runtime/files';
import {publicStatus,statusFile} from '@xieshu-v2/quality-runtime/status';

const policyFile=registry=>registry+'.quality-patrol';
const uuid=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const absolute=value=>typeof value==='string' && isAbsolute(value) && !value.includes('\0');

const date=ms=>new Date(ms).toISOString();
export const completedPass=result=>['ready','review','failed'].includes(result);

// Recovery may be driven by either the daemon or an operator stopping a
// stranded pass. Both paths settle the active claim under the same lease.
export function finishPass(state,result,now) {
  const {status:s}=state;
  const finishedAt=date(now);
  s.attempts=[{startedAt:s.startedAt,finishedAt,result},...s.attempts.slice(0,9)];
  if (completedPass(result)) {
    s.lastCompletedAt=finishedAt;
    s.failures=0;
  } else if (result!=='cancelled') s.failures++;
  s.startedAt=null;
  delete state.active;
  const delay=s.failures ? Math.min(s.interval,2**Math.min(s.failures-1,5)) : s.interval;
  s.nextDueAt=s.enabled ? date(now+delay*60_000) : null;
  s.phase=!s.enabled ? 'stopped' : s.failures ? 'retrying' : 'waiting';
  s.heartbeatAt=s.enabled ? finishedAt : null;
}

export function initialPolicy({registry,directory,config,interval,timeout,mode,retestAfter,offline}) {
  return {registry,directory,config,binding:randomUUID(),status:{
    schemaVersion:1,mode,interval,timeout,retestAfter,offline,enabled:false,phase:'stopped',
    heartbeatAt:null,startedAt:null,lastCompletedAt:null,nextDueAt:null,failures:0,attempts:[],
  }};
}

function verify(data,registry) {
  if (!data?.status) throw new Error('常驻巡检策略不可用');
  const {binding,directory,config,status,active}=data;
  if (data.registry!==registry || !uuid(binding) || !absolute(directory) ||
      (data.supervisor!==undefined && !uuid(data.supervisor)) ||
      ((status.mode==='collect' || config!==undefined) && !absolute(config)) ||
      Boolean(active)!==Boolean(status.startedAt) ||
      (active && (!uuid(active.id) || !uuid(active.host) || !Number.isSafeInteger(active.pid) || active.pid<1 || active.pid>2147483647))) {
    throw new Error('常驻巡检策略与登记库、目录或执行身份不符');
  }
  publicStatus(status,null);
  return data;
}

export async function readPolicy(registry) {
  const data=await readSmallJson(policyFile(registry),{privateFile:true});
  return data===undefined ? undefined : verify(data,registry);
}

export async function editPolicy(registry,change,{stopping=false}={}) {
  const filename=policyFile(registry);
  // Never hold either lease across a child process, Git operation or timer.
  return withLease(filename+'.lock',async()=>{
    const previous=await readPolicy(registry);
    const wasActive=Boolean(previous?.active);
    const next=change(previous);
    if (next===undefined) return previous;
    if (next) verify(next,registry);
    const {directory,binding}=next ?? previous;
    const output=statusFile(directory);
    // A stop must revoke authority even if the evidence volume has disappeared.
    // Failed publication cannot turn a stop into a restart on the next boot.
    const revoked=previous && next && !next.status.enabled && (stopping || wasActive);
    if (revoked) await atomicFile(filename,JSON.stringify(next));
    try {
      if (await realpath(directory)!==directory) throw new Error('常驻巡检目录已变化');
      return await withLease(output+'.lock',async()=>{
        const visible=await readSmallJson(output);
        if (visible!==undefined && visible?.binding!==binding) throw new Error('快照目录已由其他巡检策略占用');
        if (!next) {
          await rm(output,{force:true});
          await rm(filename);
          return;
        }
        if (!revoked) await atomicFile(filename,JSON.stringify(next));
        await atomicFile(output,JSON.stringify({binding,...publicStatus(next.status,null)}));
        return next;
      },{retries:50});
    } catch (error) {
      if (revoked) return next;
      if (!next && error.code==='ENOENT') {
        await rm(filename,{force:true});
        return;
      }
      throw error;
    }
  },{retries:100});
}
