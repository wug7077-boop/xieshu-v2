import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {businessProtection} from '@xieshu-v2/quality-center/impact';
import {qualityPortfolio,remediationDraft} from '@xieshu-v2/quality-center/governance';
import {roundLabels,selectedRuns} from '../packages/quality-center/client/projection.js';
import {businessPanel,businessRetest,governanceLink,navigation,tabs,draftPanel,overviewPanel} from '../packages/quality-center/client/portfolio.js';

const repo = 'acme/temperature';
const target = '/xieshu/repo-governance/';
const file = 'tests/test_temperature.py';
function snapshot(runId='r2',day=2,repository=repo) {
  const catalog = JSON.parse(readFileSync(new URL('../examples/quality/python/quality.json',import.meta.url)));
  catalog.repository = repository;
  catalog.quality = {tracking:[{id:'test.negative',owner:'小王',ticket:'BUG-12'}]};
  const scan = {components:[],sources:[],tests:[file],testSelectors:{files:[
    {file,count:4,matched:catalog.cases.map(c=>c.id),ambiguous:[]},
  ]}};
  return {catalog,runId,startedAt:'2026-10-0'+day+'T00:00:00.000Z',headSha:String(day).repeat(40),
    catalogDigest:'b'.repeat(64),dirty:false,checkoutChanged:false,dependencies:[],governance:{scan},
    files:[{file,success:true,results:catalog.cases.map(({id})=>({id,status:id==='negative'?'fail':'pass'}))}]};
}

test('五个业务入口保留全部旧页签，只有同宿主登记的治理入口才按仓库身份跳转',()=>{
  assert.deepEqual(Object.keys(tabs).sort(),
    ['audit','baseline','business','components','dependencies','features','history','overview','plan','remediation','services','tree']);
  for (const key of Object.keys(tabs)) {
    const html = navigation(key);
    assert.equal(html.split('</nav>')[0].match(/data-action="tab"/g).length,5);
    assert.ok(html.includes('data-value="' + key + '" aria-current="page"'));
  }
  const html = governanceLink(repo,target);
  assert.match(html,/href="\/xieshu\/repo-governance\/\?repository=acme%2Ftemperature&amp;pillar=test"/);
  assert.match(html,/仅按仓库关联.*核版本/);
  for (const path of [null,'https://untrusted.example/',target+'?x']) assert.equal(governanceLink(repo,path),'');
  assert.equal(governanceLink('local/temperature',target),'');
});

test('同仓按早晚选择对照，历史链接带较新、同轮、已失效或跨仓参数时取消比较',()=>{
  const old=snapshot('r1',1), middle=snapshot(), latest=snapshot('r3',3), foreign=snapshot('other',1,'org/other');
  const select = query => selectedRuns([middle,old,latest,foreign],repo,new URLSearchParams(query));
  assert.equal(select('').current,latest);
  assert.equal(select('run=r2').prior,old);
  assert.deepEqual(select('run=r2').alternatives,[old]);
  assert.equal(select('run=r2&base=').prior,undefined);
  assert.equal(select('run=r2&base=').invalidBase,false);
  for (const id of ['r2','r3','missing','other']) {
    const scope=select('run=r2&base='+id);
    assert.equal(scope.invalidBase,true);
    assert.equal(scope.prior,undefined);
    assert.equal(scope.current,middle);
  }
  assert.equal(select('run=unknown').current,undefined);
});

test('历史回执明示按当前基线重评，导出以当前筛选为界，复测去重且不混入未关联用例',()=>{
  const current = snapshot(), {catalog} = current;
  const features = catalog.behaviors.map(({id,expect,componentIds,interfaces,version},i)=>({
    id:'f'+i,title:'功能'+i,priority:'critical',impact:'读取温度',
    requirements:[{behaviorId:id,version,expect,componentIds,interfaces,caseIds:[catalog.cases[i].id]}],
  }));
  const baseline = {version:3,digest:'c'.repeat(64),sourceSha:'a'.repeat(40),repository:repo,features,cases:catalog.cases};
  const report=businessProtection(current,[baseline]);
  const params=new URLSearchParams('q=功能0');
  const html=businessPanel(report,catalog,params,true);
  assert.match(html,/历史回执按当前业务基线 v3 重评.*无法还原当时结论/);
  assert.match(html,/data-action="exportRetest"/);
  assert.doesNotMatch(businessPanel(report,catalog,params),/无法还原当时结论/);
  const scope=businessRetest(report,catalog,params);
  assert.deepEqual(scope.features.map(f=>f.id),['f0']);
  assert.deepEqual(scope.retestIds,['negative']);
  assert.equal(scope.repository,repo);
  assert.equal(scope.baseline.digest,baseline.digest);
  assert.equal(scope.runId,current.runId);
  assert.equal(scope.headSha,current.headSha);
  assert.equal(scope.requiresConfirmation,true);
  report.features[1].retestIds.push('negative');
  assert.equal(businessRetest(report,catalog,new URLSearchParams()).retestIds.filter(id=>id==='negative').length,1);
  assert.equal(businessRetest(report,catalog,new URLSearchParams('q=nothing')),null);
  assert.equal(businessRetest({baseline:null},catalog,params),null);
  const changed=structuredClone(current);
  changed.catalog.behaviors[0].version++;
  const review=businessRetest(businessProtection(changed,[baseline]),changed.catalog,params);
  assert.deepEqual(review.retestIds,[]);
  assert.deepEqual(review.features[0].review[0].unavailableCaseIds,['negative']);
  assert.equal(review.features[0].review[0].behaviorId,'decode.temperature');
});

test('仅可从本轮未解决问题生成本地草稿，含原工单、建议、版本及证据，不包含动态选择器名称',()=>{
  const current=snapshot(), previous=snapshot('r1',1);
  const draft=remediationDraft(current,previous,'test.negative');
  assert.equal(draft.repository,repo);
  assert.equal(draft.runId,current.runId);
  assert.equal(draft.headSha,current.headSha);
  assert.equal(draft.previousRunId,previous.runId);
  assert.equal(draft.requiresConfirmation,true);
  assert.equal(draft.finding.ticket,'BUG-12');
  assert.match(draft.finding.action,/重跑/);
  assert.deepEqual(draft.evidence.caseIds,['negative']);
  assert.deepEqual(draft.registration,{group:'tests',query:file});
  assert.doesNotMatch(JSON.stringify(draft),/TemperatureTests/);
  assert.match(draftPanel(draft),/BUG-12.*导出整改草稿.*人工确认/);
  const group=remediationDraft(current,previous,'inventory.selectors');
  assert.deepEqual(group.evidence.inventory,[{file,count:1}]);
  current.files[0].results[0].status='pass';
  assert.equal(remediationDraft(current,previous,'test.negative'),null);
  assert.equal(remediationDraft(current,previous,'invalid'),null);
  assert.doesNotMatch(draftPanel(null),/exportDraft/);
});

test('留存评估逐份保留当时的版本和对照口径，其他仓、轮、提交或清单不能借用',()=>{
  const current=snapshot(), {catalog,headSha,catalogDigest,runId}=current;
  const baseline={repository:repo,version:2,sourceSha:headSha,digest:'d'.repeat(64),features:[],cases:[]};
  const report=businessProtection(current,[baseline]);
  const saved={repository:repo,runId,headSha,catalogDigest,previousRunId:'r1',previousHeadSha:'1'.repeat(40),
    baseline:{version:1,digest:'c'.repeat(64),sourceSha:'0'.repeat(40)},
    summary:{critical:3,criticalPassed:3,failed:0,gap:0,changed:0,unknown:0}};
  const unrelated=[{repository:'other/project'},{runId:'r9'},{headSha:'f'.repeat(40)},{catalogDigest:'e'.repeat(64)}]
    .map(overrides=>({...saved,...overrides}));
  const render=records=>businessPanel(report,catalog,new URLSearchParams(),true,records);
  assert.match(render(unrelated),/无法还原当时结论/);
  const html=render([...unrelated,saved,{...saved,previousRunId:null,previousHeadSha:null,
    summary:{...saved.summary,criticalPassed:1,gap:1,failed:1}}]);
  assert.match(html,/留存评估 · 2 份.*业务基线 v1 · 对照 r1.*3 \/ 3.*1{40}.*c{64}/s);
  assert.match(html,/未选对照.*1 \/ 3.*验证失败 1.*保护缺失 1.*按当前基线重评 · v2/s);
  assert.doesNotMatch(html,/无法还原当时结论/);
});

test('总览只汇总已核实的远程主线，其他轮次按类别查看且不把无证据写成零通过',()=>{
  const primary = snapshot('main-a',1), newer = snapshot('dev-b',3), local = snapshot('sample',2,'local/example');
  primary.round = {kind:'mainline',branch:'release/a'};
  newer.round = {kind:'development',branch:'feature/sensor'};
  const head = {repository:repo,branch:primary.round.branch,headSha:primary.headSha,
    observedAt:primary.startedAt,status:'verified'};
  const records = {snapshots:[newer,primary,local],mainlines:[head]};
  const render = (kind='mainline') => overviewPanel({...qualityPortfolio(records,kind),kind,labels:roundLabels});
  const main = render();
  assert.match(main,/远程主线 · 1.*开发分支 · 1.*未分类 · 1.*全部轮次 · 3/s);
  assert.match(main,/已取得主线回执.*1 \/ 2.*用例通过.*2 \/ 3/s);
  assert.match(main,/main-a.*origin\/release\/a.*111111111/);
  assert.match(main,/local\/example.*本地项目没有远程主线/s);
  assert.doesNotMatch(main,/dev-b/);
  assert.match(render('development'),/开发分支.*仅供对照.*dev-b/s);
  assert.doesNotMatch(render('development'),/main-a/);
  head.headSha = 'a'.repeat(40);
  assert.match(render(),/缺少主线证据.*暂无符合条件的测试回执.*主线历史 · 1/s);
  assert.doesNotMatch(render(),/main-a|dev-b|<strong>0 \/ 0<\/strong>|data-action="portfolioBusiness"/);
  head.branch = 'release/<img>';
  assert.match(render(),/origin\/release\/&lt;img&gt;/);
  assert.doesNotMatch(render(),/<img>/);
});

test('带仓库参数的工作台可切仓、退回总览、保留巡检筛选，轮次失效或无快照时不借用其他仓库',async t=>{
  const listeners = {};
  const node = {dataset:{governanceUrl:target},addEventListener(key,fn){listeners[key]=fn;},querySelector(){return null;}};
  const panel = {...node};
  const main = {...node};
  const doc = {querySelector(key) {
    return key === '#quality-snapshots' ? null : key === '#panel' ? panel : key === '#quality' ? main : {...node,addEventListener(){}};
  }};
  const snapshots=[snapshot('local',3,'local/temperature'),snapshot(),snapshot('r1',1)];
  const location={search:'?repository=acme%2Ftemperature',hash:'',
    get href(){ return 'http://localhost/quality/'+this.search+this.hash; }};
  const window={addEventListener(key,fn,opts){if (!opts?.once) listeners[key]=fn;},scrollTo(){},
    history:{replaceState(_,__,url){ location.search = new URL(url,location.href).search; }}};
  const issues = [], mainlines = [];
  const experiments = [{repository:repo,baselineSha:'e'.repeat(40),checks:[
    {scenario:'control',expected:['negative'],passed:['negative'],verdict:'observed',findings:[],runId:'trial-1'},
  ]}];
  const fetch = async path=>{
    assert.equal(path,'api/records');
    return {ok:true,json:async()=>({snapshots,issues,mainlines,experiments,businessBaselines:[]})};
  };
  for (const [key,value] of Object.entries({document:doc,location,window,fetch})) {
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>before ? Object.defineProperty(globalThis,key,before) : delete globalThis[key]);
  }
  await import('../packages/quality-center/client/quality.js');
  const route = hash=>{location.hash='#'+hash;listeners.hashchange();};
  const click = (action,value='')=>{
    listeners.click({target:{closest:()=>({dataset:{action,value}})}});
    route(String(location.hash));
  };
  const select = (key,value) => {
    listeners.change({target:{dataset:{key},value}});
    route(String(location.hash));
  };
  assert.match(panel.innerHTML,/尚未核对远程主线/);
  assert.doesNotMatch(panel.innerHTML,/value="r2" selected/);
  assert.match(panel.innerHTML,/repository=acme%2Ftemperature/);
  location.search='?repository=acme%2Ftemperature&repository=local%2Ftemperature';
  route('');
  assert.match(panel.innerHTML,/项目参数重复或冲突/);
  assert.doesNotMatch(panel.innerHTML,/governance-link|data-key="run"/);
  location.search='?repository=acme%2Ftemperature';
  route('repo=local%2Ftemperature');
  assert.match(panel.innerHTML,/项目参数重复或冲突/);
  route('repo=acme%2Ftemperature&repo=local%2Ftemperature');
  assert.match(panel.innerHTML,/项目参数重复或冲突/);
  click('reset');
  assert.equal(location.search,'');
  assert.match(panel.innerHTML,/跨项目质量总览/);
  location.search='?repository=acme%2Ftemperature';
  route('');
  select('kind','experiment');
  assert.match(panel.innerHTML,/暂时没有“独立试验”轮次.*查看独立保护基线试验/s);
  click('tab','baseline');
  assert.match(panel.innerHTML,/独立保护基线 · 旁路试验.*原样对照.*trial-1/s);
  assert.doesNotMatch(panel.innerHTML,/本轮通过/);
  click('tab','business');
  select('kind','legacy');
  assert.match(panel.innerHTML,/本项目尚未取得可用的业务基线/);
  assert.match(panel.innerHTML,/value="r2" selected/);
  select('repo','local/temperature');
  assert.equal(location.search,'');
  assert.doesNotMatch(panel.innerHTML,/governance-link/);
  assert.match(panel.innerHTML,/本地项目没有远程主线/);
  select('kind','all');
  assert.match(panel.innerHTML,/value="local" selected/);
  route('repo=acme%2Ftemperature&run=r2&tab=audit&category=tests&finding=tracked&q=BUG-12');
  click('planFinding','test.negative');
  assert.match(panel.innerHTML,/准备整改.*BUG-12.*登记规划/s);
  click('backToAudit');
  assert.match(panel.innerHTML,/value="tests" selected.*value="tracked" selected.*value="BUG-12"/s);
  route('repo=acme%2Ftemperature&run=missing&tab=business');
  assert.match(panel.innerHTML,/找不到该轮回执/);
  click('latest');
  assert.match(panel.innerHTML,/尚未核对远程主线/);
  const primary = snapshot('first-main',1), development = snapshot('latest-dev',3);
  primary.round = {kind:'mainline',branch:'release'};
  development.round = {kind:'development',branch:'feature/x'};
  snapshots.push(primary,development);
  mainlines.push({repository:repo,status:'verified',branch:'release',headSha:primary.headSha,observedAt:primary.startedAt});
  route('repo=acme%2Ftemperature&tab=business');
  assert.match(panel.innerHTML,/value="first-main" selected.*远程主线基准.*origin\/release/s);
  assert.doesNotMatch(panel.innerHTML,/latest-dev/);
  select('kind','development');
  assert.match(panel.innerHTML,/value="latest-dev" selected.*开发分支 · 仅供对照.*feature\/x.*value="first-main" selected/s);
  select('base','');
  assert.match(panel.innerHTML,/与主线对比/);
  click('base','first-main');
  assert.match(panel.innerHTML,/对照 远程主线/);
  route('repo=acme%2Ftemperature&kind=pr&run=latest-dev');
  assert.match(panel.innerHTML,/轮次类别与链接不符/);
  assert.doesNotMatch(panel.innerHTML,/value="latest-dev" selected/);
  route('repo=acme%2Ftemperature&run=latest-dev');
  assert.match(panel.innerHTML,/value="development" selected/);
  location.search='';
  route('run=latest-dev');
  assert.match(panel.innerHTML,/value="acme\/temperature" selected.*value="development" selected/);
  snapshots.push(snapshot('latest-dev',4,'org/other'));
  route('run=latest-dev');
  assert.match(panel.innerHTML,/多个项目使用相同运行号/);
  snapshots.pop();
  route('run=latest-dev');
  click('tab','overview');
  assert.match(panel.innerHTML,/value="mainline" selected/);
  assert.doesNotMatch(panel.innerHTML,/latest-dev/);
  route('');
  select('kind','legacy');
  assert.match(panel.innerHTML,/跨项目质量总览.*value="legacy" selected/);
  select('kind','development');
  assert.match(panel.innerHTML,/跨项目质量总览.*value="development" selected.*latest-dev/s);
  mainlines[0].headSha='a'.repeat(40);
  select('kind','mainline');
  assert.match(panel.innerHTML,/主线历史 · 1/);
  click('roundHistory',repo);
  assert.match(panel.innerHTML,/value="first-main" selected.*历史主线 · 仅供对照/s);
  click('kind','mainline');
  assert.match(panel.innerHTML,/暂无符合条件的测试回执.*主线历史 · 1/s);
  assert.doesNotMatch(panel.innerHTML,/远程主线基准/);
  route('repo=org%2Fother');
  assert.match(panel.innerHTML,/尚未接入/);
  assert.doesNotMatch(panel.innerHTML,/acme%2Ftemperature/);
  click('reset');
  assert.match(panel.innerHTML,/跨项目质量总览/);
  issues.push({message:'broken'});
  route('repo=org%2Fother');
  assert.match(panel.innerHTML,/1 份记录未加载.*无法确认/);
  assert.doesNotMatch(panel.innerHTML,/尚未接入/);
});
