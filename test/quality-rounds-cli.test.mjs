import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {writeMainline} from '@xieshu-v2/quality-center/records';

const cli = fileURLToPath(new URL('../scripts/quality/cli.mjs',import.meta.url));
const repository = 'acme/temperature';
const catalog = {...JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json',import.meta.url))),repository};
const date = day => '2026-12-' + String(day).padStart(2,'0') + 'T00:00:00.000Z';
const sha = 'a'.repeat(40);

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'quality-rounds-cli-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  function invoke(args,exit=0) {
    const result = spawnSync(process.execPath,[cli,...args,'--directory',dir],{encoding:'utf8',cwd:dir});
    assert.equal(result.status,exit,args.join(' ')+'\n'+result.stderr+result.stdout);
    return exit===2 ? result.stderr : JSON.parse(result.stdout);
  }
  function add(kind,runId,day,headSha=sha) {
    const file = join(dir,runId+'.json');
    const round = kind === 'mainline' ? {kind,branch:'trunk',observedAt:date(day)} :
      kind === 'legacy' ? undefined : {kind,branch:'topic'};
    writeFileSync(file,JSON.stringify({schemaVersion:1,mode:'project-report',catalog,
      headSha,runId,round,startedAt:date(day),dirty:false,checkoutChanged:false,
      catalogDigest:'c'.repeat(64),runtime:'Python',files:[{file:catalog.cases[0].file,
        success:true,results:catalog.cases.map(({id})=>({id,status:'pass'}))}]}));
    return file;
  }
  const point = (headSha,day) => writeMainline(dir,{repository,status:'verified',headSha,branch:'trunk',observedAt:date(day)});
  return {invoke,add,point};
}

test('CLI 总览默认对齐远端分支和提交，混合轮次及远端移位不能把旧绿灯当作主线回执',async t=>{
  const {invoke,add,point} = setup(t);
  add('mainline','trunk-a',1);
  add('development','feature',2);
  add('pr','review',3);
  add('experiment','trial',4);
  add('legacy','unclassified',5);
  const initial = invoke(['overview']);
  assert.deepEqual(initial.projects,[]);
  assert.equal(initial.missing[0].status,'unverified');
  await point(sha,6);
  const primary = invoke(['overview']);
  assert.equal(primary.kind,'mainline');
  assert.equal(primary.projects[0].runId,'trunk-a');
  assert.equal(primary.projects[0].branch,'trunk');
  assert.equal(primary.projects[0].mainline.headSha,sha);
  assert.deepEqual(primary.missing,[]);
  for (const [kind,id] of Object.entries({development:'feature',pr:'review',experiment:'trial',
    legacy:'unclassified',all:'unclassified'})) {
    const result = invoke(['overview','--kind',kind]);
    assert.equal(result.kind,kind);
    assert.equal(result.projects[0].runId,id);
    assert.equal(result.projects[0].kind,kind==='all'?'legacy':kind);
  }
  await point('b'.repeat(40),7);
  const missing = invoke(['overview']);
  assert.deepEqual(missing.projects,[]);
  assert.equal(missing.missing[0].repository,repository);
  assert.equal(missing.missing[0].status,'missing');
  assert.equal(missing.missing[0].mainline.headSha,'b'.repeat(40));
  assert.match(invoke(['overview','--kind','mainline','--kind','all'],2),/仅指定一次/);
  for (const kind of ['','bogus','__proto__']) assert.match(invoke(['overview','--kind',kind],2),/分类/);
});

test('CLI 对指定开发报告优先选择更早的主线回执，显式对照保留且不隐式混用试验',async t=>{
  const {invoke,add,point} = setup(t);
  add('mainline','trunk-a',1);
  const earlier = add('development','feature-old',2,'b'.repeat(40));
  add('experiment','trial',3);
  const current = add('development','feature-new',4,'d'.repeat(40));
  await point(sha,5);
  const impact = invoke(['impact','--report',current]);
  assert.equal(impact.kind,'development');
  assert.equal(impact.previousRunId,'trunk-a');
  assert.equal(invoke(['business','--report',current],1).previousRunId,'trunk-a');
  assert.equal(invoke(['plan','--report',current]).previous.runId,'trunk-a');
  for (const file of [current,earlier]) {
    assert.match(invoke(['impact','--report',file,'--previous',current],2),/更早/);
  }
  assert.equal(invoke(['impact','--report',current,'--previous',earlier]).previousRunId,'feature-old');
  await point('e'.repeat(40),6);
  assert.equal(invoke(['impact','--report',current]).previousRunId,'feature-old');
});

test('CLI 本地采集默认开发轮次，显式 PR 或试验与 CI 分片互斥，远程主线需独立核对',t=>{
  const dir = mkdtempSync(join(tmpdir(),'quality-rounds-collect-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root = join(dir,'sample'), center = join(dir,'center');
  mkdirSync(root);
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  git('init','-q','--initial-branch=topic');
  git('remote','add','origin','https://github.com/acme/temperature.git');
  const manifest = {schemaVersion:1,adapter:'node',repository,sourceSha:sha,
    components:[{id:'sensor',title:'采集'}],
    behaviors:[{id:'read',version:1,feature:'采集',variant:'normal',expect:'读到温度',componentIds:['sensor'],interfaces:[]}],
    cases:[{id:'reading',level:'L1',name:'reading',file:'test/reading.test.mjs',behaviorIds:['read']}]};
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'test/reading.test.mjs'),"import test from 'node:test'; test('reading',()=>{});");
  writeFileSync(join(root,'quality.json'),JSON.stringify(manifest));
  git('add','.');
  git('-c','user.name=Example','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const head = git('rev-parse','HEAD');
  // Offline remote advertisement. Every other Git operation uses the actual local fixture.
  writeFileSync(join(dir,'git'),'#!/bin/sh\nif [ "$1" = ls-remote ]; then\n' +
    '  cat "$(dirname "$0")/advertisement"\n  exit $?\nfi\nPATH=${PATH#*:}; export PATH; exec git "$@"\n',
  {mode:0o700});
  const invoke = (args,exit=0) => {
    const result = spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',
      env:{PATH:dir+':'+process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}});
    assert.equal(result.status,exit,args.join(' ')+'\n'+result.stderr+result.stdout);
    return exit===2 ? result.stderr : result.stdout;
  };
  const collect = ['collect','--catalog','quality.json'];
  const dev = JSON.parse(invoke(collect));
  assert.deepEqual(dev.round,{kind:'development',branch:'topic'});
  for (const kind of ['pr','experiment']) {
    const args = [...collect,'--round',kind];
    const receipt = JSON.parse(invoke(args));
    assert.equal(receipt.summary.kind,kind);
    assert.match(invoke([...args,'--ci-plan','missing.json','--shard','1'],2),/CI 分片/);
  }
  const refresh = ['mainline','--directory',center,'--offline'];
  assert.equal(JSON.parse(invoke(refresh,1)).status,'unavailable');
  writeFileSync(join(dir,'advertisement'),'ref: refs/heads/trunk\tHEAD\n'+head+'\tHEAD\n');
  const output = join(dir,'report.json');
  const collectMainline = [...collect,'--round','mainline','--directory',center];
  invoke([...collectMainline,'--output',output]);
  const checked = JSON.parse(readFileSync(output));
  assert.equal(checked.round.branch,'trunk');
  invoke(['publish','--directory',center,'--report',output]);
  const overview = () => JSON.parse(invoke(['overview','--directory',center]));
  assert.equal(overview().projects[0].runId,checked.runId);
  assert.equal(overview().projects[0].mainline.observedAt,checked.round.observedAt);
  writeFileSync(join(center,'peer.json'),JSON.stringify({mode:'project-report',catalog:{repository:'other/project'}}));
  assert.equal(overview().issues.length,1);
  assert.equal(overview().projects[0].runId,checked.runId);
  assert.deepEqual(JSON.parse(invoke(['business','--report',output,'--directory',center],1)).issues,[]);
  rmSync(join(center,'peer.json'));
  const reference = JSON.parse(invoke(refresh));
  assert.equal(reference.status,'verified');
  assert.equal(reference.headSha,head);
  assert.equal(overview().projects[0].runId,checked.runId);
  assert.ok(readFileSync(join(center,'index.html'),'utf8').includes(reference.observedAt));
  writeFileSync(join(dir,'advertisement'),'ref: refs/heads/trunk\tHEAD\n'+sha+'\tHEAD\n');
  assert.match(invoke(collectMainline,2),/不一致/);
  assert.equal(overview().missing[0].mainline.headSha,sha);
  assert.equal(overview().missing[0].status,'missing');
  rmSync(join(dir,'advertisement'));
  assert.match(invoke(collectMainline,2),/核对失败/);
  assert.equal(overview().missing[0].status,'unavailable');
  assert.equal(JSON.parse(invoke(refresh,1)).status,'unavailable');
  assert.equal(overview().missing[0].status,'unavailable');
});
