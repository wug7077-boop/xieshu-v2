import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {normalizeSnapshot,readQualityRecords,writeMainline} from '@xieshu-v2/quality-center/records';
import {qualityPortfolio} from '@xieshu-v2/quality-center/governance';
import {previousFor,selectQualityRuns,roundKind,scopedSnapshots} from '@xieshu-v2/quality-center/projection';
import {beginRound,finishRound,parseRemoteHead,refreshMainline} from '../scripts/quality/mainline.mjs';
import {checkout} from '../scripts/quality/checkout.mjs';
import {importRecords} from '../scripts/quality/center.mjs';

const repository='acme/runs', headSha='a'.repeat(40), other='b'.repeat(40);
const at=n=>'2026-12-'+String(n).padStart(2,'0')+'T05:00:00.000Z';
const reference={repository,branch:'stable/v1',headSha,observedAt:at(10),status:'verified'};
const catalog={...JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json',import.meta.url))),repository};
function raw(id,day,kind='mainline',sha=headSha) {
  return {schemaVersion:1,mode:'project-report',runId:id,headSha:sha,catalog,catalogDigest:'a'.repeat(64),
    startedAt:at(day),dirty:false,checkoutChanged:false,runtime:'Python',files:[{file:catalog.cases[0].file,
      success:true,results:catalog.cases.map(row=>({id:row.id,status:'pass'}))}],
    round:kind==='mainline'?{kind,branch:reference.branch,observedAt:at(day)}:kind?{kind,branch:'feature'}:undefined};
}
const row=(...args)=>normalizeSnapshot(raw(...args));
function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'quality-ref-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('远端 HEAD 必须同时给出唯一分支及完整提交，拒绝截断、混行和损坏的主线指针',async t=>{
  const advertisement='ref: refs/heads/stable/v1\tHEAD\n'+headSha+'\tHEAD\n';
  assert.deepEqual(parseRemoteHead(advertisement),{branch:'stable/v1',headSha});
  for (const bad of [headSha+'\tHEAD',advertisement+advertisement,advertisement.replace(headSha,'aabb'),
    advertisement.replace('stable/v1','a/../b'),advertisement.replace(headSha,'0'.repeat(40)),
    advertisement.replace('stable/v1','x\ny'),advertisement.replace('refs/heads','refs/tags')]) {
    assert.throws(()=>parseRemoteHead(bad));
  }
  const dir=temp(t);
  await writeMainline(dir,reference);
  await assert.rejects(writeMainline(dir,{...reference,observedAt:at(1),headSha:other}),/更新/);
  assert.deepEqual((await readQualityRecords(dir)).mainlines,[reference]);
  const file=join(dir,readdirSync(dir)[0]);
  writeFileSync(file,readFileSync(file,'utf8').replace(headSha,other));
  const broken=await readQualityRecords(dir);
  assert.equal(broken.issues.length,1);
  assert.equal(broken.mainlines,undefined);
  await writeMainline(dir,{repository,status:'unavailable',observedAt:at(11)});
  const result=await readQualityRecords(dir);
  assert.equal(result.mainlines[0].status,'unavailable');
  assert.equal(result.mainlines[0].headSha,null);
});

test('新报告按仓定位截断文件，旧版文件重复发布保持幂等且拒绝覆盖',async t=>{
  const root=temp(t), directory=join(root,'center'), report=join(root,'report.json');
  const primary=raw('new-report',3);
  const peer='acme/peer';
  const publish=async value=>{
    writeFileSync(report,JSON.stringify(value));
    await importRecords({report,directory},()=>{});
  };
  await publish(primary);
  const [name]=readdirSync(directory);
  assert.match(name,/^record-[0-9a-f]{64}-[0-9a-f]{64}\.json$/);
  const path=join(directory,name);
  const old=join(directory,createHash('sha256').update(repository+'/'+primary.runId).digest('hex')+'.json');
  renameSync(path,old);
  await publish(primary);
  await assert.rejects(publish({...primary,headSha:other}),/已有不同内容/);
  assert.equal(readdirSync(directory).length,1);
  renameSync(old,path);
  await publish({...primary,catalog:{...primary.catalog,repository:peer}});
  await writeMainline(directory,reference);
  await writeMainline(directory,{...reference,repository:peer});
  const view=async()=>qualityPortfolio(await readQualityRecords(directory));
  assert.equal((await view()).projects.length,2);
  writeFileSync(path,'{');
  const result=await view();
  assert.deepEqual(result.projects.map(row=>row.snapshot.catalog.repository),[peer]);
  assert.deepEqual(result.missing.map(row=>[row.repository,row.status]),[[repository,'incomplete']]);
});

test('同仓同提交不同轮次互不顶替，默认取主线最后一次真实结果，远端移动后只允许显式查旧轮次',()=>{
  const failed=raw('latest',6);
  failed.files[0].success=false;
  failed.files[0].results[0].status='fail';
  const records={mainlines:[reference],snapshots:[row('dev',9,'development'),row('trial',8,'experiment'),
    row('review',7,'pr'),row('before',2,'mainline',other),normalizeSnapshot(failed),row('passed',4),
    row('legacy',5,null)],issues:[]};
  const select=query=>selectQualityRuns(records,repository,new URLSearchParams(query));
  assert.equal(select().current.runId,'latest');
  assert.equal(select().current.files[0].success,false);
  assert.equal(select().prior.runId,'passed');
  assert.equal(select('kind=development').prior.runId,'latest');
  assert.equal(previousFor(row('early-dev',5,'development'),records).runId,'passed');
  assert.equal(select('run=trial').prior,undefined);
  assert.equal(select('run=before').current.runId,'before');
  assert.equal(select('kind=pr&run=latest').status,'invalid');
  assert.equal(select('kind=mainline&kind=all').status,'invalid');
  assert.equal(select('run=latest&base=dev').invalidBase,true);
  assert.equal(select('kind=all').current.runId,'dev');
  assert.equal(scopedSnapshots(records)[0].runId,'latest');
  assert.equal(qualityPortfolio(records).projects[0].snapshot.runId,'latest');
  const advanced = row('moved',11,'mainline',other);
  records.snapshots.push(advanced);
  assert.equal(select().status,'stale');
  assert.equal(select().current,undefined);
  assert.equal(previousFor(row('feature',12,'development'),records).runId,'dev');
  records.snapshots.pop();
  records.mainlines=[{...reference,headSha:'c'.repeat(40)}];
  assert.equal(select().status,'missing');
  assert.equal(select().current,undefined);
  assert.deepEqual(qualityPortfolio(records).shared,[]);
  assert.equal(qualityPortfolio(records).missing[0].counts.mainline,3);
  assert.equal(select('run=latest').current.runId,'latest');
  records.mainlines=[{...reference,branch:'another'}];
  assert.equal(select().status,'missing');
  records.mainlines=[{repository,status:'unavailable'}];
  assert.equal(select().status,'unavailable');
  records.mainlines=[];
  assert.equal(select().status,'unverified');
  records.issues.push('unreadable');
  records.mainlines=[reference];
  assert.equal(select().status,'incomplete');
  assert.equal(select().reference,undefined);
});

test('主线回执必须检出稳定，旧记录不猜来源，CI 分片汇总不能声明为主线',()=>{
  const base=raw('candidate',3);
  for(const invalid of [{dirty:true},{checkoutChanged:true},{round:{kind:'mainline'}},
    {round:{kind:'bogus'}},{round:{kind:'mainline',branch:'x',observedAt:'today'}},
    {ci:{trigger:'merge_group',shards:1}},{catalog:{...base.catalog,repository:'local/app'}}]){
    assert.throws(()=>normalizeSnapshot({...base,...invalid}));
  }
  assert.throws(()=>normalizeSnapshot({...base,round:{...base.round,observedAt:at(2)}}));
  assert.equal(roundKind(row('older',3,null)),'legacy');
  for(const trigger of ['pull_request','approved_retest','merge_group']) {
    assert.equal(roundKind(normalizeSnapshot({...base,round:undefined,ci:{trigger,shards:1}})),'pr');
  }
  const ciRow = (trigger,n)=>normalizeSnapshot({...raw(trigger,n,null),ci:{trigger,shards:1}});
  assert.equal(previousFor(ciRow('merge_group',6),{snapshots:[ciRow('pull_request',5)]}),undefined);
  const current=row('dev',6,'development');
  const unrelated=row('topic',5,'development');
  unrelated.round.branch='other';
  assert.equal(previousFor(current,{snapshots:[unrelated,row('future',7),row('old',3,'development')]}).runId,'old');
});

test('主线采集前后都回读远程，拒绝中途漂移，刷新失败清除原来的可用状态',async t=>{
  const dir=temp(t), root=join(dir,'root'), center=join(dir,'center');
  const git=(...args)=>execFileSync('git',args,{cwd:dir,stdio:'pipe'});
  git('init','-q','--initial-branch=topic','root');
  git('-C',root,'remote','add','origin','https://github.com/'+repository+'.git');
  git('-C',root,'-c','user.name=fixture','-c','user.email=test@example.org','commit','--allow-empty','-qm','sample');
  const original=checkout(root);
  const location=join(dir,'advertisement');
  const answer=sha=>writeFileSync(location,'ref: refs/heads/stable/v1\tHEAD\n'+sha+'\tHEAD\n');
  const exec=execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const previousPath=process.env.PATH;
  t.after(()=>{ process.env.PATH=previousPath; });
  writeFileSync(join(dir,'git'),'#!/bin/sh\nif [ "$1" = ls-remote ]; then cat "$(dirname "$0")/advertisement"; exit $?; fi\nexec "'+exec+'" "$@"\n',{mode:0o700});
  process.env.PATH=dir+':'+previousPath;
  answer(original.headSha);
  const ref=await refreshMainline({root,directory:center});
  assert.equal(ref.branch,'stable/v1');
  assert.equal((await beginRound(root,original)).kind,'development');
  const round=await beginRound(root,original,'mainline',center);
  assert.equal(round.branch,'stable/v1');
  await finishRound(root,original,round,center);
  const current = async ()=>(await readQualityRecords(center)).mainlines[0];
  assert.equal((await current()).observedAt,round.observedAt);
  writeFileSync(location,'ref: refs/heads/new-default\tHEAD\n'+original.headSha+'\tHEAD\n');
  await assert.rejects(finishRound(root,original,round,center),/主线发生变化/);
  assert.equal((await current()).branch,'new-default');
  answer(other);
  await assert.rejects(finishRound(root,original,round,center),/主线发生变化/);
  assert.equal((await current()).headSha,other);
  await assert.rejects(beginRound(root,original,'mainline',center),/不一致/);
  rmSync(location);
  await assert.rejects(finishRound(root,original,round,center),/核对失败/);
  assert.equal((await current()).status,'unavailable');
  assert.equal((await current()).headSha,null);
  assert.equal((await refreshMainline({root,directory:center})).status,'unavailable');
  assert.equal((await readQualityRecords(center)).mainlines[0].headSha,null);
});

test('快照目录最后一个名额由并发发布独占，整批超额拒绝，满额重放仍幂等',async t=>{
  const root=temp(t), directory=join(root,'center');
  const save=(input,bind=false)=>{
    const report=join(root,input.runId+'.json');
    const json=JSON.stringify(input);
    writeFileSync(report,json);
    const options=bind ? {'delivery-digest':createHash('sha256').update(json).digest('hex')} : {};
    return importRecords({directory,report,...options},()=>{});
  };
  const original=raw('original',1);
  await save(original);
  const [file]=readdirSync(directory);
  await writeMainline(directory,reference);
  for (let i=0;i<197;i++) writeFileSync(join(directory,i+'.json'),JSON.stringify(row('history-'+i,2)));
  const ci={trigger:'merge_group',shards:1,delivery:{repository,event:'merge_group',headSha,baseSha:other,
    testedSha:headSha,runId:'1234',attempt:1}};
  await assert.rejects(save({...raw('pair',3,null),ci},true),/先归档/);
  assert.equal(readdirSync(directory).length,199);
  const results=await Promise.allSettled([save(raw('race-a',4)),save(raw('race-b',4))]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.match(results.find(result=>result.status==='rejected').reason.message,/先归档/);
  await assert.rejects(writeMainline(directory,{...reference,repository:'acme/peer'}),/先归档/);
  await save(original);
  const legacy=createHash('sha256').update(repository+'/'+original.runId).digest('hex')+'.json';
  renameSync(join(directory,file),join(directory,legacy));
  await save(original);
  await assert.rejects(save({...original,headSha:other}),/已有不同内容/);
  await writeMainline(directory,{repository,status:'unavailable',observedAt:at(11)});
  const records=await readQualityRecords(directory);
  assert.equal(readdirSync(directory).length,200);
  assert.equal(records.mainlines[0].status,'unavailable');
  assert.equal(records.snapshots.length,199);
  assert.deepEqual(records.issues,[]);
});

test('快照总字节到顶后保留已有报告，主线按替换差额计费且核对失败仍撤销旧基准',async t=>{
  const root=temp(t), directory=join(root,'center'), report=join(root,'report.json');
  await writeMainline(directory,reference);
  const pointerSize=readFileSync(join(directory,readdirSync(directory)[0])).length;
  for (let i=0;i<16;i++) {
    const body=JSON.stringify(row('history-'+i,1));
    const size=2 ** 20 - (i===0 ? pointerSize : 0);
    writeFileSync(join(directory,i+'.json'),body+' '.repeat(size-Buffer.byteLength(body)));
  }
  writeFileSync(report,JSON.stringify(raw('extra',2)));
  await assert.rejects(importRecords({directory,report},()=>{}),/先归档/);
  await writeMainline(directory,{...reference,headSha:other,observedAt:at(11)});
  assert.equal((await readQualityRecords(directory)).mainlines[0].headSha,other);
  await writeMainline(directory,{repository,status:'unavailable',observedAt:at(12)});
  assert.equal((await readQualityRecords(directory)).mainlines[0].status,'unavailable');
  await writeMainline(directory,{...reference,observedAt:at(13)});
  await assert.rejects(writeMainline(directory,{...reference,branch:'longer-new-default',observedAt:at(14)}),/先归档.*撤销/);
  const records=await readQualityRecords(directory);
  assert.equal(records.mainlines[0].status,'unavailable');
  assert.equal(records.snapshots.length,16);
  assert.deepEqual(records.issues,[]);
});
