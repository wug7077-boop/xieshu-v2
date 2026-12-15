# 三层职责和迁移边界

本页维护协枢 V2 的顶层三层职责、核心架构约束、模块依赖检查与专题索引。职责或实现边界改变时，随代码更新对应专题。平台化决策与分层取舍见 [ADR-0001](../adr/0001-thin-kernel-event-bus-spi.md) 和[配套设计](../explanation/design/thin-kernel-event-bus-spi.md)，早期选型依据见[重设计原提案](../history/redesign-proposal.md)。

## 技术栈与架构约束

V2 的交付路径采用 **Orca 执行会话、独立领域模块、Temporal Workflow 与 Activity**。**DSH 与 Cordis** 为需要宿主的能力装配插件。新增能力按下表确定归属，同一任务由一个 Workflow 推进。

运行环境采用 Node.js 和 npm workspaces。CLI、适配器及领域模块使用 JavaScript ES 模块，Workflow 使用 TypeScript 和 Temporal TypeScript SDK。根包要求 Node.js 24 及以上，工作台插件要求 24.9 及以上。依赖版本以包清单和锁文件为准，DSH 宿主兼容版本以插件包的 `engines.dsh` 和 peer 依赖为准。[根包清单](../../package.json) · [依赖锁](../../package-lock.json) · [工作台插件清单](../../packages/experiment-workbench/package.json)

| 层 | 谁持有事实 | 协枢的职责 |
|---|---|---|
| 模式 | Orca 持有工作树、结构化会话及消息投递回执 | 任务绑定一个工作树和一个会话。从原会话读取候选，将失败候选及检查证据送回同一会话 |
| 领域 | Git、GitHub Actions、人工决定和可信检查分别持有外部事实 | 领域模块根据显式输入判断业务动作。合并授权必须匹配仓库、PR 和完整候选 SHA，候选变化时重新核对检查与批准 |
| 引擎 | Temporal 持有 Workflow 历史、运行阶段、等待与恢复 | Workflow 根据领域判断推进任务。Activity 及其适配器执行外部读写。写入回执不明时，沿原操作键核对 |

- 当前复用 Orca，首个实际任务确需脱离 Orca 运行时再评估 ACP；每个任务只有一个控制写入的 Workflow。
- 每次合并均以仓库、PR 和候选对应的人工决定为准。运行 `npm test` 会离线重放 V2 交付、切片和文档治理的脱敏历史。[回归测试](../../test/replay-history.test.mjs) · [首轮验收记录](../history/single-pr-pilot.md)

## 组件职责与编排路径

排查一次交付时，先用仓库和任务定位登记，再用 Workflow ID 和 Run ID 找到这次执行。等待外部写入时，继续按操作键查意图和回执。同一张 Issue 可以有不同业务实例，单凭编号不能认领写入权。

| 要解决的问题 | 谁负责 | 交给下一步的事实 |
|---|---|---|
| 项目能运行哪些业务，采用什么配置 | [平台契约](../../src/platform/contracts/)定义容器、能力、角色和配置覆盖，[接入与存储](architecture-onboarding.md)维护登记、暂停与退出 | 项目、容器、有效配置与修订号。开工固定本次适用的策略摘要和门禁版本 |
| 谁可以开工，重复请求如何处理 | [控制端准入](../../src/control/project-admission.mjs)核对项目、任务卡与实例，按业务预留启动记录 | 已登记的执行身份和启动输入。重入先核对原记录 |
| 任务何时推进或等待 | [引擎](../../src/engine/)按历史调度 Activity，[领域规则](../../src/domain/)用明确的输入判断候选、范围、检查和批准 | 原 Run 的阶段、目标和裁决。控制端把跃迁落库供其他组件读取 |
| 谁能修改工作树，什么算交卷 | [Orca 适配器](../../src/agents/)核对原生身份、工作树、会话与 Git HEAD，写入权账本排除并发写者 | 操作和会话回执。普通交付还需绑定任务的末行报告与实际 HEAD 一致 |
| 能否推送、创建 PR、重测和合并 | [门禁执行器](../../src/control/separated-gate-executor.mjs)先登记意图，[交付适配层](../../src/control/delivery-effects.mjs)配对发送与核对，[GitHub 适配器](../../src/github/activities.mjs)验证远端事实 | 原键回执或[明确的等待和处置原因](#外部操作的裁决与恢复)。终点是托管端确认的合并 SHA |
| 谁需要下一步行动 | [任务对话](../how-to/operator-communication.md)绑定原主会话，[跃迁消费者](../../src/control/delivery-transition-consumer.mjs)投影待办，[外部渠道](../../src/adapters/channels/)传递消息 | 消息、答复、认领和投递分别留回执。已读不能替代业务批准，唤醒不能推进门禁 |
| 工具调用是否越界，何时报告停止 | [Git 和运行时 Hook](architecture-guards-and-hooks.md)按当前工作树、执行角色与事件检查 | 对本次工具调用的决定或可核对的停止事实。任务状态仍由所属 Workflow 维护 |
| 操作员如何看记录、改配置 | [DSH 插件](dsh-plugins-catalog.md)按 profile 组合页面和服务。记录服务读取历史，写入口通过授权的控制端办理 | 页面展示证据和控制端回执。CLI 和试验可在宿主离线时独立运行 |
| 怎样比较两个实现 | [试验入口](../../bin/experiment.mjs)在两个提交上运行固定场景，[记录投影](../../packages/experiment-trace/)和[报告](../../src/lab/report.mjs)对照事件 | 每个版本的场景结果与首个差异。模拟服务回执只能证明试验行为 |

### 各业务的完成条件

- **普通交付**从绑定工作树、交卷、审查、发布、CI、批准、重测走到合并回读。返修回到原会话，候选或基线变化后重新核对门禁。部署和环境验收各取独立证据。
- **并行切片**由收集 Workflow 核对各自范围与候选。整合或分开发布时，每个子 PR 的交付 Run 独立持有自己的目标、批准、意图和合并回执。收齐候选只完成收集。
- **只读验收**采用[独立业务定义](../../src/business/acceptance/definition.mjs)和[只读执行路径](../../src/engine/issue-non-delivery.ts)。回读绑定会话启动后的验收报告，不要求提交 SHA，也不给予发布权限。
- **需求澄清与文档治理**分别依据[调查预览与决定](../how-to/requirement-clarification.md)和[治理检查计划](../how-to/project-onboarding.md#文档治理检查与补齐)办理。调查回执或文档补齐结果不授权合并代码。

### 外部操作的裁决与恢复

普通交付与切片交付共用[推送、发布、重测及合并的发送和回读](../../src/control/delivery-effects.mjs)。普通工单负责独立审查与给作者的反馈，切片负责原子任务范围、原 PR 与返修绑定。适配器报告观察到的事实，执行器记录操作键与回执，Workflow 决定下一步。[父单核对命令](../../src/control/child-merge-verification.mjs)复用合并回执校验，只读访问 GitHub，由原父单 Workflow 确认认领和回传。

| 观察到的事实 | 当前操作如何结束 | 恢复条件 |
|---|---|---|
| 写入前读取失败 | `read-unavailable`，保留失败阶段 | 原 Run 退避后重新读取，写前重新核对目标和授权 |
| Orca 直接调用确认未发送或未生效，无相反证据 | 只复位仍属于本次尝试、尚未撤回的意图 | 复用原计划或原委托。后续命名、存储或核对失败不能复位创建或派发 |
| GitHub 明确拒绝写入 | `GitHubWriteRejected`，持久化为 `failed`，交人工处理 | 同键调用返回已记录的原因。正文出现 HTTP 字样不能证明请求被拒绝 |
| 写入可能已发生，缺少确证 | `reconcile-required`，保留操作身份 | 只回读原操作。读不到、字段不足、暂未出现均不能授权重发 |
| 确认远端与目标冲突 | `block-for-human`，保存冲突原因 | 例如 PR 已关闭且未合并，或已越过要核对的重测轮次 |
| 确认远端与目标相符 | 持久化为 `confirmed` | 复用回执，继续后续门禁 |

[Orca 回执解析](../../src/agents/native-orca.mjs)供建树、建 Run、派工、反馈与唤醒共用。操作号、请求号、任务、会话或投递回执与「未发送」矛盾时，先核对原操作。恢复使用编排请求号，不能用 CLI 传输层的请求号替换。

普通交付在等候交卷或返修时，若绑定会话只有一个已结束的工作树面板，且完整历史最后一条明确为错误，原 Run 记录 `worker-session-stopped`。独立主会话可收到该轮的一条续办待办。恢复后撤下未认领提醒，继续在原会话收卷。已交卷的候选仍跟踪 HEAD 与基线，异常停止本身不能作为交卷或重派依据。

### 扩展时先找已有入口

| 变化 | 最小改动和验证 |
|---|---|
| 新增一种检查 | 只读检查提供评估和观察。需要外写时同时实现单次发送与原键核对，固定版本和参数摘要。用[门禁测试](../../test/separated-gates.test.mjs)验证重入，用[真实 Workflow 回归](../../test/integration/delivery-core-v2.mjs)验证最终阶段 |
| 新增业务 | 参照只读验收声明能力、实例身份和完成条件，在容器注册表及准入入口接线。先证明同一 Issue 的不同业务不能串用写入权或回执 |
| 接入新消息渠道或页面 | 渠道实现发送和回读，页面使用公开接口。沿用任务对话的身份和授权，在控制端验证重复投递与断线恢复 |
| 改变业务规则或流程顺序 | 纯校验集中到领域或契约，UI 复用同一入口。改变 Temporal 命令序列时保留旧 Run 的可重放路径，运行[历史重放](../../test/replay-history.test.mjs) |

## 专题架构索引

| 关注领域 | 主落点文档 | 包含内容 |
|---|---|---|
| 交付流程与运行时协作 | [交付流程与三层协作边界](architecture-delivery-flow.md) | 三层接缝表、合并前重测、分离式门禁 SPI、5.2/5.3 版本隔离与默认核、工单控制进程、Orca Run 创建回执核对、外部 IM 连接器、主会话自动续办与合法交接点 |
| 项目接入、存储与退出 | [项目接入、存储模型与退出边界](architecture-onboarding.md) | 登记库与容器/实例模型、删前栅栏、SQLite DELETE 日志模式、4330 写入口与变更流、三层配置读写与退役、文档治理派发、工作树显示名 |
| DSH 装配、注入与三层配置 | [DSH 装配、注入与三层配置架构](architecture-plugins-and-config.md) | DSH 宿主边界、16 场景试验、项目注入与共享底座、观察者调用边界、Agent 角色快照、配置退役预检、三层配置 v1 纯契约 |
| 护栏、Git 钩子与运行时 Hook | [强制护栏、共享 Git 钩子与运行时 Hook](architecture-guards-and-hooks.md) | Floor 与工作树角色、L1 共享 Git 钩子、Claude/Codex/Antigravity 三端对称的 Stop 自检、PreTool R1–R4 与只读验收护栏、任务通信与恢复观察者 Hook、门禁诊断 |
| DSH 插件接口与验收 | [DSH 插件开发架构](dsh-plugins.md) | 工作台请求链路、共享项目 CLI 最小环境底座、装配步骤、配置写入与宿主验收；各插件细则见[插件目录](dsh-plugins-catalog.md) |
| 组件拓扑与实时证据图 | [协枢组件架构](../explanation/design/协枢组件架构.html) | 从源码实时抽取包、SQLite、三端能力与 C4 闭包，经 `npm run check:arch-docs` 校验控制权、Activity、只读验收零提交权与源码锚点；重生成命令 `npm run docs:arch` |
| 旧仓 V1 规则对照 | [旧仓仍可复用的业务规则](../history/v1-reusable-rules.md) | V1 业务规则、反例与测试固定提交索引 |

## 模块依赖约束

| 归属 | 允许的调用和事实 | 应在评审中拒绝的例子 | 验证方法 |
|---|---|---|---|
| 领域规则 | 控制端读取可信项目清单，领域函数接收显式值计算准入结果 | 在 `allowsChangedPaths` 中读配置文件，或为确认 SHA 启动 `gh` | 直接传入旧 SHA 的批准，核对 `candidateMergeGate` 的拒绝结果 |
| 流程推进 | 每个任务由绑定的 Temporal Workflow 持有等待和恢复状态。Workflow 经 Activity 请求外部操作，回执不明时沿原操作键核对 | Workflow 导入 GitHub 发布实现，或在 Worker 重启后只凭超时重发反馈 | 重放旧历史，核对原会话、操作键和外部发送次数 |
| 跨模块复用 | workspace 包通过包名及 `exports` 公开接口协作。工作台和 agent API 通过记录服务回读同一事件 | 跨包引用私有实现、导入未导出子路径、循环依赖，或由页面自行推断批准状态 | `npm run check:architecture` 常驻拦截；评审公开接口及循环依赖 |
| 交付、试验与观察 | `task`/`experiment` CLI 可脱离 DSH 运行。观察配置只装配读取与展示，真实交付写操作由绑定任务的 Workflow 执行 | 在真实交付事件路由接受批准、重发或合并 | 直接运行 CLI，验证事件路由对 POST 返回 405 |
| DSH 插件 | 需用 profile 独立选择、替换或启停的能力由插件提供。共享轨迹投影留在普通包，页面折叠留在前端 | 为单页显示函数注册常驻服务，或在插件卸载时改变真实任务状态 | 在宿主中装配、释放并重新装配，核对路由与资源生命周期 |

- **机械强制范围**：每个 PR 运行 `npm run check:architecture`，按 ESM 运行时 `exports` 解析静态导入，强制校验全部层级隔离（C0 领域/契约、C1 Workflow、C2 后端无工作台、禁止后端/受限控制命令/共享库直接引用 DSH 包且仅放行 `src/control/issue-observer.mjs` 经公开子入口 `@xieshu-v2/experiment-records/live-delivery-source` 访问、业务间孤立、C3 浏览器无服务端/IO、C4 五类 Hook 轻依赖与共享闭包遍历审计——新增未审依赖失败、删除依赖可通过并提示可清理项、跨包 `exports` 与未解析导入）。架构全景 HTML 与控制权不变量另由 `npm run check:arch-docs` 校验。具体规则与 Hook 基线以代码为准，不在此复述明细。[依赖规则](../../.dependency-cruiser.cjs) · [检查入口](../../scripts/check-architecture.mjs) · [共享闭包遍历](../../scripts/hook-closure.mjs) · [Hook 闭包基线](../../scripts/hook-closure-baseline.json) · [越界反例](../../test/architecture.test.mjs) · [浏览器凭据检查](../../test/browser-credentials.test.mjs)
- **人工评审与行为测试覆盖**：运行时动态拼接的模块名、全局状态调用、模块内部行为及包间循环依赖仍由评审和行为测试核对。
- **可信清单隔离**：控制端读取器解析配置与目标工作树真实路径并验证隔离，再把内容交给纯领域函数 `parseProject`。[控制端读取器](../../src/control/read-project.mjs) · [领域规则](../../src/domain/project.mjs)
