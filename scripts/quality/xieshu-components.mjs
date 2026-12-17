// Project-owned semantics. Versions, profile membership and declared npm ranges
// come from the workspace so a package update needs no second version edit.
import { readFileSync, readdirSync } from 'node:fs';
import { declaration, kinds, lockedVersion } from './dependencies.mjs';

const root = new URL('../../',import.meta.url);
const read = file => JSON.parse(readFileSync(new URL(file,root)));
const plugins = [
  ['agent-profiles','agentProfilesPage','Agent 配置插件','代理允许的角色、模型和推理配置查询与保存。'],
  ['ci-panorama','ciPanorama','CI 全景插件','按仓库汇总流水线、重跑链和读取异常。'],
  ['communication','communicationPage','任务对话插件','通过工作台用户入口读取和发送任务消息，隔离会话凭据。'],
  ['container-config','containerConfig','容器配置插件','读取、提交配置并从控制端订阅修订变化。'],
  ['document-governance','documentGovernance','文档治理兼容入口','将旧文档治理地址重定向至治理中心，拒绝旧接口写入。'],
  ['experiment-records','experimentRecords','试验与交付记录插件','读取试验归档，挂载交付记录查询并管理可选的实时连接。'],
  ['experiment-runner','experimentRunner','试验执行插件','在配置的工作树启动本机试验并维护执行状态。'],
  ['experiment-workbench','experimentWorkbench','试验工作台插件','展示试验、交付记录及分层证据，按装配提供启动入口。'],
  ['gate-diagnostics','gateDiagnostics','门禁诊断插件','在可信控制端查询诊断或运行隔离冒烟检查。'],
  ['investigations','investigations','调查详情插件','从控制端只读查询调查列表、通道和待确认草稿。'],
  ['issue-observer','issueObserver','观察者情报插件','代理观察者配置、工单情报和历史记录查询。'],
  ['orchestration-board','orchestrationBoard','编排看板插件','展示编排运行、等待项和资源锁，通过受限代理办理操作。'],
  ['precommit-workbench','precommitWorkbench','门禁管理插件','管理项目级检查配置并按可用的交付记录回读门禁证据。'],
  ['project-admin','projectAdmin','项目接入插件','通过可信控制端管理项目登记并检查注入健康。'],
  ['quality-center','qualityCenter','测试中心插件','只读呈现项目质量快照、接口关系与复测范围。'],
  ['repo-governance','repoGovernance','治理中心插件','管理接入仓的代码治理、文档治理和门禁策略，读取接管证据。'],
  ['worktrees','worktrees','工作树插件','只读盘点项目工作树、归属和命名状态。'],
];

// Keep dependency owners scoped to the declaring manifest.
const rootUses = {
  '@noble/hashes':['wfV2'], marked:['orcaRun'], 'smol-toml':['hookUser'],
  yaml:['cli'], 'dependency-cruiser':['cli'], typescript:['cli'],
};

export function registerPackages(catalog) {
  const lock = read('package-lock.json');
  const rows = [];
  function record(pkg,dir,owners) {
    for (const kind of kinds) {
      for (const [name,spec] of Object.entries(pkg[kind] ?? {})) {
        const componentIds = owners(name);
        if (componentIds) rows.push({name,kind,source:dir ? dir + '/package.json' : 'package.json',
          declared:declaration(spec),version:lockedVersion(lock,dir,name),componentIds});
      }
    }
  }
  record(read('package.json'),'',name => Object.hasOwn(rootUses,name) ? rootUses[name] : null);
  const byName = new Map();
  for (const [folder,id,title,responsibility] of plugins) {
    const dir = 'packages/' + folder;
    const pkg = read(dir + '/package.json');
    const paths = ['src','client'].filter(part => pkg.files.includes(part)).map(part => dir + '/' + part);
    catalog.components.push({id,title,responsibility,type:'plugin',version:pkg.version,paths,
      attributes:{plugin:pkg.name},...(id === 'experimentRecords' ? {dependsOn:['experimentTrace']} : {})});
    byName.set(pkg.name,{id,patch:dir + '/' + pkg.dsh.bundle.patch.replace(/^\.\//,'')});
    record(pkg,dir,name => name.startsWith('@xieshu-v2/') ? null : [id]);
  }
  catalog.dependencies = rows;
  // Bundle order matters for host startup. A new plugin needs a reviewed role
  // and a stable ID before it can be associated with a project's test cases.
  catalog.assemblies = readdirSync(new URL('profiles/dsh/',root)).filter(f => f.endsWith('.json')).sort().map(file => {
    const profile = file.slice(0,-5), path = 'profiles/dsh/' + file;
    const members = read(path).dsh.profile.bundles.map(bundle => {
      if (!byName.has(bundle)) throw new Error('请为新增的 DSH 插件登记职责和用例 ' + bundle);
      return byName.get(bundle);
    });
    return {id:profile,host:'DSH',profile,componentIds:members.map(m => m.id),paths:[path,...members.map(m => m.patch)]};
  });
}

export function registerWorkspace(catalog,register) {
  catalog.components.push(
    {id:'qualityRemediation',title:'巡检整改与 Agent 编排',type:'module',version:read('packages/quality-runtime/package.json').version,
      paths:['packages/quality-runtime/tasks.mjs','packages/quality-center/client/remediation.js',
        'packages/quality-center/client/remediation-ui.js','scripts/quality/remediate.mjs',
        'scripts/quality/task-progress.mjs','scripts/quality/verify-dispatch.mjs','src/control/quality-worker.mjs','src/control/orchestrator/quality-intake.mjs'],
      responsibility:'把主线巡检结果归并为可核实的问题，接受操作员确认的委派并核对合入后的复测证据。',
      dependsOn:['qualityPatrol','qualityCenter','workers','cli']},
    {id:'qualityPatrol',title:'常驻质量巡检',type:'module',version:read('packages/quality-runtime/package.json').version,
      paths:['packages/quality-runtime','src/control/quality-policy.mjs','src/control/quality-patrol.mjs',
        'scripts/quality/service.mjs','scripts/quality/service-pass.mjs','scripts/quality/sync.mjs'],
      responsibility:'按本机授权核对活跃项目，串行执行巡检、恢复中断并提供只读运行状态。',dependsOn:['workers','cli']},
    {id:'experimentTrace',title:'试验分层投影',type:'module',version:read('packages/experiment-trace/package.json').version,
      paths:['packages/experiment-trace'],responsibility:'将历史事件映射到分层证据，保留未识别事件。'},
  );
  registerPackages(catalog);
  catalog.contracts = [
    {id:'webServer',external:true,sharedKey:'dsh/webServer',consumers:plugins
      .filter(([,id]) => !['experimentRecords','experimentRunner'].includes(id)).map(([,componentId]) => ({componentId}))},
    {id:'workbenchProjects',title:'工作台已接入项目列表',providerId:'projectAdmin',
      paths:['packages/project-admin/src/index.mjs'],consumers:[{componentId:'ciPanorama',optional:true}]},
    {id:'experimentRecords',title:'试验记录服务',providerId:'experimentRecords',
      paths:['packages/experiment-records/src/index.mjs'],consumers:[{componentId:'experimentWorkbench'}]},
    {id:'deliveryRecords',title:'交付记录服务',providerId:'experimentRecords',
      paths:['packages/experiment-records/src/delivery-records.mjs'],
      consumers:[{componentId:'experimentWorkbench'},{componentId:'precommitWorkbench',optional:true}]},
    {id:'experimentRunner',title:'试验执行服务',providerId:'experimentRunner',
      paths:['packages/experiment-runner/src/index.mjs'],consumers:[{componentId:'experimentWorkbench',optional:true}]},
    {id:'gateDiagnostics',title:'门禁诊断装配标记',providerId:'gateDiagnostics',
      paths:['packages/gate-diagnostics/src/index.mjs'],consumers:[]},
    {id:'precommitWorkbench',title:'门禁管理装配标记',providerId:'precommitWorkbench',
      paths:['packages/precommit-workbench/src/index.mjs'],consumers:[]},
  ];
  // Keep a shared test's assertions separate when their participants differ.
  function alsoProtects(original,id,variant,expect,componentIds,interfaces) {
    const {feature} = catalog.behaviors.find(row => row.id === original);
    catalog.behaviors.push({id,feature,variant,expect,componentIds,interfaces,version:1});
    catalog.cases.find(row => row.behaviorIds.includes(original)).behaviorIds.push(id);
  }
  register('workbench.records','试验与交付记录','normal','工作台查询试验和交付记录，卸载页面后记录服务仍可读。',
    ['experimentRecords','experimentWorkbench'],['deliveryRecords','experimentRecords'],'workbench-host',
    'Cordis owns the records service and releases the HTTP routes on unload');
  alsoProtects('workbench.records','workbench.record-routes','recovery','卸载记录服务后工作台路由随之释放。',
    ['experimentWorkbench'],['webServer']);
  alsoProtects('workbench.records','workbench.runner','boundary','执行器缺席时启动入口不可用，交付记录查询仍可用。',
    ['experimentRunner','experimentWorkbench'],['experimentRunner']);
  register('workbench.config','容器配置','boundary','只有已装配 Agent 配置页的宿主才显示可用入口。',
    ['agentProfilesPage','containerConfig'],['webServer'],'workbench-navigation',
    'the container-config profile links to Agent config only while it is mounted');
  register('workbench.ci','CI 全景','normal','页面和 API 可回读项目与流水线，卸载后释放路由。',
    ['ciPanorama'],['webServer'],'ci-panorama-host',
    'CI panorama serves pages and APIs, manages the project list, and releases routes on unload');
  alsoProtects('workbench.ci','workbench.ci-projects','recovery','CI 全景随项目接入服务的装卸读取已登记仓库，保留自有清单。',
    ['projectAdmin','ciPanorama'],['workbenchProjects']);
  register('workbench.messages','任务对话','boundary','任务对话只通过工作台用户入口访问控制端。',
    ['communicationPage'],['webServer'],'communication-workbench',
    'the task dialog page reaches the control end only as the workbench user entry');
  register('workbench.governance-redirect','治理中心','boundary','旧文档治理首页跳转至治理中心，拒绝原接口写入。',
    ['documentGovernance'],['webServer'],'project-admin-host',
    '旧 /xieshu/governance/ 路由 308 跳转至治理中心，项目接入与治理中心组合时链接至 Tab 2');
  alsoProtects('workbench.governance-redirect','workbench.governance-link','recovery','项目接入页仅在治理中心装配时显示对应文档治理入口。',
    ['projectAdmin','repoGovernance'],['webServer']);
  register('workbench.governance-reload','治理中心','recovery','治理中心卸载重装后恢复路由，限制接入仓边界，策略冲突不强制覆盖。',
    ['repoGovernance'],['webServer'],'repo-governance-host',
    'AC2 & AC3: 宿主装卸重装、同源校验、4330 策略绑定与豁免代理、仅已接入仓边界、入口 ② 零凭据、入口 ③ 防重与 ④ 冲突不强覆盖');
  register('workbench.governance-evidence','治理中心','normal','接管总览依据实际 CI 证据区分待验证、健康、观察和未知状态，支持筛选。',
    ['repoGovernance'],['webServer'],'repo-governance-host',
    'AC3: 4 维接管总览 5 档语义（pending-verification -> healthy 经 CI 缓存实证、observing、unknown）与客户端筛选/6 泳道切换');
  register('workbench.orchestration','编排看板','boundary','经控制端代理展示自定义流程，校验同源并隔离角色权限。',
    ['orchestrationBoard'],['webServer'],'orchestration-board',
    'orchestration-board renders arbitrary custom flows via daemon proxy and enforces origin & role isolation');
  register('workbench.inspection','工作树与调查','error','工作树和调查详情拒绝非回环宿主。',
    ['worktrees','investigations'],['webServer'],'readonly-pages-host',
    'read-only page bundles refuse a non-loopback host','L0');
  register('workbench.sidebar','观察者情报','recovery','装卸观察者页面时本宿主的导航同步更新，不改变另一宿主。',
    ['issueObserver'],['webServer'],'workbench-navigation',
    'sidebar links follow plugin mounts and disposals on their own host');
  register('workbench.gates','门禁管理','recovery','门禁诊断页面的宿主标记随装配提供，卸载后同路由一并释放。',
    ['gateDiagnostics'],['webServer','gateDiagnostics'],'quality-spec',
    '门禁诊断与提交前检查的独立装配分别注册、释放本插件的宿主标记');
  alsoProtects('workbench.gates','workbench.precommit','recovery','提交前检查页面的宿主标记随装配提供，卸载后同路由一并释放。',
    ['precommitWorkbench'],['webServer','precommitWorkbench']);
  register('workbench.delivery','门禁管理','boundary','交付记录可选，缺席或卸载后查询返回不可用。',
    ['precommitWorkbench'],['deliveryRecords','webServer'],'precommit-workbench-host',
    'gate readback works with optional delivery and diagnostic services on the same host');
  register('trace.protobuf','试验分层证据','boundary','识别数字及驼峰形式的事件，未知事件保留为未知。',
    ['experimentTrace'],['projectLayerTrace'],'lab-layers',
    'supports protobuf numeric and camelCase event type representations and preserves unknown events','L0');
  // A reconciled merge does not prove that dispatch or controller sessions
  // can be recovered. Their original selectors stay in the independent baseline.
  register('orchestrator.merge-receipt','交付恢复','recovery','按完整候选批准，合并回执丢失时重启后回读原 PR，不再次提交合并。',
    ['wfV2','workers'],['resolveWait','getPullRequest','mergePullRequest'],'orchestrator-e2e',
    'E2E: single-pr-delivery full lifecycle with review rejection, lost merge receipt crash-recovery, and exact-SHA approval');
  register('hook.trust','运行时 Hook','normal','只读解析指定用户配置，不改写原文件。',
    ['hookUser'],['codexHookTrust'],'codex-hook-trust',
    'Codex TOML diagnostics read the selected user config without changing it');
  register('delegation.choice','任务派发','error','否定、枚举和超限数量不能作为额外候选的派发依据。',
    ['orcaRun'],['candidateCountFromMessage'],'issue-delegation',
    'AC4/AC5: original message semantics reject negated, listed and excess quantities');
}
