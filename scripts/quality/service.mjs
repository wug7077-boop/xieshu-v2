import {mkdir,realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {ownerExited} from '@xieshu-v2/quality-runtime/files';
import {publicStatus,validateSchedule} from '@xieshu-v2/quality-runtime/status';
import {projectStorePath} from '../../src/agents/project-registry.mjs';
import {editPolicy,finishPass,initialPolicy,readPolicy} from '../../src/control/quality-policy.mjs';
import {targets} from './onboard.mjs';

const actions=['configure','start','stop','status','run-now','remove'];
const unset={phase:'unconfigured',enabled:false};

export async function serviceCommand(action,options) {
  if (!actions.includes(action)) throw new Error('请指定常驻巡检操作 '+actions.join(' | '));
  const path=options.registry ?? await projectStorePath();
  if (!path.trim()) throw new Error('请指定登记库');
  const registry=await realpath(path).catch(error=>{
    if (error.code==='ENOENT') return resolve(path);
    throw error;
  });
  if (action==='status') {
    const state=await readPolicy(registry);
    return state ? publicStatus(state.status) : unset;
  }
  let policy;
  if (action==='configure') {
    const {mode='refresh',interval='30',timeout='60',offline=false}=options;
    const ttl=options['retest-after'];
    if (![interval,timeout,...(ttl===undefined?[]:[ttl])].every(n=>/^[1-9]\d{0,5}$/.test(n))) {
      throw new Error('巡检间隔、超时和复测时限须为正整数分钟');
    }
    const plan={interval:Number(interval),timeout:Number(timeout),mode,offline,retestAfter:ttl && Number(ttl)};
    validateSchedule(plan);
    if (!options.directory?.trim() || ((mode==='collect' || options.config!==undefined) && !options.config?.trim())) {
      throw new Error('请指定快照目录，按需采集还须指定受信配置 --config');
    }
    const config=options.config && resolve(options.config);
    await targets({config,registry});
    await mkdir(options.directory,{recursive:true,mode:0o700});
    policy=initialPolicy({...plan,registry,config,directory:await realpath(options.directory)});
  }
  const result=await editPolicy(registry,state=>{
    if (policy) {
      if (state) {
        if (state.status.phase!=='stopped') throw new Error('请先停止常驻巡检再更新配置');
        if (state.directory!==policy.directory) throw new Error('请先移除旧策略再切换快照目录');
        policy.binding=state.binding;
      }
      return policy;
    }
    if (!state) {
      if (['stop','remove'].includes(action)) return;
      throw new Error('请先配置常驻巡检');
    }
    const {status}=state;
    if (action==='remove') {
      if (status.phase!=='stopped') throw new Error('请先停止常驻巡检，保留已有证据');
      return null;
    }
    if (action==='stop') {
      const wasEnabled=status.enabled;
      status.enabled=false;
      if (state.active && ownerExited(state.active.pid)) {
        finishPass(state,wasEnabled?'interrupted':'cancelled',Date.now());
        return state;
      }
      status.nextDueAt=null;
      status.phase=state.active?'stopping':'stopped';
      if (!state.active) status.heartbeatAt=null;
      return state;
    }
    if (status.phase==='stopping') throw new Error('正在停止，请等待本轮释放');
    if (action==='start' && status.enabled) return;
    if (action==='run-now' && !status.enabled) throw new Error('请先启用常驻巡检');
    if (state.active || status.phase==='pending') return;
    Object.assign(status,{enabled:true,phase:'pending',heartbeatAt:null,nextDueAt:new Date().toISOString()});
    return state;
  },{stopping:action==='stop'});
  return result ? publicStatus(result.status) : unset;
}

export async function runServiceCommand([action,...args],center) {
  const keys=action==='configure' ? ['config','directory','mode','interval','timeout','retest-after','offline'] : [];
  const {values,tokens}=parseArgs({args,tokens:true,options:Object.fromEntries(['registry',...keys].map(key=>
    [key,{type:key==='offline'?'boolean':'string'}]))});
  if (tokens.length!==new Set(tokens.map(t=>t.name)).size) throw new Error('常驻巡检参数不能重复');
  return serviceCommand(action,{directory:center,...values});
}
