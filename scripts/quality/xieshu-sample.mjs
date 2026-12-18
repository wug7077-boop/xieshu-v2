import {testAssets} from './xieshu-ownership.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { validateCatalog } from './catalog.mjs';
import { registerWorkspace } from './xieshu-components.mjs';
import { registerReviewed } from './xieshu-registration.mjs';

const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const catalog = read('pilots/xieshu.json');
// These four original selectors now run against the current gateway and CLI.
for (const item of catalog.behaviors) if (item.id.startsWith('sender.')) item.feature = '自动唤醒';
catalog.behaviors.push({id:'sender.progress',version:1,feature:'自动唤醒',variant:'boundary',
  expect:'连续十二次收件均有进展时，始终保留已核验的发件终端，不因总时长超过单次阻塞上限而撤回。',
  componentIds:['wakegw'],interfaces:['senderHealth']});
catalog.cases.push({id:'wake.progress',behaviorIds:['sender.progress'],level:'L1',
  file:'test/communication-message-wake.test.mjs',name:'sender health stays ready across twelve progressing inbox reads'});
catalog.title = '协枢 V2';
const {nodes} = read('../../docs/explanation/design/architecture-model.json');
catalog.sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: import.meta.dirname, encoding: 'utf8'}).trim();
function register(id, feature, variant, expect, componentIds, interfaces, file, name, level = 'L1') {
  for (const key of componentIds) {
    if (catalog.components.some(row => row.id === key)) continue;
    catalog.components.push({id: key, title: nodes.find(row => row.id === key).title});
  }
  catalog.behaviors.push({id, version: 1, feature, variant, expect, componentIds, interfaces});
  catalog.cases.push({id: id + '.contract', behaviorIds: [id], level, file: 'test/' + file + '.test.mjs', name});
}

register('sender.terminal', '任务对话', 'normal', '从已核验的服务终端发送消息，不能继承用户会话身份。',
  ['wakegw', 'orcaWt'], ['orca terminal show', 'orca orchestration send'], 'communication-message-wake',
  'the communication service sends from its own Orca terminal without inheriting a chat identity');
register('gateway.delivery', '自动唤醒', 'recovery', '终端不可用或会话忙时暂缓发送，回执不明时不重发，超时后显式催办才能重试。',
  ['wakegw'], ['wakeGateway.poll', 'wakeGateway.renudge'], 'wake-gateway',
  'slim wake gateway probes sender, delivers when idle, reconciles lost receipt, and expires to failed for manual renudge');
register('gateway.access', '自动唤醒', 'boundary', '控制器凭据只可办理绑定工单和原始运行的唤醒操作，健康查询只读缓存。',
  ['wakegw', 'bus4330'], ['senderHealth', 'submitWake'], 'controller-wake-http',
  'controller token requires issue and original Run, has only gateway operations, and reads cached sender health');
register('gateway.backoff', '自动唤醒', 'error', '只有不确定批次且回执未核实时，继续遵循退避间隔。',
  ['wakegw'], ['wakeGateway.poll'], 'orchestrator-hardening',
  '[B16] wake-gateway preserves backoff on unresolved uncertain batch without deferred rows');
register('agent.models', '任务派发', 'normal', '先核对仓库身份，再读取可用模型选项。',
  ['agImpl', 'orcaWt'], ['orca agent models'], 'orca-model-catalog',
  'reads the verified Orca repository catalog and returns safe model choices');
register('review.alarm', '任务派发', 'boundary', '审查告警只进入时间线，不能替代正式审查结论。',
  ['orcaMail', 'agRev'], ['orca orchestration inbox'], 'issue-worker-report',
  '#389 A3: #408 形态的审查告警只进时间线，离线收件仍只认正式结论');
register('feedback.reconcile', '交付反馈', 'recovery', '回执不明时仅按原请求号、收件方、主题和完整正文确认发送结果。',
  ['orcaMail', 'orcaWt'], ['orca orchestration request-show', 'orca orchestration send'], 'orca',
  'a native request confirms only its original send, target and full feedback body');
register('drain.fresh', '项目生命周期', 'boundary', '容器排空期间拒绝新操作和迟到的预留。',
  ['dbMain'], ['admitProjectTask'], 'lifecycle-drain',
  'draining container rejects fresh and late reservations and scoped writes while another connection can write');
for (const [scope, label] of [['container','容器'], ['instance','实例']]) {
  register('drain.recover.' + scope, '项目生命周期', 'recovery', label + '排空期间可以沿原预留恢复，拒绝新操作键。',
    ['dbMain'], ['admitProjectTask'], 'lifecycle-drain',
    'draining ' + scope + ' recovers the original intake reservation and rejects a new operation key');
}
register('quality.read', '测试中心', 'error', '拒绝跨站与写请求，区分空目录、损坏记录和读取失败。',
  ['ui4328'], ['GET /xieshu/quality/api/records'], 'quality-center-host',
  '测试中心只读同源访问，空目录、读取失败与单份损坏分别呈现');
register('quality.lifecycle', '测试中心', 'recovery', '卸载后释放路由，重新装配后导航只出现一次。',
  ['ui4328'], ['GET /xieshu/quality/api/records'], 'quality-center-host',
  '测试中心路由和导航可独立卸载重装，工作台静态资源限定为公开清单');

register('architecture.paths', '架构校验', 'error', '架构图存在失效路径、错误连线或未登记的引擎文件时，校验应失败。',
  ['ui4328','wfV2'], ['verifyArchitectureModel'], 'architecture-html',
  'verifyArchitectureModel catches dead paths, false edge claims, and unmapped engine files', 'L0');

register('quality.onboarding', '质量接入', 'error', 'CLI 从调用仓初始化，保留已有配置，拒绝错仓和不安全路径。',
  ['cli'], ['xieshu quality init', 'xieshu quality doctor'], 'quality-onboarding',
  'quality 命令从调用仓初始化，配置与报告均不覆盖，拒绝默认目录符号链接、错仓和执行空目录');
register('quality.impact', '质量接入', 'boundary', '循环关联和跨组件用例不重复计数，缺少映射与首次采集分别提示。',
  ['cli', 'ui4328'], ['xieshu quality impact'], 'quality-onboarding',
  '循环关系、跨组件共用例、移除保护、声明无使用方和首次取证按不同原因处理');
register('quality.tree', '测试中心', 'normal', '功能视图按范围汇总，共用的用例只计算一次，保留未映射行为。',
  ['ui4328'], ['GET /xieshu/quality/api/records'], 'quality-tree',
  '功能树按功能限定共享组件的用例，同一用例多路径只计一次，行为缺口仍可见');
register('quality.review', '独立保护', 'error', '复核决定须对应独立评审者、同一轮次、同一策略和完整候选。',
  ['cli'], ['evaluateProtection'], 'quality-protection-policy',
  '变更夹具须独立复核，作者自批、换提交、换规则、换轮次或缺证据均不能复用决定');

// Follow the live verification rerun and persisted recipient paths. Neither
// a successful merge nor a replay of the previous runtime verifies these.
register('workflow.receipt', '任务恢复', 'recovery', '派发回执丢失后按原键重读，不产生第二次派发。',
  ['wfV2','dbMain'], ['triggerRerun','readChecks'], 'orchestrator-business-recovery',
  '合并前重测派发丢失回执，重启后按原键核对同一尝试且不重复派发');
register('worker.session', '任务恢复', 'recovery', '从控制器记录恢复原发起会话，拒绝无效身份。',
  ['wakegw','dbMain'], ['communicationThread','pendingWakeOutbox','wakeGateway.poll'], 'orchestrator-business-recovery',
  '唤醒网关重启后从控制库恢复原发起会话和工作区，拒绝无效身份');
for (const behavior of catalog.behaviors) {
  if (['sender.pending','sender.progress','sender.expiry'].includes(behavior.id)) behavior.defect='#329';
  if (['drain.recover.container','drain.recover.instance'].includes(behavior.id)) behavior.defect='#306';
}
registerWorkspace(catalog,register);
register('workflow.merge-binding', '合并前验证', 'boundary', '首轮检查、批准重测与合并核对同一候选和对应基点，回执未知时只读原 PR。',
  ['wfV2','ghActions'], ['readChecks','mergePullRequest'], 'orchestrator-business-recovery',
  '首轮 CI 不借用其他检查，重测后基点前移阻止合并，已发送的合并只核对原回执');
register('delivery.ci-link', '交付记录', 'boundary', '交付证据仅保留本仓有效的 CI 运行链接，排除其他仓库和带凭据的地址。',
  ['ghActions', 'experimentRecords'], ['projectDeliveryEvent'], 'delivery-event',
  'candidate and CI evidence retains the actual activity output and only links that repository’s GitHub run', 'L0');
register('quality.contracts', '测试中心', 'boundary', '登记接口和装配后，保留有效关系并拒绝歧义引用。',
  ['qualityCenter'], ['quality.catalog'], 'quality-governance',
  '项目报告保留可追溯的接口与装配，隔离扩展私有字段并拒绝歧义引用');
register('quality.scan', '质量接入', 'normal', '识别跨文件常量及作用域内注入，保留装配来源。',
  ['cli'], ['xieshu quality discover'], 'quality-scan',
  '静态发现入口及作用域注入，解析相对导入的契约常量，区分提供方和装配包名');
register('quality.audit', '测试中心', 'recovery', '复核已跟踪的问题，展示证据变化。',
  ['qualityCenter','cli'], ['quality.audit'], 'quality-governance',
  '十大分类巡检区分漏登记、必需服务缺失、版本差异与待取证，复查后关闭对应项');
register('quality.portfolio', '测试中心', 'boundary', '避免跨仓同名服务和重复轮次误关联。',
  ['qualityCenter','cli'], ['quality.overview'], 'quality-governance',
  '每仓只取最新快照，跨项目影响按显式共享标识连接并去重下游用例');
register('quality.assembly', '测试中心', 'error', '加载证据必须对应本次检出的目标组合和组件。',
  ['qualityCenter'], ['quality.observation'], 'quality-governance',
  '装配的运行证据须绑定同仓提交、宿主、组合和成员，配置记录不能替代运行证据');

register('quality.spec', '质量接入', 'normal', '每个实施条款都能定位到实现和回归文件。',
  ['qualityCenter'], ['quality.spec'], 'quality-spec',
  '测试中心每项实施要求可追到实现与回归文件，新增专项测试纳入同一份 Spec');
register('quality.matrix', '测试中心', 'normal', '按矩阵单格查看精确的行为与去重用例。',
  ['qualityCenter'], ['quality.matrix'], 'quality-matrix-history',
  '矩阵选格按组件和行为精确关联，共用例只计一次，保留缺口且不混入其他组件的行为');
register('quality.scope', '测试中心', 'boundary', '扫描范围缩小时保留旧缺口。',
  ['qualityCenter','cli'], ['quality.audit'], 'quality-completeness',
  '仅有文件数、范围缩小或截断时，旧的未归属文件和插件候选不能计为已解决');
register('quality.mcp', '质量接入', 'error', '只读查询不得执行测试或接受目录参数。',
  ['cli','qualityCenter'], ['xieshu quality mcp'], 'quality-mcp',
  '只读 MCP 从同仓快照查询组件、依赖、复测和独立保护，拒绝路径注入、执行与跨轮混用');
register('quality.ci', '质量接入', 'boundary', '分片齐全且受测输入一致才生成项目报告。',
  ['cli'], ['xieshu quality ci-merge'], 'quality-ci',
  'CI 按受测提交、触发来源、环境和分片汇总，同轮重导幂等，拒绝串轮、漏片和未知用例');
register('quality.mutation', '独立保护', 'recovery', '变异试验分别核对路径触达和断言检出。',
  ['cli'], ['quality.assertion'], 'quality-assertion-experiment',
  '同一变异分辨精确断言、命中后放过、未触达和补断言后恢复');
register('quality.response', '独立保护', 'error', '识别消费方要求的字段缺失和类型变化。',
  ['cli'], ['quality.response'], 'quality-response-contract',
  '同一消费约定下缺字段和字段类型改变分别定位，额外字段不触发偏差');
register('quality.evidence', '测试中心', 'boundary', '独立验证不能抬高日常用例通过数。',
  ['qualityCenter','cli'], ['xieshu quality publish'], 'quality-evidence-import',
  '接口样例与断言试验独立于项目用例，按仓库和运行号隔离冲突并过滤原始数据');

const responsibilities = {
  wakegw:'探测发件终端，按会话状态和退避间隔投递，核对不明回执。', bus4330:'投影任务对话并推送状态变化。',
  orcaRun:'创建委托运行并核对原始操作回执。', orcaWt:'托管独立工作树和 Orca 会话。',
  agImpl:'在绑定工作树实施并提交候选。', orcaMail:'接收并核对委托和审查回信。', agRev:'独立审查候选。',
  ghActions:'在托管端校验候选并执行批准后重测。', wfV2:'按任务推进交付并核对外部副作用。',
  dbMain:'保存任务、容器和项目状态。', ui4328:'按组合装配工作台并提供导航。',
  cli:'在宿主以外执行项目管理、采集与诊断。', workers:'在单一守护进程中调度编排运行，持久化等待和恢复状态。',
  hookUser:'核对运行时 Hook 的配置、来源和可信状态。',
};
for (const component of catalog.components) component.responsibility ??= responsibilities[component.id];
for (const id of ['wfV2','workers','wakegw','bus4330']) {
  catalog.components.find(c => c.id === id).paths = nodes.find(row => row.id === id).codePaths;
}
catalog.components.find(c => c.id === 'wfV2').type = 'workflow';
catalog.components.find(c => c.id === 'cli').paths = ['scripts/quality','scripts/check-architecture.mjs'];
catalog.components.find(c => c.id === 'hookUser').paths = ['src/control/codex-hook-trust.mjs'];
catalog.components.find(c => c.id === 'orcaRun').paths = ['src/control/issue-delegation.mjs'];
catalog.quality = {testAssets:testAssets(),templates:['node','cli','plugin','workflow','web','module'], framework:'node:test', runtime:'Node.js 24',
  rules:['AGENTS.md','docs/reference/architecture.md'], baseline:'scripts/quality/pilots/xieshu-protected.json'};
catalog.contracts.push(
  {id:'quality.records', providerId:'qualityCenter', consumers:[{componentId:'ui4328'}],
    paths:['packages/quality-center/src/http.mjs','packages/quality-center/src/records.mjs']},
  {id:'quality.summary',title:'GET /xieshu/quality/api/summary',providerId:'qualityCenter',
    consumers:[{componentId:'repoGovernance',optional:true}],
    paths:['packages/quality-center/src/http.mjs','packages/quality-center/client/impact.js']},
  {id:'quality.projects',title:'GET /xieshu/quality/api/projects',providerId:'qualityCenter',
    consumers:[{componentId:'repoGovernance',optional:true}],
    paths:['packages/quality-center/src/http.mjs','packages/quality-center/src/records.mjs']},
  {id:'orca.terminal.show', external:true, sharedKey:'orca/terminal/show', consumers:[{componentId:'wakegw'},{componentId:'orcaWt'}]},
);
for (const item of catalog.behaviors) {
  if (item.interfaces.includes('orca terminal show')) item.interfaces.push('orca.terminal.show');
  if (item.interfaces.includes('GET /xieshu/quality/api/records')) {
    item.componentIds.push('qualityCenter');
    item.interfaces.push('quality.records');
  }
  if (item.id === 'quality.lifecycle') item.interfaces.push('webServer');
}

const connector = nodes.find(row => row.id === 'imconn');
catalog.components.push({id:connector.id,title:connector.title,type:'connector',paths:connector.codePaths,
  responsibility:'核验外部 IM 入站消息，随消费游标登记通知，按原操作键核对发件回执。'});
const kernel = nodes.find(row => row.id === 'kernel');
catalog.components.push({id:kernel.id,title:kernel.title,type:'module',paths:kernel.codePaths,
  responsibility:'驱动微编排纯函数状态机、异步并发调度、等待裁决与 SQLite 内核表持久化恢复。'});
await registerReviewed(catalog);
if (process.argv.includes('--local-only')) {
  const local = catalog.cases.filter(c=>c.level==='L0' || c.level==='L1');
  console.error('本地分片清单排除专项 ' + (catalog.cases.length - local.length) + ' 条，完整范围见默认清单。');
  catalog.cases = local;
}
validateCatalog(catalog,{importOnly:true});
console.log(JSON.stringify(catalog, null, 2));
