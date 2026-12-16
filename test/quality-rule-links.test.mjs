import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {ruleLinkSummary} from '../packages/quality-center/src/rule-links.mjs';
import {businessProtection} from '@xieshu-v2/quality-center/impact';
import {bindRuleLinks,normalizeBusinessBaseline,normalizeSnapshot,readQualityRecords,
  writeMainline} from '@xieshu-v2/quality-center/records';
import {caseRuleLinks,ruleLinksPanel,ruleRetest,selectedRuleLinks} from '../packages/quality-center/client/portfolio.js';
import {evaluateProtection} from '../scripts/quality/protection-policy.mjs';
import {startWorkbenchHost} from '../scripts/quality/workbench-host.mjs';
import qualityProfile from '../profiles/dsh/quality.json' with {type:'json'};
import sample from '../examples/quality/python/quality.json' with {type:'json'};

const repository = 'acme/temperature';
const headSha = 'a'.repeat(40);
const catalogDigest = 'b'.repeat(64);
const governance = '/xieshu/repo-governance/';
function fixture() {
  const catalog = {...sample,repository};
  const current = normalizeSnapshot({schemaVersion:1,mode:'project-report',catalog,headSha,runId:'two',
    round:{kind:'mainline',branch:'main',observedAt:'2026-12-02T00:00:00.000Z'},
    startedAt:'2026-12-02T00:00:00.000Z',dirty:false,checkoutChanged:false,runtime:'Python',catalogDigest,
    files:[{file:catalog.cases[0].file,success:true,results:catalog.cases.map(({id})=>({id,status:'pass'}))}]});
  const prior = {...current,runId:'one',headSha:'c'.repeat(40),startedAt:'2026-12-01T00:00:00.000Z'};
  const requirements = catalog.behaviors.map(({id,version,expect,componentIds,interfaces})=>({
    behaviorId:id,version,expect,componentIds,interfaces,
    caseIds:catalog.cases.filter(c=>c.behaviorIds.includes(id)).map(c=>c.id),
  }));
  const baseline = normalizeBusinessBaseline({schemaVersion:1,mode:'business-baseline',version:1,repository,
    sourceSha:prior.headSha,cases:catalog.cases,
    features:[{id:'read',title:'温度采集',impact:'读数失真',priority:'critical',requirements}]});
  const records = {snapshots:[current,prior],businessBaselines:[baseline]};
  const links = {schemaVersion:1,mode:'governance-links',repository,runId:'two',catalogDigest,headSha,
    baseline:{version:1,digest:baseline.digest},binding:{template:'python@1',revision:3},
    rules:['gate:test','extra:read'].map(id=>({id,requirements:[{featureId:'read',behaviorId:'decode.temperature',version:1}]})),
    tickets:[{number:42,originalRunId:'one',ruleIds:['gate:test'],waiverId:'waiver-42'}]};
  return {links,current,prior,records,baseline};
}

function review() {
  const baselineSha = 'a'.repeat(40), baselineDigest = 'f'.repeat(64);
  const ids = ['negative'];
  const input = {head:headSha,author:'test-author',
    policy:{schemaVersion:1,mode:'observe',repository,baselineSha,baselineDigest,
      protectedIds:ids,watch:[],reviewers:['verifier'],requireExpiry:true},
    report:{schemaVersion:1,mode:'baseline-shadow',repository,baselineSha,baselineDigest,
      headSha,runId:'shadow',wholeFiles:true,startedAt:'2026-12-02T00:00:00.000Z',retestIds:ids,
      verdict:'review',findings:[],expected:ids,discovered:ids,
      selected:ids,executed:ids,passed:ids}};
  input.review = {evidenceDigest:evaluateProtection(input).evidenceDigest,repository,headSha,
    runId:'shadow',decision:'approve',reviewer:'verifier',reason:'输入等价',expiresAt:'2099-01-01T00:00:00.000Z'};
  return input;
}

test('规则只关联同仓同版要求，按运行号和摘要双向定位，共用用例去重，错误链接不回退',()=>{
  const {links,current,records} = fixture();
  const row = bindRuleLinks(links,records,evaluateProtection);
  assert.deepEqual(bindRuleLinks(row,records),row);
  const report = businessProtection(current,records.businessBaselines);
  assert.equal(selectedRuleLinks({...records,ruleLinks:[row]},report),row);
  assert.equal(selectedRuleLinks({...records,ruleLinks:[row]},{...report,baseline:{digest:'0'.repeat(64)}}),undefined);
  const params = new URLSearchParams({repo:repository,run:'two',rule:'gate:test',mapping:row.digest});
  const detail = ruleLinksPanel(report,row,params,governance);
  assert.match(detail,/温度采集.*decode.temperature.*negative.*原工单 #42/);
  assert.doesNotMatch(detail,/extra:read|decode.invalid/);
  const reverse = caseRuleLinks(report,row,'negative',governance);
  assert.match(reverse,/rule=gate%3Atest.*qualityRun=two.*mapping=.*rule=extra%3Aread/);
  assert.doesNotMatch(caseRuleLinks(report,row,'negative',null),/<a /);
  assert.match(caseRuleLinks(report,row,'threshold',governance),/未关联/);
  assert.deepEqual(ruleRetest(report,row,new URLSearchParams()).retestIds,['negative']);
  assert.deepEqual(ruleRetest(report,row,params).ruleIds,['gate:test']);
  const multiple = structuredClone(links);
  multiple.rules[0].requirements.push({featureId:'read',behaviorId:'decode.invalid',version:1});
  const expanded = bindRuleLinks(multiple,records,evaluateProtection);
  assert.deepEqual(ruleRetest(report,expanded,new URLSearchParams()).retestIds,['negative','invalid']);
  assert.match(ruleLinksPanel(report,expanded,new URLSearchParams(),governance),/decode.temperature.*decode.invalid/);
  assert.equal(ruleRetest(report,expanded,params),null);
  for (const [key,val] of [['run','other'],['mapping','old'],['repo','elsewhere/app'],['rule','absent']]) {
    const stale = new URLSearchParams(params);
    stale.set(key,val);
    assert.equal(ruleRetest(report,row,stale),null);
    assert.match(ruleLinksPanel(report,row,stale,governance),/失效/);
  }
  params.append('rule','extra:read');
  assert.equal(ruleRetest(report,row,params),null);
  for (const change of [
    x=>x.rules.push(x.rules[0]), x=>x.rules[0].requirements[0].version++, x=>x.baseline.version++,
    x=>x.tickets[0].originalRunId='two', x=>x.tickets[0].ruleIds.push('gate:other'),
    x=>x.repository='acme/other', x=>x.binding.revision=0, x=>x.catalogDigest='c'.repeat(64),
    x=>x.headSha='d'.repeat(40), x=>x.runId='missing',
  ]) {
    const copy = structuredClone(links);
    change(copy);
    assert.throws(()=>bindRuleLinks(copy,records,evaluateProtection));
  }
  current.dirty=true;
  assert.throws(()=>bindRuleLinks(links,records,evaluateProtection));
  current.dirty=false;
  current.files[0].results[0].status='fail';
  assert.throws(()=>bindRuleLinks(row,records));
});

test('同一工单的限时等价复核、治理豁免引用与整改复测独立，过期和缺证都不能覆盖失败',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T00:00:00.000Z')});
  const {links,current,records} = fixture();
  current.files[0].results[0].status='fail';
  links.tickets[0].review=review();
  const row = bindRuleLinks(links,records,evaluateProtection);
  const report = businessProtection(current,records.businessBaselines);
  assert.equal(row.tickets[0].review.status,'reviewed');
  const multi = structuredClone(links);
  multi.tickets[0].ruleIds.push('extra:read');
  multi.rules[1].requirements[0].behaviorId = 'decode.invalid';
  const scoped = bindRuleLinks(multi,records,evaluateProtection);
  const summary = ruleLinkSummary({...records,ruleLinks:[scoped]},current,scoped.baseline);
  assert.equal(summary.tickets[0].review.status,'reviewed');
  assert.equal(summary.tickets[1].review,undefined);
  assert.equal(summary.tickets[1].retest,'passed');
  assert.match(ruleLinksPanel(report,scoped,new URLSearchParams(),governance),/仅部分用例/);
  const params = new URLSearchParams({repo:repository,rule:'extra:read',run:current.runId,mapping:scoped.digest});
  assert.match(ruleLinksPanel(report,scoped,params,governance),/等价复核 · 未取证/);
  assert.equal(row.tickets[0].review.evidenceDigest,links.tickets[0].review.review.evidenceDigest);
  for (const change of [{simulation:'fault-injection'},{simulation:true},{wholeFiles:'true'},{wholeFiles:1},
    {wholeFiles:false},{startedAt:undefined},{retestIds:undefined},{executed:[]}]) {
    const copy = structuredClone(links);
    const input = copy.tickets[0].review;
    Object.assign(input.report,change);
    // Even a matching signature on a synthetic or partial run is ineligible.
    input.review.evidenceDigest = evaluateProtection(input).evidenceDigest;
    assert.throws(()=>bindRuleLinks(copy,records,evaluateProtection));
  }
  assert.equal(row.tickets[0].retest,'failed');
  assert.doesNotMatch(JSON.stringify(row),/verifier|test-author|输入等价/);
  const panel = ()=>ruleLinksPanel(report,row,new URLSearchParams(),governance);
  assert.match(panel(),/本地复核通过.*waiver-42.*整改复测.*验证失败/);
  assert.equal(report.summary.failed,1);
  t.mock.timers.setTime(Date.parse('2099-01-02T00:00:00.000Z'));
  assert.match(panel(),/已过期/);
  const tampered = structuredClone(row);
  tampered.tickets[0].retest='passed';
  assert.throws(()=>bindRuleLinks(tampered,records));
  assert.throws(()=>bindRuleLinks(row,records,evaluateProtection));
  const input = links.tickets[0].review;
  input.report.repository='acme/other';
  assert.throws(()=>bindRuleLinks(links,records,evaluateProtection));
  input.report.repository=repository;
  input.policy.protectedIds=['threshold'];
  assert.throws(()=>bindRuleLinks(links,records,evaluateProtection));
  delete links.tickets[0].review;
  delete links.tickets[0].originalRunId;
  const pending = bindRuleLinks(links,records,evaluateProtection);
  assert.equal(pending.tickets[0].retest,'pending');
  assert.match(ruleLinksPanel(report,pending,new URLSearchParams(),governance),/未取证.*缺少原轮次/);
});

test('关联导入校验原件且幂等，治理只读摘要不含用例正文，换版后不沿用旧关联',async t=>{
  const {links,current,prior,baseline} = fixture();
  const host = await startWorkbenchHost(qualityProfile);
  t.after(host.dispose);
  const directory = join(host.repository,'center');
  await mkdir(directory);
  const put = (name,data)=>writeFile(join(directory,name),JSON.stringify(data));
  await put('baseline.json',baseline);
  await put('current.json',current);
  await put('prior.json',prior);
  await writeMainline(directory,{repository,headSha,branch:'main',observedAt:'2026-12-03T00:00:00.000Z',status:'verified'});
  const input = join(host.repository,'links.json');
  await writeFile(input,JSON.stringify(links));
  const publish = (...extra)=>execFileSync(process.execPath,[fileURLToPath(new URL('../bin/xieshu.mjs',import.meta.url)),
    'quality','publish','--directory',directory,'--links',input,...extra],{stdio:'pipe'});
  publish('--offline');
  publish();
  assert.throws(()=>publish('--business',join(directory,'baseline.json')));
  const loaded = await readQualityRecords(directory);
  assert.equal(loaded.ruleLinks.length,1);
  const selected = loaded.ruleLinks[0];
  const read = async ()=> (await fetch(host.origin+'/xieshu/quality/api/summary?'+new URLSearchParams({repository}))).json();
  const summary = await read();
  assert.equal(summary.ruleLinks.digest,selected.digest);
  assert.equal(summary.ruleLinks.rules[0].caseCount,1);
  assert.doesNotMatch(JSON.stringify(summary),/TemperatureTests|negative|decode.temperature|tests\/test_temperature/);
  assert.ok((await readFile(join(directory,'index.html'),'utf8')).includes(selected.digest));
  const {digest,...updated} = baseline;
  await put('second.json',{...updated,version:2});
  assert.equal((await read()).ruleLinks,undefined);
  await put('prior.json',{...prior,headSha:'d'.repeat(40)});
  const invalid = await readQualityRecords(directory);
  assert.equal(invalid.ruleLinks,undefined);
  assert.ok(invalid.issues.length);
});
