import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {ciPlan,bindPlan,mergeShards,shardReceipt} from '../scripts/quality/ci.mjs';
import {importRecords} from '../scripts/quality/center.mjs';
import {normalizeSnapshot,readQualityRecords} from '@xieshu-v2/quality-center/records';
import {deliveryFor} from '@xieshu-v2/quality-center/projection';

const repository='org/tempera', headSha='b'.repeat(40), testedSha='c'.repeat(40);
const catalog={...JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json',import.meta.url))),repository};
const bytes=Buffer.from(JSON.stringify(catalog));
const revision={repository,headSha:testedSha,dirty:false};
const delivery={repository,event:'pull_request',pr:23,headSha,baseSha:'a'.repeat(40),testedSha,runId:'123456',attempt:2};
const inputs={repository,head:testedSha,run:'quality-77',trigger:'approved_retest',runtime:'Python 3',delivery};
const plan=ciPlan(inputs,bytes,revision);
const report={schemaVersion:1,mode:'project-report',headSha:testedSha,catalog,catalogDigest:plan.catalogDigest,
  dirty:false,checkoutChanged:false,runtime:plan.runtime,startedAt:'2026-12-09T00:00:00.000Z',runId:plan.run,
  files:plan.groups[0].map(file=>({file,success:true,results:catalog.cases.filter(c=>c.file===file).map(c=>({id:c.id,status:'pass'}))}))};

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'quality-evidence-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const parts=join(dir,'parts');
  mkdirSync(parts);
  const result=shardReceipt(bindPlan(plan,bytes,revision,'1'),normalizeSnapshot(report));
  writeFileSync(join(parts,'1.json'),JSON.stringify(result));
  return {parts,directory:join(dir,'center'),file:join(dir,'merged.json')};
}

test('交付尝试在分片前固定，基点、尝试、事件、仓库或合并快照变化不能串用分片',t=>{
  const {parts}=setup(t);
  const merged=mergeShards(plan,bytes,parts);
  assert.deepEqual(merged.ci.delivery,delivery);
  for (const patch of [{baseSha:'e'.repeat(40)},{attempt:3},{runId:'456'},{pr:34},{headSha:'f'.repeat(40)}]) {
    const another=ciPlan({...inputs,delivery:{...delivery,...patch}},bytes,revision);
    assert.throws(()=>mergeShards(another,bytes,parts));
  }
  for (const patch of [{testedSha:headSha},{repository:'org/other'},{baseSha:'short'},{attempt:1},{pr:0},{event:'merge_group'}]) {
    assert.throws(()=>ciPlan({...inputs,delivery:{...delivery,...patch}},bytes,revision));
  }
  const pr=ciPlan({...inputs,trigger:'pull_request',delivery:{...delivery,attempt:1}},bytes,revision);
  assert.throws(()=>mergeShards(pr,bytes,parts));
  const queue=ciPlan({...inputs,trigger:'merge_group',delivery:{...delivery,headSha:testedSha,pr:undefined,event:'merge_group'}},bytes,revision);
  assert.equal(queue.delivery.testedSha,queue.delivery.headSha);
  assert.throws(()=>mergeShards(queue,bytes,parts));
  assert.throws(()=>normalizeSnapshot({...merged,headSha}));
});

test('交付报告须独立核对摘要，项目自报、重放错误摘要或事后替换回执不能继承凭据',async t=>{
  const {directory,file,parts}=setup(t);
  const merged=mergeShards(plan,bytes,parts);
  const save=opts=>importRecords({directory,report:file,...opts},()=>{});
  const pin=()=>({'delivery-digest':createHash('sha256').update(readFileSync(file)).digest('hex')});
  writeFileSync(file,JSON.stringify(report));
  await assert.rejects(save(pin()),/交付/);
  writeFileSync(file,JSON.stringify(merged));
  await save({});
  const lookup=async()=>deliveryFor(merged,await readQualityRecords(directory));
  assert.equal((await lookup()).source,'project');
  await assert.rejects(save({'delivery-digest':'0'.repeat(64)}),/摘要/);
  await save(pin());
  await save(pin());
  assert.deepEqual(await lookup(),{source:'pinned',...delivery,artifactDigest:pin()['delivery-digest']});
  const records=await readQualityRecords(directory);
  assert.equal(records.deliveries.length,1);
  assert.equal(records.issues.length,0);
  const path=readdirSync(directory).map(n=>join(directory,n)).find(p=>JSON.parse(readFileSync(p)).mode==='project-report');
  merged.files[0].results[0].status='fail';
  writeFileSync(path,JSON.stringify(merged));
  assert.equal((await lookup()).source,'project');
  assert.match((await readQualityRecords(directory)).issues.join(' '),/交付凭据/);
});

test('持续采集只接受本次托管事件与实际双亲提交，重跑可更新基点但不可借用旧尝试',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {observationPlan}=await import('../scripts/quality/ci-observe.mjs');
  const {verifyDeliveryCheckout}=await import('../scripts/quality/ci.mjs');
  const {parts}=setup(t);
  const git=(...args)=>execFileSync('git',['-c','user.name=Proof','-c','user.email=test@example.org',...args],
    {cwd:parts,encoding:'utf8',input:''}).trim();
  git('init','-q');
  const tree=git('mktree');
  const candidate=git('commit-tree',tree,'-m','candidate');
  const base=git('commit-tree',tree,'-m','base');
  const merge=git('commit-tree',tree,'-p',base,'-p',candidate,'-m','merge');
  git('update-ref','HEAD',merge);
  const receipt={...delivery,headSha:candidate,baseSha:base,testedSha:merge};
  const env={GITHUB_REPOSITORY:repository,GITHUB_EVENT_NAME:'pull_request',GITHUB_RUN_ID:receipt.runId,
    GITHUB_RUN_ATTEMPT:'2',GITHUB_SHA:'d'.repeat(40),RECEIPT_JSON:JSON.stringify(receipt)};
  const event={number:23,pull_request:{head:{sha:candidate},base:{sha:'e'.repeat(40)}}};
  const make=(overrides={})=>observationPlan({...env,...overrides},event,bytes,{...revision,headSha:merge});
  const planned=make();
  assert.equal(planned.trigger,'approved_retest');
  assert.equal(planned.run,'ci-123456-2');
  verifyDeliveryCheckout(parts,planned);
  assert.throws(()=>make({GITHUB_RUN_ATTEMPT:'1'}));
  assert.throws(()=>make({GITHUB_RUN_ID:'123457'}));
  assert.throws(()=>make({GITHUB_REPOSITORY:'org/another'}));
  assert.throws(()=>verifyDeliveryCheckout(parts,make({RECEIPT_JSON:JSON.stringify({...receipt,baseSha:'f'.repeat(40)})})));
  const workflow=readFileSync(new URL('../.github/workflows/check.yml',import.meta.url),'utf8');
  assert.match(workflow,/quality-observation:\s+if: vars\.XIESHU_QUALITY_OBSERVE == 'true'/);
  assert.match(workflow,/run: node scripts\/quality\/ci-observe\.mjs/);
  assert.doesNotMatch(workflow,/needs:.*quality-observation/);
});

test('观察任务在真实 Git 合并检出执行采集并生成独立报告，退出失败用例可回读',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {parts:root,directory}=setup(t);
  const git=(...args)=>execFileSync('git',['-c','user.name=CI','-c','user.email=ci@example.org',...args],
    {cwd:root,encoding:'utf8',input:''}).trim();
  git('init','-q');
  git('remote','add','origin','https://github.com/'+repository+'.git');
  mkdirSync(join(root,'test'));
  writeFileSync(join(root,'test/ci.test.mjs'),"import test from 'node:test';test('addition',()=>{throw Error('intentional')});");
  const example={schemaVersion:1,repository,adapter:'node',sourceSha:headSha,
    components:[{id:'math',title:'计算'}],behaviors:[{id:'sum',feature:'求和',version:1,variant:'normal',
      expect:'检查汇总',componentIds:['math'],interfaces:[]}],
    cases:[{id:'sum.case',file:'test/ci.test.mjs',level:'L1',name:'addition',behaviorIds:['sum']}]};
  git('add','.');const tree=git('write-tree');
  const base=git('commit-tree',tree,'-m','base'),candidate=git('commit-tree',tree,'-m','candidate');
  const merge=git('commit-tree',tree,'-p',base,'-p',candidate,'-m','merge');
  git('update-ref','HEAD',merge);
  const temp=join(root,'..','runner');mkdirSync(temp);
  const receipt={...delivery,headSha:candidate,baseSha:base,testedSha:merge,attempt:1};
  const event=join(temp,'event.json'),summary=join(temp,'summary');
  writeFileSync(event,JSON.stringify({number:23,pull_request:{head:{sha:candidate},base:{sha:base}}}));
  const env={PATH:process.env.PATH,HOME:temp,GITHUB_REPOSITORY:repository,GITHUB_RUN_ID:receipt.runId,
    GITHUB_RUN_ATTEMPT:'1',GITHUB_EVENT_NAME:'pull_request',GITHUB_SHA:merge,RECEIPT_JSON:JSON.stringify(receipt),
    GITHUB_EVENT_PATH:event,RUNNER_TEMP:temp,GITHUB_STEP_SUMMARY:summary};
  const {observe}=await import('../scripts/quality/ci-observe.mjs');
  observe(root,env,Buffer.from(JSON.stringify(example)));
  const file=join(temp,'quality-observation','report.json');
  const hash=createHash('sha256').update(readFileSync(file)).digest('hex');
  assert.ok(readFileSync(summary,'utf8').includes(hash));
  await importRecords({directory,report:file,'delivery-digest':hash},()=>{});
  const records=await readQualityRecords(directory);
  assert.equal(records.deliveries[0].delivery.testedSha,merge);
  assert.equal(records.snapshots[0].files[0].results[0].status,'fail');
});
