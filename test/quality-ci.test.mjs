import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync, spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {normalizeSnapshot, readQualityRecords} from '@xieshu-v2/quality-center/records';

const cli = fileURLToPath(new URL('../scripts/quality/cli.mjs',import.meta.url));
const read = path => JSON.parse(readFileSync(path));
test('CI 按受测提交、触发来源、环境和分片汇总，同轮重导幂等，拒绝串轮、漏片和未知用例', async t => {
  const dir = mkdtempSync(join(tmpdir(),'quality-ci-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const root = join(dir,'trial'), receipts = join(dir,'receipts'), center = join(dir,'center');
  const plan = join(dir,'plan.json'), output = join(dir,'run.json'), catalog = join(root,'quality.json');
  mkdirSync(root); mkdirSync(receipts); mkdirSync(join(root,'test'));
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  const run = (args,status = 0) => {
    const result = spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}});
    assert.equal(result.status,status,args.join(' ') + result.stdout + result.stderr);
  };
  const cases = ['a','b'].map(name => ({id:name,level:'L1',name,file:'test/'+name+'.test.mjs',behaviorIds:['sum']}));
  for (const {name,file} of cases) writeFileSync(join(root,file),"import test from 'node:test'; test('"+name+"', () => {});");
  writeFileSync(catalog,JSON.stringify({schemaVersion:1,repository:'local/trial',sourceSha:'a'.repeat(40),adapter:'node',
    components:[{id:'math',title:'加法'}],behaviors:[{id:'sum',version:1,feature:'加法',variant:'normal',
      expect:'1+1=2',componentIds:['math'],interfaces:[]}],cases}));
  git('init','-q');git('add','.');
  git('-c','user.name=Spec','-c','user.email=spec@example.invalid','commit','-qm','sample');
  const head = git('rev-parse','HEAD');
  const start = ['ci-plan','--catalog',catalog,'--head',head,'--repository','local/trial','--trigger','pull_request',
    '--run','r11','--runtime','Node.js '+process.version,'--shards','2','--output',plan];
  run(start.map(arg => arg === head ? 'b'.repeat(40) : arg),2);
  run(start);
  run(['collect','--catalog',catalog,'--ci-plan','','--shard',''],2);
  run(['collect','--catalog',catalog,'--ci-plan',plan,'--shard','1','--round','development'],2);
  for (const id of ['1','2']) {
    run(['collect','--catalog',catalog,'--ci-plan',plan,'--shard',id,'--output',join(receipts,id+'.json')]);
  }
  const one = join(receipts,'1.json');
  run(['publish','--report',one,'--directory',center],2);
  const merge = ['ci-merge','--plan',plan,'--catalog',catalog,'--receipts',receipts,'--output',output];
  const good = read(one);
  for (const patch of [{round:{kind:'development'}},{trigger:'approved_retest'},{trigger:'merge_group'},{runId:'other'},
      {headSha:'a'.repeat(40)},{runtime:'other'},{files:[]},{files:[{file:cases[0].file,success:true,results:[]}]}]) {
    writeFileSync(one,JSON.stringify({...good,...patch}));
    run(merge,2);
    assert.ok(!readdirSync(dir).includes('run.json'));
  }
  writeFileSync(one,JSON.stringify(good));
  run(merge);
  for (let i=0;i<2;i++) run(['publish','--directory',center,'--report',output]);
  const {snapshots} = await readQualityRecords(center);
  assert.equal(snapshots.length,1);
  assert.deepEqual(snapshots[0].ci,{trigger:'pull_request',shards:2});
  assert.equal(snapshots[0].runId,'r11');
  assert.equal(read(output).summary.kind,'pr');
  for (const patch of [{runtime:undefined},{dirty:true},{checkoutChanged:true},{files:[]},
      {files:[snapshots[0].files[0]]},{ci:{trigger:'pull_request',shards:3}}]) {
    assert.throws(() => normalizeSnapshot({...snapshots[0],...patch}));
  }
  assert.deepEqual(snapshots[0].files.flatMap(row => row.results.map(r => r.id)),['a','b']);
});
