import assert from 'node:assert/strict';
import {test} from 'node:test';
import {businessPanel,overviewPanel} from '../packages/quality-center/client/portfolio.js';

const catalog = {
  repository:'acme/bridge', components:[{id:'reader',title:'温度采集器'}],
  contracts:[{id:'read.temp'}], cases:[{id:'normal'},{id:'retry'}],
};
function protection() {
  const features = ['failed','gap','changed','unknown','passed'].map((status,index) => ({
    id:'sensor.' + index,title:['恢复采集','断连提醒','刷新读数','模型转换','历史导出'][index],
    status,priority:index === 0 || index === 4 ? 'critical' : 'important',
    impact:'无法及时更新温度 <script>',regressed:index === 0,affected:index === 0,
    reasons:index === 0 ? ['接口文件变化 read.temp'] : [],componentIds:['reader','removed'],
    caseIds:['normal','old'],retestIds:index === 0 ? ['retry','old'] : [],
    requirements:[{behaviorId:'recover.' + index,version:2,expect:'重连后保留 <读数>',status,
      componentIds:['reader','removed'],interfaces:['read.temp','legacy'],caseIds:['normal','old'],
      issues:index === 0 ? ['读取失败 <err>'] : [],cases:[
        {id:'normal',status,available:true},{id:'old',status:'gap',available:false},
      ]}],
  }));
  return {
    repository:catalog.repository,headSha:'a'.repeat(40),runId:'report-a',previousRunId:'report-b',
    baseline:{version:3,digest:'b'.repeat(64),sourceSha:'c'.repeat(40)},risk:'high',
    warnings:['缺少源码证据 <input>'],retestIds:['retry','old'],features,
    summary:{total:5,passed:1,failed:1,changed:1,gap:1,unknown:1,affected:1,critical:2,criticalPassed:1,regressed:1},
  };
}
const render = (business,query = '') => businessPanel(business,catalog,new URLSearchParams(query));

test('业务保护分母仅为基线内关键功能，提交与独立试验分开，风险和证据状态逐项可查', () => {
  const html = render(protection());
  assert.match(html,/business-summary.*关键功能.*1 \/ 2.*50%/s);
  assert.match(html,/变更或异常涉及.*验证失败.*退化 1.*保护缺失.*预期变化 1.*证据不足 1/s);
  assert.match(html,/business-risk[^>]*>.*高风险/s);
  assert.match(html,/试点建议/);
  assert.match(html,/业务基线 v3/);
  assert.match(html,/data-action="tab" data-value="baseline"/);
  assert.match(html,/不授予发布权限/);
  assert.match(html,/缺少源码证据 &lt;input&gt;/);
  assert.equal(html.match(/<details class="business-feature"/g).length,5);
  for (const status of ['failed','gap','changed','unknown','passed']) assert.ok(html.includes('data-status="' + status + '"'));
});

test('按功能展示影响、不可退化预期、回执和建议复测，缺失的对象不产生错误入口', () => {
  const html = render(protection(),'businessFilter=affected');
  assert.match(html,/data-feature="sensor\.0".*恢复采集.*无法及时更新温度 &lt;script&gt;.*接口文件变化 read.temp/s);
  assert.match(html,/data-behavior="recover\.0".*重连后保留 &lt;读数&gt;.*v2.*读取失败 &lt;err&gt;/s);
  assert.match(html,/data-action="treeComponent" data-value="reader".*温度采集器/s);
  assert.match(html,/data-action="contract" data-value="read\.temp"/);
  assert.match(html,/data-action="case" data-value="normal"/);
  assert.match(html,/建议复测.*data-action="case" data-value="retry"/s);
  assert.match(html,/old.*未登记/s);
  assert.doesNotMatch(html,/data-value="(?:old|removed|legacy)"|<input>|<script>|<读数>|<err>|断连提醒/);
  assert.match(render(protection(),'q=refresh'),/没有匹配/);
  assert.match(render(protection(),'businessFilter=regressed&q=恢复'),/data-feature="sensor\.0"/);
  assert.doesNotMatch(render(protection(),'businessFilter=regressed&q=恢复'),/data-feature="sensor\.1"/);
});

test('无关键项或无对照时不展示虚假零风险，旧项目无基线时给出接入指引', () => {
  const report = protection();
  Object.assign(report.summary,{critical:0,criticalPassed:0});
  Object.assign(report,{previousRunId:null,risk:'unknown'});
  const html = render(report);
  assert.match(html,/未指定关键功能/);
  assert.match(html,/变更或异常涉及.*<strong>1<\/strong>.*暂无对照轮次/s);
  assert.match(render(report,'businessFilter=affected'),/data-feature="sensor\.0"/);
  assert.doesNotMatch(render(report,'businessFilter=affected'),/data-feature="sensor\.2"/);
  assert.doesNotMatch(html,/0 \/ 0|NaN|Infinity|无风险/);
  const empty = render({baseline:null,warnings:[]});
  assert.match(empty,/business-empty.*尚未.*业务基线.*关键功能.*预期.*用例/s);
  assert.match(empty,/data-action="tab" data-value="plan"/);
  assert.doesNotMatch(empty,/business-summary|0%/);
});

test('跨项目总览展示各仓关键功能保护比例、风险和精确轮次，未接入仓保留入口', () => {
  const projects = [protection(),{baseline:null}].map((business,index) => ({
    business,snapshot:{catalog:{...catalog,repository:'acme/repo-' + index},runId:'run-' + index},
    audit:{templates:[],categories:[],findings:[]},
  }));
  const html = overviewPanel({projects,shared:[]});
  assert.match(html,/关键功能验证/);
  assert.match(html,/data-action="portfolioBusiness" data-value="\[&quot;acme\/repo-0&quot;,&quot;run-0&quot;\]".*1 \/ 2.*高风险/s);
  assert.match(html,/data-action="portfolioBusiness" data-value="\[&quot;acme\/repo-1&quot;,&quot;run-1&quot;\]".*未接入/s);
});

test('按报告汇总去重的历史缺陷，只对未通过的预期提示需复核，按缺陷号可检索', () => {
  const report = protection();
  report.summary.defects = 1;
  report.summary.defectsAtRisk = 1;
  for (const idx of [0,4]) report.features[idx].requirements[0].defect = 'GH-12 <script>';
  const html = render(report,'q=GH-12');
  assert.match(html,/已关联历史缺陷 1 项，需复核 1 项/);
  assert.equal(html.match(/class="business-defect"/g).length,2);
  assert.match(html,/GH-12 &lt;script&gt;.*需复核/s);
  assert.doesNotMatch(html.split('data-feature="sensor.4"')[1],/需复核/);
  assert.doesNotMatch(html,/缺陷复现|<script>|data-feature="sensor.1"/);
  assert.doesNotMatch(render(report,'businessFilter=defectRisk'),/data-feature="sensor.4"/);
});

test('业务页按缺陷反查功能、修复版本与去重回归用例，不为失效绑定生成回执链接',()=>{
  const report=protection();
  const defect={id:'#302',title:'进度 <script> 丢失',beforeSha:'1'.repeat(40),fixSha:'2'.repeat(40),
    status:'changed',regressed:false,featureIds:['sensor.1'],behaviorIds:['recover.1'],
    caseIds:['normal','retry'],cases:[{id:'normal',status:'passed',available:true},{id:'retry',status:'changed',available:false}]};
  report.defects=[defect];
  report.features[1].requirements[0].defect=defect.id;
  const html=render(report,'businessDefect=%23302');
  assert.match(html,/历史缺陷与回归用例/);
  assert.match(html,/data-defect="#302".*进度 &lt;script&gt; 丢失.*需复核/s);
  assert.match(html,/修复前.*1{40}.*修复后.*2{40}/s);
  assert.match(html,/data-action="businessDefect" data-value="#302"/);
  assert.match(html,/data-feature="sensor.1"/);
  assert.doesNotMatch(html,/data-feature="sensor.0"|<script>/);
  const card=html.split('data-defect="#302"')[1].split('</article>')[0];
  assert.match(card,/data-action="case" data-value="normal"/);
  assert.match(card,/retry · 回执不可用/);
  assert.doesNotMatch(card,/data-value="retry"/);
  assert.match(render(report,'q=进度'),/data-feature="sensor.1"/);
  assert.doesNotMatch(render(report,'q=进度'),/data-feature="sensor.2"/);
  assert.doesNotMatch(render(report,'businessDefect=unknown'),/data-feature="/);
});
