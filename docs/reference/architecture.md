# 三层职责和迁移边界

本页维护协枢 V2 的顶层三层职责、核心架构约束、模块依赖检查与专题索引。职责或实现边界改变时，随代码更新对应专题。微编排内核与单守护进程架构决策见 [ADR-0004](../adr/0004-micro-orchestrator-kernel.md) 和[微编排内核设计说明](../explanation/design/micro-orchestrator-kernel.md)；早期平台化决策与选型见 [ADR-0001](../adr/0001-thin-kernel-event-bus-spi.md) 和[重设计原提案](../history/redesign-proposal.md)。

## 唤醒与恢复边界

网关使用单调时钟判断已核验终端的健康期限。默认健康期 25 秒，单次收件阻塞上限 8 秒。持续取得进展只更新本次阻塞计时。定位后、发送前复核终端与会话工作区。异常待办保留待核对，有可信工作区时其余合法待办仍可发送。重测和合并的原操作键、授权与提交核对见[交付恢复](architecture-delivery-flow.md#合并前重测)。

## 技术栈与架构约束

V2 的交付与多 Agent 编排采用 **Orca 执行会话、独立领域模块与纯 Node.js 微编排内核（`xieshu-daemon`）**。**DSH 与 Cordis** 为需要宿主的可视化页面与管理插件提供装配壳。所有编排流运行在唯一常驻写库进程 `xieshu-daemon`（监听 `127.0.0.1:4330`）内，不再依赖 Temporal 或每工单动态 systemd unit。

运行环境采用 Node.js 24 及以上和 npm workspaces，全部源码使用纯 JavaScript ES 模块（内置 `node:sqlite`）。依赖版本以包清单和锁文件为准，DSH 宿主兼容版本以插件包的 `engines.dsh` 和 peer 依赖为准。[根包清单](../../package.json) · [依赖锁](../../package-lock.json) · [工作台插件清单](../../packages/experiment-workbench/package.json)

| 层 | 谁持有事实 | 协枢的职责 |
|---|---|---|
| 模式 | Orca 持有工作树、结构化会话及消息投递回执 | 通过 `Agent Session` 原语绑定工作树与会话。从原会话读取候选，打回返修时精准向同一会话投递结构化反馈 |
| 领域 | Git、GitHub Actions、人工决定和可信检查分别持有外部事实 | C0 纯领域模块（`orchestrator-kernel.mjs`、`merge-receipt.mjs` 等）根据显式输入计算状态迁移与准入裁决。合并授权强绑定仓库、PR 与完整 40 位 SHA，候选变化后自动作废旧等待并重查 |
| 内核与控制 | `registry.sqlite` 的 7 张内核表持有 Run、Step、Wait、Artifact、Session、Lock 与 Event 事实 | `xieshu-daemon` 调度器通过 6 个正交原语并发推进可插拔 Flow，以 `pending_op_key` 和天然幂等回读保证崩溃重启后不重发外部不可逆写入 |

- 当前复用 Orca，首个实际任务确需脱离 Orca 运行时再评估 ACP；每个任务由唯一活跃 Run 控制写入。
- 每次合并均以仓库、PR 和候选对应的人工决定为准。运行 `npm test` 与 `npm run test:integration` 在纯 Node.js 24 下验证 6 原语内核、4 类可插拔 Flow 与崩溃重启幂等性。[内核单测](../../test/orchestrator-kernel.test.mjs) · [端到端编排测试](../../test/orchestrator-e2e.test.mjs) · [首轮验收记录](../history/single-pr-pilot.md)

## 组件职责与编排路径

日常工作以项目中的任务为上下文。工单确定约定版本，每次执行绑定当时的约定，候选和验收结论绑定完整 SHA。工单可以有多轮执行，工作树交接仍保持单写者。用户从[跨仓事件流](workbench-activity.md)找到需要答复或审批的事项。事件投影复用运行日志、对话事件、调查决定与当前开放等待项，授权范围内的读取使用同一个 SQLite 快照。所有写入仍由原任务或会话处理。

`xieshu daemon` 启动常驻守护进程，将[本机 Orca 适配器](../../src/control/orchestrator/adapters/managed-orca.mjs)和[受管 GitHub 适配器](../../src/control/orchestrator/adapters/managed-github.mjs)接入单 PR 流程，复用工作树写入权、路径检查、CI 实证和合并回读。普通工单和候选委托仅固定平台保护和容器显式拒绝项。委托路径作为工作提示。嵌入调用方显式传入 `adapters` 时使用提供的整套依赖，隔离试验不会静默转向真实服务。部署执行器由部署环境提供。

排查一次交付或编排任务时，通过 `xieshu run show <runId>`、4330 `/api/runs/:runId` 或 4328「编排与验收看板」查看 Run 树、步骤进度、活跃 Wait、`run_artifacts`、`resource_locks` 与 `run_events` 时间线。[编排仓储](../../src/control/store/orchestrator-store.mjs)按中断状态执行启动恢复，按完整任务树规划级联取消。列表分页只限制展示范围。等待外部写入时，按 `run_steps.pending_op_key` 核对原操作回执。

| 要解决的问题 | 谁负责 | 交给下一步的事实 |
|---|---|---|
| 项目能运行哪些业务，采用什么配置 | [平台契约](../../src/platform/contracts/)定义容器、能力、角色、编排原语与三层配置，[接入与存储](architecture-onboarding.md)维护登记、暂停与退出 | 项目、容器、有效配置与修订号。开工时冻结 `config_snapshot` |
| 谁可以开工，重复请求如何处理 | [控制端准入](../../src/control/project-admission.mjs)核对项目、任务卡与实例，[编排守护进程](../../src/control/orchestrator/daemon.mjs)经统一 CLI/HTTP 建 Run | 已登记的 Run 身份、冻结配置与工作树/环境互斥锁 |
| 任务何时推进、并行分支或等待 | [纯微编排内核](../../src/domain/orchestrator-kernel.mjs)计算 6 原语状态迁移，[调度器](../../src/control/orchestrator/scheduler.mjs)驱动 4 类可插拔 [Flow](../../src/control/orchestrator/flows/) | 事务性更新 `runs`/`run_steps`/`run_waits`/`run_artifacts`/`run_events`，实时推送 SSE |
| 谁能修改工作树，什么算交卷 | [Orca 会话适配器](../../src/control/orchestrator/adapters/orca-session.mjs)与 [Orca 资源层](../../src/agents/)核对原生身份、工作树与 Git HEAD，`resource_locks` 与写入权账本排除并发写者 | 会话句柄与 `candidate_sha` 产物；普通交付要求末行报告与实际 HEAD 一致 |
| 能否推送、创建 PR、重测和合并 | [GitHub 交付适配器](../../src/control/orchestrator/adapters/github-delivery.mjs)与 [GitHub 活动层](../../src/github/activities.mjs)采用天然幂等回读 + `pending_op_key` | 已核对的 PR、CI 检查、强绑定批准与托管端确认的合并 SHA |
| 谁需要下一步行动 | [任务对话](../how-to/operator-communication.md)与 [4330 编排 HTTP/SSE 网关](../../src/control/orchestrator/http.mjs)承载统一 `Wait` 裁决，[外部渠道](../../src/adapters/channels/)转发普通留言 | 统一 `POST /api/waits/:waitId/resolve` 裁决回执；角色隔离阻止执行 Agent 自批人工等待 |
| 工具调用是否越界，何时报告停止 | [项目级 Git 和用户级 Agent Hook](architecture-guards-and-hooks.md)只读用户级 `registry.sqlite` 和源仓 `writer-claims.sqlite` 按工作树角色与事件检查 | 对本次工具调用的决定或可核对的停止事实；Hook 保持零网络与 ≤200ms 延迟 |
| 操作员如何看记录、验收、改配置 | [DSH 插件](dsh-plugins-catalog.md)按 profile 组合页面和服务，[编排看板](../../packages/orchestration-board/src/index.mjs)按产物种类呈现证据和裁决 | 页面按运行号和候选展示逐项证据、豁免与审批卡；CLI 和试验可脱离宿主独立运行 |
| 怎样核对迭代行为 | [试验入口](../../bin/experiment.mjs)按[场景映射](../../src/lab/kernel-scenarios.mjs)归集 Node.js 测试结果，[报告](../../src/lab/report.mjs)和流程表读取同一清单 | 候选提交、轮次与每个场景实际执行的测试及结论 |

### 主任务与持续规划

[主任务服务](../../src/control/planning.mjs)由同一个守护进程装配。任务先于工单和运行存在。登记库中的 `planning_tasks` 保存项目、独立任务标识、可选工单号、会话与准备状态。首次登记后按原操作核对 Orca 工作树和聊天身份，通过任务对话绑定建立唯一会话授权。Orca 新建的空聊天可能尚无活动窗格。首发前按启动回执、工作树实例、任务标记和空聊天记录交叉核对，后续仍要求唯一的活动位置。建树回执不明时，优先沿原生操作编号回读，缺少编号时只查询原工作树标记与会话身份。发送结果待核对时保留原消息，不另发。存量迁入只读取原会话，不改共享树。

[工单入口](../../src/control/planning-entry.mjs)按授权仓库和编号核对直接绑定、历史对话、发布归属及在途占用。已核实的工单用发布清单定位原立项与轮次。缺仓库数字 ID 的历史清单和已记录冲突的清单需回读 GitHub 仓库和工单身份。发布写入缺编号时，只根据唯一发布标识和逐单核对结果引导回原记录。远端查询在登记事务外执行，返回后复核权限、归属和操作键。明确提问时，原文、操作回执和待发送状态在同一事务保存，提交后才投给原会话。

`planning_messages` 保存可见消息，`planning_revisions` 以任务、文稿名、轮次定位不可变正文及来源，`planning_operations` 核对写入键与载荷。局部定稿记录用户消息、章节和该轮正文摘要。预览与正式提交分开，整轮修订、版本校验、已定范围保护和回执在同一事务内完成。七张编排内核表保持独立。用法见[新任务与规划稿](../how-to/workbenches.md#新任务与规划稿)。

[实施 Spec 服务](../../src/control/spec-documents.mjs)沿用同一主会话授权和事务，按 `spec/<id>` 独立保存草稿、稳定的验收编号和来源快照。每次读取时按原轮次和最新规划核对引用，只标记待复核项，不自动改写。工作台发言带可选的阅读位置，原文与定位信息分开保存。[分层目录](../../packages/communication/client/plan-outline.js)按所读轮次的标题和验收项组织，折叠、滚动和定位均在浏览器内处理。[正文生成与预检](../../src/domain/spec-preview.mjs)仅使用本地工单解析器，不访问托管端。详见[实施 Spec 预览](../how-to/workbenches.md#实施-spec-预览)。

[立项预览服务](../../src/control/launch-documents.mjs)由绑定主会话按 `launch/<Spec 标识>` 保存，复用规划版本表和操作回执。每份预览固定 Spec 轮次，由[范围检查](../../src/domain/launch-preview.mjs)回取所选 AC、生成拟发正文，分开核对归属、依赖、局部责任与整体核验。重读时显示当前依据变化。语义问题由主 Agent 明示，未定稿依据保留提示。工作台通过原有快照和事件流读取，修改建议走原会话，不接入托管端写入或交付内核。

[发布服务](../../src/control/issue-publication.mjs)独立受理工作台操作者的确认。控制端从最新预览、所选来源和复用编号重建[发布清单](../../src/domain/issue-publication.mjs)，核对摘要后在登记库保存 `planning_publications`。每份记录冻结批准人、目标、版本、正文、AC 对应关系及步骤。按版本写入检查点，`planning_publication_issues` 约束同仓工单唯一归属。每次外写前复核批准范围并提交 `pending_op_key`，由[GitHub 适配器](../../src/github/issue-publication.mjs)读回身份、正文、父子和阻塞关系。重启接续和手动核对共用同一路径。每次新写入前核对批准人、24 小时有效期、登记与远端仓库 ID 和版本。过期记录只回读，重新确认保留原操作和已办步骤。显式注入依赖时仅使用提供的 `adapters.publication`，缺失时关闭发布与恢复。此处不创建交付 Run，见[发布操作](../how-to/workbenches.md#发布-github-工单)。

### 各可插拔流程的完成条件

- **`single-pr-delivery`**（[源码](../../src/control/orchestrator/flows/single-pr-delivery.mjs)）：从绑定工作树、交卷、发布前在独立只读工作树[按冻结验收项审查](architecture-delivery-flow.md#按候选验收)、推送建 PR、CI、强绑定人工批准、最新 `baseSha` 重测走到合并回读。候选漂移自动重置到审查并作废旧等待。
- **`parent-multi-agent`**（[源码](../../src/control/orchestrator/flows/parent-multi-agent.mjs)）：Lead 规划后按 `Fork`/`Join` 并行拉起 N 个子 Run（可写子 Agent 申请独占 `worktree:*` 锁，只读调研/审查免锁），所有后代沿用父仓库，汇聚结果由内核核对。子 Agent 阻塞时上报父任务，派发与返修共用[并发名额](architecture-delivery-flow.md#调度与异常收口)。父 Run 取消时级联取消子 Run，[确认会话结束后释放写锁](architecture-delivery-flow.md#取消与会话回收)。
- **`clarification`**（[源码](../../src/control/orchestrator/flows/clarification.mjs)）：调查卡绑定仓库、主题、版本与范围。批准后在项目开关允许时派发独立只读调查子 Run，回写结构化调查产物结项。
- **`deploy-verify`**（[源码](../../src/control/orchestrator/flows/deploy-verify.mjs)）：预发验收后释放环境锁。生产发布必须获批且匹配仓库、候选和目标环境。进入回滚时停用未执行的正向步骤，重新取得环境锁后须核对[当前发布的归属](architecture-delivery-flow.md#部署回滚的版本归属)。部署与回滚共用[一次写入和回读规则](architecture-delivery-flow.md#部署与验收回执)。两个环境都要核实实际版本，回滚成功还须有恢复版本的健康检查记录。

### 外部操作的裁决与恢复

微编排内核以**天然幂等写前查询 + `run_steps.pending_op_key`** 取代复杂的跨进程多态意图状态机：

| 观察到的事实 | 当前操作如何结束 | 恢复条件 |
|---|---|---|
| 写入前读取失败或网络抖动 | 步骤写入 `next_retry_at` 指数退避（调度器统一退避） | 退避到期后重新读取并核对目标与授权 |
| `git push` 重试 | 同 `branch + sha` 天然幂等，推送前复核平台保护、容器拒绝项及历史任务已固定的路径限制 | 直接重推或回读远端分支 HEAD |
| `create PR` 超时或回执不明 | 步骤保留 `pending_op_key`，重试先查 `head=<branch>` 开放 PR | 找到同分支开放 PR 直接复用，绝不重复创建 |
| `merge PR` 超时或进程崩溃 | GitHub Merge 必传精确 40 位 `sha`，重启先回读 PR 是否已 `merged` | 已合并直接复用 `merge_commit_sha`，未合并复核批准与最新 `baseSha` |
| Orca 建树、派审、回收或反馈回执不明 | 写入前持久化 `pending_op_key` | 只回读原操作，见[独立审查工作树](architecture-delivery-flow.md#独立审查工作树) |
| 审查协议冲突或连续故障 | 进入 `review_protocol_error` 等待 | [按原仓库和完整 SHA 重新派审或取消交付](../how-to/delivery-cli.md#处理审查协议故障) |
| 有效审查达到轮次上限且仍有阻塞项 | 进入 `review_risk` 等待 | 操作员经看板或 `xieshu run resolve` 显式裁决 |
| 确认远端冲突 | 等待人工介入（`decision_card`） | 操作员核对冲突后裁决 |

[Orca 回执解析](../../src/agents/native-orca.mjs)供建树、派工、反馈与唤醒共用。[唤醒网关](../../src/control/wake-gateway.mjs) 按收件会话、标题和正文核对送达回执，按同一邮件内的到期时间分组告警和补发。工作区冲突仅暂停受影响的待办，并保留可回读的原因。[编排集成测试](../../test/integration/orchestrator-daemon.mjs)覆盖并发流、合并中崩溃重启幂等性（`mergePostCalls === 1`）与部署回滚。

### 扩展时先找已有入口

| 变化 | 最小改动和验证 |
|---|---|
| 新增编排流程 | 在 `src/control/orchestrator/flows/` 新增 1 个实现 `initialPlan` / `onTransition` / `executeStep` 的模块并注册到 `flows/index.mjs`，复用 6 个内核原语与 6 类标准产物，零改动内核与看板 |
| 新增检查或门禁 | 领域纯校验放入 `src/domain/` 或 `src/platform/contracts/`，外部适配器放入 `src/control/orchestrator/adapters/`，用 [内核单测](../../test/orchestrator-kernel.test.mjs) 与 [编排集成](../../test/integration/orchestrator-daemon.mjs) 验证 |
| 接入新消息渠道或页面 | 渠道实现发送和回读，页面复用 4330 `/api/runs`、`/api/events` SSE 与 `/api/waits/:waitId/resolve`，遵守角色与同源隔离 |
| 改变业务规则或产物形态 | 纯校验与契约集中到 `src/platform/contracts/orchestration.mjs` 和 `src/domain/`，看板与 CLI 复用同一契约 |

## 专题架构索引

| 关注领域 | 主落点文档 | 包含内容 |
|---|---|---|
| 微编排内核与架构决策 | [ADR-0004](../adr/0004-micro-orchestrator-kernel.md) · [设计说明](../explanation/design/micro-orchestrator-kernel.md) | 6 个内核原语、7 张核心表、RunStore/FlowDefinition 插件边界、6 留 10 删防御审计、统一验收看板协议 |
| 交付流程与运行时协作 | [交付流程与三层协作边界](architecture-delivery-flow.md) | 单守护进程 `xieshu-daemon`、4 类可插拔 Flow、合并前重测、分离式门禁与天然幂等、外部 IM 连接器、主会话自动续办 |
| 项目接入、存储与退出 | [项目接入、存储模型与退出边界](architecture-onboarding.md) | 基础与单 PR 接入、分域 SQLite 存储、DELETE 日志模式、代码治理绑定/豁免、三层配置读写与退役、工作树显示名 |
| DSH 装配、注入与三层配置 | [DSH 装配、注入与三层配置架构](architecture-plugins-and-config.md) | DSH 宿主边界、纯 Node 试验、项目注入与共享底座、观察者调用边界、编排会话与 Agent 角色映射、三层配置 v1 纯契约 |
| 护栏、Git 钩子与运行时 Hook | [强制护栏、共享 Git 钩子与运行时 Hook](architecture-guards-and-hooks.md) | Floor 与工作树角色、L1 共享 Git 钩子、Claude/Codex/Antigravity 三端对称 Stop 自检、PreTool R1–R4 与门禁诊断 |
| DSH 插件接口与验收 | [DSH 插件开发架构](dsh-plugins.md) | 工作台请求链路、共享项目 CLI 最小环境底座、装配步骤与宿主验收；各插件细则见[插件目录](dsh-plugins-catalog.md) |
| 组件拓扑与实时证据图 | [协枢组件架构](../explanation/design/协枢组件架构.html) | 从源码实时抽取包、SQLite、三端能力、4 类 Flow 与 C4 闭包，经 `npm run check:arch-docs` 校验；重生成命令 `npm run docs:arch` |
| 旧仓 V1 规则对照 | [旧仓仍可复用的业务规则](../history/v1-reusable-rules.md) | V1 业务规则、反例与测试固定提交索引 |

启用项目管理时，工作台将当前项目写入页面地址，插件根据装配情况提供跨页链接。项目登记、运行记录和资源占用分别取证，资源记录不计入在途任务。详见[工作台请求链路](dsh-plugins.md#一个请求怎样走过工作台)。

[执行计划](../../src/domain/gate-plan.mjs)校验同工作流多作业的覆盖范围、条件选集与最终汇聚关系。控制端从单仓快照提取接入路径与文件角色，客户端按计划和回执区分生命周期各阶段。

治理中心的[门禁执行图](dsh-plugins-catalog.md#多仓治理中心)由[控制端](../../src/control/governance-flow.mjs)在单仓快照上只读提取，浏览器按治理项关联时机、编排和依据。静态导入关系只作导航。[执行计划领域规则](../../src/domain/gate-plan.mjs)按登记的编排器、CI 绑定和时机生成有序检查集，核对每项范围及回执。[治理控制端](../../src/control/code-governance.mjs)固定本机工作树输入并启动一次项目总入口，[CI 缓存](../../src/control/code-governance-cache.mjs)按工作流和当次运行取证。计划仓库同一候选的快照缓存限时一分钟，避免长期沿用旧基线。详见[接入与核验](../how-to/project-onboarding.md#按时机规划门禁)。

## 模块依赖约束

| 归属 | 允许的调用和事实 | 应在评审中拒绝的例子 | 验证方法 |
|---|---|---|---|
| [测试中心](../how-to/quality-center.md) | [接入巡检](../how-to/quality-sync.md#从受管名册生成接入配置)由 CLI 只读匹配名册，按本机授权执行。[协枢自身采集](../how-to/quality-sync.md#协枢自身采集)仅对工具所在发行检出开放固定专项。[常驻巡检](../how-to/quality-sync.md#配置常驻巡检)由现有守护进程按本机私有策略调度短时子进程。服务心跳、巡检摘要、开发与部署任务投影（`.quality-work`）、本地主线检出投影（`.quality-checkouts`）和测试原件独立存放。[巡检整改](quality-remediation-spec.md)使用同一套主线投影。操作员 CLI 经[版本化的整改入口](architecture-delivery-flow.md)向原内核提交调查或单 PR 交付。受管整改审查沿用开工时的验收项。测试中心只读取进度副本，按仓库和工单聚合开发候选、主线差异、合入后逐项复核及本地主线，不凭分支名/时间/同 SHA 猜测归属，不自动切换工作树或关闭工单。[技术回归](../how-to/quality-onboarding.md#协枢存量回归)按文件分组、按用例取证。[质量 CLI](../how-to/quality-onboarding.md)独立采集 Node、Python 或导入其他项目报告，按[设计说明](../explanation/design/quality-center.md)与[实施 Spec](quality-center-spec.md)提供只读 MCP、本地草案与规则登记、跨轮巡检、分层回执汇总、CI 分片核对和独立验证回读，按功能、组件和依赖展示。质量报告、逐仓远端 HEAD 观测、交付尝试凭据和规则映射分别校验。可选的[持续核对](../how-to/quality-onboarding.md#多项目持续核对)只执行显式列出的可信采集。各入口共用[轮次选择](../../packages/quality-center/client/projection.js)，默认只采信与已核对的远程分支和完整提交匹配的主线报告。治理中心在同一宿主按名册和单仓摘要互查，保留两套独立判断，正式质量结论仍只采信当前远程主线。留存评估绑定基线、原轮次和对照，独立于当前重评。业务基线保留修复前后提交与缺陷引用，页面和查询工具按项目汇总回归用例及本轮回执。组件节点汇集资料、宿主装配、消费的服务和场景用例，按组合区分运行证据。浏览器、CLI 与只读 MCP 共用业务基线和回执判定，故障注入只在隔离副本中验证。浏览器与 CLI 共用十大分类巡检、跨仓接口汇总与复测范围计算，独立保护从另一份受信输入复跑 | 在页面运行候选脚本、据版本号认定兼容或把诊断当作合并授权 | 拒绝写入、隔离损坏报告、按仓和轮次回读，使用独立基线故障注入核对保护缺失 |
| 领域规则（C0） | 控制端读取可信项目清单与数据库快照，领域函数接收显式值计算状态转移与准入结果 | 在 `orchestrator-kernel.mjs` 或 `allowsChangedPaths` 中访问文件、网络、SQLite 或子进程 | C0 依赖规则与纯单测直接传入显式快照验证 |
| 零 Temporal 边界 | 编排完全运行在 `src/domain/orchestrator-kernel.mjs` 与 `src/control/orchestrator/`，禁止引入任何 `@temporalio/*` | 任何模块重新引入 `@temporalio/*` 依赖 | `.dependency-cruiser.cjs` `no-temporal-dependency` 常驻拦截 |
| 跨模块复用 | workspace 包通过包名及 `exports` 公开接口协作。工作台与看板通过 4330 公开接口与 `RunStore` 读同一份事实 | 跨包引用私有实现、导入未导出子路径、循环依赖，或由页面自行推断批准状态 | `npm run check:architecture` 常驻拦截；评审公开接口及循环依赖 |
| 交付、试验与观察 | `xieshu`、`task`、`experiment` CLI 可脱离 DSH 运行。观察配置只装配读取与展示，人工裁决经 4330 鉴权接口办理 | 执行 Agent 凭证自行裁决 `approval`/`review_risk`/`review_protocol_error` 等待，或只读事件路由接受写入 | 直接运行 CLI 与 `test/orchestration-board.test.mjs` / `test/orchestrator-e2e.test.mjs` 验证 |
| DSH 插件 | 需用 profile 独立选择、替换或启停的能力由插件提供。页面只消费 `/api/runs`、`/api/events` 与标准产物契约 | 为单个流程硬编码看板特判，或在插件卸载时改变真实任务状态 | 在宿主中装配、释放并重新装配，核对路由与资源生命周期 |

- **机械强制范围**：每个 PR 运行 `npm run check:architecture`，按 ESM 运行时 `exports` 解析静态导入，强制校验全部层级隔离（C0 领域/契约零 I/O、`no-temporal-dependency`、C2 后端无工作台、禁止后端/受限控制命令/共享库直接引用 DSH 包且仅放行 `src/control/issue-observer.mjs` 经公开子入口 `@xieshu-v2/experiment-records/live-delivery-source` 访问、C3 浏览器无服务端/IO、C4 五类 Hook 轻依赖与共享闭包遍历审计、跨包 `exports` 与未解析导入）。架构全景 HTML 与控制权不变量另由 `npm run check:arch-docs` 校验。[依赖规则](../../.dependency-cruiser.cjs) · [检查入口](../../scripts/check-architecture.mjs) · [共享闭包遍历](../../scripts/hook-closure.mjs) · [Hook 闭包基线](../../scripts/hook-closure-baseline.json) · [越界反例](../../test/architecture.test.mjs) · [浏览器凭据检查](../../test/browser-credentials.test.mjs)
- **人工评审与行为测试覆盖**：运行时动态拼接的模块名、全局状态调用、模块内部行为及包间循环依赖仍由评审和行为测试核对。
- **可信清单隔离**：控制端读取器解析配置与目标工作树真实路径并验证隔离，再把内容交给纯领域函数 `parseProject`。[控制端读取器](../../src/control/read-project.mjs) · [领域规则](../../src/domain/project.mjs)

## 兼容范围与退出条件

- 新部署使用 `xieshu daemon` 和 `repo-governance`。旧工作台参数 `--document-governance` 和同名 profile 别名保留到存量服务配置全部迁移，旧书签由治理中心跳转。
- CLI 已停止签发控制进程凭据。现存 `controller` 凭据只授权原事项的唤醒操作与受限服务状态。待旧调用方停用、未结回执核销且完成凭据撤销后，方可移除对应 HTTP 授权与回归测试。不得转换成操作员凭据。
- Temporal 事件只用于已签收历史的校验和展示，保留到归档可无损迁移并通过回放核对。旧登记库和 Git Hook 指纹只用于升级、回读和安全卸载，待存量安装迁移完毕再清理。
