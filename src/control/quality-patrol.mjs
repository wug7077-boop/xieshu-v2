import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ownerExited} from '@xieshu-v2/quality-runtime/files';
import {heartbeatMs} from '@xieshu-v2/quality-runtime/status';
import {completedPass,editPolicy,finishPass,readPolicy} from './quality-policy.mjs';

const worker=new URL('../../scripts/quality/service-pass.mjs',import.meta.url);
const date=ms=>new Date(ms).toISOString();

// Git reads may need the operator's SSH agent. Do not forward daemon secrets,
// Node preload flags, command overrides, or the writable control environment.
export function launchQualityPass(policy,{timeoutMs}={}) {
  const {registry,directory,config,status:{mode,timeout,retestAfter,offline}}=policy;
  const env={};
  for (const key of ['PATH','HOME','LANG','LC_ALL','TMPDIR','TEMP','TMP','SystemRoot','SSH_AUTH_SOCK']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  const group=process.platform!=='win32';
  const child=fork(worker,[],{env,execArgv:[],detached:group,cwd:fileURLToPath(new URL('../../',import.meta.url)),
    stdio:['ignore','ignore','ignore','ipc']});
  let message,abortReason,killTimer;
  const signal=name=>{
    if (!child.pid) return;
    try { process.kill(group ? -child.pid : child.pid,name); }
    catch (error) {
      // A child may already be gone. A signal failure must never take down
      // the daemon or release the claim while the child is still running.
      if (error.code!=='ESRCH') child.kill(name);
    }
  };
  const abort=reason=>{
    if (abortReason || child.exitCode!==null || child.signalCode!==null) return;
    abortReason=reason;
    signal('SIGTERM');
    killTimer=setTimeout(()=>signal('SIGKILL'),2000);
  };
  const done=new Promise(resolve=>{
    const deadline=setTimeout(()=>abort('timeout'),timeoutMs ?? timeout*60_000);
    child.on('error',()=>{ message='error'; });
    child.once('message',value=>{ message=value; });
    child.once('close',code=>{
      clearTimeout(deadline);
      clearTimeout(killTimer);
      if (group && abortReason) signal('SIGKILL');
      const valid=completedPass(message) || ['busy','config','error','storage'].includes(message);
      resolve(abortReason ?? (code===0 && valid?message:'error'));
    });
    child.send({registry,directory,config,mode,offline,'retest-after':retestAfter},error=>{ if (error) abort('error'); });
  });
  return {done,abort};
}

// One timer inside the existing daemon. Only the short claim and completion
// updates are serialized with operator commands, never the actual inspection.
export function startQualityPatrol({registry,pollMs=2500,now=Date.now,launch=launchQualityPass,
  onWarning=()=>console.error('常驻巡检暂不可用，请核对本机策略及快照目录')}={}) {
  let task,checking,closed=false,warned=false;
  const instance=randomUUID();
  const due=(s,time)=>!s.nextDueAt || time>=Date.parse(s.nextDueAt);
  const fresh=(s,time)=>s.heartbeatAt && Math.abs(time-Date.parse(s.heartbeatAt))<heartbeatMs;
  async function tick() {
    const state=await readPolicy(registry);
    const time=now();
    if (task) {
      if (state?.active?.id!==task.id || !state.status.enabled) task.abort('cancelled');
      if (task.result) {
        await editPolicy(registry,current=>{
          if (current?.active?.id!==task.id) return;
          finishPass(current,task.result,time);
          return current;
        });
        task=undefined;
        return;
      }
    }
    if (!state || (!state.status.enabled && !state.active)) return;
    if (state.active && state.active.host!==instance && !ownerExited(state.active.pid)) return;
    if (fresh(state.status,time) && (task || (!state.active && !due(state.status,time)))) return;
    let claimed;
    await editPolicy(registry,current=>{
      if (!current || closed) return;
      const {status:s,active}=current;
      if (active) {
        if (active.id===task?.id) s.heartbeatAt=date(time);
        else if (active.host===instance || ownerExited(active.pid)) finishPass(current,s.enabled?'interrupted':'cancelled',time);
        else return;
      } else if (s.enabled) {
        s.heartbeatAt=date(time);
        if (due(s,time)) {
          current.active={id:randomUUID(),host:instance,pid:process.pid};
          Object.assign(s,{phase:'running',startedAt:date(time),nextDueAt:null});
          claimed=current;
        } else s.phase=s.failures?'retrying':'waiting';
      } else return;
      current.supervisor=instance;
      return current;
    });
    if (!claimed) return;
    const id=claimed.active.id;
    try {
      const handle=launch(claimed);
      task={id,abort:handle.abort,done:handle.done};
      handle.done.then(result=>{task.result=result;},()=>{task.result='error';});
    } catch {
      task={id,abort(){},result:'error'};
    }
  }
  function poll() {
    if (closed) return;
    return checking ??= tick().then(()=>{warned=false;},()=>{
      task?.abort('interrupted');
      if (!warned) onWarning();
      warned=true;
    }).finally(()=>{checking=undefined;});
  }
  const timer=setInterval(poll,pollMs);
  timer.unref();
  poll();
  return {poll,async close(){
    if (closed) return;
    closed=true;
    clearInterval(timer);
    await checking;
    if (task) {
      task.abort('interrupted');
      await task.done?.catch(()=>{});
    }
    try {
      if (!(await readPolicy(registry))?.status.enabled && !task) return;
      await editPolicy(registry,current=>{
        if (!current || current.supervisor!==instance || (current.active && current.active.id!==task?.id)) return;
        if (current.active) finishPass(current,task.result ?? 'interrupted',now());
        delete current.supervisor;
        if (current.status.enabled) Object.assign(current.status,{phase:'offline',heartbeatAt:null});
        return current;
      });
    } catch { onWarning(); }
  }};
}

export async function daemonPatrol(filename,pollMs) {
  if (filename===':memory:') return;
  const registry=await realpath(filename).catch(()=>resolve(filename));
  return startQualityPatrol({registry,pollMs});
}
