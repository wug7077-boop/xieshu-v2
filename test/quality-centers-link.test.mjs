import assert from 'node:assert/strict';
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {businessBaselineFile,normalizeBusinessBaseline,readQualityRecords,writeMainline} from '@xieshu-v2/quality-center/records';
import qualityProfile from '../profiles/dsh/quality.json' with {type:'json'};
import {startWorkbenchHost} from '../scripts/quality/workbench-host.mjs';

async function setup(t) {
  const host = await startWorkbenchHost(qualityProfile);
  t.after(host.dispose);
  const directory = join(host.repository,'center');
  await mkdir(directory);
  const quality = host.origin + '/xieshu/quality/';
  const governance = host.origin + '/xieshu/repo-governance/';
  const endpoint = quality + 'api/summary';
  const read = async repository => {
    const response = await fetch(endpoint + '?' + new URLSearchParams({repository}));
    assert.equal(response.status,200);
    return response.json();
  };
  return {...host,quality,governance,endpoint,read,
    verify:(repository,headSha,branch='main') => writeMainline(directory,{repository,branch,headSha,
      observedAt:'2026-12-03T00:00:00.000Z',status:'verified'}),
    put:(name,data) => writeFile(join(directory,name),JSON.stringify(data))};
}

async function fixture() {
  const catalog = JSON.parse(await readFile(new URL('../examples/quality/python/quality.json',import.meta.url)));
  catalog.repository = 'acme/temperature';
  const report = {schemaVersion:1,mode:'project-report',catalog,headSha:'a'.repeat(40),runId:'two',
    round:{kind:'mainline',branch:'main',observedAt:'2026-12-02T00:00:00.000Z'},
    startedAt:'2026-12-02T00:00:00.000Z',dirty:false,checkoutChanged:false,runtime:'Python',catalogDigest:'b'.repeat(64),
    files:[{file:catalog.cases[0].file,success:true,results:catalog.cases.map(({id})=>({id,status:'pass'}))}]};
  const requirements = catalog.behaviors.map(({id,version,expect,componentIds,interfaces}) => ({
    behaviorId:id,version,expect,componentIds,interfaces,
    caseIds:catalog.cases.filter(c=>c.behaviorIds.includes(id)).map(c=>c.id),
  }));
  const baseline = {schemaVersion:1,mode:'business-baseline',version:1,repository:catalog.repository,
    sourceSha:report.headSha,cases:catalog.cases,features:[
      {id:'read',title:'温度采集',impact:'读数失真',priority:'critical',requirements},
    ]};
  return {report,baseline,repository:catalog.repository};
}

test('双中心仅在同宿主装配期间显示互查入口，卸载或重装只改变本机可用性',async t=>{
  const {quality,governance,mount,fibers} = await setup(t);
  const html = async url => (await fetch(url)).text();
  const q = '@xieshu-v2/quality-center', g = '@xieshu-v2/repo-governance';
  assert.doesNotMatch(await html(quality),/data-governance-url/);
  const board='@xieshu-v2/orchestration-board';
  assert.doesNotMatch(await html(quality),/data-orchestration-url/);
  await mount(board);
  assert.match(await html(quality),/data-orchestration-url="\/xieshu\/orchestration\/"/);
  await fibers.get(board).dispose();
  assert.doesNotMatch(await html(quality),/data-orchestration-url/);
  await mount(g);
  assert.match(await html(quality),/data-governance-url="\/xieshu\/repo-governance\/"/);
  assert.match(await html(governance),/data-quality-url="\/xieshu\/quality\/"/);
  await fibers.get(q).dispose();
  assert.doesNotMatch(await html(governance),/data-quality-url/);
  assert.equal((await fetch(quality+'api/summary?repository=acme%2Fa')).status,404);
  await mount(q);
  assert.match(await html(governance),/data-quality-url=/);
  await fibers.get(g).dispose();
  assert.doesNotMatch(await html(quality),/data-governance-url/);
});

test('只读摘要只认指定仓库最新轮次，保留核对上下文，损坏新版基线不沿用旧绿灯',async t=>{
  const {put,read,verify} = await setup(t);
  const {report,baseline,repository} = await fixture();
  await put('else.json',{...report,catalog:{...report.catalog,repository:'another/private'},
    startedAt:'2026-12-02T00:00:00.000Z',runId:'private'});
  const empty = await read(repository);
  assert.equal(empty.repository,repository);
  assert.equal(empty.hasReports,false);
  assert.equal(empty.available,false);
  assert.equal(empty.summary,null);
  await put('one.json',{...report,runId:'one',startedAt:'2026-12-01T00:00:00.000Z'});
  await put('two.json',report);
  await put('newer.json',{...report,runId:'dev',round:{kind:'development',branch:'feature'},
    startedAt:'2026-12-03T00:00:00.000Z'});
  const unverified = await read(repository);
  assert.equal(unverified.status,'unverified');
  assert.equal(unverified.runId,undefined);
  await verify(repository,report.headSha);
  const noBaseline = await read(repository);
  assert.equal(noBaseline.runId,'two');
  assert.equal(noBaseline.available,false);
  assert.equal(noBaseline.summary,null);
  await put(businessBaselineFile(baseline),normalizeBusinessBaseline(baseline));
  const current = await read(repository);
  assert.equal(current.available,true);
  assert.equal(current.status,'ready');
  assert.equal(current.runId,'two');
  assert.equal(current.mainline.headSha,report.headSha);
  assert.equal(current.counts.development,1);
  assert.equal(current.previousRunId,'one');
  assert.equal(current.summary.criticalPassed,1);
  assert.equal(current.headSha,report.headSha);
  assert.equal(current.catalogDigest,report.catalogDigest);
  assert.equal(current.baseline.version,1);
  assert.match(current.baseline.digest,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(current),/private|温度采集|componentIds|"cases"|"features"/);
  await put(businessBaselineFile({...baseline,version:2}),{invalid:true});
  const broken = await read(repository);
  assert.equal(broken.issues,1);
  assert.equal(broken.available,false);
  assert.equal(broken.summary,null);
});

test('双中心摘要拒绝缺失、重复、越界查询参数与写请求，不执行仓库脚本',async t=>{
  const {endpoint} = await setup(t);
  for (const query of ['', '?repository=', '?repo=acme/a', '?repository=../a', '?repository=acme/a/b',
    '?repository=acme/a&repository=acme/b', '?repository=acme/a&path=/tmp']) {
    assert.equal((await fetch(endpoint+query)).status,400,query);
  }
  const url = endpoint+'?repository=acme%2Fa';
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  assert.equal((await fetch(url,{headers:{origin:'https://example.org'}})).status,403);
  const head = await fetch(url,{method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
  assert.equal(head.headers.get('cache-control'),'no-store');
});

test('报告名册仅列各仓最新一次有效采集，含本地样例，基线独存不虚构已采集项目',async t=>{
  const {quality,put,verify} = await setup(t);
  const {report,baseline,repository} = await fixture();
  const url = quality+'api/projects';
  assert.equal((await fetch(url+'?repository=x/y')).status,400);
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  await put('baseline.json',baseline);
  assert.deepEqual(await (await fetch(url)).json(),{projects:[],issues:0});
  await verify(repository,report.headSha);
  const untested = (await (await fetch(url)).json()).projects;
  assert.equal(untested.length,1);
  assert.equal(untested[0].hasReports,false);
  assert.equal(untested[0].runId,undefined);
  await put('first.json',{...report,runId:'one',startedAt:'2026-12-01T00:00:00.000Z'});
  await put('last.json',report);
  await put('local.json',{...report,round:undefined,catalog:{...report.catalog,repository:'local/temperature'}});
  await put('dev.json',{...report,round:{kind:'development',branch:'topic'},runId:'dev',
    startedAt:'2026-12-04T00:00:00.000Z'});
  const data = await (await fetch(url)).json();
  assert.equal(data.issues,0);
  assert.equal(data.projects.length,2);
  const target = data.projects.find(p=>p.repository===repository);
  assert.equal(target.headSha,report.headSha);
  assert.equal(target.startedAt,report.startedAt);
  assert.equal(target.runId,'two');
  assert.equal(target.status,'ready');
  assert.equal(target.hasBaseline,true);
  assert.equal(target.counts.development,1);
  const local = data.projects.find(p=>p.repository==='local/temperature');
  assert.equal(local.hasBaseline,false);
  assert.equal(local.status,'local');
  assert.equal(local.hasReports,true);
  assert.equal(local.runId,undefined);
  assert.doesNotMatch(JSON.stringify(data),/catalog|cases|features|components|expect/);
  await put('bad.json',{invalid:true});
  const partial = await (await fetch(url)).json();
  assert.equal(partial.issues,1);
  assert.equal(partial.projects.find(p=>p.repository===repository).status,'incomplete');
  assert.ok(partial.projects.every(row=>!row.runId));
});

test('主线摘要与名册按项目隔离坏基线、坏指针及重复轮次，无法归属时暂停目录结论',async t=>{
  const {repository:root,quality,read,put,verify} = await setup(t);
  const directory = join(root,'center');
  const {report,baseline,repository} = await fixture();
  const peer = 'acme/elsewhere';
  await put('left.json',report);
  await put('right.json',{...report,catalog:{...report.catalog,repository:peer}});
  await put('left-business.json',baseline);
  await put('right-business.json',{...baseline,repository:peer});
  await verify(repository,report.headSha);
  const pointer = (await readdir(directory)).find(name=>name.startsWith('mainline-'));
  await verify(peer,report.headSha);
  const index = async ()=>(await fetch(quality+'api/projects')).json();
  const intact = await read(peer);
  assert.equal(intact.available,true);
  assert.equal((await read(repository)).available,true);
  const isolated = async n=>{
    const data = await index();
    assert.equal(data.issues,n);
    assert.equal(data.directoryIssues,0);
    assert.equal(data.projects.find(row=>row.repository===repository).status,'incomplete');
    assert.equal(data.projects.find(row=>row.repository===peer).runId,report.runId);
    const bad = await read(repository);
    assert.equal(bad.issues,n);
    assert.equal(bad.available,false);
    assert.equal(bad.runId,undefined);
    assert.deepEqual(await read(peer),intact);
  };
  const broken = join(directory,businessBaselineFile({...baseline,version:2}));
  await writeFile(broken,'{');
  await isolated(1);
  await rm(broken);
  await writeFile(join(directory,pointer),'{');
  await isolated(1);
  await verify(repository,report.headSha);
  await put('dupe.json',{...report,headSha:'b'.repeat(40)});
  await isolated(2);
  await rm(join(directory,'dupe.json'));
  await put('bad-report.json',{...report,runId:'invalid',files:'invalid'});
  await isolated(1);
  await writeFile(join(directory,'unknown.json'),'{');
  assert.equal((await index()).directoryIssues,1);
  assert.equal((await read(peer)).status,'incomplete');
  assert.equal((await read(peer)).issues,1);
  assert.equal((await read(repository)).issues,2);
});

test('留存评估绑定原基线和对照，重复发布不重复计数，跨仓、改分、换回执均拒绝',async t=>{
  const {repository:root,put,read,verify} = await setup(t);
  const directory = join(root,'center');
  const {report,baseline,repository} = await fixture();
  await verify(repository,report.headSha);
  await put('previous.json',{...report,startedAt:'2026-12-01T00:00:00.000Z',runId:'one'});
  await put('current.json',report);
  await put('v1.json',baseline);
  const records = () => readQualityRecords(directory);
  const result = spawnSync(process.execPath,['bin/xieshu.mjs','quality','business','--report',join(directory,'current.json'),
    '--previous',join(directory,'previous.json'),'--directory',directory],{encoding:'utf8'});
  assert.ok([0,1].includes(result.status),result.stderr);
  const original = JSON.parse(result.stdout);
  const query = join(root,'assessment.json');
  const publish = async value=>{
    await writeFile(query,JSON.stringify(value));
    execFileSync(process.execPath,['bin/xieshu.mjs','quality','publish','--assessment',query,'--directory',directory],
      {stdio:'pipe'});
  };
  for (const change of [{repository:'other/temperature'}, {headSha:'d'.repeat(40)}, {previousRunId:'two'},
    {previousHeadSha:'b'.repeat(40)}, {catalogDigest:'a'.repeat(64)}, {baseline:{...original.baseline,version:2}},
    {summary:{...original.summary,criticalPassed:0}}]) {
    await assert.rejects(publish({...original,...change}),/留存评估/);
  }
  for (const field of ['reportDigest','previousReportDigest']) {
    await assert.rejects(publish({...original,[field]:undefined}),/留存评估/);
  }
  await put('current.json',{...report,runtime:'changed before first publish'});
  await assert.rejects(publish(original),/留存评估/);
  await put('current.json',report);
  await publish(original);
  await publish(original);
  const updated = structuredClone(baseline);
  updated.version = 2;
  updated.features[0].requirements[0].expect += '，新增业务条件';
  await put('v2.json',updated);
  const view = await records();
  assert.equal(view.assessments.length,1);
  assert.equal(view.assessments[0].baseline.version,1);
  assert.equal(view.assessments[0].previousRunId,'one');
  assert.equal(view.assessments[0].summary.criticalPassed,1);
  assert.equal((await read(repository)).summary.criticalPassed,0);
  assert.equal(view.issues.length,0);
  await put('current.json',{...report,runtime:'another runtime'});
  const tampered = await records();
  assert.equal(tampered.assessments,undefined);
  assert.match(tampered.issues[0],/留存评估/);
});

test('远程主线已更新时，历史主线与同提交开发、验证及旧回执都不能补上主线报告',async t=>{
  const {quality,put,read,verify} = await setup(t);
  const {report,baseline,repository} = await fixture();
  const headSha = 'c'.repeat(40);
  await put('v1.json',baseline);
  await put('old.json',report);
  await put('dev.json',{...report,headSha,runId:'dev',round:{kind:'development',branch:'main'}});
  await put('pr.json',{...report,headSha,runId:'pr',round:undefined,ci:{trigger:'pull_request',shards:1}});
  await put('legacy.json',{...report,headSha,runId:'legacy',round:undefined});
  await put('experiment.json',{...report,headSha,runId:'trial',round:{kind:'experiment'}});
  await verify(repository,headSha);
  for (const item of [await read(repository),(await (await fetch(quality+'api/projects')).json()).projects[0]]) {
    assert.equal(item.status,'missing');
    assert.equal(item.runId,undefined);
    assert.equal(item.headSha,undefined);
    assert.equal(item.mainline.headSha,headSha);
    assert.equal(item.hasReports,true);
    for (const name of ['mainline','development','pr','legacy','experiment']) assert.equal(item.counts[name],1);
  }
  const missing = await read(repository);
  assert.equal(missing.available,false);
  assert.equal(missing.summary,null);
});

test('工作树不稳定的回执不能成为治理默认轮次或补成零失败',async t=>{
  const {put,read,verify} = await setup(t);
  const {report,baseline,repository} = await fixture();
  await verify(repository,report.headSha);
  await put('v1.json',baseline);
  for (const key of ['dirty','checkoutChanged']) {
    await put('unstable.json',{...report,[key]:true});
    const row = await read(repository);
    assert.equal(row.available,false);
    assert.equal(row.runId,undefined);
    assert.equal(row.summary,null);
  }
});
