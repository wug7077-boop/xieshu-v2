// One explicitly configured pass. There is no fetch, checkout, installation,
// automatic service registration or write to any remote project here.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {readSmallJson,withLease} from '@xieshu-v2/quality-runtime/files';
import {releaseManifest,selfReceipt} from './self.mjs';
import {catalogDigest,targets} from './onboard.mjs';
import {archiveMessage,governanceOf,readMonitor,saveMonitor,readQualityRecords,writeMainline} from '@xieshu-v2/quality-center/records';
import {selectQualityRuns} from '@xieshu-v2/quality-center/projection';
import {businessSummary} from '@xieshu-v2/quality-center/impact';
import {auditProject,registrationPlan} from '@xieshu-v2/quality-center/governance';
import {checkout,checkoutRepository} from './checkout.mjs';
import {refreshMainline} from './mainline.mjs';
import {importRecords} from './center.mjs';
import {refreshCheckouts,refreshTasks} from './task-progress.mjs';

const cli = fileURLToPath(new URL('cli.mjs',import.meta.url));
const quiet = ()=>{};
async function collect({repository,root,catalog,collector},head,directory,digest,observations) {
  const dir = await mkdtemp(join(tmpdir(),'quality-sync-'));
  try {
    const report = join(dir,'run.json');
    const input=join(dir,'observations.json');
    if (observations) await writeFile(input,JSON.stringify(observations),{mode:0o600,flag:'wx'});
    const args = collector ? ['self'] : ['collect','--root',root,'--catalog',catalog,
      ...(observations?['--observations',input]:[])];
    const child = spawn(process.execPath,[cli,...args,'--round','mainline','--output',report,
      '--directory',directory],{stdio:'ignore'});
    const [code]=await once(child,'close');
    if (![0,1].includes(code)) throw new Error('采集失败，请核对检出、远程主线、清单与运行环境');
    const raw = JSON.parse(await readFile(report,'utf8'));
    if (raw.catalog.repository !== repository || raw.catalogDigest !== digest ||
      (collector && raw.catalog.sourceSha!==head.headSha) ||
      raw.round?.branch !== head.branch || raw.headSha !== head.headSha) throw new Error('采集期间项目、清单或主线发生变化');
    await importRecords({directory,report},quiet);
    return raw.runId;
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

// This is a data feed selected by the operator. Never run an observer named by a project.
// Freeze normalized input before starting tests. A partial or older feed cannot erase a stronger receipt.
async function hostInput(project,head,current) {
  if (!project.observations) return {};
  const raw=await readSmallJson(project.observations);
  if (!raw?.length) throw new Error('缺少装配观测');
  const catalog=JSON.parse(await readFile(project.catalog,'utf8'));
  const {observations}=governanceOf({observations:raw},catalog,head.headSha);
  const key=o=>JSON.stringify([o.assemblyId,o.componentId]);
  const prior=new Map(current?.governance?.observations?.map(o=>[key(o),o]));
  let changed=false;
  for (const item of observations) {
    const previous=prior.get(key(item));
    if (Date.parse(item.observedAt)>Date.now() || (previous && (previous.observedAt>item.observedAt ||
        (previous.observedAt===item.observedAt && JSON.stringify(previous)!==JSON.stringify(item))))) {
      throw new Error('装配回执时间或内容冲突');
    }
    if (!previous || previous.observedAt!==item.observedAt) changed=true;
    prior.delete(key(item));
  }
  if (prior.size) throw new Error('装配观测范围缩小');
  return {observations,changed};
}

function resultOf({current:row,prior,records},action) {
  const passed = row.files.filter(f=>f.success).flatMap(f=>f.results).filter(t=>t.status==='pass').length;
  const total = row.catalog.cases.length;
  const failed = row.files.filter(f=>!f.success || f.results.some(t=>t.status==='fail')).length;
  const findings = auditProject(row,prior).findings.filter(f=>f.state!=='resolved').length;
  const {patrol} = registrationPlan(row,prior);
  const business = businessSummary(row,records);
  const review = passed!==total || findings || !total || business.risk!=='none' || patrol.status!=='steady';
  const status = failed || business.summary?.failed ? 'failed' : review ? 'review' : 'ready';
  return {status,action,headSha:row.headSha,runId:row.runId,passed,total,findings,patrol:{status:patrol.status,warnings:patrol.warnings},business};
}

async function syncOne(project,directory,mode,ttl) {
  const {repository,catalog,collector} = project;
  let root;
  const observedAt = new Date().toISOString();
  try {
    root = await realpath(project.root);
    if (checkoutRepository(root) !== repository) throw new Error();
  } catch {
    await writeMainline(directory,{repository,observedAt,status:'unavailable'});
    return {status:'unavailable',message:'检出路径或 origin 身份不符'};
  }
  const head = await refreshMainline({root,directory});
  if (head.status !== 'verified') return {status:'unavailable',message:'远程主线核对失败'};
  const scope = async()=>{
    const records = await readQualityRecords(directory);
    return {records,...selectQualityRuns(records,repository)};
  };
  const existing = await scope();
  const {current,status} = existing;
  const observed={status,headSha:head.headSha};
  if (status==='incomplete' || status==='stale') return observed;
  let digest;
  if (catalog) {
    try {
      digest=await catalogDigest(catalog,repository);
    } catch { return {...observed,status:'catalog-invalid'}; }
  }
  if (mode==='refresh' || (!catalog && !collector)) {
    if (current && digest && current.catalogDigest!==digest) return {...observed,status:'catalog-changed'};
    return current ? resultOf(existing,'checked') : observed;
  }
  const checkoutRequired = {status:'checkout-required',headSha:head.headSha,message:'需要与远程主线一致的干净检出'};
  function atHead() {
    const revision=checkout(root);
    return revision.repository===repository && !revision.dirty && revision.headSha===head.headSha;
  }
  let manifest;
  if (collector) {
    if (!atHead()) return checkoutRequired;
    manifest=releaseManifest();
    if (manifest.catalog.sourceSha!==head.headSha || !atHead()) return checkoutRequired;
    digest=manifest.digest;
  }
  let host;
  try { host=await hostInput(project,head,current?.catalogDigest===digest ? current : null); }
  catch { return {...observed,status:'error',message:'请核对宿主回执的仓库、提交、装配、成员与时间，保留上轮原件'}; }
  if (!host.changed && mode!=='retest' && (collector ? selfReceipt(current,manifest) : current?.catalogDigest===digest)) {
    const age=Date.now()-Date.parse(current.startedAt);
    if (ttl===undefined || (age>=0 && age<ttl*60000)) return resultOf(existing,'reused');
  }
  if (!collector && !atHead()) return checkoutRequired;
  const runId = await collect({...project,root},head,directory,digest,host.observations);
  const selected = await scope();
  if (selected.current?.runId!==runId) return {status:'review',runId,message:'入库后默认轮次已变化，请核对'};
  return resultOf(selected,'collected');
}

export async function syncProjects(options) {
  const {config,registry,directory,mode='refresh',offline=false,interval}=options;
  if ((!config && !registry) || !['refresh','collect','retest'].includes(mode)) {
    throw new Error('请指定 --config 或 --registry 和有效同步模式');
  }
  const ttl=options['retest-after'];
  if (ttl!==undefined && (mode!=='collect' || !/^[1-9]\d{0,5}$/.test(ttl) || Number(ttl)>525600)) {
    throw new Error('自动复测时限仅适用于 collect 模式，须为 1 至 525600 分钟');
  }
  const rows=await targets(options).catch(error=>{
    throw Object.assign(error,{code:'QUALITY_CONFIG'});
  });
  await mkdir(directory,{recursive:true});
  const lock=join(directory,'.quality-sync.lock');
  return withLease(lock,async()=>{
    if ((await readMonitor(directory))?.invalid) throw new Error('巡检摘要损坏，请先归档 .quality-monitor 后重试');
    const projects=[];
    for (const project of rows) {
      const {repository,status}=project;
      if (status) { projects.push({repository,status,access:'none'}); continue; }
      const access=project.catalog || project.collector ? 'configured':'observe-only';
      try {
        projects.push({repository,access,...await syncOne(project,directory,mode,ttl)});
      } catch (error) {
        const storage=error.message?.startsWith(archiveMessage) || ['ENOSPC','EDQUOT'].includes(error.code);
        projects.push({repository,access,status:'error',...(storage ? {storage:true,message:'快照目录容量不足，请先归档'} :
          {message:'请核对项目清单、检出、运行环境与快照目录'})});
      }
    }
    const syncedProjects=projects.map((p,i)=>({...p,root:rows[i].root}));
    if (registry) await refreshTasks({directory,registry},syncedProjects);
    await refreshCheckouts({directory,registry},syncedProjects);
    const publishOffline=offline ? monitor=>importRecords({directory,offline:true},quiet,monitor) : undefined;
    const {entry,nextDueAt,attempt}=await saveMonitor(directory,{mode,projects,managed:Boolean(registry),interval},publishOffline);
    return {mode,projects,entry,nextDueAt,attempt,needsReview:!projects.length || projects.some(p=>p.status!=='ready')};
  },{message:'已有巡检，若已异常退出请核对 .quality-sync.lock'});
}

export async function runSync(options,show) {
  const interval=options.interval;
  if (interval!==undefined && (!/^[1-9]\d{0,3}$/.test(interval) || Number(interval)>1440)) {
    throw new Error('同步间隔须为 1 至 1440 分钟的整数');
  }
  let started=false;
  do {
    try {
      const result=await syncProjects(options);
      show(result);
      started=true;
      process.exitCode=result.needsReview ? 1 : 0;
    } catch (error) {
      if (!started || !interval) throw error;
      show({needsReview:true,status:'error',message:'本轮巡检未完成，请检查名册、配置和存储，下轮重试'});
      process.exitCode=2;
    }
    if (interval!==undefined) await wait(Number(interval)*60000);
  } while (interval!==undefined);
}
