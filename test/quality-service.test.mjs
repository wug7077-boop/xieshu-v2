import assert from 'node:assert/strict';
import {execFile,execFileSync,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {openProjectStore} from '../src/control/project-store.mjs';
import {startXieshuDaemon} from '../src/control/orchestrator/daemon.mjs';
import {once} from 'node:events';
import {Context} from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as quality from '@xieshu-v2/quality-center';
import {withLease} from '@xieshu-v2/quality-runtime/files';
import {readServiceStatus,statusFile} from '@xieshu-v2/quality-runtime/status';
import {serviceCommand} from '../scripts/quality/service.mjs';
import {readPolicy} from '../src/control/quality-policy.mjs';
import {launchQualityPass,startQualityPatrol} from '../src/control/quality-patrol.mjs';
import {readQualityRecords} from '@xieshu-v2/quality-center/records';

const exec=promisify(execFile);
const cli=fileURLToPath(new URL('../scripts/quality/cli.mjs',import.meta.url));
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'patrol-private-'));
  const registry=join(home,'registry.sqlite'),directory=join(home,'center'),config=join(home,'projects.json');
  const store=openProjectStore(registry);
  store.put({profile:{repository:'acme/one',baseBranch:'main'},state:'active',private:'local-token'});
  store.close();
  writeFileSync(config,JSON.stringify({schemaVersion:1,projects:[]}));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  async function service(action,...args) {
    const {stdout}=await exec(process.execPath,[cli,'service',action,'--registry',registry,...args],{cwd:home});
    return JSON.parse(stdout);
  }
  const reject=(...args)=>assert.rejects(service(...args),{code:2});
  const configure=(...args)=>service('configure','--config',config,'--directory',directory,...args);
  return {registry,directory,home,config,service,reject,configure};
}

async function until(check) {
  const limit=Date.now()+15_000;
  while (Date.now()<limit) {
    const row=await check();
    if (row) return row;
    await delay(40);
  }
  assert.fail('等待巡检状态超时');
}

test('常驻巡检须明确配置和启用，停用及移除仅影响本机策略，拒绝越权参数',async t=>{
  const {service,reject,configure,registry,directory,config,home}=fixture(t);
  assert.equal((await service('status')).phase,'unconfigured');
  assert.equal(existsSync(directory),false);
  await assert.rejects(service('start'),{code:2,stderr:/配置/});
  for (const args of [['--mode','retest'],['--interval','0'],['--timeout','0'],['--retest-after','30'],
    ['--mode','collect'],['--config',config,'--config',config],['--command','sh']]) {
    await reject('configure','--directory',directory,...args);
  }
  const row=await configure();
  assert.deepEqual([row.enabled,row.phase,row.mode,row.interval],[false,'stopped','refresh',30]);
  assert.equal((await service('start')).phase,'pending');
  assert.equal((await service('start')).phase,'pending');
  await reject('configure','--directory',directory);
  await reject('remove');
  await reject('start','--mode','collect');
  const state=(await readQualityRecords(directory)).service;
  assert.equal(state.phase,'pending');
  assert.doesNotMatch(JSON.stringify(state),/patrol-private|registry.sqlite|local-token|projects.json/);
  const other=join(home,'other.sqlite');
  openProjectStore(other).close();
  await assert.rejects(serviceCommand('configure',{registry:other,directory,config}),/其他|占用/);
  assert.equal((await service('stop')).phase,'stopped');
  await reject('run-now');
  writeFileSync(join(directory,'keep.txt'),'evidence');
  assert.equal((await service('remove')).phase,'unconfigured');
  assert.equal(readFileSync(join(directory,'keep.txt'),'utf8'),'evidence');
  assert.ok(existsSync(registry));
  assert.equal((await readQualityRecords(directory)).service,undefined);
});

test('统一守护进程动态接管巡检，重启沿用到期时间，立即核对不重复，停止后不再采集',async t=>{
  const {registry,directory,service,configure}=fixture(t);
  const open=()=>startXieshuDaemon({filename:registry,port:0,qualityPollMs:40});
  let daemon=await open();
  t.after(()=>daemon?.close());
  assert.equal(existsSync(directory),false);
  await configure('--interval','15','--offline');
  await service('start');
  const finished=async n=>until(async()=>{
    const row=(await readQualityRecords(directory)).service;
    return row?.phase==='waiting' && row.attempts.length===n && row;
  });
  const first=await finished(1);
  assert.equal(first.attempts[0].result,'review');
  assert.ok(first.heartbeatAt && first.lastCompletedAt);
  assert.equal(Date.parse(first.nextDueAt)-Date.parse(first.attempts[0].finishedAt),15*60000);
  assert.equal((await readQualityRecords(directory)).monitor.projects[0].status,'unconfigured');
  assert.ok(existsSync(join(directory,'index.html')));
  await daemon.close();
  daemon=null;
  assert.equal((await service('status')).phase,'offline');
  daemon=await open();
  assert.equal((await finished(1)).nextDueAt,first.nextDueAt);
  // A result can be visible just before the publisher releases its lease.
  // Start the CLI in that window without blocking the daemon's event loop.
  let requested;
  await withLease(registry+'.quality-patrol.lock',async()=>{
    requested=service('run-now');
  },{retries:100});
  assert.equal((await requested).phase,'pending');
  await finished(2);
  assert.equal((await service('stop')).phase,'stopped');
  await delay(170);
  assert.equal((await readQualityRecords(directory)).monitor.history.length,2);
  assert.equal((await service('status')).phase,'stopped');
});

test('测试中心轻量巡检入口只读且脱敏，丢失心跳、离线与未接管不冒充在线',async t=>{
  const {registry,directory,configure,service}=fixture(t);
  const ctx=new Context();
  t.after(()=>ctx.fiber.dispose());
  await ctx.plugin(WebServer,{host:'127.0.0.1',port:0});
  await ctx.plugin(quality,{directory});
  const url=ctx.webServer.getOrigin()+'/xieshu/quality/api/patrol';
  const get=async()=>{
    const r=await fetch(url);
    assert.equal(r.status,200);
    assert.equal(r.headers.get('cache-control'),'no-store');
    return r.json();
  };
  assert.deepEqual(await get(),{});
  for (const [query,opts,status] of [['?root=/tmp',{},400],['',{method:'POST'},405],
    ['',{headers:{origin:'https://example.org'}},403],['',{method:'HEAD'},200]]) {
    assert.equal((await fetch(url+query,opts)).status,status);
  }
  const {servicePanel}=await import('../packages/quality-center/client/portfolio.js');
  await configure();
  await service('start');
  const file=statusFile(directory);
  const data=JSON.parse(readFileSync(file,'utf8'));
  assert.match(servicePanel((await get()).service),/等待守护进程接管/);
  const past=new Date(Date.now()-120000).toISOString();
  const attempt={startedAt:past,finishedAt:past,result:'failed',secret:'fake-test-token'};
  writeFileSync(file,JSON.stringify({...data,registry,phase:'waiting',heartbeatAt:past,attempts:[attempt]}));
  const reply=await get();
  assert.deepEqual(Object.keys(reply),['service']);
  assert.doesNotMatch(JSON.stringify(reply),/fake-test-token|binding|registry|patrol-private/);
  assert.equal(reply.service.phase,'stale');
  assert.match(servicePanel(reply.service),/心跳已过期/);
  assert.match(servicePanel(reply.service),/用例.*失败/);
  assert.match(servicePanel(reply.service,true),/离线快照/);
  assert.doesNotMatch(servicePanel(reply.service,true),/刷新记录/);
  assert.match(servicePanel(reply.service,false,true),/刷新记录/);
  assert.equal((await readPolicy(registry)).status.phase,'pending');
  writeFileSync(file,JSON.stringify({...data,attempts:[{...attempt,result:'<img>'}]}));
  assert.deepEqual(await get(),{service:{invalid:true}});
  rmSync(file);
  symlinkSync(registry,file);
  assert.deepEqual(await get(),{service:{invalid:true}});
});

test('巡检按完成时间调度，不积压触发，运行故障退避与用例失败分开记录',async t=>{
  const {registry,directory,config}=fixture(t);
  const command=action=>serviceCommand(action,{registry,directory,config,interval:'5'});
  await command('configure');
  await command('start');
  let time=Date.now()+1000;
  const handles=[];
  const launch=()=>{
    const {promise:done,resolve}=Promise.withResolvers();
    handles.push(resolve);
    return {done,abort:resolve};
  };
  const patrol=startQualityPatrol({registry,now:()=>time,launch,pollMs:60000});
  t.after(()=>patrol.close());
  await patrol.poll();
  assert.equal(handles.length,1);
  await Promise.all([command('run-now'),command('run-now'),patrol.poll()]);
  time+=600000;
  await patrol.poll();
  assert.equal(handles.length,1);
  const complete=async result=>{
    handles.at(-1)(result);
    await patrol.poll();
    return (await readPolicy(registry)).status;
  };
  const first=await complete('ready');
  assert.equal(Date.parse(first.nextDueAt)-time,300000);
  for (const [index,mins] of [1,2,4,5].entries()) {
    const next=Date.parse((await readPolicy(registry)).status.nextDueAt);
    time=next-1;
    await patrol.poll();
    assert.equal(handles.length,index+1);
    time++;
    await patrol.poll();
    const failed=await complete('timeout');
    assert.equal(failed.lastCompletedAt,first.lastCompletedAt);
    assert.equal(failed.failures,index+1);
    assert.equal(failed.phase,'retrying');
    assert.equal(Date.parse(failed.nextDueAt)-time,mins*60000);
  }
  time=Date.parse((await readPolicy(registry)).status.nextDueAt);
  await patrol.poll();
  const last=await complete('failed');
  assert.equal(last.phase,'waiting');
  assert.equal(last.failures,0);
  assert.equal(last.lastCompletedAt,new Date(time).toISOString());
  for (let i=0;i<7;i++) {
    await command('run-now');
    await patrol.poll();
    await complete('review');
  }
  assert.equal((await readPolicy(registry)).status.attempts.length,10);
  await command('run-now');
  await patrol.poll();
  await command('stop');
  assert.equal((await readPolicy(registry)).status.phase,'stopping');
  await patrol.poll();
  await patrol.poll();
  const stopped=await command('status');
  assert.equal(stopped.phase,'stopped');
  assert.equal(stopped.attempts[0].result,'cancelled');
  assert.equal(stopped.nextDueAt,null);
});

test('策略损坏或目录掉线不阻塞停用，恢复后不意外重启，移除不删除报告',async t=>{
  const {registry,directory,config}=fixture(t);
  const command=action=>serviceCommand(action,{registry,directory,config});
  await command('configure');
  await command('start');
  const policy=registry+'.quality-patrol';
  const save=readFileSync(policy);
  chmodSync(policy,0o644);
  await assert.rejects(command('status'),/权限/);
  chmodSync(policy,0o600);
  writeFileSync(policy,'{"path":"sensitive-location",');
  const warnings=[];
  const patrol=startQualityPatrol({registry,pollMs:60000,launch:()=>assert.fail(),onWarning:()=>warnings.push('warn')});
  t.after(()=>patrol.close());
  await patrol.poll();
  await patrol.poll();
  assert.equal(warnings.length,1);
  writeFileSync(policy,save);
  rmSync(directory,{recursive:true});
  assert.equal((await command('stop')).phase,'stopped');
  await patrol.poll();
  assert.equal((await command('status')).enabled,false);
  assert.equal((await command('remove')).phase,'unconfigured');
  assert.ok(existsSync(registry));
  assert.ok(!existsSync(directory));
});

function project(t,{home,config}) {
  const root=join(home,'one');
  mkdirSync(root);
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');
  git('remote','add','origin','https://github.com/acme/one.git');
  writeFileSync(join(root,'value.mjs'),'export const value=42;');
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'test/one.test.mjs'),[
    "import {test} from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import {value} from '../value.mjs';",
    "test('answer',()=>{assert.equal(value,42);assert.equal(process.env.XIESHU_PRIVATE_SENTINEL,undefined);});",
  ].join('\n'));
  const catalog={schemaVersion:1,repository:'acme/one',sourceSha:'a'.repeat(40),adapter:'node',
    components:[{id:'answer',title:'结果',responsibility:'返回计算结果',paths:['value.mjs']}],
    behaviors:[{id:'read',version:1,feature:'返回结果',variant:'normal',expect:'数值为 42',componentIds:['answer'],interfaces:[]}],
    cases:[{id:'answer',name:'answer',level:'L1',file:'test/one.test.mjs',behaviorIds:['read']}]};
  writeFileSync(join(root,'catalog.json'),JSON.stringify(catalog));
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','fixture');
  const sha=git('rev-parse','HEAD');
  const gitBin=execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  writeFileSync(join(home,'git'),[
    '#!/bin/sh','base=$(dirname "$0")',
    'if [ "$1" = ls-remote ]; then',
    '  if [ -f "$base/slow" ]; then echo $$ > "$base/running"; sleep 25; fi',
    '  printf "ref: refs/heads/main\\tHEAD\\n'+sha+'\\tHEAD\\n"; exit 0',
    'fi',
    'if [ "$2" = status ]; then touch "$base/checked-status"; fi',
    'exec "'+gitBin+'" "$@"','',
  ].join('\n'),{mode:0o700});
  const oldPath=process.env.PATH;
  const secret=process.env.XIESHU_PRIVATE_SENTINEL;
  process.env.PATH=home+':'+oldPath;
  process.env.XIESHU_PRIVATE_SENTINEL='must-stay-local';
  t.after(()=>{
    process.env.PATH=oldPath;
    if (secret===undefined) delete process.env.XIESHU_PRIVATE_SENTINEL;
    else process.env.XIESHU_PRIVATE_SENTINEL=secret;
  });
  const settings=JSON.stringify({schemaVersion:1,projects:[{repository:'acme/one',root:'one',catalog:'one/catalog.json'}]});
  writeFileSync(config,settings);
  return {settings,sha};
}

test('常驻采集逐轮核对授权和名册，损坏配置不覆盖旧结果，新增与停管项目自动反映',async t=>{
  const f=fixture(t);
  const {registry,home,config,directory}=f;
  const {settings,sha}=project(t,f);
  const command=(action,options)=>serviceCommand(action,{registry,config,directory,...options});
  await command('configure');
  await command('start');
  const patrol=startQualityPatrol({registry,pollMs:40});
  t.after(()=>patrol.close());
  const wait=async n=>until(async()=>{
    const row=await readServiceStatus(directory);
    return row?.attempts?.length===n && !row.startedAt && row;
  });
  assert.equal((await wait(1)).attempts[0].result,'review');
  assert.ok(!existsSync(join(home,'checked-status')));
  assert.equal((await readQualityRecords(directory)).snapshots.length,0);
  await command('stop');
  await command('configure',{mode:'collect','retest-after':'60'});
  await command('start');
  const first=await wait(1);
  assert.equal(first.attempts[0].result,'review');
  const records=await readQualityRecords(directory);
  assert.equal(records.snapshots[0]?.headSha,sha);
  assert.equal(records.monitor.projects[0].passed,1);
  assert.equal(records.monitor.projects[0].action,'collected');
  writeFileSync(config,'secret-invalid-configuration');
  await command('run-now');
  const error=await wait(2);
  assert.equal(error.attempts[0].result,'config');
  assert.equal(error.lastCompletedAt,first.lastCompletedAt);
  assert.deepEqual((await readQualityRecords(directory)).monitor,records.monitor);
  writeFileSync(config,settings);
  await command('run-now');
  assert.equal((await wait(3)).failures,0);
  assert.equal((await readQualityRecords(directory)).monitor.projects[0].action,'reused');
  const store=openProjectStore(registry);
  store.put({profile:{repository:'acme/one',baseBranch:'main'},state:'inactive'});
  store.put({profile:{repository:'acme/two',baseBranch:'main'},state:'active'});
  store.close();
  await command('run-now');
  await wait(4);
  const changed=await readQualityRecords(directory);
  assert.deepEqual(changed.monitor.projects.map(p=>p.status),['unconfigured','inactive']);
  assert.equal(changed.snapshots.length,1);
  await command('stop');
});

test('常驻执行超时和主动停止都会终止子进程，下一轮自动恢复巡检锁',async t=>{
  const f=fixture(t);
  const {registry,home,config,directory}=f;
  project(t,f);
  const command=action=>serviceCommand(action,{registry,config,directory});
  const slow=join(home,'slow'),running=join(home,'running');
  writeFileSync(slow,'');
  await command('configure');
  await command('start');
  let calls=0;
  const patrol=startQualityPatrol({registry,pollMs:40,launch:policy=>
    launchQualityPass(policy,{timeoutMs:++calls===1 ? 1500 : 15000})});
  t.after(()=>patrol.close());
  const wait=phase=>until(async()=>{
    const row=await readServiceStatus(directory);
    return row?.phase===phase && row;
  });
  const error=await wait('retrying');
  assert.equal(error.attempts[0].result,'timeout');
  assert.equal(error.lastCompletedAt,null);
  rmSync(running,{force:true});
  await command('run-now');
  await until(()=>existsSync(running));
  assert.equal((await command('stop')).phase,'stopping');
  const stopped=await wait('stopped');
  assert.equal(stopped.attempts[0].result,'cancelled');
  assert.equal((await readQualityRecords(directory)).monitor,undefined);
  rmSync(slow);
  await command('start');
  const resumed=await wait('waiting');
  assert.equal(resumed.attempts[0].result,'review');
  assert.equal((await readQualityRecords(directory)).monitor.history.length,1);
  assert.equal(existsSync(join(directory,'.quality-sync.lock')),false);
  await command('stop');
});

test('进程异常退出后只回收可证明失主的锁，不覆盖活跃、旧格式或不明锁',async t=>{
  const {home}=fixture(t);
  const lock=join(home,'lease');
  const script="import {withLease} from '"+import.meta.resolve('@xieshu-v2/quality-runtime/files')+"';"+
    "await withLease(process.argv[1],()=>{process.send('ready');return new Promise(()=>setInterval(()=>{},10000));});";
  const child=spawn(process.execPath,['--input-type=module','-e',script,lock],{stdio:['ignore','ignore','pipe','ipc']});
  t.after(()=>child.kill('SIGKILL'));
  await once(child,'message');
  const acquire=()=>withLease(lock,async()=>'ok');
  await assert.rejects(acquire(),{code:'QUALITY_BUSY'});
  const exited=once(child,'exit');
  child.kill('SIGKILL');
  await exited;
  assert.equal(await acquire(),'ok');
  writeFileSync(lock,'old');
  await assert.rejects(acquire(),{code:'QUALITY_BUSY'});
  assert.equal(readFileSync(lock,'utf8'),'old');
  rmSync(lock);
  mkdirSync(lock);
  await assert.rejects(acquire(),{code:'QUALITY_BUSY'});
  const unknown=child.pid+'-'+'-'.repeat(36);
  writeFileSync(join(lock,unknown),'');
  await assert.rejects(acquire(),{code:'QUALITY_BUSY'});
  assert.deepEqual(readdirSync(lock),[unknown]);
});

async function claimInChild(t,registry) {
  const script="import {startQualityPatrol} from '"+new URL('../src/control/quality-patrol.mjs',import.meta.url)+"';"+
    "startQualityPatrol({registry:process.argv[1],launch(){process.send('claimed');return {done:new Promise(()=>setInterval(()=>{},10000)),abort(){}};}});";
  const child=spawn(process.execPath,['--input-type=module','-e',script,registry],{stdio:['ignore','ignore','pipe','ipc']});
  t.after(()=>child.kill('SIGKILL'));
  await once(child,'message');
  return async()=>{
    const gone=once(child,'exit');
    child.kill('SIGKILL');
    await gone;
  };
}

test('守护进程退出后直接停用也保留一次中断，已申请停用的任务记为取消',async t=>{
  const {registry,config,directory}=fixture(t);
  const command=action=>serviceCommand(action,{registry,config,directory});
  await command('configure');
  for (const reason of ['interrupted','cancelled']) {
    await command('start');
    const crash=await claimInChild(t,registry);
    const running=await command('status');
    if (reason==='cancelled') assert.equal((await command('stop')).phase,'stopping');
    await crash();
    const stopped=await command('stop');
    assert.equal(stopped.phase,'stopped');
    assert.equal(stopped.nextDueAt,null);
    assert.equal(stopped.lastCompletedAt,null);
    assert.equal(stopped.attempts.length,running.attempts.length+1);
    assert.equal(stopped.attempts[0].result,reason);
    assert.equal(stopped.attempts[0].startedAt,running.startedAt);
    assert.deepEqual(stopped.attempts.slice(1),running.attempts);
    assert.deepEqual(await command('stop'),stopped);
    assert.deepEqual(await readServiceStatus(directory),stopped);
  }
});

test('并行守护实例只认一位执行者，退出后回收失主任务并保留中断记录',async t=>{
  const {registry,config,directory}=fixture(t);
  const command=action=>serviceCommand(action,{registry,config,directory});
  await command('configure');
  await command('start');
  const crash=await claimInChild(t,registry);
  let launches=0;
  let time=Date.now();
  const open=()=>startQualityPatrol({registry,pollMs:60000,now:()=>time,launch(){
    launches++;
    return {done:Promise.resolve('ready'),abort(){}};
  }});
  const patrol=open();
  t.after(()=>patrol.close());
  await patrol.poll();
  assert.equal(launches,0);
  await crash();
  await patrol.poll();
  const interrupted=await readServiceStatus(directory);
  assert.equal(interrupted.attempts[0].result,'interrupted');
  assert.equal(interrupted.phase,'retrying');
  assert.equal(launches,0);
  time+=60000;
  await patrol.poll();
  await patrol.poll();
  assert.equal(launches,1);
  const other=open();
  await other.poll();
  await other.close();
  assert.equal((await readPolicy(registry)).status.phase,'waiting');
  await command('stop');
});

test('存档接近限额提前提示，满额巡检指出归档需求，不删除既有证据',async t=>{
  const f=fixture(t);
  const {registry,config,directory}=f;
  project(t,f);
  const command=action=>serviceCommand(action,{registry,config,directory});
  await command('configure');
  for (let n=0;n<180;n++) writeFileSync(join(directory,n+'.json'),'{}');
  const {capacity}=await readQualityRecords(directory);
  assert.equal(capacity.count,180);
  assert.equal(capacity.maxCount,200);
  assert.equal(capacity.state,'near');
  const {capacityNotice}=await import('../packages/quality-center/client/portfolio.js');
  assert.match(capacityNotice(capacity),/接近上限.*180.*200/);
  for (let n=180;n<200;n++) writeFileSync(join(directory,n+'.json'),'{}');
  await command('start');
  const patrol=startQualityPatrol({registry,pollMs:40});
  t.after(()=>patrol.close());
  await until(async()=>(await readServiceStatus(directory)).phase==='retrying');
  const full=await readQualityRecords(directory);
  assert.equal(full.capacity.state,'full');
  assert.match(capacityNotice(full.capacity),/已达上限.*归档/);
  assert.equal(full.service.attempts[0].result,'storage');
  assert.equal(readdirSync(directory).filter(file=>file.endsWith('.json')).length,200);
  assert.equal(readFileSync(join(directory,'0.json'),'utf8'),'{}');
  await command('stop');
});
