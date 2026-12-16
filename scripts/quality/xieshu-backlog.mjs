// Reviewed assertions from existing suites. Keep the selector literal so a
// rename or deletion requires review instead of silently following the file.
// These are local technical cases and do not change the business baseline.
export function registerBacklog(suite) {
  const architecture = suite('test/architecture.test.mjs',['check:architecture'],['cli'],'模块依赖约束');
  architecture(
    'arch.kernel.dependency','限制编排运行时依赖','error','源码重新引入 Temporal 客户端时，检查须指出规则和违规行号。',
    'rejects any source module importing @temporalio/* packages (ADR-0004)');
  architecture(
    'arch.workspace.exports','禁止访问其他包的私有路径','boundary','通过工作区包名导入未导出的子路径时，检查须报告导出边界违规。',
    'rejects cross-package private subpath imports via workspace package name');
  suite('test/architecture.test.mjs',['normalizeCommunicationApi'],['hookUser','bus4330'],'模块依赖约束')(
    'arch.hook.loopback','沟通 Hook 的回环限制','boundary','仅接受本机回环 HTTP 地址，拒绝远端地址和其他协议。',
    'AC3 C4 行为测试：沟通 Hook 仅限本机回环地址，按协议拒绝远端主机与非 HTTP 方案');

  suite('test/browser-credentials.test.mjs',['browser-client-boundary'],['ui4328'],'工作台访问控制')(
    'browser.credentials.assets','浏览器凭据隔离','boundary','工作台客户端及其依赖不得导入控制端或文件读取接口，静态资源不得引用机器凭据路径。',
    'workbench browser assets and their imports have no server or machine credential access');

  suite('test/change-stream-store.test.mjs',['executeCommand'],['dbMain'],'事件一致性')(
    'events.command.atomic','命令提交与回执一致','recovery','命令中断时回滚业务写入、回执和事件，成功后同键重放不增加事件，不同载荷报冲突。',
    'an aborted short command rolls back the receipt, domain write and change sequence');
  suite('test/change-stream-store.test.mjs',['readChanges'],['dbMain'],'事件一致性')(
    'events.snapshot.watermark','快照读取时的并发提交','boundary','授权期间并发写入不进入当前快照，从快照水位继续读取能取得新提交。',
    'a writer committing during snapshot authorization is visible after the snapshot watermark');

  suite('test/daemon-client.test.mjs',['isControlEnd'],['ui4328','workers'],'工作台访问控制')(
    'proxy.origin.loopback','控制端地址校验','boundary','代理仅接受本机回环 HTTP 服务，非法地址在代理建立时被拒绝。',
    'daemon client accepts only loopback HTTP origins');
  const proxy = suite('test/daemon-client.test.mjs',['createDaemonProxy'],['ui4328','workers'],'工作台访问控制');
  proxy(
    'proxy.route.guard','请求转发前校验','error','未知路由、错误方法或来源不符的写入须在代理端拒绝，不能请求上游。',
    'daemon proxy rejects unknown paths, wrong methods and writes without a matching Origin before fetch');
  proxy(
    'proxy.credentials.scope','机器凭据与服务绑定','error','凭据未配置、不可读或与上游地址不符时不转发请求。',
    'machine credentials must be configured, readable and bound to the upstream origin');
  proxy(
    'proxy.response.invalid','异常响应降级','error','上游成功状态携带无效 JSON 时返回 502，错误状态保持原码且不透传原文。',
    'malformed JSON cannot signal success and preserves upstream errors');

  const session = suite('test/communication-session.test.mjs',['communicationSession'],['orcaWt','bus4330'],'会话识别');
  session(
    'session.workspace.match','定位原工作树的会话','normal','按调用者工作树识别会话，优先采用环境提供的类型，其他目录不能继承该会话。',
    'structured sessions resolve the caller worktree and prefer the environment provider over the hook hint');
  session(
    'session.lookup.timeout','会话查询失败','error','本地命令失败或超时时，查询不返回可用会话身份。',
    'structured session lookup closes on a command failure or timeout');

  suite('test/ci-panorama-client.test.mjs',['load'],['ciPanorama'],'CI 全景')(
    'panorama.refresh.concurrent','同步项目清单','recovery','有请求在途时更新清单会追加刷新，最终只展示新仓库。',
    '清单变更后排队补一轮刷新，不会被在途的旧响应覆盖');
  suite('test/ci-panorama-client.test.mjs',['safeUrl'],['ciPanorama'],'CI 全景')(
    'panorama.run.links','运行链接过滤','boundary','失败记录和时间线只渲染 HTTP 或 HTTPS 运行链接。',
    '失败记录与时间线只渲染 http(s) 链接');

  const workflows = suite('test/ci-panorama.test.mjs',['collectRepository'],['ciPanorama'],'CI 全景');
  workflows(
    'panorama.retry.branch','区分失败与重跑恢复','normal','仅同分支后续成功能标记前一次失败已恢复，仍保留原失败记录。',
    'markRetried flags failures followed by success on the same branch');
  workflows(
    'panorama.history.partial','采样统计范围','boundary','历史超过已读窗口时显示窗口大小及非精确状态。',
    'windowExact is false when history exceeds the fetched page');

  suite('test/container-config-client.test.mjs',['renderPanel'],['containerConfig'],'容器配置')(
    'container.fields.absent','旧控制端缺字段','error','视图缺少字段说明时页面给出降级提示并继续渲染。',
    'AC8: 4330 视图缺少 fields 时显示明确降级提示且不抛异常');

  suite('test/container-config-host.test.mjs',['save'],['containerConfig'],'容器配置')(
    'container.save.revision','迟到的保存回执','recovery','保存途中产生的新编辑保留，下一次保存使用服务已确认的版本。',
    'a delayed save preserves a newer edit and submits it against the confirmed revision');
  suite('test/container-config-host.test.mjs',['renderPanel'],['containerConfig'],'容器配置')(
    'container.review.inherit','审查轮数配置','boundary','自定义轮数按数值保存，切回继承时取消覆盖值。',
    'review round limit control saves a number and supports inheritance');

  suite('test/delivery-gates.test.mjs',['deliveryGateEvidence'],['experimentRecords'],'交付记录')(
    'delivery.gates.run','门禁证据绑定运行','normal','将发布、CI、批准、合并和此前的路径失败关联到对应运行，不串用另一运行的结论。',
    'gate evidence binds CI, approval, merge and earlier path failures to one Run');

  const readback = suite('test/delivery-readback.test.mjs',['deliveryReadback'],['precommitWorkbench'],'交付记录');
  readback(
    'delivery.readback.missing','交付凭据不完整','boundary','缺少候选凭据或运行属于其他项目时显示缺失，不返回部分门禁证据。',
    '缺少候选证据或不属于此项目的 Run 返回缺失，不返回半份结果');
  readback(
    'delivery.readback.offline','交付记录服务不可达','error','记录服务未装配或读取失败时显示不可用及原因。',
    '记录服务不可用时如实说明，不把读取失败当成通过');

  suite('test/delivery-verification.test.mjs',['selectIntegration'],['ghActions'],'交付验证')(
    'delivery.selection.full','集成回归范围','normal','普通 PR 根据变更选择适用套件，重跑与合并队列执行适用的完整集成。',
    '验证选集按变更匹配，合并队列与重跑总是执行适用的完整集成');
  suite('test/delivery-verification.test.mjs',['planVerification'],['ghActions'],'交付验证')(
    'delivery.snapshot.parents','验证实际合并快照','error','回执记录基点、候选与受测合并提交，基点或检出双亲与预期不符时拒收。',
    '验证回执绑定实际 PR 合并快照及双亲，基线或检出版本不符即拒收');
  suite('test/delivery-verification.test.mjs',['partitionUnitTests'],['ghActions'],'交付验证')(
    'delivery.shards.partition','验证分片覆盖','boundary','按验证范围展开套件，单测分片合计不遗漏、不重复，拒绝无效分片数。',
    'expandMatrixSuites、suiteCommand 与 partitionUnitTests 保持完整覆盖且无遗漏重复');

  suite('test/gate-health.test.mjs',['worktreePathPolicy'],['gateDiagnostics'],'门禁诊断')(
    'gate.scope.worktree','绑定工单工作树','boundary','同一任务的工作树可取得其路径策略，其他任务的绑定不适用。',
    'worktreePathPolicy validates bound issue worktrees and rejects foreign policies');
  suite('test/gate-health.test.mjs',['sensitive-path.health'],['gateDiagnostics'],'门禁诊断')(
    'gate.sensitive.health','敏感路径核验状态','normal','离开工单工作树时核验不可用，有匹配且已验证的证据时显示正常。',
    'sensitivePath health reports unavailable outside issue worktrees and healthy on verified evidence');

  suite('test/gate-providers.test.mjs',['defineGate'],['gateDiagnostics'],'门禁诊断')(
    'gate.provider.contract','门禁声明校验','boundary','校验门禁名称及生效时机，保留可使用的健康检查与探测能力。',
    'provider 声明校验时机、双语名称与探针能力');
  suite('test/gate-providers.test.mjs',['overallStatus'],['gateDiagnostics'],'门禁诊断')(
    'gate.provider.overall','未知状态不得被健康项覆盖','error','同时有正常和待核实状态时保留待核实结论，无法核验时不得显示已生效。',
    '总状态不让已验证生效盖住不确定的结果');

  suite('test/github-api-retry.test.mjs',['isReadOnlyApiArgs'],['wfV2'],'托管端请求恢复')(
    'github.read.classify','只读请求识别','boundary','只允许明确的纯读取参数进入重试范围，写入与未知参数须排除。',
    'isReadOnlyApiArgs allows pure GET calls and rejects any write or unknown flags');
  const retry = suite('test/github-api-retry.test.mjs',['withReadOnlyRetry'],['wfV2'],'托管端请求恢复');
  retry(
    'github.read.transient','临时读取错误恢复','recovery','只读 GET 遇到临时 TLS 超时，按退避间隔重试并返回恢复后的响应。',
    'withReadOnlyRetry retries transient TLS timeout on pure GET and returns recovered response');
  retry(
    'github.write.no-retry','写入超时不重发','error','写请求遇到临时 TLS 超时后只执行一次。',
    'withReadOnlyRetry never retries write calls even on transient TLS timeout');
  retry(
    'github.read.budget','只读重试预算','boundary','读取遇到 4xx 不重试，临时错误受次数和总耗时限制。',
    'withReadOnlyRetry never retries 4xx errors on GET and respects maxRetries and maxElapsedMs');

  const approval = suite('test/issue-approval.test.mjs',['approveIssue'],['dbMain'],'工单批准');
  approval(
    'issue.approval.concurrent','过期审批并发保护','boundary','旧查询结果迟到时拒绝覆盖较新的批准决定。',
    'a slow old GitHub observation loses CAS to a newer approval');
  approval(
    'issue.approval.atomic','批准与原会话终结','recovery','批准和原会话终结同时提交，任一失败时批准记录不得单独生效。',
    'approval and original-session finalization roll back together (AC2)');
  suite('test/issue-approval.test.mjs',['readIssueApproval'],['dbMain'],'工单批准')(
    'issue.approval.identity','隔离同版工单','boundary','相同版本的工单在不同仓库或不同编号下分别核对批准。',
    'identical Issue versions in different repositories or at different numbers require separate decisions');

  const merge = suite('test/merge-receipt.test.mjs',['observeMergeReceipt'],['wfV2'],'合并回执');
  merge(
    'merge.receipt.confirm','确认合并','normal','只有绑定一致且合并字段完整的回执才返回已确认和实际合并提交。',
    '完整且绑定一致的已合并回执才确认');
  merge(
    'merge.receipt.incomplete','字段缺失待核实','boundary','缺少绑定或合并字段时保持待核实，不提供已确认合并提交。',
    '缺少绑定字段或合并字段时保持 pending');
  merge(
    'merge.receipt.preview','开放 PR 的预合并提交','boundary','开放 PR 的预合并提交不能用作合入证明。',
    '开放 PR 的预合并 SHA 不会作为合并回执');
  merge(
    'merge.receipt.closed','关闭但未合并','error','关闭且明确未合并时报告冲突，缺少合并标志时继续待核实。',
    '已关闭且 merged 明确为 false 才确认为未合并冲突');
  merge(
    'merge.receipt.conflict','回执绑定矛盾','error','只在回执实际提供的绑定值不相符时报告对应冲突原因。',
    '只对响应中实际出现且不匹配的绑定值报告冲突');

  suite('test/orchestrator-kernel.test.mjs',['validateWaitResolution'],['workers'],'微编排内核')(
    'kernel.wait.binding','等待决定的候选绑定','boundary','等待决定核对仓库、PR、提交和决定编号，拒绝错版、错 PR 或空决定编号。',
    'validateWaitResolution enforces strong repo + pr + 40-char SHA binding');
  suite('test/orchestrator-kernel.test.mjs',['readySteps'],['workers'],'微编排内核')(
    'kernel.steps.retry','依赖和重试时点','boundary','依赖已完成且达到重试时间的步骤才可执行，退避间隔受上限约束。',
    'readySteps resolves DAG dependencies and nextRetryAt backoff timestamps');
  suite('test/orchestrator-kernel.test.mjs',['planCascadeCancel'],['workers'],'微编排内核')(
    'kernel.cancel.cascade','级联取消','recovery','递归收集仍在运行的后代，跳过已经终止的运行。',
    'planCascadeCancel recursively collects active descendants and skips terminal runs');
  suite('test/orchestrator-kernel.test.mjs',['planCompensation'],['workers'],'微编排内核')(
    'kernel.compensation.order','回滚顺序','recovery','对故障前需补偿的步骤按逆序安排回滚。',
    'planCompensation orders rollback steps in reverse chronological order');
  suite('test/orchestrator-kernel.test.mjs',['evaluateReviewOutcome'],['workers'],'微编排内核')(
    'kernel.review.limit','审查分级及轮数上限','boundary','建议不阻断，缺少等级默认阻断，达到三轮仍有阻断时等待风险决定。',
    'evaluateReviewOutcome enforces blocking/advisory grading, 3-round circuit breaker, and risk acceptance');
  suite('test/orchestrator-kernel.test.mjs',['evaluateCandidateDrift'],['workers'],'微编排内核')(
    'kernel.candidate.invalidate','候选更新撤销旧决定','recovery','候选提交变化时撤销开放的合并批准与审查风险等待。',
    'evaluateCandidateDrift invalidates open approval and review_risk waits on new SHA');

  suite('test/path-policy.test.mjs',['validateScopeExtension'],['hookUser'],'提交路径约束')(
    'paths.scope.extension','路径范围扩展','boundary','范围扩展须匹配原绑定且不可与禁止路径重叠。',
    'scope extensions require the exact binding and may never overlap forbidden paths');
  suite('test/path-policy.test.mjs',['matchesPathPolicyBinding'],['hookUser'],'提交路径约束')(
    'paths.exception.binding','路径例外适用范围','boundary','路径例外仅适用于已绑定的仓库、任务、规则版本和具体路径。',
    'path exceptions apply to one repository, task, rule version and exact path');
  suite('test/path-policy.test.mjs',['evaluateCommitPaths'],['hookUser'],'提交路径约束')(
    'paths.commit.strict','提交前路径检查','normal','敏感路径告警，严格模式白名单外阻断，空暂存放行。',
    '提交前路径判定：敏感路径只告警，strict 白名单之外阻断，空暂存放行');

  const premerge = suite('test/premerge-verification.test.mjs',['readCandidateCheck'],['wfV2','ghActions'],'合并前核验');
  premerge(
    'premerge.artifact.base','旧基点凭据','boundary','验证产物基于旧目标提交时标为过期，不沿用原验证。',
    'managed candidate inspection rejects an artifact based on an older target commit');
  premerge(
    'premerge.artifact.parents','合并快照双亲不符','error','合并快照的双亲与受测双方不符时标为过期。',
    'managed candidate inspection rejects a merge snapshot with different parents');
  premerge(
    'premerge.retry.attempt','重跑次数绑定','boundary','只接受批准范围内紧接的下一次尝试，其他尝试视为过期。',
    'rerun inspection rejects an attempt other than the single authorized next attempt');
  premerge(
    'premerge.retry.run','重跑运行号绑定','boundary','新运行号不能代替获批准的原运行重试。',
    'rerun inspection rejects a newer run id than the approved baseline');
  premerge(
    'premerge.retry.failed','失败重跑终态','error','重跑已失败时返回失败，不能继续等待验证产物。',
    'failed rerun remains failed instead of waiting forever for a receipt');

  suite('test/agent-profiles-client.test.mjs',['modelCatalog'],['agentProfilesPage'],'Agent 配置')(
    'profiles.effort.unavailable','模型目录不可用','boundary','目录不可用时可清除继承的推理力度并保留模型。',
    'an inherited effort can be cleared with its model intact while the catalog is unavailable');
  suite('test/agent-profiles-client.test.mjs',['loadScope'],['agentProfilesPage'],'Agent 配置')(
    'profiles.save.refresh','重开页面后回读保存结果','recovery','原保存完成后刷新重新打开的同仓视图，显示已保存的设置。',
    'a completed save refreshes a re-opened view of the same repository');

  suite('test/agent-profiles.test.mjs',['readOrcaModelCatalog'],['agentProfilesPage'],'Agent 配置')(
    'profiles.orca.cache','模型发现缓存并发','recovery','旧探测结果迟到时不得覆盖已经强制刷新的目录。',
    'an older Orca probe cannot overwrite a forced refresh that finishes first');
  suite('test/agent-profiles.test.mjs',['GET /xieshu/agents/'],['agentProfilesPage'],'Agent 配置')(
    'profiles.proxy.scope','配置入口权限','boundary','装配后提供页面与允许的代理路由，拒绝跨来源写入。',
    'agent profiles DSH bundle serves assets and proxies only allowed routes and same-origin writes');
  suite('test/agent-profiles.test.mjs',['GET /xieshu/agents/api/agents/models'],['agentProfilesPage'],'Agent 配置')(
    'profiles.unload.pending','卸载时释放读取','recovery','插件卸载时在途上游读取返回不可用，之后页面路由撤销。',
    'disposing the DSH bundle releases an upstream read in progress');

  suite('test/project-identity-store.test.mjs',['backfillProjectIdentity'],['dbMain'],'项目身份')(
    'project.identity.backfill','旧登记库身份回填','recovery','旧版登记连接仍可重放，重复保存与回填不改变项目身份。',
    '旧两列登记库升级后原连接仍能重放，保存与回填保持身份稳定');
  const registry = suite('test/project-identity-store.test.mjs',['openProjectStore'],['dbMain'],'项目身份');
  registry(
    'project.identity.references','项目外键限制','boundary','被引用的项目层级拒绝删除，拒绝错配引用，命名容器别名按项目唯一。',
    '三级 RESTRICT 删除和错配外键均被拒绝，命名容器和按项目唯一的别名可读写');
  registry(
    'project.identity.lock','锁定期间回读','recovery','其他连接持有保留锁时仍可打开已回填的库查询，重开后外键校验通过。',
    '另一连接持有 RESERVED 锁时默认模式可打开已回填的库并查询');

  const ledger = suite('test/document-governance-client.test.mjs',['renderDocumentGovernanceTab'],['repoGovernance'],'文档治理');
  ledger(
    'docs.ledger.actions','文档台账及操作入口','normal','展示文档治理来源、五个台账分区和断链定位，核对模拟派工参数及确认信息。',
    'AC2: 治理中心 Tab 2 渲染文档类注入状态条、最近治理提交、5 分区台账（含预算进度条与断链定位）并联动入口 ②/③');
  ledger(
    'docs.legacy.removed','移除重复治理表单','boundary','治理页面不再显示已移除的旧入口和路径白名单表单。',
    'AC2: 旧文档治理前端 8 项冗余与路径白名单表单均已彻底移除');
}
