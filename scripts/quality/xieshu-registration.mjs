import regression from './pilots/xieshu-regression.json' with {type:'json'};
import { registerBacklog } from './xieshu-backlog.mjs';
import { registerSources } from './xieshu-ownership.mjs';
import { fileURLToPath } from 'node:url';
import { registrationInventory } from './adapters/index.mjs';
import { applyRegistration } from './enrollment.mjs';

const root = fileURLToPath(new URL('../../',import.meta.url));

// These IDs and expectations belong to this project. A selector rename changes
// the rule's name, never its behavior or case ID. Scanning only checks the link.
export async function registerReviewed(catalog) {
  const entries = [];
  function suite(file, interfaces, componentIds = ['qualityCenter'], feature = '测试中心') {
    return (id, title, variant, expect, name) => {
      catalog.behaviors.push({id,title,version:1,feature,variant,expect,componentIds,interfaces});
      entries.push({file,name,id:id + '.contract',level:'L1',behaviorIds:[id]});
    };
  }

  suite('test/communication-message-wake.test.mjs',['wakeGateway.poll'],['wakegw'],'自动唤醒')(
    'wake.recipient.isolation','工作区身份隔离','boundary','同一会话的错误工作区行不得堵住合法待办，身份有冲突时不能发给未知工作区。',
    '同一会话的异常工作区行保持待核对，合法唤醒独立投递且不混入迟到的坏行');
  suite('test/quality-rounds.test.mjs',['qualityRecordFile'],['qualityCenter'],'质量证据')(
    'quality.storage.concurrent','并发写入容量','boundary','最后一个存档名额只能使用一次，原件重复导入仍然幂等。',
    '快照目录最后一个名额由并发发布独占，整批超额拒绝，满额重放仍幂等');
  suite('test/quality-rounds.test.mjs',['writeMainline'],['qualityCenter'],'质量证据')(
    'quality.storage.bytes','主线存档容量','boundary','容量不足时拒绝新记录，核对失败仍须撤销旧基准。',
    '快照总字节到顶后保留已有报告，主线按替换差额计费且核对失败仍撤销旧基准');
  suite('test/quality-delivery-evidence.test.mjs',['ci-observe'],['ghActions'],'质量证据')(
    'quality.delivery.failure','交付观察保留失败','error','核对合并快照、独立摘要并保留实际失败用例。',
    '观察任务在真实 Git 合并检出执行采集并生成独立报告，退出失败用例可回读');
  registerSources(catalog);
  registerBacklog(suite);
  suite('test/quality-centers-link.test.mjs',['quality.summary'],['qualityCenter'],'质量证据')(
    'quality.isolate.summary','坏记录按仓隔离','boundary','可定位的坏记录只影响该项目，来源不明时暂停目录主线结论。',
    '主线摘要与名册按项目隔离坏基线、坏指针及重复轮次，无法归属时暂停目录结论');
  suite('test/quality-rounds.test.mjs',['readQualityRecords'],['qualityCenter'],'质量证据')(
    'quality.isolate.store','截断与旧存档兼容','boundary','新文件截断后可查所属仓，旧文件只允许同内容幂等重发。',
    '新报告按仓定位截断文件，旧版文件重复发布保持幂等且拒绝覆盖');
  suite('test/quality-rule-links.test.mjs',['bindRuleLinks'],['qualityCenter'],'质量证据')(
    'quality.links.rule','业务规则追溯','boundary','只按同仓同版要求建立双向关联，拒绝失效链接并按用例去重。',
    '规则只关联同仓同版要求，按运行号和摘要双向定位，共用用例去重，错误链接不回退');
  suite('test/quality-rule-links.test.mjs',['bindRuleLinks'],['qualityCenter'],'质量证据')(
    'quality.links.ticket','同工单分别判定','boundary','等价复核、治理豁免与整改复测独立显示，过期和缺证不得掩盖失败。',
    '同一工单的限时等价复核、治理豁免引用与整改复测独立，过期和缺证都不能覆盖失败');
  suite('test/quality-rule-links.test.mjs',['bindRuleLinks'],['qualityCenter'],'质量证据')(
    'quality.links.read','规则导入核验','boundary','导入校验原件且幂等，换版后不得使用之前的关联。',
    '关联导入校验原件且幂等，治理只读摘要不含用例正文，换版后不沿用旧关联');
  suite('test/repo-governance-client.test.mjs',['quality.summary'],['repoGovernance'],'质量证据')(
    'quality.links.navigate','治理规则双向定位','boundary','同一版本下导航到对应规则和轮次，复核、豁免与复测保持独立。',
    '治理规则仅定位同仓同版的业务回执，原工单分列复核、豁免和复测状态');
  const resident=suite('test/quality-service.test.mjs',['xieshu quality service'],['qualityPatrol'],'持续巡检');
  const residentView=suite('test/quality-service.test.mjs',['quality.patrol'],['qualityPatrol','qualityCenter'],'持续巡检');
  resident('quality.service.policy','本机授权','boundary','未配置不得启用，更新或移除前须停用，操作不影响其他登记库。',
    '常驻巡检须明确配置和启用，停用及移除仅影响本机策略，拒绝越权参数');
  suite('test/quality-service.test.mjs',['startXieshuDaemon'],['qualityPatrol','workers'],'持续巡检')('quality.service.lifecycle','统一托管','normal','同一守护进程接管调度，重启继承到期时间并允许立即核对或停用。',
    '统一守护进程动态接管巡检，重启沿用到期时间，立即核对不重复，停止后不再采集');
  residentView('quality.service.health','服务可见性','boundary','只读心跳不暴露配置，失联、未接管和离线页面均不得报在线。',
    '测试中心轻量巡检入口只读且脱敏，丢失心跳、离线与未接管不冒充在线');
  resident('quality.service.retry','退避与合并','recovery','运行异常退避，测试失败按正常周期继续，同轮重复请求不堆积。',
    '巡检按完成时间调度，不积压触发，运行故障退避与用例失败分开记录');
  resident('quality.service.offline','存储离线','error','私有策略损坏时拒绝调度，快照盘失联仍能撤销启用。',
    '策略损坏或目录掉线不阻塞停用，恢复后不意外重启，移除不删除报告');
  resident('quality.service.collection','持续核对','normal','按当前权限和名册采集或复用，配置损坏不覆盖上次完整巡检。',
    '常驻采集逐轮核对授权和名册，损坏配置不覆盖旧结果，新增与停管项目自动反映');
  resident('quality.service.cancel','超时与停用','recovery','超时和停止结束本轮子进程，后续能重新取得巡检锁。',
    '常驻执行超时和主动停止都会终止子进程，下一轮自动恢复巡检锁');
  resident('quality.service.lease','失主判定','boundary','自动回收仅限已退出进程的有效锁，不动活跃或不明确的锁。',
    '进程异常退出后只回收可证明失主的锁，不覆盖活跃、旧格式或不明锁');
  resident('quality.service.handoff','执行权接续','recovery','并发守护实例不重复执行，不错误覆盖对方状态，中断后可恢复。',
    '并行守护实例只认一位执行者，退出后回收失主任务并保留中断记录');
  resident('quality.service.orphan','失联后停用','recovery','停用时保留已中断的巡检，已申请取消的巡检记为取消，重复停用不重复记账。',
    '守护进程退出后直接停用也保留一次中断，已申请停用的任务记为取消');
  residentView('quality.service.capacity','证据保留','boundary','接近容量上限时预警，满额时指出归档需要且保留已有证据。',
    '存档接近限额提前提示，满额巡检指出归档需求，不删除既有证据');
  const remediation=suite('test/quality-remediation.test.mjs',['remediationBoard','quality_remediation'],['qualityRemediation','qualityCenter'],'巡检整改');
  remediation('quality.remediation.expectation','原始行为约定','normal','调查简报与草案绑定行为预期和组件，避免仅按标识猜测整改要求。',
    '行为缺口的调查与工单草案保留当前清单的业务预期和组件，换行不得改变工单范围');
  remediation('quality.remediation.group','问题归并','boundary','按宿主或接口、处理方式及跟踪归属分组，保留所有问题和证据。',
    '巡检归并以宿主和跟踪归属为界，缺证与失败分开，组内保留原问题');
  remediation('quality.remediation.current','当前主线','boundary','仅干净的远程主线提供建议，重现必须有同仓早期证据。',
    '整改工作台只从当前同仓主线生成委派建议，历史提供重现和持续未解决依据');
  remediation('quality.remediation.verify','原范围验收','boundary','核实原问题、合入回执及复测范围，拒绝保护减弱与证据漂移。',
    '整改验收固定发起轮次和合入回执，来源失配、主线漂移或保护减弱均保留待核对');
  remediation('quality.remediation.recurrence','再次出现','recovery','主线再次发现原问题时撤销通过提示，分析不能替代验收。',
    '上轮已消失的整改项在同一主线重现时撤销通过提示，调查结果不能替代主线验收');
  remediation('quality.remediation.evidence','实际复测','boundary','用例和接口新关联须有同轮通过的用例证据。',
    '补登行为和接口须有对应的新通过回执，不能只靠映射消除问题');
  remediation('quality.remediation.mixed','混合问题逐项复核','boundary','同组每项按自身证据判定，区分复测失败、通过和缺证。',
    '同组整改逐项显示通过、失败和缺证');
  remediation('quality.remediation.ui','办理界面','normal','只读展示归并、原问题和验收，核对筛选、转义及历史限制。',
    '整改任务页按处理方式和关键字筛选，历史轮次不生成委派材料，输出仅含安全预览');
  remediation('quality.remediation.batch','大批量补采','boundary','限制一次调查的成员数，保留问题顺序和归属。',
    '同一宿主的大批缺证按有界范围拆分，排序及每项归属保持稳定');
  const remediationFlow=suite('test/quality-remediation-flow.test.mjs',['xieshu quality remediate','POST /api/quality-remediation/v1/runs'],['qualityRemediation','workers','cli'],'巡检整改');
  remediationFlow('quality.remediation.protocol','委派入口版本','boundary','旧版守护进程不能将整改委派当作普通开工，专用入口只接受操作员的整改范围。',
    '整改委派只使用受版本约束的专用入口，旧服务拒绝时不回退普通开工');
  remediationFlow('quality.remediation.approval','定稿前检查','boundary','工单当前版本未批准时不产生运行号，批准同一版本后安全提交。',
    '要求工单定稿的项目在受理前核对修订，批准后能使用原确认且只派一次');
  remediationFlow('quality.remediation.review','审查证据完整性','boundary','审查时传递固定版本的目标和范围，逐项验证验收回执与工作树。',
    '受管整改审查绑定已定稿的验收项，漏项、重复、隐瞒失败或审查树改动均不能发布');
  remediationFlow('quality.remediation.analyze','授权调查','normal','确认分析范围并批准后只派只读调查，按原问题回读结果。',
    '整改建议经本机确认和调查批准后仅调用只读 Agent，结果按问题回读且不触发实施');
  remediationFlow('quality.remediation.delivery','实施与复测','normal','沿用独立审查、候选批准和合入回读，等待主线复核。',
    '实施通过单 PR 编排派发、独立审查、精确批准并回读合入，主线重验后才通过');
  remediationFlow('quality.remediation.identity','版本与授权','boundary','配置、授权、清单、工单和远程提交须同时匹配。',
    '确认绑定项目、清单、问题、工单修订与远程提交，漂移、停管或越权都不派工');
  remediationFlow('quality.remediation.once','并发去重','recovery','并发确认只受理一次，回执丢失只回读原操作。',
    '同组并发和工单冲突仅保留原任务，失去受理回执时只按原键回读');
  remediationFlow('quality.remediation.admission','开工核对','boundary','建树前核实工单和基准，拒绝调查时不启动会话。',
    '开工按已确认的工单修订与建树基准核对，调查驳回不创建执行会话');
  remediationFlow('quality.remediation.empty','调查异常','error','调查结论缺失不能作为成功依据或触发实施。',
    '空调查回执标为失败，不能冒充逐项建议或启动实施');
  remediationFlow('quality.remediation.collision','同仓排重','boundary','与普通交付双向核对工单，拒绝降低审查要求。',
    '普通交付与整改双向排重，其他项目同号不受影响，篡改控制参数遭拒');
  remediationFlow('quality.remediation.projection','任务投影','recovery','仅导出本目录关联仓库，隔离坏记录并从内核重建。',
    '公开进度仅覆盖已接入快照的仓库，损坏的进度单独报错且可由内核重建');
  const monitoring=suite('test/quality-sync.test.mjs',['xieshu quality sync'],['cli','qualityCenter'],'持续巡检');
  remediationFlow('quality.remediation.checkout','调查版本一致性','boundary','真实适配器在只读调查两端核实版本和工作树，拒绝改动后的结论。',
    '受管调查只在干净的已确认提交启动，收卷时工作树改动或切换版本均拒收');
  remediationFlow('quality.remediation.ancestry','合入历史核对','boundary','主线前进须从同仓 Git 历史核对可达性，分叉和证据不足时不通过。',
    '主线推进后按本地 Git 祖先关系复核，分叉、替换引用或错误检出均不通过');
  suite('test/quality-remediation-flow.test.mjs',['GET /api/runs/:runId'],['qualityRemediation','orchestrationBoard'],'巡检整改')(
    'quality.remediation.board','定位编排任务','boundary','从整改进度按运行号只读定位原任务，拒绝越界标识和隐式裁决。',
    '从整改任务定位编排看板只读取原运行，缺失、重复或越界标识不能触发操作');
  monitoring('quality.monitor.observations','宿主证据补采','recovery','同版新证据触发一次重采，拒绝观测倒退、错版及遗漏。',
    '授权采集按同提交宿主新回执补采，重复不跑，错版、旧时间和部分观测不覆盖完整记录');
  monitoring('quality.monitor.draft','接入草案','boundary','只按名册匹配本机检出，不自动授予执行权限。',
    '接入草案按受管名册匹配真实仓库，保留显式清单，新发现的路径不取得执行权限');
  monitoring('quality.monitor.active','停管与新增','boundary','名册变化须重新核对，缺少证据时也可查看。',
    '轮询重读名册，停管即停测，新增漏配与历史变化在无回执时也可查');
  monitoring('quality.monitor.digest','清单漂移','boundary','清单变更或缺失时只读巡检不得复用旧结论。',
    '只读巡检识别清单漂移和清单缺失，不借用已通过回执，也不隐式复跑');
  monitoring('quality.monitor.history','巡检历史与并发','boundary','限制历史长度，隔离损坏摘要，并发进入时不得重复执行。',
    '巡检历史限定二十轮并隔离损坏摘要、并发采集与本机私有字段');
  monitoring('quality.monitor.age','证据时限','boundary','仅明确允许的采集按时限刷新，观察项目不执行。',
    '复测时限仅在显式采集模式生效，过期同版回执重采，观察项目仍不运行');
  monitoring('quality.monitor.origin','检出歧义','boundary','多个同仓检出不代选，配置不接受重复名册。',
    '多份检出不代选，默认清单只提示，重复的名册参数不能切换授权范围');
  suite('test/quality-sync.test.mjs',['xieshu quality sync'],['cli'],'质量证据')(
    'quality.sync.collect','按仓同步','boundary','远程核对和可信采集分开，重复执行复用有效记录，主线移动后保留缺证。',
    '跨项目同步默认只查远端，按仓隔离失败，显式采集可复用、强制复测及发现主线漂移');
  suite('test/quality-sync.test.mjs',['xieshu quality sync'],['cli'],'质量证据')(
    'quality.sync.config','同步准入','boundary','拒绝重名或命令配置，只核对项目不执行测试。',
    '同步拒绝配置注入、重名和错误间隔，只核对项目即使强制复测也不执行');
  suite('test/quality-delivery-evidence.test.mjs',['xieshu quality ci-plan'],['cli'],'质量证据')(
    'quality.delivery.plan','固定交付尝试','boundary','变更事件、目标、基点或 CI 尝试不能沿用旧分片。',
    '交付尝试在分片前固定，基点、尝试、事件、仓库或合并快照变化不能串用分片');
  suite('test/quality-delivery-evidence.test.mjs',['xieshu quality ci-plan'],['cli'],'质量证据')(
    'quality.delivery.pin','交付原件核对','boundary','项目自报须独立核对摘要，原件变动撤销交付关联。',
    '交付报告须独立核对摘要，项目自报、重放错误摘要或事后替换回执不能继承凭据');
  suite('test/quality-delivery-evidence.test.mjs',['xieshu quality ci-plan'],['cli'],'质量证据')(
    'quality.delivery.parents','核对合并双亲','boundary','重跑允许更新基点，只绑定当前事件与实际检出的候选和基点。',
    '持续采集只接受本次托管事件与实际双亲提交，重跑可更新基点但不可借用旧尝试');
  suite('test/quality-business-baseline.test.mjs',['businessProtection'],['qualityCenter'],'质量证据')(
    'quality.protection.remove','原保护缺口','boundary','删除用例后不能用历史回放证明当前业务通过。',
    '移除六项保护后剩余清单即使全部通过，历史回放也不计作本轮通过');
  suite('test/quality-business-baseline.test.mjs',['businessProtection'],['qualityCenter'],'质量证据')(
    'quality.protection.migrate','原业务承诺迁移','boundary','迁移恢复入口须保留原要求、用例身份与缺陷引用。',
    '微编排业务基线 v3 只迁移两条恢复绑定，保留全部业务承诺、用例标识和历史缺陷');
  suite('test/clarification-draft.test.mjs',['clarificationDraft'],['investigations'],'草稿权限边界')(
    'quality.clarification.scope','草稿权限边界','boundary','旧草稿和无效模式不得扩大实跑权限。',
    '宿主权限实跑在草稿中显式回读，旧草稿和无效模式不扩大权限');
  suite('test/config-read.test.mjs',['configRead'],['containerConfig'],'重置配置继承')(
    'quality.config.inheritance','重置配置继承','boundary','项目和容器的审查轮数逐层生效，取消覆盖后恢复缺省值。',
    'review rounds validate and resolve across project and container layers; config unset restores default');
  suite('test/config-migration.test.mjs',['configMigration'],['dbMain'],'配置切换回滚')(
    'quality.config.rollback','配置切换回滚','boundary','预提交错误时同时回滚末次变更、配置晋升及冻结状态。',
    'a precommit error rolls back final deltas, profile promotion, freeze DDL and the phase');

  const rounds = suite('test/quality-rounds.test.mjs',['selectQualityRuns'],['qualityCenter'],'轮次与基准');
  rounds('quality.rounds.head','默认分支核对','error',
    '只接受唯一远程分支和完整提交，损坏的主线指针不可用。',
    '远端 HEAD 必须同时给出唯一分支及完整提交，拒绝截断、混行和损坏的主线指针');
  rounds('quality.rounds.default','主线结果选择','boundary',
    '按远端分支和提交选择最近主线结果，保留失败，主线前移后旧报告只能查历史。',
    '同仓同提交不同轮次互不顶替，默认取主线最后一次真实结果，远端移动后只允许显式查旧轮次');
  rounds('quality.rounds.source','轮次来源隔离','error',
    '只接纳稳定检出的主线回执，旧记录和 CI 分片不得冒充主线。',
    '主线回执必须检出稳定，旧记录不猜来源，CI 分片汇总不能声明为主线');
  rounds('quality.rounds.drift','采集中途主线变化','recovery',
    '前后回读远程，漂移时拒绝采集，刷新失败时清除旧指针的可用状态。',
    '主线采集前后都回读远程，拒绝中途漂移，刷新失败清除原来的可用状态');
  const roundCli = suite('test/quality-rounds-cli.test.mjs',['xieshu quality'],['cli'],'轮次与基准');
  roundCli('quality.rounds.overview','主线总览','normal',
    '默认总览核对远端，主线移动后单列缺证，其他轮次可分类查询。',
    'CLI 总览默认对齐远端分支和提交，混合轮次及远端移位不能把旧绿灯当作主线回执');
  roundCli('quality.rounds.compare','开发轮次对照','boundary',
    '优先与更早的主线比，允许固定对照，不自动借用试验轮次。',
    'CLI 对指定开发报告优先选择更早的主线回执，显式对照保留且不隐式混用试验');
  roundCli('quality.rounds.collect','采集类型约束','error',
    '普通采集归入开发，拒绝分片手填轮次，显式主线需要独立核对。',
    'CLI 本地采集默认开发轮次，显式 PR 或试验与 CI 分片互斥，远程主线需独立核对');
  const roundMcp = suite('test/quality-mcp.test.mjs',['xieshu quality mcp'],['cli'],'轮次与基准');
  roundMcp('quality.rounds.mcp','只读分类查询','boundary',
    '默认仅查已核实主线，显式类别和运行号冲突时拒绝回退。',
    'MCP 默认仅取已核实的远端主线，按类型查其他轮次，选定运行号不得串类或回退');
  const roundUi = suite('test/quality-center-ux.test.mjs',['selectQualityRuns'],['qualityCenter'],'轮次与基准');
  roundUi('quality.rounds.ui','总览分类和缺证','normal',
    '按类型查看项目和用例数，缺证项目不计为零通过。',
    '总览只汇总已核实的远程主线，其他轮次按类别查看且不把无证据写成零通过');
  const roundBridge = suite('test/quality-centers-link.test.mjs',['quality.summary'],['qualityCenter'],'轮次与基准');
  roundBridge('quality.rounds.bridge','跨中心主线一致','boundary',
    '远端前移后不得借用其他类别或历史报告向治理侧给出结论。',
    '远程主线已更新时，历史主线与同提交开发、验证及旧回执都不能补上主线报告');
  roundBridge('quality.rounds.dirty','治理摘要检出约束','error',
    '不稳定检出不能成为治理默认结果，缺证不能宣称零失败。',
    '工作树不稳定的回执不能成为治理默认轮次或补成零失败');
  const roundReader = suite('test/repo-governance-client.test.mjs',['quality.projects'],['repoGovernance'],'轮次与基准');
  roundReader('governance.rounds.read','治理名册与详情','boundary',
    '名册与详情仅使用主线同提交的报告，缺证时只跳转到项目。',
    '治理名册与详情仅采信远程主线同提交的测试，缺证时只提供查仓入口');

  const linked = 'test/quality-centers-link.test.mjs';
  const mounts = suite(linked,['webServer'],['qualityCenter','repoGovernance'],'双中心协作');
  mounts('quality.centers.mount','同宿主互查入口','recovery',
    '两个工作台同时装配时提供互查入口，任一插件卸载后撤销相应入口，重装可恢复。',
    '双中心仅在同宿主装配期间显示互查入口，卸载或重装只改变本机可用性');
  const summary = suite(linked,['quality.summary'],['qualityCenter'],'双中心协作');
  summary('quality.centers.summary','业务保护摘要','boundary',
    '按仓库返回匹配当前远程主线的保护摘要和对照信息，新版基线损坏时不能使用旧结论。',
    '只读摘要只认指定仓库最新轮次，保留核对上下文，损坏新版基线不沿用旧绿灯');
  summary('quality.centers.access','摘要读取权限','error',
    '拒绝跨源、写请求和不合法的仓库查询。',
    '双中心摘要拒绝缺失、重复、越界查询参数与写请求，不执行仓库脚本');
  const projects = suite(linked,['quality.projects'],['qualityCenter'],'双中心协作');
  projects('quality.centers.projects','已采集项目名册','normal',
    '逐仓列出主线证据或缺证原因，只有业务基线的项目不计入已采集。',
    '报告名册仅列各仓最新一次有效采集，含本地样例，基线独存不虚构已采集项目');
  const assessment = suite(linked,['bindAssessment','xieshu quality publish'],['qualityCenter','cli'],'业务保护');
  assessment('quality.assessment.publish','留存业务评估','boundary',
    '按原始轮次、对照及基线核对评估，重复发布幂等，篡改或错仓时拒绝。',
    '留存评估绑定原基线和对照，重复发布不重复计数，跨仓、改分、换回执均拒绝');

  const governance = 'test/repo-governance-client.test.mjs';
  const decisions = suite(governance,['selectedScope','sendControlRequest'],['repoGovernance'],'治理中心');
  decisions('governance.scope.revision','拒绝未核实版本','boundary',
    '派工携带核验过的完整提交号，源仓不可达和缺少提交时禁用项目级操作。',
    '不可达或不完整的提交禁止派工和项目级本机修复，文档派工核对自己的提交');
  decisions('governance.operation.timeout','未决请求核对','recovery',
    '按仓与决策对象保留未决请求，切仓后仍只能沿原键核对未决内容。',
    '控制端回执超时后按仓保存策略与豁免原件，切仓、改表单及反向决定均不替换原请求');
  const consumer = suite(governance,['quality.summary','quality.projects'],['repoGovernance'],'双中心协作');
  consumer('governance.quality.read','治理页核对测试回执','boundary',
    '区分受管和仅有报告的项目，拒绝乱序响应串仓，提示目录错误及本地修改。',
    '联装时区分受管、仅有报告和目录异常，按仓只读摘要隔离乱序响应与工作树修改');
  const detail = suite(governance,['renderDetail'],['repoGovernance'],'治理中心');
  detail('governance.project.scope','切仓时隔离治理目标','error',
    '仓库详情失效或与当前目标不符时禁止办理，重试仅查询原目标。',
    '切仓乱序、错误仓名及空详情均不能写到其他仓库，重试只查原目标');
  const scope = suite(governance,['selectedScope','confirmAction'],['repoGovernance'],'治理中心');
  scope('governance.action.scope','治理项选择与确认','boundary',
    '同一项跨泳道同步，排除隐藏项，刷新后只保留同版本有效项，允许取消确认。',
    '同项跨泳道同步，隐藏项禁预览和派工，完整范围确认可取消，刷新只保留同版本有效项');
  const action = suite(governance,['confirmAction'],['repoGovernance'],'治理中心');
  action('governance.action.confirm','本机治理操作防重','boundary',
    '仅执行当前仓已确认的计划，提交中禁止重入，导航变化后作废未应用的计划。',
    '本机操作仅接受当前仓的已确认计划，提交中防重，导航变化立即取消待应用计划');

  const ux = 'test/quality-center-ux.test.mjs';
  const navigation = suite(ux,['navigation','governanceLink']);
  navigation('quality.navigation.groups','工作台入口','normal',
    '保留旧页签，只有同宿主治理入口可用时才按仓库跳转。',
    '五个业务入口保留全部旧页签，只有同宿主登记的治理入口才按仓库身份跳转');
  const selection = suite(ux,['selectedRuns']);
  selection('quality.navigation.compare','历史轮次对照','boundary',
    '比较对象须为同仓更早轮次，失效链接不推断新的对照。',
    '同仓按早晚选择对照，历史链接带较新、同轮、已失效或跨仓参数时取消比较');
  selection('quality.navigation.scope','返回原巡检范围','recovery',
    '切换项目或返回巡检时保留相应筛选，失效轮次不得借用另一仓库。',
    '带仓库参数的工作台可切仓、退回总览、保留巡检筛选，轮次失效或无快照时不借用其他仓库');
  const retest = suite(ux,['businessPanel','businessRetest'],['qualityCenter'],'业务保护');
  retest('quality.business.retest','复测范围导出','normal',
    '标明历史回执按当前基线重评，只导出所选范围内的去重复测用例。',
    '历史回执明示按当前基线重评，导出以当前筛选为界，复测去重且不混入未关联用例');
  const retained = suite(ux,['businessPanel'],['qualityCenter'],'业务保护');
  retained('quality.assessment.view','留存评估口径','boundary',
    '保留当时的基线和对照，排除其他仓库、轮次、提交或清单的评估。',
    '留存评估逐份保留当时的版本和对照口径，其他仓、轮、提交或清单不能借用');
  const draft = suite(ux,['remediationDraft','draftPanel'],['qualityCenter'],'持续巡检');
  draft('quality.patrol.draft','本地整改草稿','boundary',
    '仅按本轮未解决问题生成本地草稿，保留原工单与证据，不包含选择器名称。',
    '仅可从本轮未解决问题生成本地草稿，含原工单、建议、版本及证据，不包含动态选择器名称');

  const planFile = 'test/quality-registration.test.mjs';
  const plan = suite(planFile,['registrationPlan']);
  plan('quality.plan.files','登记缺口按文件汇总','normal',
    '每个测试文件只出现一次，分列未登记数量、同名用例和未通过用例，不输出测试选择器原文。',
    '登记规划逐文件盘点，同一文件只列一次，区分未登记、同名和未通过，不外发测试名');
  plan('quality.plan.history','同仓登记变化','boundary',
    '按稳定 ID 比较登记变化，盘点范围缩小时保留提示，拒绝跨仓对照和重复运行号。',
    '新增登记按稳定 ID 比较，历史无明细和范围收缩不宣称已解决，拒绝跨仓与复用运行号');
  const planView = suite(planFile,['registrationPlan','registrationPanel']);
  planView('quality.plan.unknown','静态盘点缺失','boundary',
    '本地测试缺少静态盘点时未登记数量保留未知，即使已有用例全部通过也要提示复核。',
    '有登记但无静态盘点的本地文件需要核实，整文件已通过或部分扫描也不能按零缺口显示');
  planView('quality.plan.legacy','历史报告缺少文件清单','boundary',
    '只有历史总数时保留已知插件路径，未归属源码和待核对测试文件数量显示待盘点。',
    '仅有总数的旧报告保留已知插件路径，未归属源码与测试文件总数显示待盘点');
  planView('quality.plan.ambiguous','同名用例与运行证据','error',
    '同一用例的静态和运行期歧义只列一次，运行确认记录随检索条件筛选。',
    '运行期歧义与静态歧义去重，运行确认的用例随查询筛选');
  const exportPlan = suite(planFile,['registrationPanel','xieshu quality plan'],['qualityCenter','cli'],'质量接入');
  exportPlan('quality.plan.export','登记规划导出','normal',
    '页面按检索条件分页并转义标题，CLI 导出完整登记规划且拒绝覆盖已有文件。',
    '登记规划支持分页、检索与安全跳转，完整导出与 CLI 同口径，拒绝覆盖文件');

  const audit = suite('test/quality-governance.test.mjs',['auditProject']);
  audit('quality.audit.required','组合内必需接口','error',
    '按装配检查必需提供方和消费组件自身的接口覆盖与恢复行为，其他组件的用例不能填补缺口。',
    '按组合核对必需提供方，未登记插件、无关行为和其他组件的恢复例不能填补缺口');
  audit('quality.audit.inventory','未归属文件巡检','normal',
    '分别列出未归属源码和测试文件，缺少盘点时不将原缺口标为已解决。',
    '静态盘点显示未归属的源码和测试文件，历史报告缺少盘点时不推断已修复');
  audit('quality.audit.membership','依赖和插件归属','error',
    '依赖未登记使用方、插件未加入装配时分别提示复核。',
    '未标明使用方的包和已登记但没有配置来源的插件仍需复核');
  audit('quality.audit.paths','组件源码归属优先级','boundary',
    '按清单明确的源码归属核对接口关系，未提供归属时才沿架构引用查漏。',
    '显式源码归属优先于宿主的架构引用，清单没写归属时仍用架构证据查漏');

  const impact = suite('test/quality-contract-impact.test.mjs',['regressionPlan']);
  impact('quality.impact.consumers','接口复测范围','normal',
    '显式选择服务时纳入提供方、可选消费方和间接调用方，在循环关系中按用例去重。',
    '指定服务接口复测提供方、可选消费方及间接调用方，跨环去重，明确选择不误报首次采集');
  impact('quality.impact.removed','接口变更和移除','boundary',
    '更换或移除接口关系时保留原有提供方、消费方和下游用例的复测范围。',
    '接口换提供方、换消费方和移除均追溯原有复测范围，旧清单的命名接口仍可选取');
  impact('quality.impact.members','消费约束与装配变更','boundary',
    '消费约束和装配成员变更触发相关组件复测，仅调整列表顺序不触发复测。',
    '接口版本、消费约束和装配变化分别可追溯，忽略等价排序');
  impact('quality.impact.files','接口文件和配置内容','boundary',
    '分别按 Git 内容定位接口文件和宿主配置的变更，缺文件证据时提示范围不明。',
    '接口文件与宿主配置独立按 Git 内容对照，证据不完整时明确提示');
  impact('quality.impact.directory','外部接口路径边界','boundary',
    '外部接口目录内文件增删影响使用方和下游，同前缀的兄弟目录不触发复测。',
    '按目录比对接口新增和删除，不把同前缀目录文件计入，外部接口不虚构提供方');
  impact('quality.impact.loading','装配成员加载异常','error',
    '组件加载失败或卸载时提示对应组合并复测该组件及下游，排除无关的已加载组件。',
    '按装配复核加载异常，已加载组件不触发复测');
  impact('quality.impact.observation','接口观测变化','normal',
    '接口观测变化时合并登记关系和新旧观测中的使用方，提供方缺失时保留核对提示。',
    '接口观测变化联查已登记服务和新旧观测使用方，缺少提供方时保留核对提示');

  const matrix = suite('test/quality-matrix-history.test.mjs',['matrixCell']);
  matrix('quality.matrix.direction','接口矩阵消费方向','boundary',
    '消费方矩阵按直接关联行为汇总，剔除单纯提供方并保留方向待核对的接口。',
    '接口矩阵只计算本组件直接关联的行为，剔除单纯提供方，保留缺少消费方向和未登记行为的接口');
  matrix('quality.matrix.results','矩阵执行证据','error',
    '按格区分失败、通过和未取证，文件运行失败时保留已知失败并撤回单例通过数。',
    '普通模块可按行为接口看用例，按格区分真正失败和取证不足，文件失败不能显示整格通过');
  matrix('quality.matrix.unmapped','未映射场景定位','normal',
    '未映射单格仅列出所选组件缺少用例的行为。',
    '点击未映射汇总能定位到该组件的具体场景，不会带入其他组件或已登记用例');

  const portfolio = 'test/quality-portfolio.test.mjs';
  const latest = suite(portfolio,['portfolioOverview']);
  latest('quality.portfolio.order','各仓最新轮次','boundary',
    '按仓库独立选择最新快照，同一时间取运行号升序首项。',
    '跨项目总览按记录顺序选择各仓最新轮次，同一时间取运行号升序首项');
  const overview = suite(portfolio,['overviewPanel']);
  overview('quality.portfolio.count','跨仓用例统计','normal',
    '同名用例按仓库独立计数，未取证用例保留在总数中。',
    '跨项目通过数保留未取证用例，同名用例按仓库分别计数');
  overview('quality.portfolio.failure','总览文件失败','error',
    '文件失败时显示失败提示，文件内的单例通过记录不计入总览通过数。',
    '文件失败时单例 pass 不计入总览已通过数量');

  const enroll = suite('test/quality-enrollment.test.mjs',['applyRegistration','xieshu quality enroll'],['cli'],'质量接入');
  enroll('quality.enroll.batch','整批登记校验','error',
    '用文件和精确名称定位测试，拒绝歧义、重复 ID、无效行为或外部层，保留基础清单。',
    '项目生成器只按文件和完整选择器登记，保留原清单，批次中任何错误都应拒绝');
  enroll('quality.enroll.review','一次性登记草案','normal',
    '草案默认不勾选，只把明确选中并关联行为的唯一测试写入新清单。',
    '登记草案保留来源，默认不选，只有显式关联行为的精确目标进入新清单');
  enroll('quality.enroll.files','盘点范围说明','boundary',
    '分别报告扫描到的测试文件、实际盘点数和未盘点数。',
    '登记摘要区分测试文件、实际盘点和适配器范围外的文件');
  enroll('quality.enroll.recheck','写入前复验','error',
    '生成新清单前核实选中文件的类型、真实路径和内容摘要，拒绝变化或替换。',
    '保存前仅复验选中文件，拒绝盘点后的内容变化、目录和同内容符号链接');
  enroll('quality.enroll.rules','精确规则复用','normal',
    '使用同仓同适配器的规则跨提交重建登记，拒绝缺失、重复和同名目标。',
    '版本化规则可跨提交重建清单，错仓、缺失、同名及重复登记均拒绝整个批次');
  enroll('quality.enroll.stale','过期草案','error',
    '仓库、适配器、提交、基础清单或选中文件变化后拒绝复用原草案。',
    '本地草案绑定检出、项目清单和选中的文件，过期草案不得自动登记');

  const inventoryCases = suite('test/quality-completeness.test.mjs',['registrationInventory'],['cli'],'质量接入');
  inventoryCases('quality.enroll.digest','选择器摘要','boundary',
    '选择器重排保持摘要，等量替换或重复次数变化可识别，文件摘要只留在本地。',
    '静态登记按文件保留同名次数和原始字节摘要，选择器重排不改变清单摘要');
  inventoryCases('quality.enroll.python','Python 静态登记','boundary',
    '保留 Python 同名测试的实际出现次数，排除已登记、语法错误和范围外的目标。',
    'Python 静态登记保留三次同名的准确次数，忽略已登记、错误语法和越界候选');

  const workspaceCases = suite('test/quality-spec.test.mjs',['registerReviewed'],['cli'],'质量接入');
  workspaceCases('quality.enroll.workspace','日常规则与独立保护','boundary',
    '按仓库内精确选择器复建技术行为与组件的登记关系，独立保护使用原基准。',
    '协枢登记规则保留组件、技术行为和精确选择器，发件箱恢复不混入独立保护');

  const patrol = suite('test/quality-registration.test.mjs',['registrationPlan'],['qualityCenter'],'持续巡检');
  patrol('quality.patrol.replace','等量替换','boundary',
    '同一文件选择器数量不变但摘要变化时提示复核，缺摘要时说明不可完整比较。',
    '持续巡检按文件识别等量替换，历史缺摘要和范围截断不能当作无变化');
  patrol('quality.patrol.passed','通过证据退步','error',
    '整文件失败时撤回单例通过，区分撤销登记、未归属项增加和登记缺口缩小。',
    '持续巡检点名整文件退步、未归属范围扩大和撤掉的登记，已缩小的登记缺口单独保留');
  const patrolCommand = suite(planFile,['xieshu quality patrol'],['cli'],'持续巡检');
  patrolCommand('quality.patrol.command','持续巡检命令','normal',
    '按同仓相邻轮次检查新增风险，拒绝倒序、错仓、同轮冲突和覆盖。',
    '巡检命令自动取同仓相邻轮次，新增风险和首次采集退出 1，拒绝混仓及覆盖输出');
  patrol('quality.patrol.partial','缺失的文件明细','boundary',
    '两轮都缺少已登记文件的静态明细时保持待核对，完整盘点可列出新增与移除文件。',
    '两轮同时缺本地文件静态盘点也须提示不可比，完整记录才能判断文件增减');
  patrol('quality.patrol.range','巡检范围收缩','error',
    '发现源码、辅助文件消失或遗漏适配器支持的选择器文件时标明不可完整比较。',
    '不忽略消失的源码和辅助文件，未登记的可解析文件两轮均无盘点时保留未知状态');
  patrol('quality.patrol.reassigned','选择器改绑','boundary',
    '相同用例 ID 的绑定目标发生变化时，即使再次通过也提示复核。',
    '两轮同一用例 ID 改绑另一选择器时，完整通过证据也需要复核');

  const patrolView = suite('test/quality-portfolio.test.mjs',['registrationPanel'],['qualityCenter'],'持续巡检');
  patrolView('quality.patrol.details','巡检与回执','normal',
    '通过所选对照显示文件变化、登记缺口和退步用例，移除的登记不跳转到本轮。',
    '持续巡检关联所选对照、选择器等量替换、登记缺口及退步回执，移除项不链接到本轮');
  patrolView('quality.patrol.first','首轮与不可比范围','boundary',
    '区别首次、缺少证据和可比范围，不把单纯登记调整认作测试替换。',
    '持续巡检分别标记不可比、首轮与可比范围，缺摘要或仅登记变化不推定同数变化');
  patrolView('quality.patrol.gaps','新增未关联项','normal',
    '按来源区分新增缺口，首轮不将存量问题统计成增量。',
    '持续巡检按类别列出新增未关联项，首次盘点不把已有候选算作新增');
  const patrolLink = suite(portfolio,['overviewPanel'],['qualityCenter'],'持续巡检');
  patrolLink('quality.patrol.projects','总览巡检跳转','normal',
    '从总览进入目标仓库的指定轮次，旧报告缺少巡检数据仍可回读。',
    '总览将持续巡检状态链接至相应仓库和看板轮次，兼容无巡检结果的旧行');

  const issueTrack = suite('test/quality-issue-tracking.test.mjs',['issueTrackingPortfolio','candidateDiff','verifyMergedDelivery','inspectLocalMainline'],['qualityCenter','qualityPatrol'],'Issue 跟踪与主线复核');
  issueTrack('quality.issue.triage','主线异常与开发中聚合','boundary',
    '主线失败不隐藏、缺证单列，顶部四项下钻直达失败与复核，开发中按仓与 Issue 合并多分支且绝不凭分支名、时间或同 SHA 猜测归属。',
    'AC1/AC2/AC7: 主线失败不隐藏且缺证单列，四项下钻、跨仓同号隔离、多分支合并与反猜测归属');
  issueTrack('quality.issue.candidate','候选匹配与主线差异','boundary',
    '候选换版后旧绿灯不代表新候选，默认对照同仓已核实远程主线，缺证不计为零差异，在线离线保留可核对标识。',
    'AC3/AC4: 候选换版旧绿灯失效、上下文链接在线/离线分离、默认对照主线差异与缺证不计零差异');
  issueTrack('quality.issue.postmerge','合入后主线逐项复核','boundary',
    'PR 合入后对照真实候选与原问题映射逐项整文件复核，范围缩小、用例移除、缺整文件、截断或无映射保留待核实，无关失败不误判原问题重现，多 PR 不提前整单归档且四阶段独立呈现。',
    'AC5: 合入后待主线复核逐项校验、范围缩小/移除/缺整文件/截断/无映射保留待核实、无关失败不误判重现、多 PR 不提前整单归档与四阶段分离');
  issueTrack('quality.issue.localmainline','本地主线与工作树隔离','boundary',
    '本地主线依据可信检出与非 main 默认分支只读展示同步状态与本地测试，独立任务工作树绝不冒充本地主线。',
    'AC6: 本地主线真实 Git 检出支持非 main 默认分支、同步/领先/落后/分叉/脏状态，独立任务工作树绝不冒充本地主线');
  issueTrack('quality.issue.sync','普通交付与部署同步','normal',
    '从登记库只读同步普通交付、祖先关系与部署验收，离线快照标清时点，DSH 宿主按装配显隐上下文链接。',
    'AC2/AC5/AC7: refreshTasks 从登记库同步普通交付、祖先核实与部署验收，且离线页与 DSH 宿主路由完整');
  issueTrack('quality.issue.history','历史回看与旧入口兼容','normal',
    '从历史记录按 Issue 回看已归档和已关闭任务，保留独立试验和未分类旧报告入口。',
    'AC7: 历史记录按 Issue 回看已归档和已关闭任务，保留独立试验和未分类旧报告入口');
  issueTrack('quality.issue.ux','Issue 详情交互一致性','normal',
    '从 Issue 进入项目详情默认定位当前候选，切页签与用例详情一致展示 Issue、来源、受测提交、运行号与候选匹配。',
    'AC3/AC7: 页面端到端交互——从顶部四项下钻、切开发中、进入 Issue 定位当前候选、切页签与用例详情保持一致');
  issueTrack('quality.issue.binding','候选绑定反例矩阵','error',
    '按同仓唯一任务+PR、候选 SHA、受测 SHA、已知 CI 运行与准确尝试绑定，重跑旧绿灯、错运行、未来尝试、本地分支、缺提交、文件失败、同 PR 冲突与同尝试多份回执均不得误报通过。',
    'AC2/AC3: 候选绑定反例矩阵——control/retry/wrong-run/local-only/missing-head/failed-file/duplicate-pr/future-attempt 与冲突回执');
  issueTrack('quality.issue.recheck','重测回执与尝试号同步','boundary',
    '同步 rechecking 重测回执中的 ciRunId/ciAttempt 与工单标题，拦截重跑前的旧尝试绿灯。',
    'AC2/AC5: refreshTasks 同步 rechecking 重测回执 ciRunId/ciAttempt 与工单标题，并拦截旧尝试绿灯');
  suite('test/quality-issue-tracking.test.mjs',['governanceTrackingSummary'],['qualityCenter','repoGovernance'],'Issue 跟踪与主线复核')(
    'quality.issue.governance','治理中心同步口径','boundary',
    '治理中心名册与详情同步展示开发与复核口径，正式质量结论仍只采信当前远程主线。',
    'AC7: 治理中心名册与详情同步展示开发与主线复核口径，正式质量结论仍只采信远程主线');
  issueTrack('quality.issue.cireset','CI 失败打回后禁止旧绿灯复活','error',
    'CI 失败或批准后重测失败经 resetForStage 回到编码阶段且清空反馈后，旧尝试绿灯不得复活，新失败归属为开发测试失败，换新 SHA 后正常恢复。',
    'R02: CI 失败与批准后重测失败打回返修后（含清空 pendingFeedback）禁止旧绿灯复活，换新 SHA 后恢复正常');
  issueTrack('quality.issue.rollback','部署回滚补偿状态呈现','boundary',
    'deploy-verify 补偿回滚（compensated）准确呈现已回滚与恢复提交，未核实回滚标回滚未核实，不残留已部署或验收通过。',
    'R03: deploy-verify 补偿回滚（compensated）准确呈现已回滚/回滚未核实，不残留在已部署/验收通过');
  issueTrack('quality.issue.conflictlink','冲突归属任务不展示当前通过','error',
    '任务工单归属存在冲突（linkStatus=unverified）时即使 PR/SHA/CI 命中也不得显示当前通过，失败不隐藏。',
    'R05: 工单归属冲突（linkStatus=unverified）即使 PR/SHA/CI 全命中也不得显示当前通过，失败不隐藏');
  issueTrack('quality.issue.remediationverify','整改候选校验与按仓异常隔离','boundary',
    '整改任务合入复核同步核实真实候选与新增用例保护；仅 findingIds 验收要求整文件证据；多仓可归属坏记录按仓隔离且未知归属保守降级。',
    'R08/R09/R10: 整改任务核实真实候选与新增用例保护、仅 findingIds 验收要求整文件证据、多仓异常按仓隔离');
  suite('test/quality-issue-tracking.test.mjs',['governanceTrackingSummary'],['qualityCenter','repoGovernance'],'Issue 跟踪与主线复核')(
    'quality.issue.partialmount','工作树脏状态隔离与部分装配可核对标识','boundary',
    '治理中心不把独立任务工作树脏状态算作本地主线，部分装配时保留未链接的完整任务与交付标识。',
    'R11/R12: 治理中心不借用任务工作树脏状态；部分装配时 contextLinks 保留未链接完整任务与交付标识');
  issueTrack('quality.issue.pageparity','主线直达、弹窗一致、仅接入缺证与基准保持','normal',
    '直达或切回远程主线无报错，用例弹窗与候选横幅共用绑定判定并显示报告 CI 尝试，仅接入无快照项目单列缺证，跨页签不隐式锁定历史基准。',
    'R01/R04/R06/R07: 页面交互——直达主线详情无报错、用例弹窗与候选横幅一致、仅接入缺证单列、跨页签不隐式锁定历史基准');

  issueTrack('quality.issue.scopeprivacy','显式范围、诊断隔离与分仓异常','boundary',
    '验收范围截断不归档，补偿诊断不外泄，已知仓库异常仅影响本仓。',
    '第二轮：显式范围上限、回滚诊断隔离和损坏任务按仓隔离');
  issueTrack('quality.issue.unboundfailure','未绑定失败与文件失败','error',
    '同名分支的未绑定失败保留独立入口，文件失败不能证明用例修复。',
    '第二轮：同名分支本地失败独立展示，文件失败不算用例修复');

  issueTrack('quality.issue.ciproof','托管 CI 失败与候选实测凭据','error',
    '托管失败即使缺少运行号也计入任务失败，未确认重测和不同实测提交不能通过。',
    '第三轮：托管失败、重测意图和实测提交按控制端证据判定');
  issueTrack('quality.issue.projection','巡检、差异与证据完整性','boundary',
    '巡检保留身份变化，差异展示真实基准状态，已截断范围与矛盾检出依据不能通过。',
    '第三轮：巡检身份、差异前态、上游截断和检出证据');

  issueTrack('quality.issue.live','实时交付记录与独立失败','normal',
    '固定卡片提供工单标题，真实阶段与实时列表一致，独立开发失败在治理名册和详情可见。',
    '第三轮：工单标题、父任务阶段、实时交付定位与独立开发失败摘要');

  issueTrack('quality.issue.failureevents','逐项失败与文件失败','error',
    '同文件中跳过或缺测不会冒充失败，明示新增、持续及已修复用例。',
    '第四轮：文件失败与逐项结果独立，仓库名大小写不影响同仓定位');
  issueTrack('quality.issue.deploymenthistory','检出隔离与部署容量','boundary',
    '单仓检出损坏不阻断其他仓库，部署截断在投影和界面都可追溯。',
    '第四轮：检出坏行按仓隔离，部署截断保留近期失败及回滚告警');

  issueTrack('quality.issue.ciidentity','独立运行与任务标题','boundary',
    '只认领本次运行，其他运行失败仍可下钻，无工单按标题或分支回退。',
    '第五轮：同候选独立 CI 失败与无工单托管任务标题');
  issueTrack('quality.issue.aliasconflict','同仓别名冲突','error',
    '同仓同号报告和同版业务基线冲突均隔离，顺序不改变结论。',
    '第五轮：同仓别名下的运行号与业务基线冲突');
  const connector = 'test/im-connector.test.mjs';
  const store = suite(connector,['recordConsumedEvents'],['imconn'],'外部 IM 通知');
  store('imconn.outbox.commit','消费游标与发件箱事务','error',
    '发件内容冲突时回滚游标和新增记录，回放旧事件不会使游标后退。',
    'cursor and intents commit together, including replay, conflict and snapshot watermark');
  store('imconn.outbox.snapshot','快照中断后恢复','recovery',
    '多批次快照发布中断时不推进水位且不可领取，重启后只发布本次快照的记录并更新水位。',
    'a multi-batch snapshot stays hidden across interruption and publishes with its watermark');
  const dispatch = suite(connector,['createOutboxDispatcher'],['imconn'],'外部 IM 通知');
  dispatch('imconn.outbox.reconcile','发件回执不明时对账','recovery',
    '超时或重启后按原操作键对账，不重发。未到重试间隔不重复查询，达到核对上限仍无法确认时转人工处理。',
    'outbox handles timeout, rejection, restart and bounded reconciliation without resending');

  // Versioned technical coverage only. IDs are stored, never recomputed from
  // the current name or inferred from a new scan. Keep business pins separate.
  const runtime = [];
  for (const [file,group] of Object.entries(regression)) {
    const {component,feature,title,selectors = {}} = group;
    const behavior = 'regression.' + file.slice(5,-9).replaceAll('/','.');
    catalog.behaviors.push({id:behavior,title,version:1,feature,variant:'technical',componentIds:[component],
      interfaces:[],expect:title + '的已登记技术场景须逐例满足原测试断言，跳过和缺少回执均需核对。'});
    for (const [items,target] of [[selectors,entries],[group.runtime ?? {},runtime]]) {
      for (const [id,name] of Object.entries(items)) {
        target.push({file,name,id,level:'L1',behaviorIds:[behavior]});
      }
    }
  }
  const tests = [...new Set([...entries,...runtime].map(row => row.file))];
  const {inventory,candidates} = await registrationInventory({root,adapter:'node',catalog,tests});
  if (inventory.truncated) throw new Error('协枢登记规则的测试文件未完整盘点');
  catalog.cases = applyRegistration(catalog,candidates,entries).cases;
  // Literal selectors are checked above. Dynamic selectors require a matching
  // event from the runner and remain unconfirmed until that event arrives.
  catalog.cases.push(...runtime);
  // Special checks stay visible but need their own environment or isolated timing.
  const byId = new Map(catalog.cases.map(item=>[item.id,item]));
  for (const [file,group] of Object.entries(regression)) {
    for (const id of group.special ?? []) {
      const item = byId.get(id);
      if (item?.file !== file || group.selectors?.[id] !== item.name) throw new Error('专项来源不符 ' + id);
      item.level = 'L3';
    }
  }
}
